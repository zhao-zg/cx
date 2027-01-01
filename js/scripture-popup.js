/**
 * scripture-popup.js
 * ==================
 * 功能：
 *  1. .scripture-ref[data-refs] 点击 → 弹框显示经文
 *  2. 正文自动标注阿拉伯式经文引用
 *  3. 弹框内 {N} 注脚号 → 展开注解（fn-ref）
 *  4. 弹框内 [a] 串珠号 → 展开对应串珠经文列表（xref-ref）
 *  5. 导航栈（返回按钮）
 *  6. 四文件懒加载：bible-text.json / bible-notes.json / bible-xrefs.json
 *     / bible-refs.json（注解/串珠预解析引用，来自 bible 项目 zh_rcv.db
 *     的 footnote_link 正版可点区间与串珠权威引用）
 *  7. 英文模式经文路由：纯英文模式（CXBilingual 'en'）下，弹窗引用的
 *     经文文本优先取 en_rcv.db 导出的 bible-text-en.json（逐键回退中文），
 *     引用标签「创1:1」转「Gen 1:1」（bible-books-en.json）；
 *     中文/英中对照模式不加载英文数据、行为不变。
 *
 * 本版以 bible 项目（G:\project\github\bible）的 scripture-popup.js 为基座，
 * 回植 cx 项目独有的数据管线：三 JSON 独立懒加载、训练补充经文合并
 * （scriptures-data.json / 本地导入）、整章展开专用 CX_BIBLE_TEXT_DATA。
 * 注解内经文引用优先用导出期预解析区间渲染（renderNoteWithSpans），
 * 数据缺失时回退 wrapRefs(lockBook) 运行时推断；串珠优先用权威引用/
 * 结构化区间/注解指针三路数据，回退引用串展开。
 *
 * 全局变量（fetch 后手动赋值）：
 *   CX_SCRIPTURES_DATA   （bible-text.json + 训练补充合并）
 *   CX_BIBLE_TEXT_DATA   （bible-text.json 原始全本，供整章展开）
 *   CX_BIBLE_NOTES       （bible-notes.json）
 *   CX_BIBLE_XREFS       （bible-xrefs.json）
 *   CX_BIBLE_NOTE_REFS / XREF_REFS / XREF_RANGES / XREF_POINTERS /
 *   BOOK_INDEX（bible-refs.json）
 */
