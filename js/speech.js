/* 晨读朗读适配：文稿、进度与控件；播放引擎由 SharedTTS 管理。 */
(function () {
  'use strict';

  // -- Utilities ------------------------------------------------------------

  function byId(id) { return document.getElementById(id); }

  // 统一文本处理管道：全局字符过滤 + 括号移除。
  // 所有文本（fullText、segmentMap、speakText）必须经过此函数，确保坐标系一致。
  // isEn=true 时走英文白名单（保留英文标点终止符/描号/引号；全角标点仍删除）；
  // CN 路径字符类逐字节不变，行为与旧版完全一致。
  // 历史行为（两模式一致）：全角括号（…）内容整体删除；半角括号 (…) 仅剥字符、内容保留
  //（半角括号不在任一白名单内，先于括号内容删除规则被字符层剥离）。
  function processText(raw, isEn) {
    return (raw || '')
      .replace(/\s+/g, ' ')
      .replace(/[\r\n\t]/g, '')
      .replace(isEn
        ? /[^\u4e00-\u9fa5a-zA-Z0-9\s.,!?;:'"\u201c\u201d\u2018\u2019\u2014\u2013-]/g
        : /[^\u4e00-\u9fa5a-zA-Z0-9，。、；：？！\u201c\u201d\u2018\u2019（）《》\s]/g, '')
      .trim()
      .replace(/（[^）]*）/g, '')
      .replace(/\([^)]*\)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // -- Bible reference expansion --------------------------------------------

  var _BN = {
    '创': '创世记', '出': '出埃及记', '利': '利未记', '民': '民数记',
    '申': '申命记', '书': '约书亚记', '士': '士师记', '得': '路得记',
    '撒上': '撒母耳记上', '撒下': '撒母耳记下',
    '王上': '列王纪上', '王下': '列王纪下',
    '代上': '历代志上', '代下': '历代志下',
    '拉': '以斯拉记', '尼': '尼希米记', '斯': '以斯帖记',
    '伯': '约伯记', '诗': '诗篇', '箴': '箴言', '传': '传道书',
    '歌': '雅歌', '赛': '以赛亚书', '耶': '耶利米书',
    '哀': '耶利米哀歌', '结': '以西结书', '但': '但以理书',
    '何': '何西阿书', '珥': '约珥书', '摩': '阿摩司书',
    '俄': '俄巴底亚书', '拿': '约拿书', '弥': '弥迦书',
    '鸿': '那鸿书', '哈': '哈巴谷书', '番': '西番雅书',
    '该': '哈该书', '亚': '撒迦利亚书', '玛': '玛拉基书',
    '太': '马太福音', '可': '马可福音', '路': '路加福音',
    '约': '约翰福音', '徒': '使徒行传', '罗': '罗马书',
    '林前': '哥林多前书', '林后': '哥林多后书',
    '加': '加拉太书', '弗': '以弗所书', '腓': '腓立比书',
    '西': '歌罗西书',
    '帖前': '帖撒罗尼迦前书', '帖后': '帖撒罗尼迦后书',
    '提前': '提摩太前书', '提后': '提摩太后书',
    '门': '腓利门书', '来': '希伯来书', '雅': '雅各书',
    '彼前': '彼得前书', '彼后': '彼得后书',
    '约壹': '约翰壹书', '约贰': '约翰贰书', '约叁': '约翰叁书',
    '犹': '犹大书', '启': '启示录', '多': '提多书'
  };

  // 诗篇用「篇」而非「章」
  var _PIAN = { '诗': 1 };

  function _numToCN(n) {
    n = parseInt(n, 10);
    if (isNaN(n) || n <= 0) return String(n);
    var d = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
    if (n < 10) return d[n];
    if (n < 20) return '十' + (n > 10 ? d[n - 10] : '');
    if (n < 100) return d[Math.floor(n / 10)] + '十' + (n % 10 ? d[n % 10] : '');
    var h = Math.floor(n / 100), r = n % 100;
    if (r === 0) return d[h] + '百';
    if (r < 10) return d[h] + '百零' + d[r];
    return d[h] + '百' + _numToCN(r);
  }

  // 解析单条 data-ref 如 太7:22 或 林前3:13 或 约15:5下
  function _parseRef(ref) {
    ref = (ref || '').trim();
    var m = ref.match(/^([^\d:]{1,3})(\d+):(\d+)([上下]?)$/);
    if (!m) return null;
    return { book: m[1], chapter: parseInt(m[2], 10), verse: parseInt(m[3], 10), suffix: m[4] };
  }

  function _expandRef(p) {
    var full = _BN[p.book] || p.book;
    var chWord = _PIAN[p.book] ? '篇' : '章';
    // verse 为 0 表示整章引用，不读节数
    if (p.verse === 0) return full + _numToCN(p.chapter) + chWord;
    return full + _numToCN(p.chapter) + chWord + _numToCN(p.verse) + '节' + (p.suffix || '');
  }

  // 解析跨章引用 如 启1:9-2:1（由 expandCnRefs 的 F1x 格式产生）
  function _parseCrossRef(ref) {
    ref = (ref || '').trim();
    var m = ref.match(/^([^\d:]{1,3})(\d+):(\d+)([上下]?)-(\d+):(\d+)([上下]?)$/);
    if (!m) return null;
    return {
      book: m[1],
      ch1: parseInt(m[2], 10), v1: parseInt(m[3], 10), s1: m[4],
      ch2: parseInt(m[5], 10), v2: parseInt(m[6], 10), s2: m[7]
    };
  }

  function _expandCrossRef(p) {
    var full = _BN[p.book] || p.book;
    var chWord = _PIAN[p.book] ? '篇' : '章';
    var from = full + _numToCN(p.ch1) + chWord + _numToCN(p.v1) + '节' + (p.s1 || '');
    var to = (p.ch1 !== p.ch2 ? _numToCN(p.ch2) + chWord : '') + _numToCN(p.v2) + '节' + (p.s2 || '');
    return from + '至' + to;
  }

  // 将逗号分隔的 data-refs 字符串展开为朗读文本
  // 同书同章连续节 → 用「至」压缩；其余逐条列出
  // 支持跨章引用格式（如 启1:9-2:1 → 启示录一章九节至二章一节）
  function expandDataRefs(refs) {
    if (!refs) return '';
    var parts = (refs + '').split(',').map(function (r) { return r.trim(); }).filter(Boolean);
    if (!parts.length) return '';
    var result = [], i = 0;
    while (i < parts.length) {
      // 跨章引用（如 启1:9-2:1）：单独展开，不参与同章合并
      var cr = _parseCrossRef(parts[i]);
      if (cr) { result.push(_expandCrossRef(cr)); i++; continue; }
      var p = _parseRef(parts[i]);
      if (!p) { result.push(parts[i]); i++; continue; }
      // 整章引用（verse=0）不参与范围合并，直接单条输出
      if (p.verse === 0) { result.push(_expandRef(p)); i++; continue; }
      var j = i + 1;
      while (j < parts.length) {
        // 若下一个是跨章引用，停止合并
        if (_parseCrossRef(parts[j])) break;
        var q = _parseRef(parts[j]);
        if (!q || q.book !== p.book || q.chapter !== p.chapter) break;
        j++;
      }
      if (j === i + 1) {
        result.push(_expandRef(p));
      } else {
        var last = _parseRef(parts[j - 1]);
        result.push(_expandRef(p) + '至' + _numToCN(last.verse) + '节' + (last.suffix || ''));
      }
      i = j;
    }
    return result.join('，');
  }

  // 剥除 CN 静态经文块正文开头的显示前缀（如「加二20　」「十一29　」「约一12～13　」）。
  // 该前缀与 朗读稿前置的展开引用（如「加拉太书二章二十节」）语义重复，
  // 不剥会双读。形态来自真实数据全量（124 块）：
  //   可选[书缩写+中文数字章] + 阿拉伯节号 + 可选范围尾(～/~) + 可选上/下 + 全角/半角空格
  // 必须含阿拉伯数字节号且后跟空白，普通中文正文不会命中（防误伤）。
  var _CN_REF_PREFIX_RE = /^[一-龥]{0,6}\d+(?:[～~]\d+)?[上下]?[\u3000 ]/;
  function stripCnRefPrefix(text) {
    return (text || '').replace(_CN_REF_PREFIX_RE, '');
  }

  function clearStoredProgress(key) {
    if (!key) return;
    try { localStorage.removeItem(key); } catch (e) {}
  }

  // 中文缩写 → 英文全名（EN 展开用；键与 _BN 一致）
  var _BN_EN = {
    '创': 'Genesis', '出': 'Exodus', '利': 'Leviticus', '民': 'Numbers',
    '申': 'Deuteronomy', '书': 'Joshua', '士': 'Judges', '得': 'Ruth',
    '撒上': '1 Samuel', '撒下': '2 Samuel',
    '王上': '1 Kings', '王下': '2 Kings',
    '代上': '1 Chronicles', '代下': '2 Chronicles',
    '拉': 'Ezra', '尼': 'Nehemiah', '斯': 'Esther',
    '伯': 'Job', '诗': 'Psalms', '箴': 'Proverbs', '传': 'Ecclesiastes',
    '歌': 'Song of Songs', '赛': 'Isaiah', '耶': 'Jeremiah',
    '哀': 'Lamentations', '结': 'Ezekiel', '但': 'Daniel',
    '何': 'Hosea', '珥': 'Joel', '摩': 'Amos',
    '俄': 'Obadiah', '拿': 'Jonah', '弥': 'Micah',
    '鸿': 'Nahum', '哈': 'Habakkuk', '番': 'Zephaniah',
    '该': 'Haggai', '亚': 'Zechariah', '玛': 'Malachi',
    '太': 'Matthew', '可': 'Mark', '路': 'Luke',
    '约': 'John', '徒': 'Acts', '罗': 'Romans',
    '林前': '1 Corinthians', '林后': '2 Corinthians',
    '加': 'Galatians', '弗': 'Ephesians', '腓': 'Philippians',
    '西': 'Colossians',
    '帖前': '1 Thessalonians', '帖后': '2 Thessalonians',
    '提前': '1 Timothy', '提后': '2 Timothy',
    '门': 'Philemon', '来': 'Hebrews', '雅': 'James',
    '彼前': '1 Peter', '彼后': '2 Peter',
    '约壹': '1 John', '约贰': '2 John', '约叁': '3 John',
    '犹': 'Jude', '启': 'Revelation', '多': 'Titus'
  };

  // EN 展开单条引用（方案 A「全名+数字」）：Ephesians 4:20 / Ephesians 4（整章）；后缀上/下丢弃
  function _expandRefEN(p) {
    var full = _BN_EN[p.book] || p.book;
    if (p.verse === 0) return full + ' ' + p.chapter;
    return full + ' ' + p.chapter + ':' + p.verse;
  }

  // EN 展开跨章引用：Revelation 1:9 to 2:1（同章也保留两章号，便于聆听理解）
  function _expandCrossRefEN(p) {
    var full = _BN_EN[p.book] || p.book;
    return full + ' ' + p.ch1 + ':' + p.v1 + ' to ' + p.ch2 + ':' + p.v2;
  }

  // EN 版 expandDataRefs：输入仍为中文缩写 refs（与 CN 同格式），仅输出为英文。
  // 合并规则与 CN 完全同构：同书同章连续节 → to 压缩；跨章/整章单条；多条逗号连接。
  function expandDataRefsEN(refs) {
    if (!refs) return '';
    var parts = (refs + '').split(',').map(function (r) { return r.trim(); }).filter(Boolean);
    if (!parts.length) return '';
    // wrapEnRefs 产出的同章范围（如 弗4:20-24，来自 "Eph. 4:20-24"）拆为首末两个端点，
    // 交由下方同书同章合并逻辑压缩为「X to Y」；跨章格式（启1:9-2:1，含冒号）不匹配、不受影响。
    var flat = [];
    for (var k = 0; k < parts.length; k++) {
      var rm = /^([^\d:]{1,3})(\d+):(\d+)[-–](\d+)$/.exec(parts[k]);
      if (rm) {
        flat.push(rm[1] + rm[2] + ':' + rm[3]);
        flat.push(rm[1] + rm[2] + ':' + rm[4]);
      } else {
        flat.push(parts[k]);
      }
    }
    parts = flat;
    var result = [], i = 0;
    while (i < parts.length) {
      var cr = _parseCrossRef(parts[i]);
      if (cr) { result.push(_expandCrossRefEN(cr)); i++; continue; }
      var p = _parseRef(parts[i]);
      if (!p) { result.push(parts[i]); i++; continue; }
      if (p.verse === 0) { result.push(_expandRefEN(p)); i++; continue; }
      var j = i + 1;
      while (j < parts.length) {
        if (_parseCrossRef(parts[j])) break;
        var q = _parseRef(parts[j]);
        if (!q || q.book !== p.book || q.chapter !== p.chapter) break;
        j++;
      }
      if (j === i + 1) {
        result.push(_expandRefEN(p));
      } else {
        var last = _parseRef(parts[j - 1]);
        result.push(_expandRefEN(p) + ' to ' + last.verse);
      }
      i = j;
    }
    return result.join(', ');
  }

  // -- 段落分隔符（段末无终止符时补什么） ---------------------------------------
  // CN 行为逐字节不变：补「。」；EN：补「. 」
  function appendSeparator(lastChar, isEn) {
    if (isEn) {
      return /[.!?;]/.test(lastChar) ? '' : '. ';
    }
    return /[。！？；]/.test(lastChar) ? '' : '。';
  }

  // -- EN 不读规则纯谓词（span 自带文本 + 相邻文本节点上下文） -------------------
  // EN 现实：span 文本形如 "Acts 11:26; 26:28"，不以破折号开头（CN 对照 span 才以 — 开头）；
  // 破折号在前一文本节点尾部（" daily life—"），且 span 后还有文本节点以 ":" 或 "." 开头。
  // 纲目破折号前缀引用不读；括号前缀引用不读；其余正文引用要读。
  // inOutline: 纲目容器判定结果（true/false/unknown=null）。
  function shouldSkipEnRef(spanText, prevText, inOutline) {
    var txt = (spanText || '').trim();
    if (!txt) return true;
    if (/[（(]/.test(txt.charAt(0))) return true;          // span 自带前括号
    // span 自带前导破折号（CN 格式 span 混入 EN 页面）：镜像 CN 规则，仅纲目内不读
    if (/^[\u2014\u2500\-]/.test(txt)) return inOutline === true;
    var prev = (prevText == null) ? '' : String(prevText);
    var prevDash = /[\u2014\u2500\-]\s*$/.test(prev);        // prev 尾部破折号（可跨空白）
    var prevParen = /[（(]\s*$/.test(prev);                  // prev 尾部前括号
    if (prevParen) return true;                              // 括号前缀：无条件不读
    if (prevDash) {
      if (inOutline === null) return true;                   // 纲目未知 → 保守不读
      return !!inOutline;                                    // 仅纲目内不读
    }
    return false;
  }

  // -- EN 切句（模块层纯函数）：按英文终止符（.!?;）切分，每句作为独立 utterance ----------
  function splitBySentenceEN(text) {
    var result = [];
    var re = /[^.!?;]*[.!?;]/g;
    var m, last = 0;
    while ((m = re.exec(text)) !== null) {
      var s = m[0];
      if (s.trim()) result.push(s);
      last = re.lastIndex;
    }
    if (last < text.length) {
      var tail = text.slice(last).trim();
      if (tail) result.push(text.slice(last));
    }
    return result.length > 0 ? result : [text];
  }

  function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }
  var tts = window.SharedTTS;
  var dispose = null;

  // 仅在副本展开经文、移除脚注和控件。真实节点保留事件、选区和搜索标记，
  // 朗读只向它注入 cx-tts-active。副本失去了祖先，须在原节点上补判纲目上下文。
  function readElement(el, isEn) {
    var clone = el.cloneNode(true);
    var block = el.classList.contains('scripture-block-static');
    var outline = '.outline-section, .outline-item, [class*="section-level"]';
    var inOutline = !!el.closest(outline);
    var expand = isEn ? expandDataRefsEN : expandDataRefs;
    clone.querySelectorAll('.scripture-ref[data-refs]').forEach(function (ref) {
      var txt = ref.textContent.trim();
      var prev = ref.previousSibling;
      var prefix = prev && prev.nodeType === 3 ? prev.nodeValue : '';
      var isOutlineRef = inOutline || !!ref.closest(outline);
      var skip = isEn ? shouldSkipEnRef(txt, prefix, isOutlineRef)
        : (/^[（(]/.test(txt) || (isOutlineRef && /^[—─-]/.test(txt)));
      if (skip) {
        if (isEn && prefix) prev.nodeValue = prefix.replace(/[—─-]\s*$/, '');
        ref.remove();
        return;
      }
      var expanded = expand(ref.getAttribute('data-refs'));
      if (expanded) ref.replaceWith(document.createTextNode(expanded));
    });
    if (block) {
      clone.querySelectorAll('sup').forEach(function (s) { s.remove(); });
      var raw = clone.textContent;
      var body = raw.slice(raw.indexOf('\t') + 1);
      // 英文正文已有可读前缀。中文用展开引用替换显示前缀，防止双读。
      if (isEn) return body;
      var citation = expandDataRefs(el.getAttribute('data-refs'));
      return citation ? citation + '\t' + stripCnRefPrefix(body) : raw;
    }
    if (!el.matches('.chapter-title, .scripture')) {
      clone.querySelectorAll('button, .scripture-content, .verse-line, .scripture-ref').forEach(function (s) { s.remove(); });
    }
    return clone.textContent;
  }

  function buildDocument(getElements, lang) {
    var isEn = lang.indexOf('en') === 0;
    var parts = [];
    getElements().forEach(function (seg) {
      var text = processText(readElement(seg.el, isEn), isEn);
      if (!text) return;
      var prev = parts[parts.length - 1];
      parts.push({ anchor: seg.el, text: text, separator: prev ? appendSeparator(prev.text.slice(-1), isEn) : '' });
    });
    return tts.buildDocument(parts, lang);
  }

  function pref(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function savePref(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
  }

  function init(options) {
    if (dispose) dispose();
    var getElements = options && typeof options.getElements === 'function' ? options.getElements : null;
    if (!getElements) return;
    // 朗读进度持久化 key：'cx_speech:{batchPath}/{chapterNum}/{viewType}'，null=不持久化
    var storageKey = options && typeof options.storageKey === 'string' && options.storageKey ? options.storageKey : null;
    var lang  = (options && options.lang)  || 'zh-CN';
    // 锁屏/通知栏：title = 篇章标题（大字），artist = 训练名（副标题小字）
    // document.title 只含 "第X篇 - 类型"，训练名从 base.html 里的 meta[name=training-title] 读取
    var _pageTitleRaw = document.title || '';
    var _trainingMeta = document.querySelector('meta[name="training-title"]');
    var title  = (options && options.title)  || _pageTitleRaw  || '晨读 · 朗读';
    var artist = (options && options.artist) ||
                 (_trainingMeta ? _trainingMeta.getAttribute('content') : '') || '';

    var controlsDiv   = byId('bottomControlBar') || byId('speechControls');
    var playPauseBtn  = byId('playPauseBtn');
    var loopBtn       = byId('loopBtn');
    var rateSelect    = byId('rateSelect');
    var speechTime    = byId('speechTime');
    var progressBar   = byId('progressBar');

    if (!playPauseBtn || !rateSelect || !speechTime || !progressBar || !controlsDiv) return;

    function showUnsupported(message) {
      playPauseBtn.style.display = 'none';
      progressBar.style.display  = 'none';
      rateSelect.style.display   = 'none';
      speechTime.textContent     = message;
      speechTime.style.color     = '#999';
      speechTime.style.fontSize  = '11px';
      speechTime.style.textAlign = 'center';
      var ps = speechTime.parentElement;
      if (ps) { ps.style.justifyContent = 'center'; ps.style.alignItems = 'center'; }
    }

    controlsDiv.style.display = 'flex';

    // 翻天复用控件，cancel 只停止播放；切视图或重复 init 才释放整组监听。
    var cleanup = [];
    function bind(target, type, fn, opts) {
      target.addEventListener(type, fn, opts);
      cleanup.push(function () { target.removeEventListener(type, fn, opts); });
    }
    function teardown() {
      if (dispose !== teardown) return;
      dispose = null;
      cleanup.forEach(function (fn) { fn(); });
      window.CXSpeech.cancel = function () {};
      window.CXSpeech.restoreProgress = null;
      window.CXSpeech.getState = function () { return 'idle'; };
      delete window.CXSpeech._internals.debugDump;
    }
    dispose = teardown;
    bind(window, 'hashchange', teardown);
    bind(window, 'beforeunload', teardown);
    cleanup.push(tts.whenReady(function (engine) {
      if (dispose !== teardown || !progressBar.isConnected) return;
      if (!engine.supported) {
        showUnsupported(engine.isNative ? '朗读插件未就绪' : '朗读暂不可用');
        return;
      }

      playPauseBtn.style.display = progressBar.style.display = rateSelect.style.display = '';
      speechTime.style.fontSize = speechTime.style.textAlign = '';
      var playIcon  = playPauseBtn.querySelector('.play-icon');
      var pauseIcon = playPauseBtn.querySelector('.pause-icon');

      var _prevTTSEl        = null; // 当前高亮元素
      var hadClassAttribute = false;
      var _scrollFollowEnabled = true; // 高亮自动滚动跟随开关：用户手动滚动离开高亮区后暂停，滑回高亮区自动恢复
      var _progScrollUntil = 0;        // 程序滚动（scrollIntoView 平滑）期间的时间窗口，scroll 事件据此区分程序/用户滚动
      var _progScrollStarted = 0;      // 程序滚动开始时刻，窗口延长不超过 1200ms 防长滚动误吞用户拖动
      var _followTouchX = 0, _followTouchY = 0; // touchstart 记录，touchmove 判断垂直拖动
      var _followTouchActive = false;  // 手指是否还在屏上：拖动期间跳过 scroll 恢复评估
      var isLooping = pref('speechLoop') === '1';
      var savedRate = pref('speechRate');
      if (savedRate && Array.prototype.some.call(rateSelect.options, function (o) { return o.value === savedRate; })) {
        rateSelect.value = savedRate;
      }
      function rate() { return Number(rateSelect.value) || 0.5; }

      function updateControls(s) {
        var playing = (s === 'playing');
        var paused  = (s === 'paused');
        if (playIcon && pauseIcon) {
          playIcon.style.display  = playing ? 'none'   : 'inline';
          pauseIcon.style.display = playing ? 'inline' : 'none';
        }
        // paused 状态添加视觉提示：让用户知道点播放会从暂停位置继续而非从头开始
        playPauseBtn.classList.toggle('cx-paused', paused);
        playPauseBtn.title = playing ? '暂停' : (paused ? '继续' : '播放');
        playPauseBtn.setAttribute('aria-label', playPauseBtn.title);
      }

      function updateLoopButton() {
        if (!loopBtn) return;
        loopBtn.classList.toggle('active', isLooping);
        loopBtn.setAttribute('aria-pressed', String(isLooping));
        if (isLooping) {
          loopBtn.innerHTML = (window.CX_ICON ? window.CX_ICON('repeat-1') : '循环');
          loopBtn.title = '循环播放当前页面（已开启）';
          loopBtn.setAttribute('aria-label', '循环播放当前页面（已开启）');
        } else {
          loopBtn.innerHTML = (window.CX_ICON ? window.CX_ICON('repeat') : '循环');
          loopBtn.title = '循环播放当前页面（未开启）';
          loopBtn.setAttribute('aria-label', loopBtn.title);
        }
      }

      function setTTSHighlight(el) {
        if (_prevTTSEl === el) return;
        if (_prevTTSEl) {
          _prevTTSEl.classList.remove('cx-tts-active');
          if (!hadClassAttribute && !_prevTTSEl.className) _prevTTSEl.removeAttribute('class');
        }
        _prevTTSEl = el;
        if (el) {
          hadClassAttribute = el.hasAttribute('class');
          el.classList.add('cx-tts-active');
          // 自动滚动跟随：用户手动滚动离开高亮区后暂停（_scrollFollowEnabled=false），
          // 滑回高亮区域（scroll 监听检测高亮回到视口）自动恢复；
          // _progScrollUntil 标记供 scroll 监听区分程序滚动/用户滚动。
          if (_scrollFollowEnabled) {
            _progScrollStarted = Date.now();
            _progScrollUntil = _progScrollStarted + 600;
            try { el.scrollIntoView({behavior: 'smooth', block: 'nearest'}); } catch(e) {}
          }
        }
      }

      var doc, page, day, startChar, startPct, latest, savedChar;
      var preparedDoc = null, lastSavedAt = 0, noticeUntil = 0;
      var batteryDialog, batteryCheck;
      var player = tts.create({
        onState: function (state, reason) {
          updateControls(state);
          if (state === 'idle') {
            if (reason === 'finished') clearStoredProgress(storageKey);
            else saveProgress();
            resetPreview();
          } else {
            if (state === 'paused') saveProgress();
            updateUsage(state === 'playing' && isNative());
          }
        },
        onProgress: function (p) {
          var changed = !latest || latest.engine !== p.engine;
          latest = p;
          if (changed) updateUsage(player.getState() === 'playing' && isNative());
          // Web 逐词回调只定期落盘，暂停、拖动、隐藏和离页时另行提交最新断点。
          if (p.confirmed !== savedChar && (player.getState() === 'paused' || p.confirmed < savedChar ||
              Date.now() - lastSavedAt >= 2000)) saveProgress();
          if (_seekPending) return;
          progressBar.value = String(p.percent);
          showTime(p.posMs / 1000, p.totalMs / 1000);
          highlight(p.segmentIndex);
        },
        onError: function (message) {
          speechTime.style.color = '#d9534f';
          speechTime.textContent = message;
        },
        onNotice: function (message) {
          noticeUntil = Date.now() + 3000;
          speechTime.textContent = message;
        }
      });

      function isNative() { return latest ? latest.engine === 'native' : engine.useNativeTTS; }

      function updateUsage(playing) {
        try {
          if (window.CXUsage && window.CXUsage.setSpeechPlaying) window.CXUsage.setSpeechPlaying(playing);
        } catch (e) {}
      }

      function showTime(pos, total) {
        if (Date.now() < noticeUntil && !_seekPending) return;
        speechTime.style.color = '';
        speechTime.textContent = tts.formatTime(pos) + ' / ' + tts.formatTime(total);
      }

      function highlight(index) {
        var seg = doc && doc.segments[index];
        setTTSHighlight(seg ? seg.anchor : null);
      }

      function resetPreview() {
        batteryCheck = null;
        if (batteryDialog) batteryDialog.close();
        batteryDialog = null;
        updateUsage(false);
        setTTSHighlight(null);
        _scrollFollowEnabled = true;
        _progScrollUntil = 0;
        _seekPending = _seekDragging = false;
        latest = startChar = savedChar = null;
        startPct = 0;
        progressBar.value = '0';
        lastSavedAt = noticeUntil = 0;
        showTime(0, 0);
      }

      // 选择天页前不回退到第一天；renderer.showPage 会在 is-active 就绪后调用 restoreProgress。
      // day 绑定本次文稿而不是写入时的 DOM，防止换页后把上一页的断点记到新一天。
      function ensureDocument() {
        var active = document.querySelector('.day-page.is-active');
        if (!active && document.querySelector('.pages-container .day-page')) return false;
        if (!doc || page !== active || !doc.text) {
          page = active;
          day = active ? parseInt(active.getAttribute('data-page'), 10) : null;
          doc = buildDocument(getElements, lang);
          startChar = null;
          startPct = 0;
        }
        return !!doc.text;
      }

      function saveProgress() {
        if (!storageKey || !doc || !latest) return;
        var p = player.getProgress() || latest;
        if (!p || !Number.isInteger(p.confirmed) || p.confirmed === savedChar || p.confirmed >= doc.text.length) return;
        // 新会话未读出任何字时，不要用 0 覆盖其他天的断点；主动回拖到 0 仍会保存。
        if (!p.confirmed && savedChar == null && !startPct) return;
        savedChar = p.confirmed;
        lastSavedAt = Date.now();
        savePref(storageKey, JSON.stringify({
          confirmed: savedChar, total: doc.text.length, lang: lang,
          pct: savedChar * 100 / doc.text.length, day: day, ts: lastSavedAt
        }));
      }

      function _previewSeek(pct) {
        var total = ensureDocument() ? tts.estimateSeconds(doc.text, rate()) : 0;
        showTime(total * pct / 100, total);
      }

      function restoreProgress() {
        if (!progressBar.isConnected || player.getState() !== 'idle' || _seekPending || !ensureDocument()) return;
        var saved;
        try { saved = storageKey && JSON.parse(pref(storageKey)); } catch (e) {}
        startChar = null;
        startPct = 0;
        if (saved && (saved.day == null || saved.day === day)) {
          if (Number.isInteger(saved.confirmed) && saved.confirmed >= 0 && saved.confirmed < doc.text.length &&
              (!saved.total || saved.total === doc.text.length) && (!saved.lang || saved.lang === lang)) {
            startChar = saved.confirmed;
            startPct = startChar * 100 / doc.text.length;
          } else if (typeof saved.pct === 'number' && saved.pct > 0 && saved.pct < 100) {
            startPct = saved.pct;
          }
        }
        progressBar.value = String(startPct);
        _previewSeek(startPct);
        // 恢复时只标记，不改变书签或手动滚动位置。
        _scrollFollowEnabled = false;
        highlight(startPct ? tts.segmentAt(doc, startChar == null ? Math.floor(doc.text.length * startPct / 100) : startChar) : -1);
        _scrollFollowEnabled = true;
        if (engine.useNativeTTS && options.preSynthesize !== false && !startPct && preparedDoc !== doc) {
          preparedDoc = doc;
          player.prepare({ document: doc, rate: rate() });
        }
      }

      function cancel() {
        if (player.getState() === 'idle') {
          if (preparedDoc) player.stop(); // 使尚在等待能力探测的 prepare 作废
          preparedDoc = null;
          resetPreview();
        }
        else {
          saveProgress();
          player.stop();
        }
      }

      // 权限提示不参与引擎选路或启动，旧页面的异步结果不能弹出对话框。
      function checkBattery() {
        var plugin = engine.useNativeTTS && tts.getNative();
        if (!plugin || !plugin.isBatteryOptimizationIgnored || !window.CX || !window.CX.openDialog) return;
        var check = batteryCheck = plugin.isBatteryOptimizationIgnored();
        check.then(function (r) {
          if (check !== batteryCheck || r.ignored || !plugin.requestIgnoreBatteryOptimization) return;
          var dlg = batteryDialog = window.CX.openDialog({
            id: 'cxSpeechBattery',
            html: '<div class="cx-dialog"><div class="cx-dialog-title">允许后台朗读</div>' +
              '<div class="cx-dialog-desc">息屏或切换 App 时，电池优化可能中断朗读。<br>' +
              '点击“立即开启”后，请在系统确认框中选择“允许”。若未出现，可在 App 详情页的电池选项中手动设置。</div>' +
              '<div class="cx-dialog-actions"><button class="cx-dialog-cancel">稍后再说</button>' +
              '<button class="cx-dialog-confirm">立即开启</button></div></div>',
            onClose: function () { batteryDialog = null; }
          });
          if (!dlg) return;
          dlg.mask.querySelector('.cx-dialog-cancel').addEventListener('click', dlg.close);
          dlg.mask.querySelector('.cx-dialog-confirm').addEventListener('click', function () {
            dlg.close();
            plugin.requestIgnoreBatteryOptimization().catch(function () {});
          });
        }).catch(function () {});
      }

      // -- Seekbar events -----------------------------------------------------
      // 拖动定位：自己按触点横坐标换算百分比（不依赖原生 range 的默认拖拽行为）。
      // Android WebView 上原生滑块对触摸响应不可靠（尤其细轨道），表现为「拖不动」；
      // 统一用 touch/mouse 事件驱动，按下即跟手，松手才真正跳转。
      var _seekPending  = false;
      var _seekDragging = false;  // 指针是否仍按在进度条上
      var SEEKBAR_THUMB = 16;     // 与 CSS 中滑块直径一致

      // 触点横坐标 → 百分比（扣除滑块半径，让滑块中心与手指对齐）
      function _pctAtClientX(clientX) {
        var rect = progressBar.getBoundingClientRect();
        if (!rect.width) return 0;
        var usable = Math.max(1, rect.width - SEEKBAR_THUMB);
        return clamp(((clientX - rect.left - SEEKBAR_THUMB / 2) / usable) * 100, 0, 100);
      }

      function _beginSeek() {
        _seekDragging = true; _seekPending = true;
      }

      function _applySeekPct(pct) {
        progressBar.value = String(pct);
        _previewSeek(pct);
      }

      function _endSeek() {
        if (!_seekDragging && !_seekPending) return;
        _seekDragging = false;
        commitSeek();
      }

      function commitSeek() {
        if (!_seekPending) return;
        _seekPending = false;
        var pct = clamp(Number(progressBar.value) || 0, 0, 100);
        if (player.getState() !== 'idle') {
          player.seek(pct);
          if (player.getState() !== 'idle') saveProgress();
          return;
        }
        if (!ensureDocument()) return;
        startChar = null;
        startPct = pct;
        _previewSeek(pct);
        highlight(tts.segmentAt(doc, Math.floor(doc.text.length * pct / 100)));
      }

      bind(progressBar, 'touchstart', function (e) {
        if (!e.touches || !e.touches.length) return;
        _beginSeek();
        _applySeekPct(_pctAtClientX(e.touches[0].clientX));
      }, { passive: true });
      bind(progressBar, 'touchmove', function (e) {
        if (!_seekDragging || !e.touches || !e.touches.length) return;
        if (e.cancelable) e.preventDefault();  // 拖进度条时不滚动页面
        _applySeekPct(_pctAtClientX(e.touches[0].clientX));
      }, { passive: false });
      // 纯点按（无 touchmove）时，真机浏览器会按 Touch Events 规范在 touchend 后
      // 补发兼容鼠标事件（mousedown→mouseup→click），它们会二次进入本层 seek 流程：
      // 播放中双重重启（句子开头读两遍）、idle 重复写恢复点。touchend 上 preventDefault
      // 可从规范层面抑制补发（元素级监听默认非 passive，允许 preventDefault）。
      bind(progressBar, 'touchend', function (e) {
        if (e.cancelable) e.preventDefault();
        _endSeek();
      });
      bind(progressBar, 'touchcancel', _endSeek);

      bind(progressBar, 'mousedown', function (e) {
        if (e.button != null && e.button !== 0) return;
        _beginSeek();
        _applySeekPct(_pctAtClientX(e.clientX));
      });
      bind(progressBar, 'mousemove', function (e) {
        if (!_seekDragging || !(e.buttons & 1)) return;
        _applySeekPct(_pctAtClientX(e.clientX));
      });
      bind(progressBar, 'mouseup', _endSeek);
      bind(progressBar, 'input', function () {
        // 键盘方向键等没有 touchstart/mousedown 的场景也视为拖动
        if (!_seekPending) _beginSeek();
        _applySeekPct(clamp(Number(progressBar.value) || 0, 0, 100));
      });
      // change 兜底：原生滑块/键盘在松手（弹起）时提交
      bind(progressBar, 'change', _endSeek);
      // 鼠标在进度条外松手也要结束拖动态，否则进度条会一直停在预览值
      bind(document, 'mouseup', _endSeek);
      bind(playPauseBtn, 'click', function () {
        if (player.getState() === 'playing') return player.pause();
        if (player.getState() === 'paused') return player.resume();
        if (!ensureDocument()) return;
        var request = { document: doc, title: title, artist: artist, rate: rate(), loop: isLooping, percent: startPct };
        if (startChar != null) request.startChar = startChar;
        setTTSHighlight(null);
        _scrollFollowEnabled = true;
        preparedDoc = null;
        player.play(request);
        if (player.getState() === 'playing') checkBattery();
      });
      bind(rateSelect, 'change', function () {
        savePref('speechRate', rateSelect.value);
        if (player.getState() === 'idle') _previewSeek(startPct);
        else player.setRate(rate());
      });
      if (loopBtn) bind(loopBtn, 'click', function () {
        isLooping = !isLooping;
        savePref('speechLoop', isLooping ? '1' : '0');
        updateLoopButton();
        if (player.getState() !== 'idle') player.setLoop(isLooping);
      });
      bind(document, 'visibilitychange', function () {
        if (document.visibilityState !== 'hidden' || player.getState() === 'idle') return;
        if (isNative()) saveProgress();
        else cancel();
      });

      // -- 高亮滚动跟随：用户手动滚动打断，滑回高亮区自动恢复 ----------------------
      // 程序滚动（scrollIntoView 平滑）期间产生的 scroll 事件不算用户滚动；
      // 用户垂直拖动/滚轮立即暂停跟随（避免与手指滚动打架，横向翻页手势不受影响）；
      // 手指离开后 scroll 事件评估当前高亮是否回到视口内：回到 → 恢复跟随，
      // 之后下一句高亮不在屏幕中时由 setTTSHighlight 自动滚入。
      bind(document, 'touchstart', function (e) {
        if (e.touches && e.touches.length) {
          _followTouchX = e.touches[0].clientX;
          _followTouchY = e.touches[0].clientY;
          _followTouchActive = true;
        }
      }, {passive:true});
      bind(document, 'touchmove', function (e) {
        if (!e.touches || !e.touches.length) return;
        var dy = e.touches[0].clientY - _followTouchY;
        var dx = e.touches[0].clientX - _followTouchX;
        // 垂直拖动 = 滚动意图：立即暂停跟随（横向晨读翻页手势 dy 占比小，不受影响）
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) _scrollFollowEnabled = false;
      }, {passive:true});
      bind(document, 'touchend', function () { _followTouchActive = false; }, {passive:true});
      bind(document, 'touchcancel', function () { _followTouchActive = false; }, {passive:true});
      bind(window, 'wheel', function () { _scrollFollowEnabled = false; }, {passive:true});
      bind(window, 'scroll', function () {
        var now = Date.now();
        if (now < _progScrollUntil && now - _progScrollStarted < 1200) { _progScrollUntil = now + 400; return; } // 程序滚动进行中
        if (now < _progScrollUntil) return; // 程序滚动超时兜底（防长平滑滚动期间误判用户拖动）
        if (_followTouchActive) return;     // 手指还在屏上，拖动期间的评估交给 touchmove/松手后
        if (!_prevTTSEl || !_prevTTSEl.isConnected) return;
        if (player.getState() === 'idle') return;
        var r = _prevTTSEl.getBoundingClientRect();
        if (r.bottom > 0 && r.top < window.innerHeight) _scrollFollowEnabled = true; // 高亮回到视口 → 恢复跟随
      }, {passive:true});
      cleanup.push(function () {
        cancel();
        player.destroy();
      });
      window.CXSpeech.getState = function () { return player.getState(); };
      window.CXSpeech.cancel = cancel;
      window.CXSpeech.restoreProgress = restoreProgress;
      // build / restore 两个历史诊断入口现在共用一份稿件，快照不暴露 DOM 节点。
      window.CXSpeech._internals.debugDump = function () {
        var snapshot = doc || buildDocument(getElements, lang);
        return {
          fullText: snapshot.text,
          segMap: snapshot.segments.map(function (s) {
            return { start: s.start, end: s.end, speakText: s.text, cls: String(s.anchor.className || s.anchor.tagName).slice(0, 60) };
          })
        };
      };
      updateControls('idle');
      updateLoopButton();
      resetPreview();
      restoreProgress();
    }));
  }

  window.CXSpeech = window.CXSpeech || {};
  window.CXSpeech.init = init;
  window.CXSpeech.destroy = function () { if (dispose) dispose(); };

  // 供单元测试（node --test）访问内部纯函数；生产代码请勿依赖
  window.CXSpeech._internals = {
    processText: processText,
    expandDataRefs: expandDataRefs,
    expandDataRefsEN: expandDataRefsEN,
    appendSeparator: appendSeparator,
    splitBySentenceEN: splitBySentenceEN,
    shouldSkipEnRef: shouldSkipEnRef,
    stripCnRefPrefix: stripCnRefPrefix,
    clearStoredProgress: clearStoredProgress
  };

  window.CXSpeech.getState = function () { return 'idle'; };
  window.CXSpeech.isSpeaking = function () { return window.CXSpeech.getState() !== 'idle'; };
  window.CXSpeech.cancel = function () {};
  window.CXSpeech.restoreProgress = null;
  window.CXSpeech.getDiagnostics = tts.getDiagnostics;
  window.CXSpeech._diag = tts.diagnostics;
  window.CXSpeech._setDiag = function (patch) { Object.assign(tts.diagnostics, patch); };
})();
