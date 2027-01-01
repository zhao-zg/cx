/*!
 * ref-detector.js — 中文经文引用检测与包裹
 * 将 section.title / paragraph 中的经文引用括号、破折号引用
 * 包裹为 <span class="scripture-ref" data-refs="...">
 *
 * 对应 Python: HTMLGenerator._wrap_scripture_ref + ImprovedParser._expand_cn_scripture_refs
 *
 * 注意：JSON 中已由 Python 预计算 ctx_scripture（每节初始上下文）、
 * feeding_refs（喂养经文 data-refs）、morning_feeding_contexts 等，
 * 本模块只需做文字渲染层的包裹。
 *
 * 本版以 bible 项目（G:\project\github\bible）的 ref-detector.js 为基座，
 * 回植 cx 项目独有的增强（MAX_CHAPTERS 章数上限校验、占位零处理、
 * _ctxBookAllowed 裸书名上下文白名单、ctx-book 隐形 span、scanCtx 精细
 * 回退、_parenHasCh 括号显式章推进、_isBarePian 省书名篇过滤）。
 *
 * 暴露: window.CXRef
 *   .wrapRefs(text, ctxStr, opts)  → HTML string（opts.lockBook 锁定注解上下文书卷）
 *   .escHtml(text)                 → escaped string
 */