(function () {
  'use strict';

  /* ── 书卷/数字匹配（支持阿拉伯与中文数字；含繁体书卷字，繁体文档引用亦可识别） ── */
  var REF_BOOK_RE = '[创創出利民申书書士得撒王代拉尼斯伯诗詩箴传傳歌赛賽耶哀结結但何珥摩俄拿弥彌鸿鴻哈番该該亚亞雅玛瑪太可路约約徒罗羅林加弗腓西帖提门門多彼犹猶启啟来來][后後前上下壹贰貳叁参參]?';
  /* 只有一章的书卷（犹、俄、门、约贰/约叁），引用时可省略章号 */
  var SINGLE_CHAPTER_BOOKS = { '犹':1, '俄':1, '门':1, '约贰':1, '约叁':1, '约二':1, '约三':1 };
  var REF_NUM_RE = '[0-9一二三四五六七八九十百零〇○]+';
  var RANGE_SEP = '[\\-~～—]';  /* 范围分隔符：- ~ ～ — */
  /* 支持：太4:19 / 太四19 / 太四19-22 / 太4:19~22 / 罗五17～21 / 路九23 */
  var INLINE_REF_RE = new RegExp('(' + REF_BOOK_RE + '(?:' + REF_NUM_RE + ':' + REF_NUM_RE + '(?:' + RANGE_SEP + REF_NUM_RE + ')?[上中下]?|[一二三四五六七八九十百零〇○]+' + REF_NUM_RE + '(?:' + RANGE_SEP + REF_NUM_RE + ')?[上中下]?))', 'g');

  /* ── HTML 转义 ── */
  function esc(str) {
    return (str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function cnNumToInt(s) {
    if (!s) return null;
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    var m = { '零':0, '〇':0, '○':0, '一':1, '二':2, '三':3, '四':4, '五':5, '六':6, '七':7, '八':8, '九':9 };

    if (s.indexOf('百') >= 0 || s.indexOf('十') >= 0) {
      var val = 0;
      var rest = s;
      var i;
      if ((i = rest.indexOf('百')) >= 0) {
        var h = rest.slice(0, i);
        val += (h ? (m[h] || 0) : 1) * 100;
        rest = rest.slice(i + 1);
      }
      if ((i = rest.indexOf('十')) >= 0) {
        var t = rest.slice(0, i);
        val += (t ? (m[t] || 0) : 1) * 10;
        rest = rest.slice(i + 1);
      }
      for (var k = 0; k < rest.length; k++) {
        val += (m[rest.charAt(k)] || 0);
      }
      return val;
    }

    var digits = [];
    for (var j = 0; j < s.length; j++) {
      var d = m[s.charAt(j)];
      if (d === undefined) return null;
      digits.push(d);
    }
    if (digits.length === 1) return digits[0];
    if (digits.length === 2) return digits[0] * 10 + digits[1];
    if (digits.length === 3) return digits[0] * 100 + digits[1] * 10 + digits[2];
    return null;
  }

  function normalizeNumToken(token) {
    var n = cnNumToInt(token);
    return (n === null || isNaN(n)) ? null : String(n);
  }

  function parseBookAndTail(ref) {
    var mBook = ref.match(new RegExp('^(' + REF_BOOK_RE + ')(.*)$'));
    if (!mBook) return null;
    return { book: mBook[1], tail: mBook[2] || '' };
  }

  function getBookFromRef(ref) {
    var bt = parseBookAndTail(ref || '');
    return bt ? bt.book : '';
  }

  function splitRefTokens(refs) {
    return String(refs || '')
      .replace(/[（(]/g, ' ')
      .replace(/[）)]/g, ' ')
      .split(/[\s,，;；、]+/)
      .map(function (s) { return s.trim(); })
      .filter(Boolean);
  }

  function normalizeRef(ref, fallbackBook) {
    ref = (ref || '').trim();
    if (!ref) return '';
    ref = ref
      .replace(/^参+/g, '')
      .replace(/^[见見]/g, '')
      .replace(/\s+/g, '')
      .replace(/：/g, ':')
      .replace(/[－—～~]/g, '-')
      .replace(/[。；，、]$/g, '');

    /* 「书+章+标题」格式：诗二二标题 / 诗22标题 → 诗22:0T */
    if (/标题$/.test(ref)) {
      var titleRef = ref.slice(0, -2); /* 去掉"标题" */
      var btT = parseBookAndTail(titleRef);
      if (btT && btT.book) {
        var chT = normalizeNumToken(btT.tail);
        if (chT) return btT.book + chT + ':0T';
      }
    }

    var bt = parseBookAndTail(ref);
    var book = bt ? bt.book : (fallbackBook || '');
    var tail = bt ? bt.tail : ref;
    if (!book) return ref;

    /* 导出引用串的跨章/半节范围会重复终点书名；归一成下游可展开的同书范围。 */
    var crossBook = tail.match(new RegExp('^(\\d+:\\d+[上中下]?)-(' + REF_BOOK_RE + ')(\\d+:\\d+[上中下]?)$'));
    if (crossBook && crossBook[2] === book) {
      return book + crossBook[1] + '-' + crossBook[3];
    }

    var m1 = tail.match(new RegExp('^(' + REF_NUM_RE + '):(' + REF_NUM_RE + '(?:-' + REF_NUM_RE + ')?)([上中下]?)$'));
    if (m1) {
      var ch = normalizeNumToken(m1[1]);
      if (!ch) return ref;
      var vr = m1[2];
      var suffix = m1[3] || '';
      if (vr.indexOf('-') >= 0) {
        var ab = vr.split('-', 2);
        var a = normalizeNumToken(ab[0]);
        var b = normalizeNumToken(ab[1]);
        if (!a || !b) return ref;
        return book + ch + ':' + a + '-' + b + suffix;
      }
      var v = normalizeNumToken(vr);
      return v ? (book + ch + ':' + v + suffix) : ref;
    }

    var m2 = tail.match(/^([一二三四五六七八九十百零〇○]+)(\d+(?:-\d+)?)([上中下]?)$/);
    if (m2) {
      var ch2 = normalizeNumToken(m2[1]);
      if (!ch2) return ref;
      var vr2 = m2[2];
      var suffix2 = m2[3] || '';
      if (vr2.indexOf('-') >= 0) {
        var ab2 = vr2.split('-', 2);
        var a2 = normalizeNumToken(ab2[0]);
        var b2 = normalizeNumToken(ab2[1]);
        if (!a2 || !b2) return ref;
        return book + ch2 + ':' + a2 + '-' + b2 + suffix2;
      }
      var v2 = normalizeNumToken(vr2);
      return v2 ? (book + ch2 + ':' + v2 + suffix2) : ref;
    }

    var m3 = tail.match(new RegExp('^(' + REF_NUM_RE + ')([一二三四五六七八九十百零〇○]+)([上中下]?)$'));
    if (m3) {
      var ch3 = normalizeNumToken(m3[1]);
      var v3 = normalizeNumToken(m3[2]);
      var suffix3 = m3[3] || '';
      if (!ch3 || !v3) return ref;
      return book + ch3 + ':' + v3 + suffix3;
    }

    /* 单章书卷：犹20 → 犹1:20，门8 → 门1:8 */
    if (SINGLE_CHAPTER_BOOKS[book]) {
      var m4 = tail.match(/^(\d+(?:-\d+)?)([上中下]?)$/);
      if (m4) {
        var vr4 = m4[1], suffix4 = m4[2] || '';
        if (vr4.indexOf('-') >= 0) {
          var ab4 = vr4.split('-', 2);
          return book + '1:' + ab4[0] + '-' + ab4[1] + suffix4;
        }
        return book + '1:' + vr4 + suffix4;
      }
    }

    /* 整章范围：士六-八 → 士6-士8（章级范围，expandRefToken 展开为整章经节）
     * 单章引用：士六 → 士6:0（:0 前缀触发 expandRefToken 的整章展开） */
    var m5 = tail.match(new RegExp('^(' + REF_NUM_RE + ')(?:-(' + REF_NUM_RE + '))?$'));
    if (m5) {
      var c5a = normalizeNumToken(m5[1]);
      if (!c5a) return ref;
      if (m5[2] !== undefined) {
        var c5b = normalizeNumToken(m5[2]);
        if (!c5b) return ref;
        return book + c5a + '-' + book + c5b;
      }
      return book + c5a + ':0';
    }

    /* 跨书章范围：撒上十六-撒下二四 → 撒上16-撒下24 */
    var m6 = tail.match(new RegExp('^(' + REF_NUM_RE + ')-(' + REF_BOOK_RE + ')(' + REF_NUM_RE + ')$'));
    if (m6) {
      var c6a = normalizeNumToken(m6[1]);
      var b6 = m6[2];
      var c6b = normalizeNumToken(m6[3]);
      if (!c6a || !c6b) return ref;
      return book + c6a + '-' + b6 + c6b;
    }

    return ref;
  }

  function parseAndExpandRefs(refs, bibleDict, contextBook) {
    var tokens = splitRefTokens(refs);
    var lastBook = contextBook || '';
    var lastChapter = '';   // 上一个成功解析的章号（十进制字符串）
    var out = [];
    tokens.forEach(function (token) {
      // 节范围标签前缀剥离：「31-35:出三六35」→「出三六35」
      // 形如「数字(范围):经文引用」，冒号前是段落/节次标签，非经文章节引用
      var _lm = /^\d+(?:[~～\-]\d+)?:([^\d:].*)$/.exec(token);
      if (_lm) token = _lm[1].trim();
      // 纯节号续接（如 8~9、19~24）：仅含数字+范围符，无书卷前缀
      // 此时继承 lastBook + lastChapter，拼成完整引用再解析
      var bareVerse = token.replace(/[～~—\-]/g, '-').match(/^(\d+)(-\d+)?([上中下]?)$/);
      if (bareVerse && lastBook && lastChapter) {
        token = lastBook + lastChapter + ':' + token;
      }
      var nr = normalizeRef(token, lastBook);
      if (!nr) return;
      var bk = getBookFromRef(nr);
      if (bk) lastBook = bk;
      // 更新 lastChapter（从规范化后的 book+章:节 中提取章号）
      var chm = nr.match(/(\d+):/);
      if (chm) lastChapter = chm[1];
      out = out.concat(expandRefToken(nr, bibleDict));
    });
    return out;
  }

  function expandRefToken(ref, bibleDict) {
    var nr = normalizeRef(ref);
    if (!nr) return [];

    // 跨章范围：book c1:v1-c2:v2（如 启10:1-11:13、创1:2下-2:3）
    // 展开为区间内所有已收录经节（含上/中/下半节键）；
    // 端点节带上/中/下修饰时按半节边界收窄（如「一2下～二3」从 创1:2下 起、「三4～十一43上」到 创11:43上 止）；
    // 若端点节未分上下半（无对应半节键），保留整节不收窄
    var mrCross = nr.match(new RegExp('^(' + REF_BOOK_RE + ')(\\d+):(\\d+)([上中下]?)-(\\d+):(\\d+)([上中下]?)$'));
    if (mrCross) {
      var bC = mrCross[1];
      var c1C = parseInt(mrCross[2], 10), v1C = parseInt(mrCross[3], 10);
      var c2C = parseInt(mrCross[5], 10), v2C = parseInt(mrCross[6], 10);
      var m1C = mrCross[4] || '', m2C = mrCross[7] || '';
      if (!isNaN(c1C) && !isNaN(v1C) && !isNaN(c2C) && !isNaN(v2C)
          && (c2C > c1C || (c2C === c1C && v2C >= v1C))) {
        var _rank = { '': 0, '上': 1, '中': 2, '下': 3 };
        var _keyReC = new RegExp('^' + bC + '(\\d+):(\\d+)([上中下]?)$');
        var arrC = Object.keys(bibleDict || {})
          .filter(function (k) {
            if (k.slice(-2) === ':0') return false;
            var m = k.match(_keyReC);
            if (!m) return false;
            var kc = parseInt(m[1], 10), kv = parseInt(m[2], 10);
            if (kc < c1C || kc > c2C) return false;
            if (kc === c1C && kv < v1C) return false;
            if (kc === c2C && kv > v2C) return false;
            return true;
          });
        // 起点半节修饰：过滤边界前的半节（如「一2下」排除 创1:2上）
        // 仅当边界节存在满足条件的键时才过滤，避免未分半的整节被整段丢弃
        if (m1C) {
          var _startKept = arrC.filter(function (k) {
            var m = k.match(_keyReC);
            return parseInt(m[1], 10) === c1C && parseInt(m[2], 10) === v1C
              && (_rank[m[3] || ''] || 0) >= (_rank[m1C] || 0);
          });
          if (_startKept.length) {
            arrC = arrC.filter(function (k) {
              var m = k.match(_keyReC);
              return !(parseInt(m[1], 10) === c1C && parseInt(m[2], 10) === v1C
                && (_rank[m[3] || ''] || 0) < (_rank[m1C] || 0));
            });
          }
        }
        // 终点半节修饰：过滤边界后的半节（如「十一43上」排除 创11:43下）
        if (m2C) {
          var _endKept = arrC.filter(function (k) {
            var m = k.match(_keyReC);
            return parseInt(m[1], 10) === c2C && parseInt(m[2], 10) === v2C
              && (_rank[m[3] || ''] || 0) <= (_rank[m2C] || 0);
          });
          if (_endKept.length) {
            arrC = arrC.filter(function (k) {
              var m = k.match(_keyReC);
              return !(parseInt(m[1], 10) === c2C && parseInt(m[2], 10) === v2C
                && (_rank[m[3] || ''] || 0) > (_rank[m2C] || 0));
            });
          }
        }
        arrC.sort(function (a, b) {
          var ma = a.match(_keyReC);
          var mb = b.match(_keyReC);
          var ca = parseInt(ma[1], 10), va = parseInt(ma[2], 10), sa = ma[3] || '';
          var cb = parseInt(mb[1], 10), vb = parseInt(mb[2], 10), sb = mb[3] || '';
          if (ca !== cb) return ca - cb;
          if (va !== vb) return va - vb;
          return (_rank[sa] || 0) - (_rank[sb] || 0);
        });
        if (arrC.length) return arrC;
      }
      return [bC + c1C + ':' + v1C, bC + c2C + ':' + v2C];
    }

    /* 标题专属引用（:0T）：只显示标题文字，不展开整章 */
    if (nr.slice(-3) === ':0T') {
      return [nr];
    }
    if (nr.slice(-2) === ':0') {
      var prefix = nr.slice(0, -1); /* e.g. "诗133:" */
      var chKeys = Object.keys(bibleDict || {})
        .filter(function (k) { return k.indexOf(prefix) === 0 && k.slice(-2) !== ':0'; })
        .sort(function (a, b) {
          var av = parseInt((a.split(':')[1] || '').replace(/[上中下]/g, ''), 10);
          var bv = parseInt((b.split(':')[1] || '').replace(/[上中下]/g, ''), 10);
          return av - bv;
        });
      // 若该章有标题（":0" 条目有内容），置于列表首位
      if ((bibleDict || {})[nr]) chKeys.unshift(nr);
      return chKeys.length ? chKeys : [nr];
    }

/* 章级范围：同书 士6-士8 / 跨书 撒上16-撒下24（整章范围串珠）
     * 展开为范围内所有已收录经节（整章语义） */
    var mrChap = nr.match(new RegExp('^(' + REF_BOOK_RE + ')(\\d+)-(' + REF_BOOK_RE + ')(\\d+)$'));
    if (mrChap) {
      var b1C = mrChap[1], c1C = parseInt(mrChap[2], 10);
      var b2C = mrChap[3], c2C = parseInt(mrChap[4], 10);
      if (!isNaN(c1C) && !isNaN(c2C)) {
        var _rankC = { '': 0, '上': 1, '中': 2, '下': 3 };
        var _chapKeyRe = new RegExp('^(' + REF_BOOK_RE + ')(\\d+):(\\d+)([上中下]?)$');
        var allKeysC = Object.keys(bibleDict || {});

        /* 同书章范围：士6-士8 → 士6 全章 .. 士8 全章 */
        if (b1C === b2C) {
          var arrChap = allKeysC
            .filter(function (k) {
              if (k.slice(-2) === ':0') return false;
              var m = k.match(_chapKeyRe);
              if (!m) return false;
              var kc = parseInt(m[2], 10);
              return m[1] === b1C && kc >= c1C && kc <= c2C;
            })
            .sort(function (a, b) {
              var ma = a.match(_chapKeyRe), mb = b.match(_chapKeyRe);
              var ca = parseInt(ma[2], 10), va = parseInt(ma[3], 10), sa = ma[4] || '';
              var cb = parseInt(mb[2], 10), vb = parseInt(mb[3], 10), sb = mb[4] || '';
              if (ca !== cb) return ca - cb;
              if (va !== vb) return va - vb;
              return (_rankC[sa] || 0) - (_rankC[sb] || 0);
            });
          return arrChap.length ? arrChap : [b1C + c1C + ':0', b1C + c2C + ':0'];
        }

        /* 跨书章范围：撒上16-撒下24 → 按对象键插入序（书卷顺序）取 b1C..b2C 区间 */
        var startIdx = -1, endIdx = -1;
        allKeysC.forEach(function (k, _i) {
          if (k.slice(-2) === ':0') return;
          var m = k.match(_chapKeyRe);
          if (!m) return;
          if (m[1] === b1C && startIdx === -1) startIdx = _i;
          if (m[1] === b2C) endIdx = _i; /* 持续更新到终点书最后一个键 */
        });
        if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
          var arrCrossC = allKeysC.slice(startIdx, endIdx + 1)
            .filter(function (k) {
              var m = k.match(_chapKeyRe);
              if (!m || k.slice(-2) === ':0') return false;
              var kc = parseInt(m[2], 10);
              if (m[1] === b1C) return kc >= c1C;
              if (m[1] === b2C) return kc <= c2C;
              return true;
            });
          if (arrCrossC.length) return arrCrossC;
        }
        return [b1C + c1C + ':0', b2C + c2C + ':0'];
      }
    }

    var mr = nr.match(new RegExp('^(' + REF_BOOK_RE + ')(\\d+):(\\d+)-(\\d+)([上中下]?)$'));
    if (mr) {
      var book = mr[1], ch = parseInt(mr[2], 10), v1 = parseInt(mr[3], 10), v2 = parseInt(mr[4], 10);
      var sfx = mr[5] || '';
      if (!isNaN(ch) && !isNaN(v1) && !isNaN(v2) && v2 >= v1) {
        var arr = [];
        for (var i = v1; i < v2; i++) arr.push(book + ch + ':' + i);
        if (!sfx) {
          arr.push(book + ch + ':' + v2);
        } else {
          /* 末节带半节修饰（如「腓1:19-21上」）：末节只取到该半节为止；
             该节若未分半（只有整节键），退回整节，避免「未收录」 */
          var _rk = { '': 0, '上': 1, '中': 2, '下': 3 };
          var _eRe = new RegExp('^' + book + ch + ':' + v2 + '([上中下]?)$');
          var endKeys = Object.keys(bibleDict || {}).filter(function (k) {
            var m = k.match(_eRe);
            return m && (_rk[m[1] || ''] || 0) <= (_rk[sfx] || 0);
          }).sort(function (a, b) {
            var ma = a.match(_eRe), mb = b.match(_eRe);
            return (_rk[ma[1] || ''] || 0) - (_rk[mb[1] || ''] || 0);
          });
          arr = arr.concat(endKeys.length ? endKeys : [book + ch + ':' + v2]);
        }
        return arr;
      }
    }

    return [nr];
  }

  /* ── 结构化区间检索（对齐权威 App 的「书/章/节」三元组模型）──────────
     refs[].x / bead.xr 为 [b1,c1,v1,u1,b2,c2,v2,u2] 整型区间：
       v=0 表示章边界（起点=章首，终点=章末）
       u=0 不限、1 上、2 下（沿用 content.flag）
     位置键 = book*1e6 + chapter*1e3 + verse，整章/跨章/跨卷由同一段比较覆盖。 */

  /* ── 数据集（cx 项目仅简体主版本，数据直接取自 window.CX_* 全局） ── */
  function _ds() {
    return {
      text: window.CX_SCRIPTURES_DATA || null,
      notes: window.CX_BIBLE_NOTES || null,
      xrefs: window.CX_BIBLE_XREFS || null,
      noteRefs: window.CX_BIBLE_NOTE_REFS || null,
      xrefRefs: window.CX_BIBLE_XREF_REFS || null,
      xrefRanges: window.CX_BIBLE_XREF_RANGES || null,
      xrefPointers: window.CX_BIBLE_XREF_POINTERS || null,
      bookIndex: window.CX_BOOK_INDEX || null
    };
  }

  var _verseIndexes = {};

  function _unitRank(u) {
    if (u === 1) return 1;   /* 上 */
    if (u === 3) return 2;   /* 中 */
    if (u === 2) return 3;   /* 下 */
    return 0;                /* 整节 */
  }

  function _posKey(b, c, v) {
    return b * 1000000 + c * 1000 + (v || 0);
  }

  function buildVerseIndex() {
    if (_verseIndexes['zh-rcv']) return _verseIndexes['zh-rcv'];
    var dict = _ds().text || {};
    var map = _ds().bookIndex || {};
    var list = [];
    Object.keys(dict).forEach(function (k) {
      var m = /^([^\d:]+)(\d+):(\d+)([上中下]?)$/.exec(k);
      if (!m) return;
      var bi = map[m[1]];
      if (!bi) return;
      var u = m[4] === '上' ? 1 : (m[4] === '下' ? 2 : (m[4] === '中' ? 3 : 0));
      list.push({ k: k, p: _posKey(bi, parseInt(m[2], 10), parseInt(m[3], 10)), u: u, v: parseInt(m[3], 10) });
    });
    list.sort(function (a, b) { return a.p - b.p || a.u - b.u; });
    _verseIndexes['zh-rcv'] = list;
    return list;
  }

  /* 变长区间解码：字符串 "b,c;b,c,v;b,c,v1,b2,c2,v2" → 区间对象
       [b,c] 仅章标题（诗篇篇题）
       [b,c,v] 单节 · [b,c,v,u] 单节+半节
       [b,c,v1,b2,c2,v2] 区间 · [b1,c1,v1,u1,b2,c2,v2,u2] 带半节的区间 */
  function _decodeRange(r) {
    var n = Array.isArray(r) ? r : String(r || '').split(',').map(Number);
    if (!n.length || isNaN(n[0])) return null;
    if (n.length === 2) {
      return { b1: n[0], c1: n[1], v1: 0, u1: 0, b2: n[0], c2: n[1], v2: 0, u2: 0, titleOnly: true };
    }
    if (n.length === 3) {
      return { b1: n[0], c1: n[1], v1: n[2], u1: 0, b2: n[0], c2: n[1], v2: n[2], u2: 0 };
    }
    if (n.length === 4) {
      return { b1: n[0], c1: n[1], v1: n[2], u1: n[3], b2: n[0], c2: n[1], v2: n[2], u2: n[3] };
    }
    if (n.length === 6) {
      return { b1: n[0], c1: n[1], v1: n[2], u1: 0, b2: n[3], c2: n[4], v2: n[5], u2: 0 };
    }
    if (n.length === 8) {
      return { b1: n[0], c1: n[1], v1: n[2], u1: n[3], b2: n[4], c2: n[5], v2: n[6], u2: n[7] };
    }
    return null;
  }

  /* 解析 data-x / x / xr：支持紧凑字符串（区间用 ; 分隔）与数组 */
  function parseRanges(raw) {
    if (!raw) return null;
    var parts;
    if (Array.isArray(raw)) parts = raw;
    else parts = String(raw).split(';');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === '' || parts[i] === null) continue;
      out.push(parts[i]);
    }
    return out.length ? out : null;
  }

  /* 解析注解指针：字符串 "b,c,v,num,para;..."（或数组） */
  function parseNotes(raw) {
    if (!raw) return null;
    var parts = Array.isArray(raw) ? raw : String(raw).split(';');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      out.push(parts[i]);
    }
    return out.length ? out : null;
  }

  /* 书号 → 缩写（由 bookIndex 反推） */
  var _acrByBook = {};
  function bookAcr(b) {
    var cache = _acrByBook;
    if (!cache._built) {
      var map = _ds().bookIndex || {};
      Object.keys(map).forEach(function (acr) { cache[map[acr]] = acr; });
      cache._built = true;
    }
    return cache[b] || '';
  }

  /* 渲染注解指针（把被引注解的正文接在经文列表之后） */
  function renderNotePointers(notes) {
    notes = parseNotes(notes);
    if (!notes) return '';
    var html = '';
    notes.forEach(function (item) {
      var n = String(item).split(',').map(Number);
      if (n.length < 4) return;
      var key = bookAcr(n[0]) + n[1] + ':' + n[2];
      var num = n[3];
      var ds = _ds();
      var text = ((ds.notes || {})[key] || [])[num - 1];
      var label = key + ' 注' + num;
      if (!text) {
        html += '<div class="scripture-popup-verse scripture-popup-verse--missing" data-vkey="'
          + esc(key) + '"><span class="scripture-popup-ref">' + esc(label)
          + '</span><span class="scripture-popup-text">（未找到注解）</span></div>';
        return;
      }
      var spans = ((ds.noteRefs || {})[key] || {})[String(num)] || null;
      html += '<div class="scripture-popup-verse scripture-popup-verse--note" data-vkey="'
        + esc(key) + '"><span class="scripture-popup-ref">' + esc(label)
        + '</span><span class="scripture-popup-text">' + renderNoteText(text, key, spans)
        + '</span></div>';
    });
    return html;
  }

  /* 把整型区间展开成经文键数组（如 ['腓1:19','腓1:20','腓1:21上']） */
  function expandRanges(ranges) {
    ranges = parseRanges(ranges);
    if (!ranges || !ranges.length) return [];
    var idx = buildVerseIndex();
    if (!idx.length) return [];

    function lowerBound(p) {
      var lo = 0, hi = idx.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (idx[mid].p < p) lo = mid + 1; else hi = mid;
      }
      return lo;
    }
    function upperBound(p) {
      var lo = 0, hi = idx.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (idx[mid].p <= p) lo = mid + 1; else hi = mid;
      }
      return lo;
    }

    var out = [], seen = {};
    ranges.forEach(function (r) {
      var f = _decodeRange(r);
      if (!f) return;
      var v1 = f.v1, u1 = f.u1, v2 = f.v2, u2 = f.u2;
      var lo = _posKey(f.b1, f.c1, v1 || 0);
      var hi = _posKey(f.b2, f.c2, v2 || 999);
      if (hi < lo) return;
      var start = lowerBound(lo), end = upperBound(hi);
      var picked = [];
      for (var i = start; i < end; i++) {
        var it = idx[i];
        /* :0 是诗篇篇题行：「标题」引用只取它；普通区间与正版的
           BETWEEN 起点=第1节 一致——不带起始章的篇题，区间中途各篇的篇题照常列出 */
        if (f.titleOnly ? it.v !== 0 : (it.v === 0 && it.p === lo)) continue;
        picked.push(it);
      }

      /* 起点/终点半节修饰：仅当该节确实存在更靠后的半节行时才裁剪，
         否则（该节未分上/下）保留整节，避免"未收录" */
      if (v1 && u1) {
        var has1 = picked.some(function (it) {
          return it.p === lo && _unitRank(it.u) >= _unitRank(u1);
        });
        if (has1) {
          picked = picked.filter(function (it) {
            return !(it.p === lo && _unitRank(it.u) < _unitRank(u1));
          });
        }
      }
      if (v2 && u2) {
        var has2 = picked.some(function (it) {
          return it.p === hi && _unitRank(it.u) <= _unitRank(u2);
        });
        if (has2) {
          picked = picked.filter(function (it) {
            return !(it.p === hi && _unitRank(it.u) > _unitRank(u2));
          });
        }
      }

      picked.forEach(function (it) {
        if (!seen[it.k]) { seen[it.k] = 1; out.push(it.k); }
      });
    });
    return out.length ? out : null;   /* null → 调用方回退到引用串展开 */
  }

  /* ── 根路径 ── */
  function getRootPath() {
    return (window.CX && window.CX_ROOT) ? window.CX_ROOT : '../';
  }

  /* ── 懒加载 JSON ── */
  function loadJSON(url, onDone) {
    fetch(url)
      .then(function (r) { return r.json(); })
      .then(onDone)
      .catch(function () { onDone(null); }); /* 加载失败也继续 */
  }

  var _loadingText  = false, _cbText  = [];
  var _loadingNotes = false, _cbNotes = [];
  var _loadingXrefs = false, _cbXrefs = [];
  var _loadingRefs  = false, _cbRefs  = [];
  var _bibleLoaded = false;          /* bible-text.json 是否已加载 */
  var _refsLoaded = false;           /* bible-refs.json 是否已尝试加载（404 也算） */
  var _suppLoadedForPath = null;     /* 上次加载 scriptures-data.json 对应的 CX_TRAINING_PATH */

  function ensureBibleText(cb) {
    var tp = window.CX_TRAINING_PATH || null; /* e.g. '2025-07'，由 renderer.js 设置 */
    /* 全部就绪：bible 已加载 且 当前训练的补充数据已加载（或无训练） */
    if (_bibleLoaded && _suppLoadedForPath === tp) { cb(); return; }
    _cbText.push(cb);
    if (_loadingText) return;
    _loadingText = true;

    /* 本地导入路径（local-YYYY-NN）：从 localforage 读取补充经文，无需网络 */
    var isLocal = tp && /^local-/.test(tp);
    function loadSupp(onData) {
      if (!tp) { onData(null); return; }
      if (isLocal && window.CXLocalImport && window.CXLocalImport.loadScriptures) {
        window.CXLocalImport.loadScriptures(tp).then(onData).catch(function() { onData(null); });
      } else if (!isLocal) {
        loadJSON(getRootPath() + tp + '/js/scriptures-data.json', onData);
      } else {
        onData(null);
      }
    }

    if (_bibleLoaded) {
      /* bible 已加载，只需重新加载当前训练的补充经文 */
      function applySupp(data) {
        var base = window.CX_BIBLE_TEXT_DATA || {};
        window.CX_SCRIPTURES_DATA = data
          ? Object.assign({}, base, data)
          : Object.assign({}, base);
        _suppLoadedForPath = tp;
        _loadingText = false;
        _verseIndexes = {};   /* 训练数据变化后重建位置索引 */
        var cbs = _cbText.slice(); _cbText = [];
        cbs.forEach(function (f) { f(); });
      }
      loadSupp(applySupp);
      return;
    }

    /* bible 尚未加载：bible-text.json 同步加载，补充经文按类型加载 */
    var pending = tp ? 2 : 1, bibleData = null, suppData = null;
    function allDone() {
      if (--pending > 0) return;
      if (bibleData) {
        window.CX_BIBLE_TEXT_DATA = bibleData;  /* 保留全本圣经独立引用，供整章展开使用 */
        window.CX_SCRIPTURES_DATA = Object.assign({}, bibleData);
      }
      /* 训练专属条目最后合并，确保其优先于全本圣经同键条目 */
      if (suppData) {
        window.CX_SCRIPTURES_DATA = Object.assign(window.CX_SCRIPTURES_DATA || {}, suppData);
      }
      _bibleLoaded = true;
      _suppLoadedForPath = tp;
      _loadingText = false;
      window.CX_BIBLE_TEXT_READY = 1;  /* 向后兼容 */
      var cbs = _cbText.slice(); _cbText = [];
      cbs.forEach(function (f) { f(); });
    }
    loadJSON(getRootPath() + 'data/bible-text.json', function (data) {
      bibleData = data; allDone();
    });
    if (tp) {
      loadSupp(function(data) { suppData = data; allDone(); });
    }
  }

  function ensureBibleNotes(cb) {
    if (window.CX_BIBLE_NOTES_READY) { cb(); return; }
    _cbNotes.push(cb);
    if (_loadingNotes) return;
    _loadingNotes = true;
    loadJSON(getRootPath() + 'data/bible-notes.json', function (data) {
      if (data) {
        window.CX_BIBLE_NOTES = data;
        window.CX_BIBLE_NOTES_READY = 1;
      }
      var cbs = _cbNotes.slice(); _cbNotes = [];
      cbs.forEach(function (f) { f(); });
    });
  }

  function ensureBibleXrefs(cb) {
    if (window.CX_BIBLE_XREFS_READY) { cb(); return; }
    _cbXrefs.push(cb);
    if (_loadingXrefs) return;
    _loadingXrefs = true;
    loadJSON(getRootPath() + 'data/bible-xrefs.json', function (data) {
      if (data) {
        window.CX_BIBLE_XREFS = data;
        window.CX_BIBLE_XREFS_READY = 1;
      }
      var cbs = _cbXrefs.slice(); _cbXrefs = [];
      cbs.forEach(function (f) { f(); });
    });
  }

  /* bible-refs.json：注解/串珠的预解析引用（注解内可点区间、串珠权威引用、
     结构化区间、注解指针、书卷索引）。加载失败（旧数据无此文件）时
     _refsLoaded 仍置 true，各渲染路径自动回退旧逻辑。 */
  function ensureBibleRefs(cb) {
    if (_refsLoaded) { cb(); return; }
    _cbRefs.push(cb);
    if (_loadingRefs) return;
    _loadingRefs = true;
    loadJSON(getRootPath() + 'data/bible-refs.json', function (data) {
      if (data) {
        window.CX_BIBLE_NOTE_REFS = data.noteRefs || null;
        window.CX_BIBLE_XREF_REFS = data.xrefRefs || null;
        window.CX_BIBLE_XREF_RANGES = data.xrefRanges || null;
        window.CX_BIBLE_XREF_POINTERS = data.xrefPointers || null;
        window.CX_BOOK_INDEX = data.bookIndex || null;
        _verseIndexes = {};   /* 数据变化后重建位置索引 */
      }
      _refsLoaded = true;
      _loadingRefs = false;
      var cbs = _cbRefs.slice(); _cbRefs = [];
      cbs.forEach(function (f) { f(); });
    });
  }

  /* ── 英文恢复本经文（en_rcv.db 导出，键空间与中文一致）──
     纯英文模式（CXBilingual 'en'）下弹窗一律英文；中英对照模式（'enchs'）
     下按引用所在语言区分：英文纲目/英文段落里的引用（data-lang="en"）弹
     英文经文与英文标签，中文引用仍弹中文。中文模式下不加载、零开销。 */
  var _loadingTextEn = false, _cbTextEn = [];
  var _textEnLoaded = false;   /* 已尝试加载（404 也算完成，静默回退中文） */

  function _isPureEn() {
    return !!(window.CXBilingual && window.CXBilingual.isEnMode && window.CXBilingual.isEnMode());
  }
  function _isEnchs() {
    return !!(window.CXBilingual && window.CXBilingual.isEnchsMode && window.CXBilingual.isEnchsMode());
  }
  /* 当前模式是否用得到英文数据（空闲预加载用） */
  function _enWanted() {
    return _isPureEn() || _isEnchs();
  }

  /* 引用所属语言：'en' | 'cn'。优先元素自身 data-lang="en"，
     其次祖先 .pair-en（英中对照的英文主位）；向上只走到 <body>，
     避免误读 <html data-lang> 上的全局语言标记。 */
  function refLangOf(el) {
    var t = el;
    while (t && t !== document && t !== document.body) {
      if (t.dataset && t.dataset.lang === 'en') return 'en';
      if (t.classList && t.classList.contains('pair-en')) return 'en';
      t = t.parentNode;
    }
    return 'cn';
  }

  /* 本次渲染应使用的经文语言：纯英文模式恒 'en'；英中对照模式下
     仅英文引用为 'en'，中文引用保持 'cn'；中文模式恒 'cn' */
  function textLangOf(lang) {
    lang = lang === 'en' ? 'en' : 'cn';
    if (_isPureEn()) return 'en';
    if (lang === 'en' && _isEnchs()) return 'en';
    return 'cn';
  }

  function ensureBibleTextEn(cb) {
    if (_textEnLoaded) { cb(); return; }
    _cbTextEn.push(cb);
    if (_loadingTextEn) return;
    _loadingTextEn = true;
    loadJSON(getRootPath() + 'data/bible-text-en.json', function (data) {
      if (data) window.CX_BIBLE_TEXT_EN = data;
      loadJSON(getRootPath() + 'data/bible-books-en.json', function (books) {
        if (books) window.CX_BIBLE_BOOKS_EN = books;
        _textEnLoaded = true;
        _loadingTextEn = false;
        var cbs = _cbTextEn.slice(); _cbTextEn = [];
        cbs.forEach(function (f) { f(); });
      });
    });
  }

  /* 引用标签英文化：「创1:1」→「Gen 1:1」；「诗22:0T/诗22:0」→「Ps 22 title」；
     半节后缀丢弃（英文无半节划分，数字为准）。lang='cn' 时原样返回 */
  function _refLabel(ref, lang) {
    if (lang !== 'en' || !window.CX_BIBLE_BOOKS_EN) return ref;
    var m = ref.match(new RegExp('^(' + REF_BOOK_RE + ')'));
    if (m && window.CX_BIBLE_BOOKS_EN[m[1]]) {
      var en = window.CX_BIBLE_BOOKS_EN[m[1]];
      var tail = ref.slice(m[1].length);
      if (tail.slice(-3) === ':0T') return en + ' ' + tail.slice(0, -3) + ' title';
      if (tail.slice(-2) === ':0') return en + ' ' + tail.slice(0, -2) + ' title';
      return en + ' ' + tail.replace(/[上中下]/g, '');
    }
    return ref;
  }

  /* ═══════════════════════════ DOM 结构（复用 cx-dialog-mask / cx-dialog 体系）═══════════════════════════ */
  function createModal() {
    var overlay = document.createElement('div');
    overlay.id = 'scripture-popup-overlay';
    overlay.className = 'cx-dialog-mask scripture-popup-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.setAttribute('inert', '');

    var box = document.createElement('div');
    box.className = 'cx-dialog scripture-popup';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'scripture-popup-title');

    var header = document.createElement('div');
    header.className = 'scripture-popup-header';

    var backBtn = document.createElement('button');
    backBtn.className = 'scripture-popup-back';
    backBtn.setAttribute('aria-label', '返回');
    backBtn.innerHTML = '&#9664;';
    backBtn.style.display = 'none';
    backBtn.addEventListener('click', navBack);

    var title = document.createElement('span');
    title.className = 'scripture-popup-title';
    title.id = 'scripture-popup-title';

    var closeBtn = document.createElement('button');
    closeBtn.className = 'scripture-popup-close';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.innerHTML = '&#10005;';
    closeBtn.addEventListener('click', closeModal);

    header.appendChild(backBtn);
    header.appendChild(title);
    header.appendChild(closeBtn);

    var body = document.createElement('div');
    body.className = 'scripture-popup-body';
    body.id = 'scripture-popup-body';

    box.appendChild(header);
    box.appendChild(body);
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    var _popupLastTap = 0;

    /* 点遮罩空白：内部有导航层则 history.back()（让 backStack 回退一帧），否则直接关闭弹框 */
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) {
        e.preventDefault(); e.stopPropagation();
        var now = Date.now();
        if (now - _popupLastTap < 350) return;
        _popupLastTap = now;
        if (navStack.length > 1) {
          try { history.back(); } catch(err) {}
        } else {
          closeModal();
        }
      }
    });

    /* 防滚动穿透 + 触摸点遮罩关闭（同上逻辑：有内部层 → history.back，否则 → closeModal） */
    window.CX.lockOverlayScroll(overlay, function() {
      var now = Date.now();
      if (now - _popupLastTap < 350) return;
      _popupLastTap = now;
      if (navStack.length > 1) {
        try { history.back(); } catch(err) {}
      } else {
        closeModal();
      }
    });

    return { overlay: overlay, title: title, body: body, backBtn: backBtn, closeBtn: closeBtn };
  }

  var modal = null;
  function getModal() {
    if (!modal) modal = createModal();
    return modal;
  }

  var keyboardOrigin = null;
  function hidePopup() {
    modal.overlay.classList.remove('scripture-popup-overlay--open');
    modal.overlay.setAttribute('inert', '');
    if (keyboardOrigin && keyboardOrigin.isConnected) keyboardOrigin.focus({preventScroll:true});
    keyboardOrigin = null;
    modal.overlay.setAttribute('aria-hidden', 'true');
  }

  /* ═══════════════════════════ 导航栈 ═══════════════════════════ */
  var navStack = [];
  // 每层 navPush 对应 1 条 backStack 记录，用数组保存所有函数引用
  // 避免单变量被覆盖导致前 N-1 个引用丢失
  var _navBackStackFns = [];

  /* ── makeScriptureStep: 弹 1 层，每层 navPush 各自对应 1 条 backStack 记录 ── */
  function makeScriptureStep() {
    return function step() {
      if (navStack.length > 1) {
        /* 还有上层 → 回退一帧（本条 backStack 记录已消耗，不再 re-push）*/
        navStack.pop();
        renderFrame(navStack[navStack.length - 1]);
      } else {
        /* 最顶层 → 关闭弹框 */
        navStack = [];
        if (modal) hidePopup();
      }
    };
  }

  /* navPush: 每层都向 backStack 注册 1 条关闭回调 */
  function navPush(frame) {
    /* 保存当前帧的滚动位置，供返回时恢复 */
    if (navStack.length > 0 && modal) {
      navStack[navStack.length - 1]._scrollTop = modal.body.scrollTop;
    }
    navStack.push(frame);
    renderFrame(frame);
    var fn = makeScriptureStep();
    _navBackStackFns.push(fn);
    window.CX.backStack.push(fn);
  }

  /* navBack（← 按钮）: 弹 1 层 + 静默移除对应的 backStack 记录 */
  function navBack() {
    if (navStack.length <= 1) { closeModal(); return; }
    navStack.pop();
    renderFrame(navStack[navStack.length - 1]);
    // 静默移除最近一个 backStack 条目，避免 history.back() 与路由竞态
    var fn = _navBackStackFns.length > 0 ? _navBackStackFns.pop() : null;
    if (fn && window.CX.backStack.remove) {
      window.CX.backStack.remove(fn);
    } else {
      window.CX.backStack.pop();
    }
  }

  /* ═══════════════════════════ 渲染经文帧 ═══════════════════════════ */
  /*
   * frame = { type:'verses', refs:'创1:1,创1:2', label:'...', ranges?, notes?, lang? }
   *       | { type:'footnote', verseKey:'创1:1', num:'1' }
   *       | { type:'xrefs', verseKey:'创1:1', letter:'a' }
   * lang = 'en' 表示引用来自英文文本（英中对照模式），经文与标签用英文
   */
  function renderFrame(frame) {
    var m = getModal();
    m.backBtn.style.display = navStack.length > 1 ? '' : 'none';
    if (keyboardOrigin) (navStack.length > 1 ? m.backBtn : m.closeBtn).focus({preventScroll:true});

    if (frame.type === 'verses') {
      m.title.textContent = frame.label || (frame.refs || '').replace(/,/g, '、');
      var renderVersesFn = function () {
        /* 数据已缓存（预加载），直接渲染，避免 loading→内容 双重 innerHTML 导致闪屏 */
        m.body.innerHTML = renderVerseList(frame.refs, frame.verseKey || '', frame.ranges, frame.notes, frame.lang);
        enableReferences(m.body);
        m.body.scrollTop = frame._scrollTop || 0;
      };
      /* 带 ranges/notes 的帧需要 refs 数据；refs 未就绪时等加载完成（失败自动回退引用串）；
         英文帧（纯英文模式 / 英中对照的英文引用）还需英文经文就绪 */
      var needRefs = !!(frame.ranges && frame.ranges.length) || !!(frame.notes && frame.notes.length);
      var needEn = textLangOf(frame.lang) === 'en' && !_textEnLoaded;
      if (window.CX_BIBLE_TEXT_READY && (!needRefs || _refsLoaded) && !needEn) {
        renderVersesFn();
      } else {
        m.body.innerHTML = '<div class="scripture-popup-loading">加载中…</div>';
        ensureBibleText(function () {
          ensureBibleRefs(function () {
            if (needEn) ensureBibleTextEn(renderVersesFn);
            else renderVersesFn();
          });
        });
      }
    } else if (frame.type === 'footnote') {
      m.title.textContent = frame.verseKey + ' 注' + frame.num;
      var renderFn = function () {
        var noteArr = (_ds().notes || {})[baseKey(frame.verseKey)] || [];
        var text = noteArr[parseInt(frame.num, 10) - 1] || '（未找到注解）';
        m.body.innerHTML = renderFootnoteBody(text, frame.verseKey, frame.num);
        enableReferences(m.body);
        bindCopyButton(m.body, text);
        m.body.scrollTop = frame._scrollTop || 0;
      };
      if (window.CX_BIBLE_NOTES_READY && _refsLoaded) {
        renderFn();
      } else {
        m.body.innerHTML = '<div class="scripture-popup-loading">加载中…</div>';
        ensureBibleNotes(function () { ensureBibleRefs(renderFn); });
      }
    } else if (frame.type === 'xrefs') {
      m.title.textContent = frame.verseKey + ' 串' + frame.letter;
      var renderXrefsFn = function () {
        var ds = _ds();
        var xrefMap = (ds.xrefs || {})[baseKey(frame.verseKey)] || {};
        var _xr = (ds.xrefRefs || {})[baseKey(frame.verseKey)] || {};
        var _xrr = (ds.xrefRanges || {})[baseKey(frame.verseKey)] || {};
        var _xrn = (ds.xrefPointers || {})[baseKey(frame.verseKey)] || {};
        var refs = _xr[frame.letter] || xrefMap[frame.letter] || '';
        var refRanges = _xrr[frame.letter] || null;
        var refNotes = _xrn[frame.letter] || null;
        if (refs || refRanges || refNotes) {
          m.body.innerHTML = renderVerseList(refs, frame.verseKey || '', refRanges, refNotes, frame.lang);
          enableReferences(m.body);
          m.body.scrollTop = frame._scrollTop || 0;
        } else {
          m.body.innerHTML = '<div class="scripture-popup-empty">（未找到串珠）</div>';
          m.body.scrollTop = 0;
        }
      };
      var needEnX = textLangOf(frame.lang) === 'en' && !_textEnLoaded;
      if (window.CX_BIBLE_XREFS_READY && window.CX_BIBLE_TEXT_READY && _refsLoaded && !needEnX) {
        renderXrefsFn();
      } else {
        m.body.innerHTML = '<div class="scripture-popup-loading">加载中…</div>';
        ensureBibleXrefs(function () {
          ensureBibleText(function () {
            ensureBibleRefs(function () {
              if (needEnX) ensureBibleTextEn(renderXrefsFn);
              else renderXrefsFn();
            });
          });
        });
      }
    }
  }

  /* 渲染注解内容 + 复制按钮 */
  function renderFootnoteBody(text, verseKey, num) {
    var noteRefs = null;
    if (num !== undefined && num !== null) {
      var m = (_ds().noteRefs || {})[baseKey(verseKey)];
      if (m) noteRefs = m[String(num)] || m[parseInt(num, 10)] || null;
    }
    return '<div class="scripture-popup-fn-body">' + renderNoteText(text, verseKey, noteRefs) + '</div>'
      + '<button class="scripture-popup-copy-btn" data-copy-text="' + esc(text) + '">复制注解</button>';
  }

  /* 绑定复制按钮事件 */
  function bindCopyButton(container, text) {
    var btn = container.querySelector('.scripture-popup-copy-btn');
    if (!btn) return;
    btn.addEventListener('click', function() {
      var raw = btn.getAttribute('data-copy-text') || text;
      if (navigator.clipboard) {
        navigator.clipboard.writeText(raw).then(function() {
          btn.textContent = '已复制';
          setTimeout(function() { btn.textContent = '复制注解'; }, 1500);
        });
      } else {
        var ta = document.createElement('textarea');
        ta.value = raw;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        btn.textContent = '已复制';
        setTimeout(function() { btn.textContent = '复制注解'; }, 1500);
      }
    });
  }

  /* 剥除上/下后缀，得到完整节键（用于查找注解/串珠） */
  function baseKey(ref) {
    return ref.replace(/[上中下]$/, '');
  }

  /* 渲染经文列表（支持 {N} → fn-ref, [a] → xref-ref）；
     显示文本取自训练混合数据（训练覆盖优先），整章/区间展开只从
     全本 bible-text.json（CX_BIBLE_TEXT_DATA）取节列表；
     lang='en' 时经文文本优先取英文数据集（逐键回退中文），标签转英文显示 */
  function renderVerseList(refs, contextRef, ranges, notes, lang) {
    var dict = _ds().text || {};
    lang = textLangOf(lang);
    var enDict = lang === 'en' ? window.CX_BIBLE_TEXT_EN : null;   /* 英文优先，回退中文 */
    /* 整章展开只从全本圣经 bible-text.json 里取节列表 */
    var bibleDict = window.CX_BIBLE_TEXT_DATA || dict;
    var contextBook = getBookFromRef(contextRef || '');
    /* 优先用结构化区间检索；区间不可用/为空时回退到引用串展开 */
    var refArr = (ranges && ranges.length) ? expandRanges(ranges) : null;
    if (!refArr || !refArr.length) {
      refArr = (refs && refs.trim()) ? parseAndExpandRefs(refs, bibleDict, contextBook) : [];
    }
    var noteHtml = renderNotePointers(notes);
    if (!refArr.length) {
      return noteHtml || '<div class="scripture-popup-empty">暂无经文</div>';
    }
    return refArr.map(function (ref) {
      ref = ref.trim();
      if (!ref) return '';
      var nr = normalizeRef(ref) || ref;
      var bk = baseKey(nr);               /* 去掉上/下，用于查注解/串珠 */
      /* 优先用半节文本，若无则退到完整节文本 */
      /* :0T = 标题专属引用，从 :0 键取内容，与普通经节同样渲染（支持注解/串珠） */
      if (nr.slice(-3) === ':0T') {
        var titleKey = nr.slice(0, -1); /* 诗22:0T → 诗22:0 */
        var titleLabel = titleKey.replace(/:0$/, ':标题'); /* 诗22:0 → 诗22:标题 */
        var titleRaw = (enDict ? (enDict[titleKey] || '') : '') || dict[titleKey] || '';
        if (titleRaw) {
          return '<div class="scripture-popup-verse" data-vkey="' + esc(titleKey) + '">'
            + '<span class="scripture-popup-ref">' + esc(_refLabel(nr, lang)) + '</span>'
            + '<span class="scripture-popup-text">' + renderVerseText(titleRaw, titleKey) + '</span>'
            + '</div>';
        }
        return '<div class="scripture-popup-verse scripture-popup-verse--missing">'
          + '<span class="scripture-popup-ref">' + esc(_refLabel(nr, lang)) + '</span>'
          + '<span class="scripture-popup-text">（未收录标题）</span></div>';
      }
      var raw = '';
      if (enDict) raw = enDict[nr] || (bk !== nr ? enDict[bk] : '');
      if (!raw) raw = dict[nr] || (bk !== nr ? dict[bk] : '');
      /* :0 整章引用首位标题行，同样用普通经节样式渲染 */
      if (raw && nr.slice(-2) === ':0') {
        var titleLabel0 = bk.replace(/:0$/, ':标题'); /* 诗22:0 → 诗22:标题 */
        return '<div class="scripture-popup-verse" data-vkey="' + esc(bk) + '">'
          + '<span class="scripture-popup-ref">' + esc(_refLabel(nr, lang)) + '</span>'
          + '<span class="scripture-popup-text">' + renderVerseText(raw, bk) + '</span>'
          + '</div>';
      }
      if (raw) {
        return '<div class="scripture-popup-verse" data-vkey="' + esc(bk) + '">'
          + '<span class="scripture-popup-ref">' + esc(_refLabel(ref, lang)) + '</span>'
          + '<span class="scripture-popup-text">' + renderVerseText(raw, bk) + '</span>'
          + '</div>';
      }
      /* 无精确匹配时，尝试上/中/下半节合并显示 */
      if (!/[上中下]$/.test(nr)) {
        var upRaw = dict[nr + '上'], midRaw = dict[nr + '中'], downRaw = dict[nr + '下'];
        if (upRaw || midRaw || downRaw) {
          var combined = '';
          if (upRaw) combined += '<div class="scripture-popup-verse" data-vkey="' + esc(bk) + '">'
            + '<span class="scripture-popup-ref">' + esc(ref + '上') + '</span>'
            + '<span class="scripture-popup-text">' + renderVerseText(upRaw, bk) + '</span></div>';
          if (midRaw) combined += '<div class="scripture-popup-verse" data-vkey="' + esc(bk) + '">'
            + '<span class="scripture-popup-ref">' + esc(ref + '中') + '</span>'
            + '<span class="scripture-popup-text">' + renderVerseText(midRaw, bk) + '</span></div>';
          if (downRaw) combined += '<div class="scripture-popup-verse" data-vkey="' + esc(bk) + '">'
            + '<span class="scripture-popup-ref">' + esc(ref + '下') + '</span>'
            + '<span class="scripture-popup-text">' + renderVerseText(downRaw, bk) + '</span></div>';
          return combined;
        }
      }
      return '<div class="scripture-popup-verse scripture-popup-verse--missing">'
        + '<span class="scripture-popup-ref">' + esc(_refLabel(ref, lang)) + '</span>'
        + '<span class="scripture-popup-text">（未收录）</span>'
        + '</div>';
    }).join('') + noteHtml;
  }

  /* 把 {N} 转为注脚上标，[a] 转为串珠上标 */
  function renderVerseText(raw, verseKey) {
    var text = esc(raw);
    /* {N} → fn-ref */
    text = text.replace(/\{(\d+)\}/g, function (_, n) {
      return '<sup class="fn-ref" data-vkey="' + esc(verseKey) + '" data-fn="' + n + '">' + n + '</sup>';
    });
    /* [a] → xref-ref */
    text = text.replace(/\[([a-z]+)\]/g, function (_, lr) {
      return '<sup class="xref-ref" data-vkey="' + esc(verseKey) + '" data-xr="' + lr + '">' + lr + '</sup>';
    });
    return text;
  }

  /* 用导出期预解析的区间（footnote_link）渲染注解：
     区间由权威数据给出，不再依赖运行时正则推断，边界精确、无散文误报。
     返回 null 表示数据不可用，调用方回退到 wrapRefs。 */
  function renderNoteWithSpans(text, spans) {
    if (!text || !spans || !spans.length) return null;
    var len = text.length;
    var list = [];
    spans.forEach(function (r) {
      if (!r || (!r.r && !r.x && !r.n)) return;   /* 纯注解指针的 span 没有 r */
      var s = parseInt(r.s, 10), e = parseInt(r.e, 10);
      if (isNaN(s) || isNaN(e)) return;
      if (s < 0 || e > len || e <= s) return;
      list.push({ s: s, e: e, r: String(r.r || ''), x: r.x || null, n: r.n || null });
    });
    if (!list.length) return null;
    list.sort(function (a, b) { return a.s - b.s; });
    /* 去掉重叠（保留靠前者），避免嵌套 span */
    var clean = [], lastEnd = -1;
    list.forEach(function (r) {
      if (r.s >= lastEnd) { clean.push(r); lastEnd = r.e; }
    });

    function renderRange(a, b) {
      var html = '', cur = a;
      clean.forEach(function (r) {
        if (r.e <= a || r.s >= b) return;
        var s = Math.max(r.s, a), e = Math.min(r.e, b);
        if (s > cur) html += esc(text.slice(cur, s)).replace(/\n/g, '<br>');
        html += '<span class="scripture-ref" data-refs="' + esc(r.r) + '"'
          + (r.x ? ' data-x="' + esc(String(r.x)) + '"' : '')
          + (r.n ? ' data-n="' + esc(String(r.n)) + '"' : '') + '>'
          + esc(text.slice(s, e)).replace(/\n/g, '<br>') + '</span>';
        cur = e;
      });
      if (cur < b) html += esc(text.slice(cur, b)).replace(/\n/g, '<br>');
      return html;
    }

    /* 按 ˍ 切段，保证与既有注解段落样式一致 */
    var paras = [], start = 0;
    while (true) {
      var k = text.indexOf('ˍ', start);
      if (k < 0) { paras.push([start, len]); break; }
      paras.push([start, k]);
      start = k + 1;
    }
    if (paras.length === 1) return renderRange(paras[0][0], paras[0][1]);
    return paras.map(function (p) {
      return '<p class="fn-para">' + renderRange(p[0], p[1]) + '</p>';
    }).join('');
  }

  /* 渲染注解文字（内嵌经文引用变为可点击，verseKey 提供书卷上下文） */
  /* ˍ（U+02CD）为注解源数据的分段标记；切分为 <p class="fn-para"> 段落而非 <br>，
     便于 CSS 控制段间距（wrapRefs 不跨 ˍ 包裹 span，split 安全） */
  function renderNoteText(text, verseKey, spans) {
    var bySpans = renderNoteWithSpans(text, spans);
    if (bySpans !== null) return bySpans;
    var html;
    /* 数据集带有正版可点区间时，区间之外（含整条没有区间的注解）一律是纯文本——
       与正版一致，不做运行时猜测；仅旧数据（无区间）才回退到 wrapRefs 推断 */
    if (_ds().noteRefs) {
      html = esc(text).replace(/\n/g, '<br>');
    } else if (window.CXRef && window.CXRef.wrapRefs) {
      html = window.CXRef.wrapRefs(text, verseKey || '', { lockBook: true })
        .replace(/\n/g, '<br>');
    } else {
      html = esc(text)
        .replace(
          INLINE_REF_RE,
          '<span class="verse-ref" data-refs="$1">$1</span>'
        )
        .replace(/\n/g, '<br>');
    }
    if (html.indexOf('ˍ') < 0) return html;
    return html.split('ˍ').map(function (p) {
      return '<p class="fn-para">' + p + '</p>';
    }).join('');
  }

  /* 确保弹框已打开（fn-ref/xref-ref 可能在弹框外点击）*/
  /* backStack push 由后续 navPush 完成，此处只负责打开 overlay */
  function ensureOpen() {
    var m = getModal();
    if (!m.overlay.classList.contains('scripture-popup-overlay--open')) {
      navStack = [];
      m.overlay.classList.add('scripture-popup-overlay--open');
      m.overlay.removeAttribute('inert');
      m.overlay.setAttribute('aria-hidden', 'false');
    }
  }

  /* 读取元素上的结构化区间（data-x 为紧凑字符串编码） */
  function readRanges(el) {
    if (!el || !el.dataset || !el.dataset.x) return null;
    return parseRanges(el.dataset.x);
  }

  /* 读取元素上的注解指针 */
  function readNotes(el) {
    if (!el || !el.dataset || !el.dataset.n) return null;
    return parseNotes(el.dataset.n);
  }

  /* ═══════════════════════════ 弹框开关 ═══════════════════════════ */
  function openModal(refs, labelText, ranges, notes, lang) {
    ensureOpen();
    navStack = [];
    navPush({ type: 'verses', refs: refs, ranges: ranges, notes: notes, lang: lang,
              label: labelText || (refs || '').replace(/,/g,'、') });
    /* navPush 内部已调用 backStack.push，无需再次 push */
  }

  function closeModal() {
    if (!modal) return;
    /* 有几层就清几次，一次性消耗对应的 history 记录 */
    var n = navStack.length;
    navStack = [];
    _navBackStackFns = [];
    hidePopup();
    if (n > 0 && window.CX && window.CX.backStack) {
      if (typeof window.CX.backStack.clear === 'function') {
        window.CX.backStack.clear(n);
      } else {
        for (var i = 0; i < n; i++) window.CX.backStack.pop();
      }
    }
  }

  /* 保留 span/sup，避免影响复制与朗读的文本坐标。键盘和触摸走同一点击委托。 */
  var refSelector = '.scripture-ref[data-refs],.scripture-ref[data-x],.scripture-ref[data-n],.verse-ref[data-refs],.fn-ref,.xref-ref';
  function enableReferences(root) {
    root.querySelectorAll(refSelector).forEach(function(el) {
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
      if (el.dataset.fn) el.setAttribute('aria-label', '注解 ' + el.dataset.fn);
      if (el.dataset.xr) el.setAttribute('aria-label', '串珠 ' + el.dataset.xr);
    });
  }

  document.addEventListener('keydown', function (e) {
    if ((e.key === 'Escape' || e.keyCode === 27) && modal && modal.overlay.classList.contains('scripture-popup-overlay--open')) {
      closeModal();
      return;
    }
    if (e.key === 'Tab' && navStack.length && window.innerWidth < 600) {
      // 手机上遮罩挡住全文，Tab 只在当前弹窗内循环；平板允许继续访问正文。
      var first = navStack.length > 1 ? modal.backBtn : modal.closeBtn;
      var links = modal.body.querySelectorAll('button,[tabindex="0"]');
      var last = links[links.length - 1] || modal.closeBtn;
      if (!modal.overlay.contains(e.target) || e.target === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches(refSelector)) {
      e.preventDefault();
      if (e.repeat) return;
      if (!modal || !modal.overlay.contains(e.target)) keyboardOrigin = e.target;
      e.target.click();
    }
  });

  /* ── 平板：点击扩展框外区域关闭 ── */
  document.addEventListener('click', function (e) {
    if (window.innerWidth < 600) return;
    if (!modal || !modal.overlay.classList.contains('scripture-popup-overlay--open')) return;
    /* 点击在弹框本体内 → 不关闭 */
    if (modal.overlay.contains(e.target)) return;
    /* 点击的是经文引用类元素 → 不关闭（由事件委托接管打开新帧） */
    var t = e.target;
    while (t && t !== document) {
      if (t.classList && (
        (t.classList.contains('scripture-ref') && t.dataset && (t.dataset.refs || t.dataset.x || t.dataset.n)) ||
        t.classList.contains('fn-ref') ||
        t.classList.contains('xref-ref')
      )) return;
      t = t.parentNode;
    }
    /* 平板不锁滚动，history.back() 会异步恢复滚动位置，提前保存并还原 */
    var savedScrollY = window.scrollY;
    closeModal();
    /* 标记本次 click 已被消费，防止冒泡到浮动栏误触 */
    e._cxConsumed = true;
    /* history.back() 是异步的，用 popstate 之后恢复最可靠 */
    window.addEventListener('popstate', function restoreScroll() {
      window.removeEventListener('popstate', restoreScroll);
      /* 再等一帧，确保浏览器滚动恢复已执行完毕 */
      requestAnimationFrame(function () {
        window.scrollTo(0, savedScrollY);
      });
    }, { once: true });
  }, true); /* capture 保证在事件委托之前执行 */

  /* ═══════════════════════════ 事件委托 ═══════════════════════════ */
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (t.closest && t.closest('.cx-note-icon')) return;
    while (t && t !== document) {
      /* .scripture-ref[data-refs/data-x/data-n] → 打开弹框，或若已在弹框内则 navPush 导航 */
      if (t.classList && t.classList.contains('scripture-ref') && t.dataset
          && (t.dataset.refs || t.dataset.x || t.dataset.n)) {
        e.preventDefault(); e.stopPropagation();
        var _ranges = readRanges(t);
        var _notes = readNotes(t);
        var _lang = refLangOf(t);
        var overlay = document.getElementById('scripture-popup-overlay');
        var insidePopup = overlay && overlay.contains(t);
        if (insidePopup) {
          navPush({ type: 'verses', refs: t.dataset.refs || '', ranges: _ranges, notes: _notes, lang: _lang,
                    label: t.textContent.trim() });
        } else {
          openModal(t.dataset.refs || '', t.textContent.replace(/^[—─\s]+/,'').trim(), _ranges, _notes, _lang);
        }
        return;
      }
      /* fn-ref（注脚号）*/
      if (t.classList && t.classList.contains('fn-ref') && t.dataset) {
        e.preventDefault(); e.stopPropagation();
        ensureOpen();
        navPush({ type: 'footnote', verseKey: t.dataset.vkey, num: t.dataset.fn });
        return;
      }
      /* xref-ref（串珠号）*/
      if (t.classList && t.classList.contains('xref-ref') && t.dataset) {
        e.preventDefault(); e.stopPropagation();
        ensureOpen();
        navPush({ type: 'xrefs', verseKey: t.dataset.vkey, letter: t.dataset.xr });
        return;
      }
      /* verse-ref（注解内经文引用）*/
      if (t.classList && t.classList.contains('verse-ref') && t.dataset && t.dataset.refs) {
        e.preventDefault(); e.stopPropagation();
        navPush({ type: 'verses', refs: t.dataset.refs, label: t.textContent });
        return;
      }
      t = t.parentNode;
    }
  });

  /* ═══════════════════════════ 自动标注正文 ═══════════════════════════ */
  function annotateInlineRefs() {
    var paras = document.querySelectorAll('.content-text');
    paras.forEach(function (p) {
      if (p.querySelector('span')) return;
      var html = p.innerHTML;
      var newer = html.replace(INLINE_REF_RE, function (ref) {
        return '<span class="scripture-ref scripture-ref--inline" data-refs="' + esc(ref) + '">' + esc(ref) + '</span>';
      });
      if (newer !== html) p.innerHTML = newer;
    });
    enableReferences(document.getElementById('app') || document);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', annotateInlineRefs);
  } else {
    annotateInlineRefs();
  }

  /* ═══════════════════════════ 自动渲染 scripture-block ═══════════════════════════ */
  /* .scripture-block[data-refs] 行内经文块（晨兴喂养等），带注脚和串珠上标 */
  function renderScriptureBlocks() {
    var blocks = document.querySelectorAll('.scripture-block[data-refs]');
    if (!blocks.length) return;
    ensureBibleText(function () {
      blocks.forEach(function (block) {
        if (block.hasAttribute('data-rendered')) return;
        block.setAttribute('data-rendered', '1');
        var refs = (block.dataset.refs || '').trim();
        if (!refs) return;
        block.innerHTML = renderVerseList(refs);
        enableReferences(block);
      });
      // 经文块渲染完成后，通知 highlight.js 重新计算字符偏移并恢复划线
      if (window.CXHighlight && window.CXHighlight.redoHighlights) {
        window.CXHighlight.redoHighlights();
      }
      // 经文块撑开内容后，通知翻页布局重新计算容器高度（避免 overflow:hidden 截断最后段落）
      document.dispatchEvent(new CustomEvent('cx:scriptureBlocksRendered'));
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderScriptureBlocks);
  } else {
    renderScriptureBlocks();
  }

  /* ═══════════════════════════ 静态经文块（锚文本对齐注入注解/串珠）═══════════════ */
  /* .scripture-block-static[data-refs]：保留文档原文，从 bible-text.json 找到
   * {N}/[a] 在 JSON 经文中的位置：
   *   - 标记前有文字 → 取末尾 8 字作 lookback，在文档原文中搜索，插在其后
   *   - 标记前无文字 → 取标记后 8 字作 lookahead，在文档原文中搜索，插在其前
   * 找不到对应文字 → 跳过（文档经文不全）。 */
  function renderScriptureStaticBlocks() {
    var blocks = document.querySelectorAll('.scripture-block-static[data-refs]');
    if (!blocks.length) return;
    ensureBibleText(function () {
      blocks.forEach(function (block) {
        if (block.hasAttribute('data-rendered')) return;
        block.setAttribute('data-rendered', '1');
        var refs = (block.dataset.refs || '').trim();
        if (!refs) return;
        var dict = window.CX_SCRIPTURES_DATA || {};
        var docText = block.textContent;
        var ctxBook = getBookFromRef((refs.split(',')[0] || '').trim());
        var refArr = parseAndExpandRefs(refs, dict, ctxBook);

        /* 从所有 ref 的 JSON 文本里，按出现顺序收集注入点 */
        var injections = [];
        refArr.forEach(function (ref) {
          var nr = normalizeRef(ref) || ref;
          var bk = baseKey(nr);
          var raw = dict[nr] || (bk !== nr ? dict[bk] : '');
          if (!raw) return;
          var MRE = /\{(\d+)\}|\[([a-z]+)\]/g, lastEnd = 0, mm;
          while ((mm = MRE.exec(raw)) !== null) {
          /* 剥除 {N}/[a] 标记后再提取锚定文字，避免相邻标记干扰 */
          var STRIP_MARKS = /\{\d+\}|\[[a-z]+\]/g;
          var prefix = raw.slice(lastEnd, mm.index).replace(STRIP_MARKS, '');
          var lookback  = prefix.replace(/[\s\u3000\u00a0]/g, '').slice(-8);
          var suffix    = raw.slice(mm.index + mm[0].length).replace(STRIP_MARKS, '');
            var lookahead = suffix.replace(/[\s\u3000\u00a0]/g, '').slice(0, 8);
            var mhtml = mm[1]
              ? '<sup class="fn-ref" data-vkey="' + esc(bk) + '" data-fn="' + mm[1] + '">' + mm[1] + '</sup>'
              : '<sup class="xref-ref" data-vkey="' + esc(bk) + '" data-xr="' + mm[2] + '">' + mm[2] + '</sup>';
            injections.push({ lookback: lookback, lookahead: lookahead, html: mhtml });
            lastEnd = mm.index + mm[0].length;
          }
        });

        if (!injections.length) { block.innerHTML = esc(docText); return; }

        /* 依次在 docText 中定位每个注入点 */
        var parts = [];
        var searchFrom = 0;

        injections.forEach(function (inj) {
          var insertPos = -1;

          if (inj.lookback) {
            /* 优先用 lookback：在 lookback 文字之后插入 */
            var idx = docText.indexOf(inj.lookback, searchFrom);
            if (idx !== -1) {
              insertPos = idx + inj.lookback.length;
            } else if (inj.lookback.length > 3) {
              idx = docText.indexOf(inj.lookback.slice(-4), searchFrom);
              if (idx !== -1) insertPos = idx + inj.lookback.slice(-4).length;
            }
          }

          if (insertPos === -1 && inj.lookahead) {
            /* lookback 找不到（或为空）→ 用 lookahead：在 lookahead 文字之前插入 */
            /* 依次尝试 8‑字符、4‑字符、2‑字符，处理文档省略号截断的情形 */
            var laFull = inj.lookahead;
            var laTrys = [laFull, laFull.slice(0, 4), laFull.slice(0, 2)];
            for (var _li = 0; _li < laTrys.length; _li++) {
              if (!laTrys[_li]) continue;
              var idx2 = docText.indexOf(laTrys[_li], searchFrom);
              if (idx2 !== -1) { insertPos = idx2; break; }
            }
          }

          if (insertPos !== -1) {
            parts.push({ pos: insertPos, html: inj.html });
            searchFrom = insertPos;
          }
          /* 两者都找不到 → 文档经文不全，跳过 */
        });

        /* 按位置升序排列，拼接最终 HTML */
        parts.sort(function (a, b) { return a.pos - b.pos; });
        var out = '', lastPos = 0;
        parts.forEach(function (part) {
          out += esc(docText.slice(lastPos, part.pos)) + part.html;
          lastPos = part.pos;
        });
        out += esc(docText.slice(lastPos));
        block.innerHTML = out;
        enableReferences(block);
      });
      if (window.CXHighlight && window.CXHighlight.redoHighlights) {
        window.CXHighlight.redoHighlights();
      }
      document.dispatchEvent(new CustomEvent('cx:scriptureBlocksRendered'));
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderScriptureStaticBlocks);
  } else {
    renderScriptureStaticBlocks();
  }

  /* ── 暴露给外部（可选）── */
  /* init()：由 renderer.js 的 setContent 在每次 SPA 切换后调用，
   * 重新对动态插入的经文块执行注解/串珠注入和行内引用标注。 */
  function init() {
    annotateInlineRefs();
    renderScriptureBlocks();
    renderScriptureStaticBlocks();
  }

  /* ── 外部 API：直接打开注解帧 ── */
  function showFootnote(verseKey, noteSeq) {
    ensureOpen();
    navPush({ type: 'footnote', verseKey: verseKey, num: String(noteSeq) });
  }

  /* ── 外部 API：直接打开串珠帧 ── */
  function showBead(verseKey, beadSeq) {
    ensureOpen();
    navPush({ type: 'xrefs', verseKey: verseKey, letter: beadSeq });
  }

  window.CXScripturePopup = { open: openModal, close: closeModal, init: init, showFootnote: showFootnote, showBead: showBead };

  /* ── 空闲预加载：页面加载后利用空闲时间提前解析四个数据文件 ──
    * 文件已在 PWA/APK 缓存中，无网络开销；
    * 提前解析后用户首次点击经文/注解/串珠时无需等待。
    * 按优先级依次加载：bible-text → bible-notes → bible-xrefs → bible-refs
    * →（英文模式）bible-text-en / bible-books-en
    */
  function idleLoad(fn) {
    if (window.requestIdleCallback) {
      requestIdleCallback(fn, { timeout: 4000 });
    } else {
      setTimeout(fn, 3000);
    }
  }

  function schedulePreload() {
    idleLoad(function () {
      ensureBibleText(function () {
        idleLoad(function () {
          ensureBibleNotes(function () {
            idleLoad(function () {
              ensureBibleXrefs(function () {
                idleLoad(function () {
                  ensureBibleRefs(function () {
                    if (!_enWanted()) return;
                    idleLoad(function () { ensureBibleTextEn(function () {}); });
                  });
                });
              });
            });
          });
        });
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', schedulePreload);
  } else {
    schedulePreload();
  }
})();
