/**
 * 双语阅读模式（中文 / 英中对照 / 纯英文）
 * 语言模式开关 + 双语数据加载 + 英中配对 + 英文引用转换
 * 零依赖，IIFE 挂载 window.CXBilingual
 *
 * 语言模式持久化：localStorage['cx_lang_mode']：'enchs' → 英中对照；'en' → 纯英文；
 * 其余/缺失 → 中文（cn，存储值不存在）
 */
(function (win) {
  'use strict';

  var LANG_KEY = 'cx_lang_mode';
  var ENCHS_VAL = 'enchs';
  var EN_VAL = 'en';

  // 内部缓存：batchPath → enchs 数据（null 表示加载失败，静默降级中文）
  var _enchsCache = {};

  /**
   * 解析可用的 localStorage：
   * 浏览器 win.localStorage 恒存在；Node require 场景 win 可能为空对象，回退 globalThis.localStorage。
   * 不可用（隐私模式/无环境）返回 null，读写全部静默。
   */
  function _ls() {
    try {
      if (win.localStorage) return win.localStorage;
    } catch (e) {}
    try {
      if (typeof globalThis !== 'undefined' && globalThis.localStorage) return globalThis.localStorage;
    } catch (e) {}
    return null;
  }

  function _readStorage(key) {
    var ls = _ls();
    if (!ls) return null;
    try {
      return ls.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function _writeStorage(key, value) {
    var ls = _ls();
    if (!ls) return;
    try {
      ls.setItem(key, value);
    } catch (e) {
      // 写失败静默：仅影响持久化，不影响当前会话
    }
  }

  function _removeStorage(key) {
    var ls = _ls();
    if (!ls) return;
    try {
      ls.removeItem(key);
    } catch (e) {}
  }

  /** 当前语言模式：'cn' | 'enchs' | 'en'（非法值防御性回退 cn） */
  function getLangMode() {
    var v = _readStorage(LANG_KEY);
    if (v === ENCHS_VAL || v === EN_VAL) return v;
    return 'cn';
  }

  /** 设置语言模式：'cn'|'enchs'|'en'；cn 清空存储值；非法值视为 cn */
  function setLangMode(mode) {
    if (mode === ENCHS_VAL || mode === EN_VAL) {
      _writeStorage(LANG_KEY, mode);
    } else {
      _removeStorage(LANG_KEY);
    }
  }

  /** 当前是否英中对照模式 */
  function isEnchsMode() {
    return getLangMode() === ENCHS_VAL;
  }

  /** 当前是否纯英文模式 */
  function isEnMode() {
    return getLangMode() === EN_VAL;
  }

  /** 设置语言模式（旧二态 API，保留兼容）：true=英中对照，false=中文（清空存储值） */
  function setEnchsMode(enchs) {
    setLangMode(enchs ? ENCHS_VAL : 'cn');
  }

  /**
   * 加载批次双语数据 training-enchs.json
   * 成功 → 缓存并返回数据；失败/404 → 缓存 null 并返回 null（静默降级中文模式）
   */
  function loadEnchs(batchPath) {
    if (!batchPath) return Promise.resolve(null);
    if (batchPath in _enchsCache) return Promise.resolve(_enchsCache[batchPath]);
    var root = (win.CX_ROOT || './') + '';
    var url = root + batchPath + '/training-enchs.json';
    return fetch(url)
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        _enchsCache[batchPath] = data || null;
        return _enchsCache[batchPath];
      })
      .catch(function () {
        _enchsCache[batchPath] = null; // 失败也缓存，避免反复重试 404
        return null;
      });
  }

  /** 同步取已缓存的双语数据（未加载过/加载失败返回 null） */
  function getEnchs(batchPath) {
    if (!batchPath || !(batchPath in _enchsCache)) return null;
    return _enchsCache[batchPath];
  }

  /**
   * 英中段落等长配对：以中文数组为主序，逐项配英文（缺失补 null，渲染层跳过英文块）。
   * 中文缺失而英文存在时以英文为准补齐（cn 为空串）。
   * @returns Array<{cn:string, en:string|null}>
   */
  function pairEn(arrEn, arrCn) {
    var en = Array.isArray(arrEn) ? arrEn : null;
    var cn = Array.isArray(arrCn) ? arrCn : null;
    if (!cn && !en) return [];
    if (!cn) {
      // 无中文：仅英文
      var outEnOnly = [];
      for (var i = 0; i < en.length; i++) outEnOnly.push({ cn: '', en: en[i] });
      return outEnOnly;
    }
    var out = [];
    var n = Math.max(cn.length, en ? en.length : 0);
    for (var j = 0; j < n; j++) {
      out.push({
        cn: j < cn.length ? cn[j] : '',
        en: en && j < en.length ? en[j] : null,
      });
    }
    return out;
  }

  /**
   * 双树同步（原地挂载）：CN 树为骨架，逐节点对位挂 .en 属性。
   * 顶层按 pairEn 语义补齐（多余侧不丢）；子树节点数对不上时该子树整棵 en=null（回退仅中文）。
   * @param cnNodes CN 树数组（原地修改，挂 .en）
   * @param enNodes EN 树数组（只读）
   * @returns 传入的 cnNodes（原地挂载返回同一数组）
   */
  function pairEnTree(cnNodes, enNodes) {
    if (!Array.isArray(cnNodes)) return cnNodes || [];
    var en = Array.isArray(enNodes) ? enNodes : [];
    for (var i = 0; i < cnNodes.length; i++) {
      cnNodes[i].en = en[i] || null; // 挂对位 EN 节点（缺失为 null）
      _attachChildren(cnNodes[i], en[i] || null);
    }
    return cnNodes;
  }

  function _attachChildren(cnNode, enNode) {
    if (!cnNode || cnNode.en === null) return;
    var cnCh = cnNode.children;
    if (!Array.isArray(cnCh) || cnCh.length === 0) return;
    var enCh = enNode && Array.isArray(enNode.children) ? enNode.children : null;
    if (!enCh || enCh.length !== cnCh.length) {
      // 子节点数对不上：本节点自身的 en 保留（索引对位成功），仅其下子孙整棵 en=null（回退仅中文）
      for (var k = 0; k < cnCh.length; k++) _nullTree(cnCh[k]);
      return;
    }
    for (var i = 0; i < cnCh.length; i++) {
      cnCh[i].en = enCh[i] || null;
      _attachChildren(cnCh[i], enCh[i] || null);
    }
  }

  function _nullTree(node) {
    if (!node) return;
    node.en = null;
    var ch = node.children;
    if (Array.isArray(ch)) {
      for (var i = 0; i < ch.length; i++) _nullTree(ch[i]);
    }
  }

  // ── 英文经文引用 → 中文标准 data-refs ─────────────────────────────
  // 输出消费端：scripture-popup.js（normalizeRef 将 ~—－ 归一为 -，故范围统一输出 -）
  // 数据实测形态：缩写带点/不带点、无空格书名（John6:63 / 2Thes. 2:10）、
  // 节后缀 a/b（bible-text.json 无字母后缀键 → 丢弃）、同书省略（Matt. 5:1; 28:19）、
  // 同章多节（Rom. 5:10, 17）、分号后无空格（1 Cor. 6:17;2 Cor. 4:7）、
  // 破折号后省略书卷（—12:1; 15:6; chs. 17—18）、章级引用（ch. 20）、
  // 跨章节范围（28:1-35:12）、v./vv. 节引用（—vv. 6-9）。
  // 省略书卷时由调用方传入的中文上下文（wrapEnRefs 第二参数）补全。

  /** 英文书卷变体 → 中文缩写（66 卷；长名/短名/数字前缀变体） */
  var BOOK_MAP = {
    'Gen': '创', 'Genesis': '创',
    'Exo': '出', 'Exodus': '出',
    'Lev': '利', 'Leviticus': '利',
    'Num': '民', 'Numbers': '民',
    'Deut': '申', 'Deuteronomy': '申',
    'Josh': '书', 'Joshua': '书',
    'Judg': '士', 'Judges': '士',
    'Ruth': '得',
    '1 Sam': '撒上', '2 Sam': '撒下', '1 Samuel': '撒上', '2 Samuel': '撒下',
    '1 Kings': '王上', '2 Kings': '王下',
    '1 Chron': '代上', '2 Chron': '代下', '1 Chronicles': '代上', '2 Chronicles': '代下',
    'Ezra': '拉',
    'Neh': '尼', 'Nehemiah': '尼',
    'Esth': '斯', 'Esther': '斯',
    'Job': '伯',
    'Psa': '诗', 'Psalm': '诗', 'Psalms': '诗', 'Ps': '诗',
    'Prov': '箴', 'Proverbs': '箴',
    'Eccl': '传', 'Ecclesiastes': '传',
    'Song of Songs': '歌', 'Song of Solomon': '歌', 'S. S.': '歌',
    'Isa': '赛', 'Isaiah': '赛',
    'Jer': '耶', 'Jeremiah': '耶',
    'Lam': '哀', 'Lamentations': '哀',
    'Ezek': '结', 'Ezekiel': '结',
    'Dan': '但', 'Daniel': '但',
    'Hos': '何', 'Hosea': '何',
    'Joel': '珥', 'Amos': '摩',
    'Obad': '俄', 'Obadiah': '俄',
    'Jonah': '拿',
    'Mic': '弥', 'Micah': '弥',
    'Nah': '鸿', 'Nahum': '鸿',
    'Hab': '哈', 'Habakkuk': '哈',
    'Zeph': '番', 'Zephaniah': '番',
    'Hag': '该', 'Haggai': '该',
    'Zech': '亚', 'Zechariah': '亚',
    'Mal': '玛', 'Malachi': '玛',
    'Matt': '太', 'Matthew': '太',
    'Mark': '可', 'Mk': '可',
    'Luke': '路', 'Lk': '路',
    'John': '约', 'Jn': '约',
    'Acts': '徒',
    'Rom': '罗', 'Romans': '罗',
    '1 Cor': '林前', '2 Cor': '林后', '1 Corinthians': '林前', '2 Corinthians': '林后',
    'Gal': '加', 'Galatians': '加',
    'Eph': '弗', 'Ephesians': '弗',
    'Phil': '腓', 'Philippians': '腓',
    'Col': '西', 'Colossians': '西',
    '1 Thes': '帖前', '2 Thes': '帖后', '1 Thessalonians': '帖前', '2 Thessalonians': '帖后',
    '1 Tim': '提前', '2 Tim': '提后', '1 Timothy': '提前', '2 Timothy': '提后',
    'Titus': '多',
    'Philem': '门', 'Philemon': '门',
    'Heb': '来', 'Hebrews': '来',
    'James': '雅',
    '1 Pet': '彼前', '2 Pet': '彼后', '1 Peter': '彼前', '2 Peter': '彼后', 'Peter': '彼前',
    '1 John': '约壹', '2 John': '约贰', '3 John': '约叁',
    'Jude': '犹',
    'Rev': '启', 'Revelation': '启'
  };

  /** 书卷键归一：去点、空格归一、大写（"S. S." → "S S"，"2Thes." → "2 THES"） */
  function _bookKey(s) {
    return (s || '').replace(/\./g, '').replace(/\s+/g, ' ').trim().toUpperCase();
  }

  /** 归一后的英文别名 → 中文缩写 */
  var BOOK_NORM = (function () {
    var map = {};
    for (var k in BOOK_MAP) {
      if (Object.prototype.hasOwnProperty.call(BOOK_MAP, k)) map[_bookKey(k)] = BOOK_MAP[k];
    }
    return map;
  })();

  /** 中文缩写集合（用于识别调用方传入的中文上下文） */
  var CN_BOOKS = (function () {
    var map = {};
    for (var k in BOOK_MAP) {
      if (Object.prototype.hasOwnProperty.call(BOOK_MAP, k)) map[BOOK_MAP[k]] = true;
    }
    return map;
  })();

  /** 书名交替模式：长名优先（避免 Rev 抢先 Revelation），词间空格弹性（匹配 2Thes/2 Cor） */
  var _bookAlt = (function () {
    var names = Object.keys(BOOK_MAP);
    names.sort(function (a, b) { return b.length - a.length; });
    return names.map(function (n) {
      return n.split(' ').map(_escRe).join('\\s*');
    }).join('|');
  })();

  function _escRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // 书卷 token：交替 + 可选点尾（Matt / Matt. / 2 Cor / 2Thes.）
  var BOOK_TOKEN = '(?:\\b(?:' + _bookAlt + '))\\.?';
  // 范围连接符：1-3 / 1—3 / 1 through 3
  var RANGE_SEP = '(?:\\s*[-–—]\\s*|\\s+through\\s+)';
  // 节：v / v-v，可带 a/b 后缀（后缀捕获后丢弃——bible-text.json 无字母后缀键）
  var V_PART = '\\d{1,3}(?:[ab])?(?:' + RANGE_SEP + '\\d{1,3}(?:[ab])?)?';
  // 章：c / c-c（站内跨章范围用半角连字符输出）
  var CH_PART = '\\d{1,3}(?:' + RANGE_SEP + '\\d{1,3})?';
  // 章:节，可续接同章节范围（1:19-21）或跨章节范围（28:1-35:12）
  var CV_PART = '\\d{1,3}:\\d{1,3}(?:[ab])?'
    + '(?:' + RANGE_SEP + '(?:\\d{1,3}:\\d{1,3}|\\d{1,3})(?:[ab])?)?';
  // ch. 5 / chs. 17—18 / chapter 37 / chapters 3—4
  var CHS_PART = '(?:\\b[Cc]hs?\\.|\\b[Cc]hapters?\\b\\.?)\\s*' + CH_PART;
  // 脚注圈号（①⑴ 等）可能夹在书卷与章号之间，识别时跳过
  var FN_MARK = '[\\u2460-\\u247d]?';
  var BV_PART = BOOK_TOKEN + '\\s*(?:' + FN_MARK + '\\s*)?(?:' + CV_PART + '|' + CH_PART + ')';
  // verse 1 / verses 1-3（正文叙述式节引用）
  var V_WORD_PART = '\\bverses?\\b\\.?\\s*' + V_PART;

  // 完整引用序列：书 章:节 开头，后接「, 节」「; 章:节」「; 书 章:节」等延续
  // （分隔符兼容英文列举的「and」，如「Galatians 3 and 4」「; and 15:4-5」）；
  // 或 chs./chapter 章 / v./verse 节 开头（书卷/章继承自上下文，见 _parseEnSeq）。
  // 无书卷的「章:节」也可作为起点，但 wrapEnRefs 会要求它位于破折号或左括号之后，
  // 避免正文里的时刻/比例（如 "at 10:30"）被误识别。
  var REF_SEQ_RE = new RegExp(
    '(?:' + BV_PART + '|' + CHS_PART + '|' + V_WORD_PART
    + '|\\bv{1,2}\\.\\s*' + V_PART + '(?!\\.?\\d)|' + CV_PART + ')'
    + '(?:(?:\\s*[,;]\\s*(?:and\\s+|cf\\.\\s*)?|\\s+and\\s+|\\s+cf\\.\\s*)'
    + '(?:' + BV_PART + '|' + CV_PART + '|' + V_PART + '|' + CHS_PART + '|' + CH_PART + '))*',
    'g'
  );

  // 单段解析（段首锚定，避免正则滑窗把「空格+数字前缀书名」拆散）
  // 组：1 书名 2 章 3 节 4 终点章 5 终点节 6 同章节范围终点
  var BV_RE = new RegExp(
    '^\\s*(' + BOOK_TOKEN + ')?\\s*(?:' + FN_MARK + '\\s*)?(\\d{1,3}):(\\d{1,3})(?:[ab])?'
    + '(?:' + RANGE_SEP + '(?:(\\d{1,3}):(\\d{1,3})|(\\d{1,3}))(?:[ab])?)?\\s*$'
  );
  var BCH_RE = new RegExp(
    '^\\s*(' + BOOK_TOKEN + ')?\\s*(\\d{1,3})(?:[ab])?(?:' + RANGE_SEP + '(\\d{1,3})(?:[ab])?)?\\s*$'
  );
  var V_RE = new RegExp('^\\s*v{1,2}\\.\\s*(\\d{1,3})(?:[ab])?(?:' + RANGE_SEP + '(\\d{1,3})(?:[ab])?)?\\s*$');
  var V_WORD_RE = new RegExp('^\\s*verses?\\b\\.?\\s*(\\d{1,3})(?:[ab])?(?:' + RANGE_SEP + '(\\d{1,3})(?:[ab])?)?\\s*$', 'i');
  var CHS_RE = new RegExp('^\\s*(?:chs?\\.|chapters?\\.?)\\s*(\\d{1,3})(?:' + RANGE_SEP + '(\\d{1,3}))?\\s*$', 'i');

  /** 书名原文（含点/无空格数字前缀 2Thes）→ 中文缩写 */
  function _normBook(raw) {
    if (!raw) return '';
    var key = _bookKey(raw).replace(/^([1-3])(?=[A-Z])/, '$1 ');
    return BOOK_NORM[key] || '';
  }

  /** 单章书卷：书卷后的裸数字是节号（Jude 24 → 犹1:24） */
  var SINGLE_BOOK = { '俄': 1, '门': 1, '犹': 1, '约贰': 1, '约叁': 1 };

  /** v./vv. 等无书卷引用的上下文：最近一次「书卷+章」完整引用 */
  var _ctxBook = '', _ctxCh = '';

  /**
   * 用调用方传入的中文上下文（如章节读经「创二八13，…」或归一值「创22:0」）
   * 初始化书卷/章；取第一段书卷，与 ref-detector 的上下文语义一致。
   */
  function _seedCtx(ctx) {
    if (!ctx) return;
    var book = '', ch = '';
    var first = String(ctx).split(/[，,;；]/)[0].trim();
    if (!first) { _ctxBook = ''; _ctxCh = ''; return; }
    var m = /^([^\d:：]+?)\s*(\d+)(?::(\d+))?/.exec(first);
    if (m && CN_BOOKS[m[1]]) { book = m[1]; ch = m[2]; }
    if (!book && m) {
      var nb = _normBook(m[1]);
      if (nb) { book = nb; ch = m[2]; }
    }
    // 中文数字章（创二八13）交给 ref-detector 归一后再取书卷
    if (!book && win.CXRef && win.CXRef.scanCtx) {
      var v = win.CXRef.scanCtx(first, '');
      var m2 = v && /^([^\d:：]+?)(\d+)(?::(\d+))?/.exec(v);
      if (m2 && CN_BOOKS[m2[1]]) { book = m2[1]; ch = m2[2]; }
    }
    // 传入上下文但无法解析时清空，避免沿用上一章/上一块的上下文
    _ctxBook = book;
    _ctxCh = ch;
  }

  /** 章级引用展开为逐章 :0（与中文 ref-detector 的「十七～十八」输出一致） */
  function _pushChapters(refs, book, c1, c2) {
    var a = parseInt(c1, 10) || 0;
    var b = parseInt(c2 || c1, 10) || 0;
    if (!a || b < a) return b || a;
    for (var c = a; c <= b && c - a < 60; c++) refs.push(book + c + ':0');
    return b;
  }

  /** 解析一个引用序列字符串 → 中文引用数组（按 [,;]、and、cf. 切段，书卷/章续接继承）
   *  无书卷段继承序列内或上下文（_ctxBook/_ctxCh）的书卷；
   *  chs. 展开为逐章 :0，跨章节范围输出「书c1:v1-c2:v2」。
   *  解析失败的段跳过，不影响同序列其他引用。 */
  function _parseEnSeq(seq) {
    var refs = [];
    var book = _ctxBook || '';
    var ch = _ctxCh || '';
    var chapterMode = false;
    var parts = seq.split(/\s*(?:[,;]|\band\b|\bcf\.?)\s*/i);
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i].trim();
      if (!seg) continue;

      // v. 6 / vv. 6-9 / verse 6 / verses 6-9：书卷+章取上下文
      var vm = V_RE.exec(seg) || V_WORD_RE.exec(seg);
      if (vm) {
        if (!book || !ch) continue;
        refs.push(book + ch + ':' + (+vm[1]) + (vm[2] ? '-' + (+vm[2]) : ''));
        chapterMode = false;
        continue;
      }

      // ch. 5 / chs. 17—18
      var cm = CHS_RE.exec(seg);
      if (cm) {
        if (!book) continue;
        ch = String(_pushChapters(refs, book, cm[1], cm[2]));
        chapterMode = true;
        _ctxBook = book; _ctxCh = ch;
        continue;
      }

      // 书 章:节 / 章:节（可续接节范围或跨章节范围）
      var bm = BV_RE.exec(seg);
      if (bm) {
        if (bm[1]) {
          var nb = _normBook(bm[1]);
          if (!nb) continue;
          book = nb;
        }
        if (!book) continue;
        var c1 = String(parseInt(bm[2], 10));
        var v1 = String(parseInt(bm[3], 10));
        if (bm[4] !== undefined) {
          refs.push(book + c1 + ':' + v1 + '-' + (+bm[4]) + ':' + (+bm[5]));
          ch = String(parseInt(bm[4], 10));
        } else if (bm[6] !== undefined) {
          refs.push(book + c1 + ':' + v1 + '-' + (+bm[6]));
          ch = c1;
        } else {
          refs.push(book + c1 + ':' + v1);
          ch = c1;
        }
        chapterMode = false;
        _ctxBook = book; _ctxCh = ch;
        continue;
      }

      // 书 章 / 章（含范围）；无书卷时按上下文判断是章还是节
      var hm = BCH_RE.exec(seg);
      if (hm) {
        if (hm[1]) {
          var nb2 = _normBook(hm[1]);
          if (!nb2) continue;
          book = nb2;
        }
        if (!book) continue;
        if (SINGLE_BOOK[book]) {
          // 书后裸数字是节号（Jude 24 / Philem. 7, 12）
          refs.push(book + '1:' + (+hm[2]) + (hm[3] ? '-' + (+hm[3]) : ''));
          ch = '1';
          chapterMode = false;
          _ctxBook = book; _ctxCh = ch;
          continue;
        }
        if (hm[1] || chapterMode) {
          ch = String(_pushChapters(refs, book, hm[2], hm[3]));
          chapterMode = true;
          _ctxBook = book; _ctxCh = ch;
        } else {
          if (!ch) continue;
          refs.push(book + ch + ':' + (+hm[2]) + (hm[3] ? '-' + (+hm[3]) : ''));
          chapterMode = false;
        }
        continue;
      }
    }
    return refs;
  }

  function _escHtml(s) {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function _escAttr(s) {
    return _escHtml(s).replace(/"/g, '&quot;');
  }

  /** 清空 v./vv. 继承状态（页面切换/数据重载时调用，防跨数据污染） */
  function resetEnRefContext() {
    _ctxBook = '';
    _ctxCh = '';
  }

  /** 无书卷「章:节」起点允许的位置：破折号后、左括号后（如「(4:10)」） */
  function _refStartAllowed(text, idx) {
    var j = idx - 1;
    while (j >= 0 && /\s/.test(text.charAt(j))) j--;
    if (j < 0) return false; // 文首不自动识别，避免段落开头数字误判
    var c = text.charAt(j);
    return c === '—' || c === '–' || c === '(' || c === '（';
  }

  /**
   * 英文文本 → HTML：英文经文引用包裹为
   * <span class="scripture-ref" data-refs="中文引用" data-lang="en">
   * data-lang="en" 供 scripture-popup.js 区分该引用应弹英文经文（英中对照模式下）。
   * ctx（可选）：中文上下文（章节读经串或归一值「创22」），用于补全破折号后省略的书卷。
   * 未匹配部分原样 HTML 转义；refs 以逗号拼接（消费端按逗号分词展开）
   */
  function wrapEnRefs(text, ctx) {
    if (!text) return '';
    _seedCtx(ctx);
    var out = '';
    var last = 0;
    REF_SEQ_RE.lastIndex = 0;
    var m;
    while ((m = REF_SEQ_RE.exec(text)) !== null) {
      // 无书卷的「章:节」起点只在破折号/左括号后生效（防正文时刻/比例误识别；
      // 数字前缀书名如「1 Thes. 1:1」不算，需保留）
      if (/^\d{1,3}:\d/.test(m[0]) && !_refStartAllowed(text, m.index)) {
        REF_SEQ_RE.lastIndex = m.index + 1;
        continue;
      }
      var refs = _parseEnSeq(m[0]);
      if (!refs.length) continue; // 防御：解析失败不动原文
      out += _escHtml(text.slice(last, m.index));
      out += '<span class="scripture-ref" data-refs="' + _escAttr(refs.join(',')) + '" data-lang="en">'
        + _escHtml(m[0]) + '</span>';
      last = m.index + m[0].length;
    }
    out += _escHtml(text.slice(last));
    return out;
  }

  // ── 标语中英混排拆分（training.json / training-enchs.json 的 mottos 现状为「中文+英文」拼接）──

  function _hasCjk(s) {
    return /[\u3400-\u9fff\uf900-\ufaff]/.test(s);
  }

  /**
   * 拆分一条标语的中英文：
   * - 纯英文 → {cn:'', en:text}
   * - 纯中文 → {cn:text, en:''}
   * - 中英拼接（如「…的原则。Job reveals…」「…信靠祂的人God does not…」）→ 在英文起点切开，
   *   英文开头的引号一并归入 en；中文内部夹有英文单词但后续仍有中文时不会误切。
   * @returns {{cn:string, en:string}}
   */
  function splitMotto(text) {
    var s = String(text == null ? '' : text).trim();
    if (!s) return { cn: '', en: '' };
    if (!_hasCjk(s)) return { cn: '', en: s };
    for (var i = 1; i < s.length; i++) {
      if (!/[A-Za-z]/.test(s.charAt(i))) continue;
      if (/[A-Za-z]/.test(s.charAt(i - 1))) continue; // 英文单词内部
      var rest = s.slice(i);
      if (_hasCjk(rest)) continue; // 英文起点之后仍有中文：属于中文段内的英文，不切
      var j = i;
      while (j > 0 && (s.charAt(j - 1) === '"' || s.charAt(j - 1) === '“')) j--;
      var cn = s.slice(0, j).trim();
      var en = s.slice(j).trim();
      if (cn && en && _hasCjk(cn)) return { cn: cn, en: en };
    }
    return { cn: s, en: '' };
  }

  win.CXBilingual = {
    getLangMode: getLangMode,
    setLangMode: setLangMode,
    isEnchsMode: isEnchsMode,
    isEnMode: isEnMode,
    setEnchsMode: setEnchsMode,
    loadEnchs: loadEnchs,
    getEnchs: getEnchs,
    pairEn: pairEn,
    pairEnTree: pairEnTree,
    splitMotto: splitMotto,
    wrapEnRefs: wrapEnRefs,
    resetEnRefContext: resetEnRefContext,
  };
})(typeof window !== 'undefined' ? window : globalThis);