(function (win) {
  'use strict';

  // ── 书卷名映射（完整名 / 别名 → 缩写） ────────────────────────────────
  var FULL_BOOK_MAP = {
    '创世记':'创','出埃及记':'出','利未记':'利','民数记':'民','申命记':'申',
    '约书亚记':'书','士师记':'士','路得记':'得',
    '撒母耳记上':'撒上','撒母耳记下':'撒下',
    '列王纪上':'王上','列王纪下':'王下',
    '历代志上':'代上','历代志下':'代下',
    '以斯拉记':'拉','尼希米记':'尼','以斯帖记':'斯',
    '约伯记':'伯','诗篇':'诗','箴言':'箴','传道书':'传','雅歌':'歌',
    '以赛亚书':'赛','耶利米书':'耶','耶利米哀歌':'哀',
    '以西结书':'结','但以理书':'但',
    '何西阿书':'何','约珥书':'珥','阿摩司书':'摩','俄巴底亚书':'俄',
    '约拿书':'拿','弥迦书':'弥','那鸿书':'鸿','哈巴谷书':'哈',
    '西番雅书':'番','哈该书':'该','撒迦利亚书':'亚','玛拉基书':'玛',
    '马太福音':'太','马可福音':'可','路加福音':'路','约翰福音':'约',
    '马太':'太','马可':'可','路加':'路','约翰':'约',
    '行传':'徒','哀歌':'哀','雅各':'雅',
    '使徒行传':'徒','罗马书':'罗','罗马':'罗',
    '哥林多前书':'林前','哥林多后书':'林后',
    '加拉太书':'加','以弗所书':'弗','腓立比书':'腓','歌罗西书':'西',
    '帖撒罗尼迦前书':'帖前','帖撒罗尼迦后书':'帖后',
    '提摩太前书':'提前','提摩太后书':'提后',
    '腓利门书':'门','希伯来书':'来','雅各书':'雅',
    '彼得前书':'彼前','彼得后书':'彼后',
    '约翰壹书':'约壹','约翰贰书':'约贰','约翰叁书':'约叁',
    '约翰一书':'约壹','约翰二书':'约贰','约翰三书':'约叁',
    '犹大书':'犹','启示录':'启','提多书':'多',
    // 省略「书/记/传」字的3字简称
    '但以理':'但','以西结':'结','以赛亚':'赛','耶利米':'耶','出埃及':'出',
    '何西阿':'何','阿摩司':'摩','俄巴底亚':'俄',
    '约拿':'拿','弥迦':'弥','那鸿':'鸿','哈巴谷':'哈',
    '西番雅':'番','哈该':'该','撒迦利亚':'亚','玛拉基':'玛',
    '腓立比':'腓','以弗所':'弗','歌罗西':'西','加拉太':'加'
  };

  // 将文本中完整书名替换为缩写（从长到短）
  var _sortedFullNames = Object.keys(FULL_BOOK_MAP).sort(function(a,b){return b.length-a.length;});

  // 中文数字 → 整数
  function cnToInt(s) {
    if (!s) return 0;
    var UNITS = {一:1,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
    // 占位零「零/〇/○」：递归切出的「零九」等先剥除前导零（一百零九 → 109）
    s = s.replace(/^[零〇○]+/, '');
    if (!s) return 0;
    if (s === '十') return 10;
    if (s.indexOf('百') !== -1) {
      var bi = s.indexOf('百');
      var h = (UNITS[s[bi-1]] || 1) * 100;
      return h + (bi+1 < s.length ? cnToInt(s.slice(bi+1)) : 0);
    }
    if (s.indexOf('十') !== -1) {
      var ti = s.indexOf('十');
      var tens = (ti > 0 ? (UNITS[s[ti-1]] || 1) : 1) * 10;
      return tens + (ti+1 < s.length ? (UNITS[s[ti+1]] || 0) : 0);
    }
    // 缩写两字：三八=38
    if (s.length === 2 && UNITS[s[0]] && UNITS[s[1]]) {
      return UNITS[s[0]] * 10 + UNITS[s[1]];
    }
    // 缩写三字：一一九=119
    if (s.length === 3) {
      var ZERO = {'○':0, '零':0, '〇':0};
      var h3 = UNITS[s[0]], t3 = ZERO.hasOwnProperty(s[1])?0:UNITS[s[1]],
          u3 = ZERO.hasOwnProperty(s[2])?0:UNITS[s[2]];
      if (h3 !== undefined && t3 !== undefined && u3 !== undefined) {
        return h3*100 + t3*10 + u3;
      }
    }
    return UNITS[s] || 0;
  }

  // 66 卷书各章数上限：识别结果与收录数据核对——超限即未收录，判定识别错误（如人名「拿八」→ 拿8:0）
  var MAX_CHAPTERS = {
    '创':50,'出':40,'利':27,'民':36,'申':34,'书':24,'士':21,'得':4,
    '撒上':31,'撒下':24,'王上':22,'王下':25,'代上':29,'代下':36,'拉':10,'尼':13,'斯':10,
    '伯':42,'诗':150,'箴':31,'传':12,'歌':8,
    '赛':66,'耶':52,'哀':5,'结':48,'但':12,
    '何':14,'珥':3,'摩':9,'俄':1,'拿':4,'弥':7,'鸿':3,'哈':3,'番':3,'该':2,'亚':14,'玛':4,
    '太':28,'可':16,'路':24,'约':21,'徒':28,
    '罗':16,'林前':16,'林后':13,'加':6,'弗':6,'腓':4,'西':4,'帖前':5,'帖后':3,'提前':6,'提后':4,'多':3,'门':1,'来':13,'雅':5,'彼前':5,'彼后':3,'约壹':5,'约贰':1,'约叁':1,'犹':1,
    '启':22
  };

  // 章号有效性：b 为空 → false；b 不在 66 卷表内（未知书卷）→ 回退旧的 ≤150 兼容行为
  function chapterValid(b, c) {
    if (!b || !c) return false;
    var max = MAX_CHAPTERS[b];
    if (max === undefined) return c >= 1 && c <= 150;
    return c >= 1 && c <= max;
  }

  // 裸书名上下文更新（ctx-book）的白名单：
  // 仅当书卷名以「书/记/篇/福音」结尾（如「约拿书」「马太福音」「诗篇」），
  // 或是几乎专指书卷的无后缀名词（箴言/雅歌/行传）时，才允许触发
  // 「后不接章节号的书卷名 → 更新上下文」。
  // 否则（人名如「约拿」「约翰」「马太」，地名如「罗马」、事件如「出埃及」）
  // 不得触发——否则「基督是更大的约拿—十二39～41」会把上下文污染为「拿」，
  // 导致后续相对引用全部解析成拿 12/15/28 章这类不存在的经节。
  var _ctxBookAllowed = (function () {
    var set = {};
    for (var i = 0; i < _sortedFullNames.length; i++) {
      var k = _sortedFullNames[i];
      if (/[书记篇福音]$/.test(k) || k === '箴言' || k === '雅歌' || k === '行传') {
        set[k] = 1;
      }
    }
    return set;
  }());

  // 破折号后引用起始判定（括号内统计式引用如「六次—57」「一次—88」及句尾「—腓四5」共用）
  // 要求破折号后紧接合法经文引用格式，避免 "—耶稣基督…" 中"耶"（耶利米缩写）被误识别：
  //   ① 中文章号 + 数字/中文/章/篇  (一1 / 三章 / 一~二)
  //   ② 书卷缩写 + 数字/中文章号    (弗四5 / 腓4:13)
  //   ③ 阿拉伯章:节               (4:13)
  // 不合法：书卷缩写后接非数字汉字（如"耶稣"→耶+稣，稣不是章节号）
  var DASH_REF_START = /^(?:[一二三四五六七八九十百零][\d一二三四五六七八九十百零章篇~～\-]|[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启](?:前|后|上|下|壹|贰|叁)?[\d一二三四五六七八九十百零]|\d+:\d|\d+(?:[~～\-]\d+)?(?:[、,，]\d+(?:[~～\-]\d+)?)*节)/;

  // 行内章节式引用扫描（嵌在句子中、不在括号/破折号内）
  // 例：马可十一章二十三至二十四节、诗篇一百一十九篇、二十五章十四至三十节、三十七节
  var _INLINE_F5_RE = (function () {
    var CN = '[一二三四五六七八九十百零〇○]+';
    var abbr = '[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启](?:前|后|上|下|壹|贰|叁)?';
    var bookPat = '(?:(?:' + _sortedFullNames.join('|') + '|' + abbr + '))?';
    var bookReq = '(?:' + _sortedFullNames.join('|') + '|' + abbr + ')';
    // versePart: 支持「的第?」连接词前缀、v1节([至到]v2节)? 及 v1([至到]v2)?节 两种格式
    var versePart = '(?:(?:的第?)?' + CN + '节(?:[至到]' + CN + '节)?(?:[上下]半?)?|(?:的第?)?' + CN + '(?:[至到]' + CN + ')?节(?:[上下]半?)?)?';
    // 「篇」是诗篇专属，须有显式「诗」/「诗篇」前缀；其他书卷用「章」
    // 快捷章节格式（bookReq+CN，无「章」字，如「弗四」「启二一」）：
    // 无书卷的裸格式限制为不含「百」；带书卷的格式允许「百」，
    // 由 chapterValid 的章数上限兜底（诗篇 100~150，如「诗篇一百一十九105」）
    var CN_NO_BAI = '[一二三四五六七八九十零〇○]+';
    // 语义引导词后的纯节号列表：「本节和10、18、21」「本节与7、10节」
    // 引导词「本节和/本节与」锚定起始，避免裸数字列表误伤普通文本
    // 节号支持：N、N、N / N~M / N节 等组合；后不跟书卷缩写（否则由其他分支处理）
    var LED_VERSE_LIST = '本节[和与]\\d+(?:[上中下]?|[~～\\-]\\d+[上中下]?)?(?:[、，,]\\d+(?:[上中下]?|[~～\\-]\\d+[上中下]?)?)*节?';
    return new RegExp(
      '(?:(?:诗篇|诗)' + CN + '(?:(?:[至到]|、)' + CN + ')?篇' + versePart
      + '|' + CN + '(?:(?:[至到]|、)' + CN + ')?篇' + versePart   /* 省书名X篇，须在诗篇上下文中由规则5过滤 */
      + '|' + bookPat + '的?第?' + CN + '(?:(?:[至到~～\\-]|、)' + CN + ')*章' + versePart
      + '|第?' + CN + '(?:节(?:[至到]' + CN + '节)?|(?:[至到]' + CN + ')?节)(?:[上下]半?)?'
      + '|(?:犹|门|俄|约贰|约叁)' + CN + '(?:节(?:[至到]' + CN + '节)?|(?:[至到]' + CN + ')?节)(?:[上下]半?)?'
      + '|' + bookReq + CN + '\\d+[~～\\-]' + CN + '\\d+'
      + '|' + bookReq + CN + '(?!书)(?:[~～\\-]' + CN + ')?(?:\\d+[上中下]?(?:[~～\\-]\\d+[上中下]?)?)?节?(?:[上下]半?)?'
      + '|' + bookReq + '(?:' + CN_NO_BAI + '|[1-9]\\d*)标题'      // 无书卷前缀的「中文章+阿拉伯节」相对引用（如「一4」「十四13」「二二17」）
      // 须放在所有 bookReq 分支之后，避免遮蔽带书卷的完整引用
      + '|' + LED_VERSE_LIST
      // 裸跨章区间：中文章1+阿拉伯节1[上中下] ~ 中文章2+阿拉伯节2[上中下]
      // （如「一3~二11」「三1～十一32」「一2下～二3」）；须放在下方「中文章+节」裸引用分支之前，
      // 否则后者会在同一位置先匹配「一3」，把「~二11」留在文本外
      + '|' + CN_NO_BAI + '\\d+[上中下]?[~～\\-]' + CN_NO_BAI + '\\d+[上中下]?'
      + '|' + CN_NO_BAI + '\\d+[上中下]?(?:[~～\\-]\\d+[上中下]?)?'      // 中文章+阿拉伯节（可续接同章阿拉伯节范围，如「一4」「十二4上」「一1~3」）
      + '|\\d+[上中下]?[~～\\-]' + CN_NO_BAI + '\\d+[上中下]?'      // 跨章混合：阿拉伯节1 ~ 中文章2+节2（如「1～十一13」）
        + '|\\d+[上中下]?[~～\\-]\\d+[上中下]?节'      // 纯阿拉伯节范围：「7~22节」「11下~13节」等
      + '|\\d+(?:[、，,]\\d+)*节'      + ')'
      , 'g');
  }());
  function normalizeBookNames(text) {
    for (var i = 0; i < _sortedFullNames.length; i++) {
      var full = _sortedFullNames[i];
      if (text.indexOf(full) !== -1) {
        text = text.split(full).join(FULL_BOOK_MAP[full]);
      }
    }
    return text;
  }

  // 从 ctx 字符串（如"弗4:17"或"腓四13"）提取 {book, chapter}
  function parseCtx(ctxStr) {
    if (!ctxStr) return {book:'', chapter:0};
    var s = normalizeBookNames(ctxStr);
    // 标准格式 book+chapter:verse
    var m = s.match(/^([^\d:]{1,3})(\d+):(\d+)/);
    if (m) return {book: m[1], chapter: parseInt(m[2], 10)};
    // 中文格式 book+中文章
    var CN_CH = '[一二三四五六七八九十百零]+';
    var m2 = s.match(/^([^\d:一二三四五六七八九十百零]{1,3})([\u4e00-\u9fff]+)/);
    if (m2) {
      var ch = cnToInt(m2[2]);
      if (ch) return {book: m2[1], chapter: ch};
    }
    return {book: s, chapter: 0};
  }

  // HTML 转义
  function escHtml(s) {
    return (s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }

// ── 核心：展开单个中文经文引用字符串 → ref 数组 ────────────────────
  // ref_text 例：「腓四5~9,11下~13」「一19~21上」「13」「三章十九节」
  // locked=true（注解上下文）：禁止隐式/跨书卷引用——注解内引用默认指上下文所在书卷，
  // 避免「十二4上」这类章节号被误配到「来」「多」等单字书卷缩写（如 来12:4）
  function expandCnRefs(refText, defBook, defCh, locked) {
    var _lockBook = !!locked;
    refText = normalizeBookNames((refText||'').trim());
    // 全角冒号→半角；去掉尾部标点（：。，；、)）等）
    refText = refText.replace(/：/g, ':').replace(/[\s。，；：:,;)）」』】〗\]]+$/g, '').trim();
    var book = defBook || '', ch = defCh || 0;
    // 入口处的干净上下文（不被括号内显式书卷/「比」的右项污染），
    // 「X比Y」对比引用中 X 的省略书卷继承此 base，而非最近显式书卷（如受者「…比可七2~3，二六17比…」的二六17）
    var baseBook = book, baseCh = ch;
    var lastBook = ''; /* 最近一次显式出现的书卷（供省略书卷的相对引用继承，区分于解析上下文 book） */
    var refs = [];

    // 两字后缀书卷（林前/林后/撒上/撒下 等）
    var TWO_SUFFIX = '(?:前|后|上|下|壹|贰|叁)';
    var BOOK_PAT = '(?:[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启]' + TWO_SUFFIX + '?|[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启])';
    var CN_N = '[一二三四五六七八九十百零〇○]+';
    // Format1: book + 中文章 + 阿拉伯节  e.g. 腓四5 / 腓四5~9 / 腓四5上~9
    var F1 = new RegExp('^(' + BOOK_PAT + ')(' + CN_N + ')(\\d+)([上中下]?)(?:[~～\\-](\\d+)([上中下]?))?$');
    // Format2: 中文章 + 阿拉伯节 (relative)  e.g. 四5 / 四5~9上
    var F2 = new RegExp('^(' + CN_N + ')(\\d+)([上中下]?)(?:[~～\\-](\\d+)([上中下]?))?$');
    // Format3: 纯阿拉伯节（续） e.g. 13 / 13上 / 11下~13 / 24节 / 23~24节 / 17节上 / 17节上半
    var F3 = /^(\d+)([上中下]?)节?([上中下]半?)?(?:[~～\-](\d+)([上中下]?)节?([上中下]半?)?)?$/;
    // Format4: 阿拉伯章:节  e.g. 约壹1:1 / 腓4:13~15
    var F4 = new RegExp('^(' + BOOK_PAT + '?)(\\d+):(\\d+)([上中下]?)(?:[~～\\-](\\d+)([上中下]?))?$');
    // Format1x: book + CN章1 + 阿拉伯节1[上中下] + 范围符 + CN章2 + 阿拉伯节2[上中下] (跨章区间)
    // 书卷可省略（?），省略时回退到上下文 book；端点节可带上/下半修饰（如「一2下～二3」「三4～十一43上」）
    var F1x = new RegExp('^(' + BOOK_PAT + ')?(' + CN_N + ')(\\d+)([上中下]?)[~～\\-](' + CN_N + ')(\\d+)([上中下]?)$');
    // Format5: 中文「章节式」 e.g. 三章十九节 / 三章十九至二十一节 / 约伯记第一章 / 三章十七节上半
    // 「篇」仅匹配诗篇（书卷缩写 诗），其他书卷用「章」；支持「第」做章号前缀
    // 支持「章」与节号之间的「的」连接词，如「一章的一到四节」
    // 支持书卷与章号之间的「的」，如「启示录的二十二章」→「启的二十二章」（normalizeBookNames后）
    // 支持章范围，如「五到七章」→ 整章5-7；亦支持「～」「~」「-」连接（如「五～八章」）
    var F5 = new RegExp('^(' + BOOK_PAT + ')?的?第?(' + CN_N + ')(?:[至到~～\\-](' + CN_N + '))?([章篇])(?:(?:的第?)?(' + CN_N + ')(?:[至到](' + CN_N + '))?节([上下]半?)?)?');
    // Format6: 单章书卷 + 阿拉伯节  e.g. 犹20 / 门10~12 / 俄5
    var SINGLE_BOOK = '(?:犹|门|俄|约贰|约叁)';
    var F6 = new RegExp('^(' + SINGLE_BOOK + ')(\\d+)([上中下]?)(?:[~～\\-](\\d+)([上中下]?))?$');
    // Format10: 单章书卷 + 中文节号  e.g. 犹二十节 / 门十至十二节 / 俄五节
    var F10 = new RegExp('^(' + SINGLE_BOOK + ')(' + CN_N + ')节?([上下]半?)?(?:[至到](' + CN_N + ')节([上下]半?)?)?$');
    // Format7: 纯中文节号（续）e.g. 三十七节 / 三十六至三十七节 / 第三十七节
    var F7 = new RegExp('^第?(' + CN_N + ')节?([上中下]半?)?(?:[至到~～](' + CN_N + ')节([上下]半?)?)?$');
    // Format9: book + CN章/阿拉伯章 + 「标题」  e.g. 诗二二标题 / 诗22标题
    var F9 = new RegExp('^(' + BOOK_PAT + ')(?:(' + CN_N + ')|([1-9]\\d*))标题$');
    // Format8: book + CN_chapter（整章速记，无节号、无"章"字）e.g. 但二 / 弗四 / 腓四～五
    // 书卷可省略（?），省略时回退到上下文 book（如「十二~十六」在罗马书上下文中）
    // 注意：整章范围引用（如「五～八章」中的"五～八"）表示跨多章，不改变上下文书卷/章号，
    //       否则会把后续同卷括号引用错误切到范围末章（如 罗5 上下文中「五～八章…（12，14…）」的 12 会被当成罗8:12）
    var F8 = new RegExp('^(' + BOOK_PAT + ')?(' + CN_N + ')(?:[~～\\-](' + CN_N + '))?$');
    // Format12: 阿拉伯节1 + 范围符 + CN章2 + 阿拉伯节2（跨章，依赖上下文 book+ch）
    // e.g. 「1～十一13」在启10:1上下文中 → 启10:1, 启11:13
    var F12 = new RegExp('^(\\d+)([上中下]?)[~～\\-](' + CN_N + ')(\\d+)([上中下]?)$');

    function emitRange(b, c, v1, m1, v2, m2) {
      v2 = v2 || v1; m2 = m2 || (v2===v1 ? m1 : '');
      for (var v = v1; v <= v2; v++) {
        var mod = v===v1 ? m1 : (v===v2 ? m2 : '');
        refs.push(b + c + ':' + v + (mod||''));
      }
    }

    // 顿号连接多章（「二、三章」「启二、三章」「一、二、三章」）→ 取首末构成范围（「二至三章」「启二至三章」「一至三章」）
    // 必须在 split 之前预处理，否则 split(/、/) 会把「二」和「三章」分开
    refText = refText.replace(
      /([一二三四五六七八九十百零〇○]+)((?:、[一二三四五六七八九十百零〇○]+)+)([章篇])/g,
      function(_, first, rest, zhang) {
        var last = rest.replace(/^.*[、]/, '');
        return first + '至' + last + zhang;
      }
    );
    // 顿号连接多节（「三十五、三十六节」）→ 每份都带「节」（「三十五节、三十六节」）
    // 必须在 split 之前预处理，否则 split(/、/) 会把「三十五」单独留下导致误识为整章
    refText = refText.replace(
      /([一二三四五六七八九十百零〇○]+)((?:、[一二三四五六七八九十百零〇○]+)+)(节)/g,
      function(_, first, rest, jie) {
        var rparts = rest.split('、').filter(Boolean);
        return first + jie + '、' + rparts.join(jie + '、') + jie;
      }
    );
    // lockBook 语义：由第 4 参 locked 传入（见函数头注释），禁止注解内隐式换书卷
    var parts = refText.split(/[,，、；。]+/);
    // 诗歌/赞美诗「N首」上下文：含「N首」的括号内容是诗歌引用，第N节指诗歌节次，不是经文节号
    var _hymnCtx = /[一二三四五六七八九十百零\d]+首/.test(refText);
    for (var pi = 0; pi < parts.length; pi++) {
var p = parts[pi].trim().replace(/^[见参][看阅]?\s*/, '').replace(/^[—─]+\s*/, '').replace(/[：:。，；,;)）」』】〗\]]+$/g, '');
      // 尾部「等」剥离：括号内统计式引用如「（1，18等，）」中 "18等" 的「等」字
      // 会导致 F3 解析失败 → 剥离尾部「等」（仅当「等」前是数字或中文数字时）
      if (/^(?:[一二三四五六七八九十百\d]+[上中下]?)[等]$/.test(p)) {
        p = p.slice(0, -1).trim();
      }
      // 预处理：若 part 不以合法经文引用字符开头，且含破折号，则取破折号后部分
      // 处理「表征神的荣耀—结一4」「六次—57，103，…」「三次—75，…」类型的括号内嵌入式引用
      // 「六次—57」中"六次"是统计前缀，破折号后才是首个节号；
      // 与「表征神的荣耀—结一4」同构（破折号前为修饰语），因此统一提取破折号后部分
      if (p && !/^[一二三四五六七八九十百零\d]/.test(p) &&
          !/^[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启]/.test(p)) {
        var _di = p.lastIndexOf('—');
        if (_di < 0) _di = p.lastIndexOf('\u2014');
        if (_di >= 0) {
          var _dashAfter = p.slice(_di + 1).trim().replace(/[：:。，；,;)）」』】〗\]]+$/g, '');
          // 仅当破折号后首段是合法经文引用起始才提取，防止误伤「—耶稣基督」等
          // 「六次—57」「三次—75」：首段为纯数字/中文数字节号
          // 「表征神的荣耀—结一4」：首段为书卷缩写+章节号
          var _dashFirst = _dashAfter.split(/[,，、；。]+/)[0].trim();
          var _isRefStart = /^\d{1,3}[上中下]?$/.test(_dashFirst)
            || /^[一二三四五六七八九十百]{1,4}[上中下]?$/.test(_dashFirst)
            || /^[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启](?:前|后|上|下|壹|贰|叁)?[\d一二三四五六七八九十百]/.test(_dashFirst)
            || /^\d+:\d/.test(_dashFirst);
          if (_isRefStart) {
            p = _dashAfter;
          }
        }
      }
if (!p) continue;
      // 含「注N」尾缀（如「但一8注1」「诗一一九15与注1」「来十19~20与20注2」）：剥离尾缀后继续展开经文
      // 注意：不再 return []，避免破折号/括号引用因含 注N 而整体失效
      if (/(?:与?注\d+|与\d+注\d+)$/.test(p)) {
        p = p.replace(/(?:与?注\d+|与\d+注\d+)$/, '').trim();
        if (!p) continue;
      }
      // 标准化「v1节至/到v2节」→「v1至v2节」，以便 F5/F7 等格式正确解析
      p = p.replace(/([一二三四五六七八九十百零]+)节([至到])([一二三四五六七八九十百零]+)节/g, '$1$2$3节');
      // 列表序号保护：单字中文数字（一～九）无「节」字无「第」前缀 → 通常是列表标记(一)(二)(三)，非节号
      if (/^[一二三四五六七八九]([上中下]半?)?$/.test(p)) continue;
      // 「X比Y」对比引用（如「十五2比可七2~3」「2比西四17」「门一10比西一2，四9」）：
      // 拆成左右两半分别解析。left（X）继承入口干净上下文 baseBook/baseCh，不受右侧显式书卷污染；
      // right（Y）正常解析并更新 lastBook 供后续省略书卷接续继承。
      // 仅在两侧都形似经文引用（含数字/中文章节号）时拆分，避免误伤「比方」「比较」等普通措辞。
      if (p.indexOf('比') >= 0) {
        var _bi = p.indexOf('比');
        var _bLeft = p.slice(0, _bi).trim();
        var _bRight = p.slice(_bi + 1).trim();
        // 两侧都须以 数字/中文数字/书卷缩写 开头（引用形态），且至少一侧含章节数字
        var _refish = /^(\d+[上中下]?|[一二三四五六七八九十百]+[上中下]?|[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启][前后上下]?)/;
        if (_bLeft && _bRight
            && _refish.test(_bLeft) && _refish.test(_bRight)
            && /[\d一二三四五六七八九十百]/.test(_bLeft + _bRight)) {
          // 左半：用 base 上下文（干净），不污染后续
          var _leftRefs = expandCnRefs(_bLeft, baseBook, baseCh, _lockBook);
          for (var li = 0; li < _leftRefs.length; li++) refs.push(_leftRefs[li]);
          // 右半：正常解析（继承当前上下文 / 显式书卷更新 lastBook）
          var _rightRefs = expandCnRefs(_bRight, book, ch, _lockBook);
          for (var ri = 0; ri < _rightRefs.length; ri++) refs.push(_rightRefs[ri]);
          // 右半若含显式书卷，应更新 lastBook 供后续省略继承（如「西一2，四9」的四9 继承西）
          // expandCnRefs 内部更新的是局部 book，这里用右半的展开结果推断书卷
          var _rightLast = _rightRefs.length ? _rightRefs[_rightRefs.length - 1] : '';
          var _rm = _rightLast.match(/^([^\d:]+)(\d+):(\d+)/);
          if (_rm) { book = _rm[1]; ch = parseInt(_rm[2], 10); }
          continue;
        }
      }
var m;
      // 记录该 part 是否带「参/见」前缀（如「参出三四28」「见18节」）：
      // 带前缀的引用是独立补充参考（参见），不应更新 lastBook 供后续相对引用继承
      var _hadRefPrefix = /^[见参][看阅]?\s*/.test(parts[pi]);
      // F4: arabic chapter:verse
      // lockBook（注解上下文）下拒绝隐式书卷（BOOK_PAT? 可省略→首字被认成书卷）：
      // 如「十二4上」中的「十」会被当成"来"（希伯来书）→ 这里强制要求显式书卷
      // 显式书卷与上下文不一致时**仍允许**：这是注解内显式跨书引用（如「弗五18，三19」），
      // 必须正常解析并建立 lastBook，后续省略书卷的「三19」才能继承 弗 而非回退注解书卷
      if ((m = F4.exec(p))) {
        if (_lockBook && !m[1]) continue;        // 无显式书卷：可能被误捕为书卷，弃
        var b4 = m[1] || (lastBook || book); if (!b4) continue;
        var c4 = parseInt(m[2],10);
        if (!chapterValid(b4, c4)) continue;   // 章超限 → 未收录 → 不识别
        if (!_hadRefPrefix) { book = b4; ch = c4; }
        if (m[1] && !_hadRefPrefix) lastBook = b4;
        emitRange(b4, c4, parseInt(m[3],10), m[4]||'', m[5]?parseInt(m[5],10):0, m[6]||'');
        continue;
      }
      // F6: 单章书卷 + 阿拉伯节  (犹/门/俄/约贰/约叁)
      if ((m = F6.exec(p))) {
        if (!_hadRefPrefix) { book = m[1]; ch = 1; }
        if (!_hadRefPrefix) lastBook = book;
        emitRange(m[1], 1, parseInt(m[2],10), m[3]||'', m[4]?parseInt(m[4],10):0, m[5]||'');
        continue;
      }
      // F10: 单章书卷 + 中文节号  e.g. 犹二十节 / 门十至十二节
      if ((m = F10.exec(p))) {
        if (!_hadRefPrefix) { book = m[1]; ch = 1; }
        if (!_hadRefPrefix) lastBook = book;
        var v1_10 = cnToInt(m[2]), v2_10 = m[4] ? cnToInt(m[4]) : v1_10;
        var mod1_10 = m[3] ? m[3][0] : '', mod2_10 = m[5] ? m[5][0] : '';
        if (v1_10) emitRange(m[1], 1, v1_10, mod1_10, v2_10, mod2_10);
        continue;
      }
      // F5: 章节式（含章范围、书卷前缀的+的+章）
      if ((m = F5.exec(p))) {
        var b5 = m[1] ? normalizeBookNames(m[1]) : (lastBook || book); if (!b5) continue;
        // lockBook（注解上下文）：显式书卷与上下文不一致时忽略（注解不跨书卷引用）
        if (_lockBook && m[1] && b5 !== book) continue;
        // 「篇」仅适用于诗篇
        if (m[4] === '篇' && b5 !== '诗') continue;
        var c5 = cnToInt(m[2]); if (!c5 || !chapterValid(b5, c5)) continue;
        var c5end = m[3] ? cnToInt(m[3]) : c5;
        if (!c5end || c5end < c5) c5end = c5;
        // 范围端点超限 → 整组拒绝（数据未收录，非有效引用）
        if (!chapterValid(b5, c5end)) continue;
        if (m[5]) {
          // 有节号：正常更新上下文（与 F5 原逻辑一致）
          if (!_hadRefPrefix) { book = b5; ch = c5end; }
          if (m[1] && !_hadRefPrefix) lastBook = b5;
          var v1_5 = cnToInt(m[5]), v2_5 = m[6] ? cnToInt(m[6]) : v1_5;
          var mod5 = m[7] ? m[7][0] : '';  // 取首字上/下
          if (v1_5) emitRange(b5, c5, v1_5, mod5, v2_5, '');
        } else {
          // 无节号的整章/整章范围（如「五～八章」）：不更新 ch 上下文，
          // 否则跨章范围会把后续括号引用切到范围末章
          if (m[1] && !_hadRefPrefix) lastBook = b5;
          if (!m[3]) {
            // 单章整章（如「三章」）仍更新上下文
            if (!_hadRefPrefix) { book = b5; ch = c5; }
          }
          for (var ci5 = c5; ci5 <= c5end; ci5++) refs.push(b5 + ci5 + ':0');
        }
        continue;
      }
      // F1x: book + cn_chapter +1 + arabic_verse1 ~ cn_chapter2 + arabic_verse2 (跨章范围)
      // 书卷可省略，省略时回退到上下文 book
      // lockBook（注解上下文）：显式书卷与上下文书卷不同时放弃该组（视为非经文引用），
      // 防止注解省略书卷的章节号被误配到「来」「多」等单字缩写（如「十二4上」→"来12:4"）
      if ((m = F1x.exec(p))) {
        var bx;
        if (m[1]) {
          // lockBook 下显式书卷允许跨书引用（与 F4 一致）；仅拒无书卷的裸章节被误配
          bx = m[1];
        } else {
          bx = lastBook || book;
        }
        if (!bx) continue;
        var c1x = cnToInt(m[2]); var v1x = parseInt(m[3], 10);
        var c2x = cnToInt(m[5]); var v2x = parseInt(m[6], 10);
        if (!c1x || !c2x || !chapterValid(bx, c1x) || !chapterValid(bx, c2x)) continue;
        if (!_hadRefPrefix) { book = bx; ch = c2x; }
        if (m[1] && !_hadRefPrefix) lastBook = bx;
        refs.push(bx + c1x + ':' + v1x + (m[4] || '') + '-' + c2x + ':' + v2x + (m[7] || ''));
        continue;
      }
      // F1：book + cn_chapter + arabic_verse
      // lockBook（注解上下文）：显式书卷允许跨书引用（与 F4 一致），后续省略引用继承；
      // 无书卷的中文章节（如「十二4」）不会被 F1 捕获（F1 须显式书卷），故无防误配需求
      if ((m = F1.exec(p))) {
        var b1f = m[1]; var ch1f = cnToInt(m[2]);
        if (!ch1f || !chapterValid(b1f, ch1f)) continue;
        if (!_hadRefPrefix) { book = b1f; ch = ch1f; }
        if (!_hadRefPrefix) lastBook = book;
        // 展开须用匹配到的显式书卷/章（b1f/ch1f），而非上下文 book/ch：
        // 「参/见」前缀只是「不更新后续上下文」（如「参出三四28」后仍指向原上下文书卷），
        // 但引用本身指向其显式书卷（出34:28）。旧写法 emitRange(book, ch, …) 在
        // 彼后1:8 上下文中把「参太五44～47」展开成 彼后1:44～47（彼后仅 1 章，越界）。
        emitRange(b1f, ch1f, parseInt(m[3],10), m[4]||'', m[5]?parseInt(m[5],10):0, m[6]||'');
        continue;
      }
      // F2: cn_chapter + arabic_verse (relative)
      var _b2 = lastBook || book;
      if (_b2 && (m = F2.exec(p))) {
        var c2 = cnToInt(m[1]); if (!c2 || !chapterValid(_b2, c2)) continue;
        book = _b2; ch = c2;
        emitRange(book, ch, parseInt(m[2],10), m[3]||'', m[4]?parseInt(m[4],10):0, m[5]||'');
        continue;
      }
      // F3: pure arabic verse (continuation)
      if ((lastBook || book) && ch && (m = F3.exec(p))) {
        // m[2]: 上下在节前  m[3]: 上下/上半/下半在节后; 取首字统一为修饰副
        var mod1f = (m[2] || (m[3] ? m[3][0] : ''));
        var v1f = parseInt(m[1],10), v2f = m[4] ? parseInt(m[4],10) : v1f;
        var mod2f = (m[5] || (m[6] ? m[6][0] : ''));
        emitRange(book, ch, v1f, mod1f, v2f, mod2f);
        continue;
      }
      // Fvc: 纯阿拉伯节 ~ 中文章+阿拉伯节（跨章范围）e.g. 12~八13 / 1~四15
      // 表示：当前章第v1节 到 第c2章第v2节
      var F_vc = (lastBook || book) && ch ? new RegExp('^(\\d+)[~～\\-](' + CN_N + ')(\\d+)$') : null;
      if (F_vc && (m = F_vc.exec(p))) {
        var v1vc = parseInt(m[1], 10); var c2vc = cnToInt(m[2]); var v2vc = parseInt(m[3], 10);
        if (v1vc && c2vc && chapterValid(book, c2vc)) {
          refs.push(book + ch + ':' + v1vc + '-' + c2vc + ':' + v2vc);
          ch = c2vc;
          continue;
        }
      }
      // F7: 纯中文节号续（同书卷+同章）e.g. 三十七节 / 三十六至三十七节
      // 须有显式「节」字：裸中文数字（如「十六」）优先由 F8 解析为整章，而非误作节号
      if (!_hymnCtx && (lastBook || book) && ch && /节/.test(p) && (m = F7.exec(p))) {
        var v1_7 = cnToInt(m[1]), v2_7 = m[3] ? cnToInt(m[3]) : v1_7;
        var mod1_7 = m[2] ? m[2][0] : '', mod2_7 = m[4] ? m[4][0] : '';
        // 节号>176（诗119:176 为圣经最大节数）→ 可能是页码等非经文编号，跳过
        if (v1_7 && v1_7 <= 176 && v2_7 <= 176) emitRange(book, ch, v1_7, mod1_7, v2_7, mod2_7);
        continue;
      }
      // F9: book + chapter + 「标题」 e.g. 诗二二标题 → 诗22:0T（T=title-only，区别于整章 :0）
      if ((m = F9.exec(p))) {
        var b9 = normalizeBookNames(m[1]);
        var c9 = m[2] ? cnToInt(m[2]) : parseInt(m[3], 10);
        if (!b9 || !c9 || !chapterValid(b9, c9)) continue;
        // lockBook（注解上下文）：显式书卷允许跨书引用（与 F4 一致）
        if (!_hadRefPrefix) { book = b9; ch = c9; }
        if (!_hadRefPrefix) lastBook = b9;
        refs.push(b9 + c9 + ':0T');
        continue;
      }
      // F8: book + CN_chapter（整章速记）e.g. 但二 → 但2:0 / 腓四～五 → 腓4:0,腓5:0
      // 书卷可省略，省略时回退到上下文 book（如「十二~十六」在罗马书上下文中）
      // 注意：整章范围（m[3] 存在）不更新 book/ch 上下文——范围是跨章的总称，不应把后续括号引用
      //       切到范围末章（如 罗5 上下文「五～八章…（12，14，17…）」的 12 应解析为 罗5:12）
      // 单章整章（如「但二」）仍更新上下文（F5 之外的简写，供后续「二2」类相对引用继承）
      if ((m = F8.exec(p))) {
        var b8 = m[1] ? normalizeBookNames(m[1]) : '';
        // lockBook（注解上下文）：
        // 1) 显式书卷允许跨书引用（与 F4 一致），后续省略号继承；
        // 2) 无显式书卷 → 允许，回退上下文（注：F8 的 book 前缀是可选组，中文数字前被 F4 误捕
        //    为书卷的情形已在 F4 拦截）
        if (m[1]) {
          // 显式书卷：直接采用
        } else {
          b8 = lastBook || book;
        }
        if (!b8) continue;
        var c8 = cnToInt(m[2]);
        if (!c8 || !chapterValid(b8, c8)) continue;
        if (m[3]) {
          var c8end = cnToInt(m[3]);
          // 范围端点无效（无值/小于起点）→ 回退单章；端点超限 → 整组拒绝（数据未收录）
          if (!c8end || c8end < c8) { refs.push(b8 + c8 + ':0'); }
          else if (!chapterValid(b8, c8end)) { continue; }
          else {
            for (var ci8 = c8; ci8 <= c8end; ci8++) refs.push(b8 + ci8 + ':0');
          }
          continue;
        }
        if (!_hadRefPrefix) { book = b8; ch = c8; }
        if (m[1] && !_hadRefPrefix) lastBook = b8;
        refs.push(b8 + c8 + ':0');
        continue;
      }
      // F12: 阿拉伯节1 + 范围符 + CN章2 + 阿拉伯节2（跨章范围，依赖 book+ch 上下文）
      // e.g. 「1～十一13」在启10:1上下文中 → 启10:1, 启11:13
      if ((lastBook || book) && ch && (m = F12.exec(p))) {
        var v1_12 = parseInt(m[1], 10), c2_12 = cnToInt(m[3]), v2_12 = parseInt(m[4], 10);
        if (v1_12 >= 1 && c2_12 >= 1 && chapterValid(book, c2_12) && v2_12 >= 1 && v2_12 <= 176) {
          refs.push(book + ch + ':' + v1_12 + '-' + c2_12 + ':' + v2_12);
          ch = c2_12;
        }
        continue;
      }
// F11: 纯阿拉伯节号（续接引用），仅在 book+ch 上下文已确立时生效
      // 例：「(约一1，4，十一25，十四6)」中 "4" = 约1:4（在 F1 处理「约一1」后 book=约 ch=1）
      // 适用于中文注解括号内「，N」形式的中间节号省略写法
      if ((lastBook || book) && ch && (m = /^(\d{1,3})([上中下]半?)?$/.exec(p))) {
        var v11 = parseInt(m[1], 10);
        if (v11 >= 1 && v11 <= 176) emitRange(book, ch, v11, m[2]||'', 0, '');
        continue;
      }
    }
    return refs;
  }

  // ── 注解上下文专用的引用展开（锁定书卷）────────────────────────────
  // 注解（renderNoteText 以 lockBook=true 调用 wrapRefs）内出现的「十二4上」「十四1上」
  // 这类省略书卷的引用，默认指注解所在书卷（如箴言）；而 BOOK_PAT 的「单字缩写+中文数字」
  // 组合会把「十二」的「十」误当作「来」（希伯来书）。此包装把 locked 语义传给 expandCnRefs，
  // 使 F4/F1/F8/F9/F1x 仅在书卷与上下文一致时才识别，从而避免注解跨书卷误配。
  function expandCnRefsLocked(refText, defBook, defCh) {
    return expandCnRefs(refText, defBook, defCh, true);
  }

  // ── 包裹单个括号/破折号引用为 <span> ───────────────────────────────────
  function makeSpan(rawText, refs) {
    var dataRefs = refs.join(',');
    return '<span class="scripture-ref" data-refs="' + escHtml(dataRefs) + '">' + escHtml(rawText) + '</span>';
  }

  // ── 主函数：将文本中的经文引用包裹为 <span> ────────────────────────────
  // ctxStr: 初始上下文字符串，如"弗4:17"（来自 section.ctx_scripture）
  // 处理：括号引用（弗四23）、破折号末尾引用 —腓四5
  // opts.lockBook：注解上下文，锁定书卷（见 expandCnRefsLocked 注释）
  function wrapRefs(text, ctxStr, opts) {
    if (!text) return '';
    var ctx = parseCtx(ctxStr);
    var book = ctx.book, ch = ctx.chapter;
    var _lockBook = !!(opts && opts.lockBook);
    var _origBook = book, _origCh = ch;

    // 找末尾破折号引用位置（括号外的最后一个 —）
    // 要求破折号后紧接合法经文引用格式，避免 "—耶稣基督…" 中"耶"（耶利米缩写）被误识别：
    //   ① 中文章号 + 数字/中文/章/篇  (一1 / 三章 / 一~二)
    //   ② 书卷缩写 + 数字/中文章号    (弗四5 / 腓4:13)
    //   ③ 阿拉伯章:节               (4:13)
    // 不合法：书卷缩写后接非数字汉字（如"耶稣"→耶+稣，稣不是章节号）
    var splitPos = -1;
    var depth = 0;
    for (var i = text.length - 1; i >= 0; i--) {
      var c = text[i];
      if (c === ')' || c === '）' || c === '〕') depth++;
      else if (c === '(' || c === '（' || c === '〔') depth--;
      else if ((c === '—' || c === '─') && depth === 0) {
        var after = text.slice(i+1).trim();
        // 若破折号后方文本含换行，说明该破折号是句中注释而非末尾引用，跳过
        // 若句号/分号等后仍有正文（如「—18节。ˍ因此...」），也不是尾注引用，跳过
        if (after.indexOf('\n') < 0
            && !/[。；;!?！？]\s*\S/.test(after)
            && DASH_REF_START.test(after)) {
          splitPos = i;
          break;
        }
      }
    }

    var mainText = splitPos >= 0 ? text.slice(0, splitPos) : text;
    var dashText = splitPos >= 0 ? text.slice(splitPos) : '';

    // 扫描括号引用
    var PAREN_RE = /[（(〔]([^）)〕\n]{1,100})[）)〕]/g;
    var result = [], last = 0, m;

    // 对纯文本段扫描行内章节式引用，同时处理《书名》上下文更新
    // 段内使用局部上下文 _pb/_pc：
    //   非 lockBook（纲目/正文）：段内更新在段末写回外层 book/ch（与原行为一致）；
    //   lockBook（注解上下文）：上下文传递只在同一括号内（expandCnRefs 单次调用）或本段内生效，
    //   段内显式跨书卷引用（如「罗五12～八13」）不写回外层——后续括号/段落的裸节号引用
    //   回退注解基础上下文（约壹1:7 注6 的「（10，）」「8节」「9节」应指约壹一章，而非罗）。
    function pushPlain(seg) {
      var _pb = _lockBook ? _origBook : book;
      var _pc = _lockBook ? _origCh : ch;
      var isCJK = /[\u4e00-\u9fff]/;
      // 收集行内经文引用匹配
      var allMatches = [];
      _INLINE_F5_RE.lastIndex = 0;
      var m2;
      while ((m2 = _INLINE_F5_RE.exec(seg)) !== null) {
        allMatches.push({ index: m2.index, text: m2[0] });
      }
      // 「见/参 节号注M」行内模式（无书卷、裸节号）：识别为注解跳转链接（fn-ref）
      // 例：「。见22注3。」「，参28注1」「见2注1」——带书卷版（如「见彼后二1注5」）已由
      // _INLINE_F5_RE（「彼后二1」）+ 注号延伸覆盖；本模式只补裸节号形态
      var _rnBareRe = /[见参][看阅]?\s*[\d〇○一二三四五六七八九十百]{1,4}节?\s*注\d+/g;
      var _rnB;
      while ((_rnB = _rnBareRe.exec(seg)) !== null) {
        allMatches.push({ index: _rnB.index, text: _rnB[0], fnNum: (/注(\d+)$/.exec(_rnB[0]))[1] });
      }
      // 收集正文/书名中裸露书卷全名上下文更新点（后不接章节号，用于括号相对引用的上下文推断）
      // 例：「以赛亚书（七14，八8）」→ book=赛；「《雅歌结晶读经》」→ 找到「雅歌」→ book=歌
      // 仅限 _ctxBookAllowed 白名单（书名后缀完备或箴言/雅歌/行传）；
      // 人名「约拿」等裸词不更新上下文（防「更大的约拿—十二39」污染 ctx 为「拿」）
      for (var ki2 = 0; ki2 < _sortedFullNames.length; ki2++) {
        var _fn = _sortedFullNames[ki2];
        if (!_ctxBookAllowed[_fn]) continue;
        var _fi = seg.indexOf(_fn);
        while (_fi >= 0) {
          var _fe = _fi + _fn.length;
          var _nc = _fe < seg.length ? seg[_fe] : '';
          // 后不接章节号相关字符（否则 _INLINE_F5_RE 已捕获或会捕获）
          if (!/[一二三四五六七八九十百零\d章篇]/.test(_nc)) {
            allMatches.push({ index: _fi, text: _fn, ctxBook: FULL_BOOK_MAP[_fn] });
          }
          _fi = seg.indexOf(_fn, _fe);
        }
      }
      // 按位置排序，去除重叠（同位置时较长匹配优先，防止短书名覆盖长内联引用）
      allMatches.sort(function (a, b) {
        if (a.index !== b.index) return a.index - b.index;
        return b.text.length - a.text.length; // 同位置：长者优先
      });
      var filtered = [], prevEnd = 0;
      for (var mi = 0; mi < allMatches.length; mi++) {
        if (allMatches[mi].index >= prevEnd) {
          filtered.push(allMatches[mi]);
          prevEnd = allMatches[mi].index + allMatches[mi].text.length;
        }
      }
      // 延伸：吸收紧随其后的「、N」「、N~M」续接节号（同书同章接续引用）
      // 例："弗三2、8~9" 中 _INLINE_F5_RE 只匹配"弗三2"，「、8~9」通过此步并入同一 span
      // 两个子模式：① 有范围符（N~M）—— 无需后置汉字限制；② 纯数字N —— 后不跟量词/日期词（防误吸"19日""10月"等）
      // 注："的""章""节"等不在排除列表，如"八2、6、10的生命"中"10"后跟"的"仍应被吸收
      var CONT_VERSE_RE = /^[、，](?:\d+[~～\-]\d+[上中下]?|\d+[上中下]?(?![个种们位只件份次些条样封月日年]))/;
      for (var ei = 0; ei < filtered.length; ei++) {
        var fmEi = filtered[ei];
        if (fmEi.ctxBook !== undefined) continue;
        fmEi.origEnd = fmEi.index + fmEi.text.length; // 保存延伸前的原始末位（Rules 1-4 nextChar 用）
        var posEi = fmEi.origEnd;
        var nextFmEi = ei + 1 < filtered.length ? filtered[ei + 1] : null;
        for (;;) {
          var contM = CONT_VERSE_RE.exec(seg.slice(posEi));
          if (!contM) break;
          var consumed = posEi + contM[0].length;
          if (nextFmEi && consumed > nextFmEi.index) break;
          fmEi.text = fmEi.text + contM[0];
          posEi = consumed;
        }
        // 延伸：吸收紧随其后的「注N」或「与注N」→ 标记为注脚引用（fn-ref）
        var _fnMatch = /^与?注(\d+)/.exec(seg.slice(posEi));
        if (_fnMatch && !(nextFmEi && posEi + _fnMatch[0].length > nextFmEi.index)) {
          fmEi.text = fmEi.text + _fnMatch[0];
          fmEi.fnNum = _fnMatch[1];
        }
      }
      var last2 = 0;
      for (var fi = 0; fi < filtered.length; fi++) {
        var fm = filtered[fi];
        result.push(escHtml(seg.slice(last2, fm.index)));
        last2 = fm.index + fm.text.length;
        // 《书名》：更新上下文，原文直接输出
        // 书卷未变时保留章号（如注解正文含"但以理"，ch 仍应是当前章，而非重置为 0）
        if (fm.ctxBook !== undefined) {
          if (!_lockBook) {
            if (fm.ctxBook !== _pb) _pc = 0;
            _pb = fm.ctxBook;
          }
          // 输出不可见的 ctx-book span，让 scanCtx 能检测到书卷上下文变化
          // 例如「雅歌」→ <span class="ctx-book" data-refs="歌0:0" style="display:none"></span>
          result.push('<span class="ctx-book" data-refs="' + escHtml(fm.ctxBook) + '0:0" style="display:none"></span>');
          result.push(escHtml(fm.text));
          continue;
        }
        // 注脚引用（「经文引用注N」格式）：直接发射 fn-ref span，跳过规则过滤
        // 例：「但一8注1」→ <span class="scripture-ref fn-ref" data-vkey="但1:8" data-fn="1">
        if (fm.fnNum) {
          var _fnText = fm.text.replace(/与?注\d+$/, '');
          var _fnRefs = _lockBook ? expandCnRefsLocked(_fnText, _pb, _pc) : expandCnRefs(_fnText, _pb, _pc);
          if (_fnRefs.length === 1) {
            var _fnLm = _fnRefs[0].match(/^([^\d:]+)(\d+):(\d+)/);
            if (_fnLm && !_lockBook) { _pb = _fnLm[1]; _pc = parseInt(_fnLm[2], 10); }
            result.push('<span class="scripture-ref fn-ref" data-vkey="' + escHtml(_fnRefs[0]) + '" data-fn="' + escHtml(fm.fnNum) + '">' + escHtml(fm.text) + '</span>');
          } else {
            result.push(escHtml(fm.text));
          }
          continue;
        }
        // 行内经文引用：应用规则 1-5 过滤
        // 短格式（书卷+中文章数，无章/篇/节字）时检查上下文以排除误识别
        // 规则1：前后均为汉字 → 嵌在词语中（如"圣徒一同"中的"徒一"），跳过
        // 规则2：后接量词 → 同样跳过（如"徒一个"）
        var isShortForm = !/[章篇节]/.test(fm.text);
        var prevCharI = fm.index > 0 ? seg[fm.index - 1] : '';
        // 语义引导词引用（「本节和10、18、21」「本节与7、10节」）：
        // 引导词「本节和/本节与」不是经文引用，剥离后只解析节号列表
        var _ledMatch = /^本节[和与](.+)$/.exec(fm.text);
        if (_ledMatch) {
          // 剥离引导词后解析节号列表（「本节和10、18、21」→ 10,18,21）
          var _ledRefs = _lockBook ? expandCnRefsLocked(_ledMatch[1], _pb, _pc) : expandCnRefs(_ledMatch[1], _pb, _pc);
          if (_ledRefs.length > 0) {
            result.push(makeSpan(fm.text, _ledRefs));
          } else {
            result.push(escHtml(fm.text));
          }
          continue;
        }
        if (isShortForm) {
          // 用原始末位（延伸前）计算 nextChar，避免续接节号延伸后误触 Rule1/2
          var _origEnd = fm.origEnd !== undefined ? fm.origEnd : fm.index + fm.text.length;
          var nextChar = _origEnd < seg.length ? seg[_origEnd] : '';
          // 含阿拉伯数字的短格式（如「一4」「十四13」）：阿拉伯数字在普通汉字词语中不会出现，
          // 因而 Rule1（前后均汉字→跳过）不适用；仅保留 Rule2 并扩充量词表
          var _hasDigit = /\d/.test(fm.text);
          if (!_hasDigit && isCJK.test(prevCharI) && isCJK.test(nextChar)) {
            result.push(escHtml(fm.text)); continue;
          }
          // Rule2：后接量词/时间词 → 跳过（含「封」防止「但七封」误识别，含「月日年」防止日期误识别）
          if (/[个种们位只件份次些条样封月日年]/.test(nextChar)) {
            result.push(escHtml(fm.text)); continue;
          }
        }
        // 规则3：含章/篇的引用，首字为单字书卷缩写且紧接中文数字，前一字又是汉字
        // → 该缩写实为复合词的一部分，非书卷名（如"全书二十二章"中"书"前有"全"）
        // 注意：若首字为中文数字（如"十一节"中的"十"），不应触发此规则，那是合法的相对节引用
        var _isBookAbbr = /^[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启]/.test(fm.text);
        if (!isShortForm && isCJK.test(prevCharI) && _isBookAbbr
            && /[一二三四五六七八九十百零]/.test(fm.text[1] || '')) {
          result.push(escHtml(fm.text)); continue;
        }
        // 规则4：纯中文节引用（无书卷、无章号），前驱为自然语言修饰字 → 跳过
        // 对应 Python _no_pre = '(?<![哪那这有前后没无每外的此同某上下])'
        // 例：「这一节」「在这一节」「在此一节」「下一节」→ 不识别
        var _isPureVerse = !/[章篇]/.test(fm.text) && !_isBookAbbr;
        // '首'：诗歌N首后紧接的「第N节」是诗歌节次而非经文节号
        if (_isPureVerse && prevCharI && '哪那这有前后没无每外的此同某上下首'.indexOf(prevCharI) >= 0) {
          result.push(escHtml(fm.text)); continue;
        }
        // 规则5：省略书名的「X篇」（无诗/诗篇前缀），仅诗篇使用「篇」，
        // 当上下文书卷非诗篇时跳过，避免"第一篇""第二篇"等训练篇目序号被误识别；
        // 前驱为指示/序数字（这/那/上/下/第…）时也跳过，如「这一篇诗篇」是口语指代而非引用
        var _isBarePian = !/^(?:诗篇|诗)/.test(fm.text) && /篇/.test(fm.text);
        if (_isBarePian && (_pb !== '诗'
            || (prevCharI && '哪那这有前后没无每外的此同某上下首第'.indexOf(prevCharI) >= 0))) {
          result.push(escHtml(fm.text)); continue;
        }
        var irefs = _lockBook ? expandCnRefsLocked(fm.text, _pb, _pc) : expandCnRefs(fm.text, _pb, _pc);  // 传入当前 book/ch，支持无书卷名的相对章引用
        if (irefs.length > 0) {
          var ilm = irefs[irefs.length - 1].match(/^([^\d:]+)(\d+):(\d+)/);
          if (ilm) {
            // 显式书卷引用（如「创三15」）驱动后续相对引用继承（如「十二3」→ 创12:3）；
            // 段内写入 _pb/_pc，lockBook 时段末不写回外层（跨段不传递）
            _pb = ilm[1];
            // 整章范围引用（如「五～八章」「五至八章」→ 末章 :0）不应把上下文 ch 切到范围末章，
            // 否则后续括号引用会错误继承末章；单章整章（如「三章」）或具体节引用仍更新 ch
            var _isChRange = /[~～\-至到]/.test(fm.text) && parseInt(ilm[3], 10) === 0;
            if (!_isChRange) {
              // 跨章区间（书c1:v1-c2:v2）续接上下文的章号取舍：
              //   「中文章+节」起始（如「一4～二18」「罗七5～八13」「一3～二11」）→ 末章：
              //     后续「1～4节」「本章12～27节」等续接引用沿区间末章展开
              //     （旧版将此类拆成「一4」「二18」两次识别，末次 ch 恰为末章，语义一致）；
              //   「裸阿拉伯节」起始（如「35～十九10」）→ 首章：该式是当前章节号的延伸，
              //     后续「9～30节」多回指当前章前文（路18:35注1 的 9～30节 = 路18:9-30）
              var _crossM = irefs[irefs.length - 1].match(/^([^\d:]+)(\d+):(\d+)-(\d+):(\d+)/);
              if (_crossM) {
                var _cnStart = /^[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启]?[一二三四五六七八九十百〇○]+\d/.test(fm.text);
                _pc = _cnStart ? parseInt(_crossM[4], 10) : parseInt(_crossM[2], 10);
              } else {
                _pc = parseInt(ilm[2], 10);
              }
            }
          }
          result.push(makeSpan(fm.text, irefs));
        } else {
          result.push(escHtml(fm.text));
        }
      }
      result.push(escHtml(seg.slice(last2)));
      // 段末上下文写回：仅非锁定模式（纲目/正文）需要；锁定（注解）模式保持基础上下文
      if (!_lockBook) { book = _pb; ch = _pc; }
    }

    PAREN_RE.lastIndex = 0;
    while ((m = PAREN_RE.exec(mainText)) !== null) {
      // 括号前的文字：先扫描行内引用再转义
      pushPlain(mainText.slice(last, m.index));
      // 括号内「见18注2 / 见十八注2」：识别为注解链接（fn-ref）
      // 语义是「当前上下文书卷+章」的第18节注2
      var _inner = (m[1] || '').trim();
      var _fnOnly = /^[见参]?\s*(?:第)?(\d{1,3}|[一二三四五六七八九十百零〇○]+)(?:节)?\s*注(\d+)\s*$/.exec(_inner);
      if (_fnOnly && book && ch) {
        var _vRaw = _fnOnly[1];
        var _vNum = /^\d+$/.test(_vRaw) ? parseInt(_vRaw, 10) : cnToInt(_vRaw);
        if (_vNum && _vNum >= 1 && _vNum <= 176) {
          var _vKey = book + ch + ':' + _vNum;
          result.push('<span class="scripture-ref fn-ref" data-vkey="' + escHtml(_vKey) + '" data-fn="' + escHtml(_fnOnly[2]) + '">' + escHtml(m[0]) + '</span>');
          last = m.index + m[0].length;
          continue;
        }
      }
      // 含"页"字的括号是页码/书页引用，非经文，直接回退渲染（如"创世记L-S，四五五页"）
      if (m[1].indexOf('页') >= 0) {
        result.push(escHtml(m[0][0]));
        pushPlain(m[1]);
        result.push(escHtml(m[0][m[0].length - 1]));
        last = m.index + m[0].length;
        continue;
      }

      // 「见N注M / 参N注M / 见书卷章节注M」+ 可选后缀（如「第三点。」「二段。」）：
      // 前半识别为注解跳转链接（fn-ref），后缀文字继续按正文扫描（可能还含其他引用）。
      // 例：「（见3注2。）」→ FN:犹1:3#2 +「。」；「（见彼后二4注4。）」→ FN:彼后2:4#4 +「。」；
      // 「（见第18注2）」→ FN:书:18#2。与上方 _fnOnly 的区别：允许带书卷前缀与任意后缀。
      var _fnRefM = /^((?:[见参][看阅]?\s*)?(?:第)?(?:[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启](?:前|后|上|下|壹|贰|叁)?)?[\d〇○一二三四五六七八九十百]{1,4}节?\s*注\d+)([\s\S]*)$/.exec(_inner);
      if (_fnRefM && book && ch) {
        var _fnRefText = _fnRefM[1].replace(/第(?=[\d〇○一二三四五六七八九十百])/, '');
        var _fnRefRefs = _lockBook ? expandCnRefsLocked(_fnRefText, book, ch) : expandCnRefs(_fnRefText, book, ch);
        if (_fnRefRefs.length === 1) {
          result.push('<span class="scripture-ref fn-ref" data-vkey="' + escHtml(_fnRefRefs[0]) + '" data-fn="' + escHtml((/注(\d+)$/.exec(_fnRefM[1]))[1]) + '">' + escHtml(_fnRefM[1]) + '</span>');
          if (_fnRefM[2]) pushPlain(_fnRefM[2]);
          last = m.index + m[0].length;
          continue;
        }
        // 解析失败 → 落入下方正常括号展开流程
      }

      // lockBook（注解上下文）：括号内为纯中文数字且无标点（如「(一)」「(二)」「(十一)」）是列举序号，
      // 不是经文引用。作者引用风格中，整章续接带标点（「（十四。）」）、节号续接用阿拉伯数字（「（8）」）、
      // 章:节用混合数字（「（十三16）」），裸中文数字无标点只作条目编号；
      // F8 整章速记会将其误识别为整章引用（如注解里「(一)」→约壹1:0、「(二)」→约壹2:0），跳过。
      // 注意：仅纯中文数字（不含阿拉伯数字）才跳过——「（一2）」等混合格式是章:节引用，须正常识别
      if (_lockBook && /^[第]?[〇○一二三四五六七八九十百]+$/.test(_inner)) {
        result.push(escHtml(m[0]));
        last = m.index + m[0].length;
        continue;
      }

      // 尝试展开括号内容
      var refs = _lockBook ? expandCnRefsLocked(m[1], book, ch) : expandCnRefs(m[1], book, ch);
      if (refs.length > 0) {
        // 括号处理后的上下文更新：
        // 1) 允许在外层 ch 缺失时从括号内补齐章号（如「…（一26）…（28）」中的 28）
        // 2) 避免无条件覆盖外层 ch，防止连续括号把纯节续接到错误章
        // 3) 括号内容显式带章号（如「约拿（十二41）」→ 太12:41）时，
        //    同书也须推进 ch，使后续纯节括号「（42）」续接正确章（太12:42 而非 太1:42）
        // 4) 括号内带「参/见」前缀的独立补充参考（如「…，参出三四28，…」）不是主引文，
        //    不应把外层上下文切到该书卷/章（否则后续括号会错误继承「出34」）
        var lastRef = refs[refs.length - 1];
        var lm = lastRef.match(/^([^\d:]+)(\d+):(\d+)/);
        // 检测 m[1] 尾部是否有「参/见+书卷缩写」的补充参考段
        var _hasCtxPrefixRef = /[，,、；;]\s*[参见][看阅]?[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启]/.test(m[1]);
        if (lm && !_hasCtxPrefixRef) {
          var _newBook = lm[1];
          var _newCh = parseInt(lm[2], 10);
          // lockBook（注解上下文）：书卷与注解所属书卷，括号内跨书卷引用
          // （如「书二四2~3」指约书亚记）不更新外层上下文字卷，避免污染后续注解上下文；
          // 仅当括号内书卷与锁定书卷一致且外层无章号时补齐章号
          if (_lockBook) {
            if (_newBook === book && !ch) ch = _newCh;
          } else {
            // 非锁定：显式书卷引用无条件更新上下文（与行内引用一致）
            // 书卷变化时同步章号；同书卷仅在外层无章号时补齐
            // 括号原文含中文章号（非纯节号续接）时视为显式章切换
            var _parenHasCh = /^第?[一二三四五六七八九十百零〇○]+\d/.test((m[1] || '').trim())
              || /^\d+\s*[~～\-]?\s*[一二三四五六七八九十百零〇○]+\d/.test((m[1] || '').trim())
              || /^[一二三四五六七八九十百零〇○]+\d+[~～\-]/.test((m[1] || '').trim());
            if (_newBook !== book) {
              book = _newBook;
              ch = _newCh;
            } else if (!ch || _parenHasCh) {
              ch = _newCh;
            }
          }
        }
        result.push(makeSpan(m[0], refs));
      } else {
        // 括号整体解析失败（如「在以弗所三章十六节，」含前置词），
        // 回退：把括号开符、内容、闭符分别扫描行内引用
        var openCh = m[0][0], closeCh = m[0][m[0].length-1];
        result.push(escHtml(openCh));
        pushPlain(m[1]);
        result.push(escHtml(closeCh));
      }
      last = m.index + m[0].length;
    }
    pushPlain(mainText.slice(last));

    // 破折号引用
    if (dashText) {
      var refBody = dashText.replace(/^[—─]+/, '').trim();
      var drefs = _lockBook ? expandCnRefsLocked(refBody, book, ch) : expandCnRefs(refBody, book, ch);
      if (drefs.length > 0) {
        result.push(makeSpan(dashText, drefs));
      } else {
        result.push('<span class="scripture-ref">' + escHtml(dashText) + '</span>');
      }
    }

    return result.join('');
  }

  // ── scanCtx：扫描文本后返回更新的上下文字符串 ─────────────────────────
  // 用于 renderer 在处理完一个标题后，将新识别出的书卷+章传给后续兄弟/子节点
  function scanCtx(text, ctxStr) {
    if (!text) return ctxStr || '';
    // ctx_scripture 校准入口（renderer.js 三处调用）：text 本身就是规范的
    // 「书卷+阿拉伯章:节」串（如 "罗4:17"/"弗4:23"/"彼后1:8"，来自 JSON 预计算的
    // ctx_scripture）。wrapRefs 的行内正则不识别纯阿拉伯章:节格式（无中文数字/章字），
    // 会原样漏过 → 校准失效。这里直接解析为新上下文返回。
    var _ctxRef = text.trim().match(/^([创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多来雅彼犹启](?:前|后|上|下|壹|贰|叁)?\d+:\d+[上中下]?)$/);
    if (_ctxRef) return _ctxRef[1];
    var html = wrapRefs(text, ctxStr);
    // 收集所有 data-refs，优先取章号>0 的最后一个（精确引用），回退到章号=0 的（裸书名 ctx-book）
    var re = /data-refs="([^"]+)"/g, m;
    var bestNonZero = null, bestZero = null;
    while ((m = re.exec(html)) !== null) {
      var refs = m[1].split(',');
      var lr = refs[refs.length - 1].trim().replace(/[上中下]$/, '');
      var cm = lr.match(/^([^\d:]+)(\d+):(\d+)/);
      if (cm) {
        var entry = cm[1] + cm[2] + ':' + cm[3];
        if (parseInt(cm[2], 10) > 0) {
          bestNonZero = entry;
        } else {
          bestZero = entry;
        }
      }
    }
    return bestNonZero || bestZero || ctxStr || '';
  }

  win.CXRef = { wrapRefs: wrapRefs, escHtml: escHtml, expandCnRefs: expandCnRefs, cnToInt: cnToInt, scanCtx: scanCtx };

}(window));
