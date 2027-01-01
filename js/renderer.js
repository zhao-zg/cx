/*!
 * renderer.js — SPA JSON→HTML 渲染器
 *
 * 从 training.json 渲染各视图，DOM/class/id 与旧静态模板完全一致，
 * 确保 speech.js / outline.js / scripture-popup.js / highlight.js 等选择器全部兼容。
 *
 * 暴露：window.CXRenderer
 *   .renderHome()
 *   .renderBatchIndex(batchPath)
 *   .renderChapterView(batchPath, chapterNum, viewType)
 *   .renderMotto(batchPath)
 *   .renderMottoSong(batchPath)
 */
(function (win) {
  'use strict';

  // ── 工具 ────────────────────────────────────────────────────────────────

  function escAttr(s){ return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  function escText(s){ return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
  function cxIcon(name){ return win.CX_ICON ? win.CX_ICON(name) : ''; }
  function navSearchButton(){
    return '<button type="button" id="cx-search-btn" class="nav-link" title="搜索" aria-label="搜索">' +
      (cxIcon('search') || '搜索') + '</button>';
  }
  // 界面风格：classic = 旧版界面（设置面板「界面风格」写入 localStorage.cx_ui_style）
  function isClassicUi() {
    try {
      if (win.CX_IS_CLASSIC_UI) return !!win.CX_IS_CLASSIC_UI();
      return !!(win.document && win.document.documentElement &&
        win.document.documentElement.getAttribute('data-ui-style') === 'classic');
    } catch (e) { return false; }
  }
  function headerH1(text, iconName) {
    // 经典界面：目录/标语/诗歌页的 h1 保留旧版 logo-mark 图标
    var mark = iconName ? '<span class="logo-mark" aria-hidden="true">' + cxIcon(iconName) + '</span>' : '';
    return '<h1>' + mark + escText(text) + '</h1>';
  }
  // 经典界面页头副标题（目录/标语/诗歌页）：年份-季节
  function headerSubtitle(training) {
    if (!training) return '';
    return '<div class="subtitle">' + escText(training.year + '-' + training.season) + '</div>';
  }
  function trainingKicker(training) {
    if (!training) return '';
    var season = String(training.season || '').trim();
    var label = season.replace(/^\d{1,2}(?:\s+|$)/, '');
    return [training.year, label || training.title].filter(function(s){ return !!s; }).join(' · ');
  }
  function headerKicker(training) {
    // 经典界面无页头 kicker（小红书式刊头为 2026-12 改版新增）
    if (isClassicUi()) return '';
    var kicker = trainingKicker(training);
    return '<p class="header-kicker">' + escText(kicker) + '</p>';
  }

  function wrapRefs(text, ctx) {
    return win.CXRef ? win.CXRef.wrapRefs(text, ctx||'') : escText(text);
  }

  // 把读经横幅文本（如 "徒六4，犹20，可十一20~24"）整体包成可点击的 scripture-ref。
  // 优先使用 CXRef.expandCnRefs 展开 → data-refs；若无则回退 fallbackRefs（已为逗号分隔的引用键）。
  function buildScriptureBanner(displayText, fallbackRefs) {
    if (!displayText) return '';
    var refs = '';
    if (win.CXRef && win.CXRef.expandCnRefs) {
      try { refs = (win.CXRef.expandCnRefs(displayText, '', 0) || []).join(','); } catch(e) {}
    }
    if (!refs && fallbackRefs) refs = fallbackRefs;
    if (refs) {
      return '<span class="scripture-ref" data-refs="' + escAttr(refs) + '">' + escText(displayText) + '</span>';
    }
    return escText(displayText);
  }

  // 缓存已加载的 training.json
  var _cache = {};

  // ── 双语渲染辅助（Task 5）────────────────────────────────────────────

  // 是否处于英中对照模式（设置面板 radio → localStorage cx_lang_mode）
  function _isEnchs() {
    return !!(win.CXBilingual && win.CXBilingual.isEnchsMode && win.CXBilingual.isEnchsMode());
  }

  // 是否处于纯英文模式（cx_lang_mode === 'en'）
  function _isEn() {
    return !!(win.CXBilingual && win.CXBilingual.isEnMode && win.CXBilingual.isEnMode());
  }

  // 是否需要双语数据（英中或纯英文都要加载 enchs）
  function _needEnchs() {
    return _isEnchs() || _isEn();
  }

  // UI 标签文案：纯英文模式用英文，其余中文（CN 输出字节不变）
  function _uiText(cn, en) {
    return _isEn() ? en : cn;
  }

  // 英文段包装：英文引用转中文标准引用（data-refs），无 CXBilingual 时退化为纯转义
  // ctx：中文上下文（如「创12:1」），用于补全破折号后省略书卷的引用
  function wrapEn(text, ctx) {
    return (win.CXBilingual && win.CXBilingual.wrapEnRefs)
      ? win.CXBilingual.wrapEnRefs(text, ctx)
      : escText(text);
  }

  // 英中对照块：EN 主位（en 在前 cn 在后）。tag 默认 div；h2 等只能含 phrasing
  // 内容的容器里传 'span'。调用方保证 enHtml 非空（缺英文段时直接输出 cnHtml，不包 pair）。
  // 纯英文模式：不包装，直接输出英文段（无 pair 结构）。
  function pairHtml(enHtml, cnHtml, tag) {
    if (_isEn()) return enHtml;
    tag = tag || 'div';
    return '<' + tag + ' class="pair-bilingual"><' + tag + ' class="pair-en">' + enHtml +
      '</' + tag + '><' + tag + ' class="pair-cn">' + cnHtml + '</' + tag + '></' + tag + '>';
  }

  // 从 enchs 文档中按篇号取对应章节数据（含 title_en/outline_sections_en/morning_revivals[i].*_en）
  function findEnchsChapter(enchsDoc, chNum) {
    if (!enchsDoc || !enchsDoc.chapters || !enchsDoc.chapters.length) return null;
    for (var i = 0; i < enchsDoc.chapters.length; i++) {
      var c = enchsDoc.chapters[i];
      if (c && c.number === chNum) return c;
    }
    return null;
  }

  // 滚动位置记忆
  var _scrollSaveTimer = null;
  var _scrollSaveHandler = null;
  var _scrollPageKey = null;  // 当前页面的 per-page 滚动键（cx 分页器视图除外均有）
  var _syncedScrollKey = null;

  // 同步后刷新/切后台不能用旧视口覆盖新进度；用户继续滚动则照常保存。
  function preserveSyncedScroll(key) {
    if (key !== _scrollPageKey) return;
    if (_scrollSaveTimer) { clearTimeout(_scrollSaveTimer); _scrollSaveTimer = null; }
    _syncedScrollKey = key;
    win.addEventListener('scroll', function() { _syncedScrollKey = null; }, {once: true});
  }

  // ── 回到顶部悬浮按钮（仅正文阅读页启用）───────────────────────────────
  // 与浮动导航栏/朗读栏共用时机规则：
  //   • 门槛：页内 .page-navigation tab 栏滚出视口（即浮动栏可唤出的条件）
  //   • 仅上滑时出现、下滑立即收起：阅读与截图时按钮不遮挡正文
  //   • 停手 7 秒后自动收起（与 nav-stack.js 的 HIDE_DELAY 一致）
  //   • 浮动栏显示期间由 CSS 隐藏（html.cx-float-bars-visible #backToTop）
  var _backTopActive = false;    // 当前是否处于正文阅读页
  var _backTopShown = false;     // 当前是否已显示按钮
  var _backTopEl = null;         // 缓存 #backToTop 元素
  var _backTopRaf = null;        // 滚动节流的 rAF 句柄
  var _backTopTick = false;      // 是否已绑定常驻事件
  var _backTopLastY = 0;         // 上一次滚动位置，用于判断滚动方向
  var _backTopDirAccum = 0;      // 同向累计位移：过滤微小抖动，极慢拖动也能累计触发方向判定
  var _backTopIdleTimer = null;  // 停手后自动收起的定时器
  var _backTopReturning = false; // 点击回顶的平滑滚动中，忽略上滑判定

  function _getBackTopEl() {
    if (_backTopEl) return _backTopEl;
    _backTopEl = document.getElementById('backToTop');
    return _backTopEl;
  }

  function _backTopSetVisible(v) {
    var el = _getBackTopEl();
    if (!el) return;
    if (v && !_backTopShown) { el.classList.add('visible'); _backTopShown = true; }
    else if (!v && _backTopShown) { el.classList.remove('visible'); _backTopShown = false; }
  }

  function _backTopClearIdle() {
    if (_backTopIdleTimer) { clearTimeout(_backTopIdleTimer); _backTopIdleTimer = null; }
  }

  function _backTopScheduleIdle() {
    _backTopClearIdle();
    // 与 nav-stack.js 浮动栏共用同一空闲收起时长（由 nav-stack.js 写入；7000 为加载顺序兜底）
    var delay = (win.CX && win.CX.FLOAT_BARS_HIDE_DELAY) || 7000;
    _backTopIdleTimer = setTimeout(function() {
      _backTopIdleTimer = null;
      _backTopSetVisible(false);
    }, delay);
  }

  // 页内 tab 栏是否已滚出视口（与 nav-stack.js isPageNavVisible 同一判据）
  function _backTopPastNav() {
    var nav = document.querySelector('.page-navigation');
    if (nav) return nav.getBoundingClientRect().bottom <= 0;
    return (win.scrollY || 0) > 400;
  }

  function _backTopOnScroll() {
    if (_backTopRaf) return;
    _backTopRaf = win.requestAnimationFrame(function() {
      _backTopRaf = null;
      if (!_backTopActive) return;
      var y = win.scrollY || 0;
      var dy = y - _backTopLastY;
      _backTopLastY = y;
      if (!_backTopPastNav()) {
        _backTopReturning = false;
        _backTopDirAccum = 0;
        _backTopClearIdle();
        _backTopSetVisible(false);
        return;
      }
      if (_backTopReturning) {  // 点击回顶的平滑滚动途中不重新弹出
        _backTopDirAccum = 0;
        _backTopSetVisible(false);
        return;
      }
      // 同向累计（中途反向则从 0 重新计），累计超过 2px 才认定方向：
      // 既过滤 ±1px 的滚动锚定抖动，也保证每帧只移动 1px 的极慢拖动最终能触发
      if (dy > 0) _backTopDirAccum = _backTopDirAccum > 0 ? _backTopDirAccum + dy : dy;
      else if (dy < 0) _backTopDirAccum = _backTopDirAccum < 0 ? _backTopDirAccum + dy : dy;
      if (_backTopDirAccum > 2) {       // 下滑阅读：立即收起，避免遮挡正文与截图
        _backTopClearIdle();
        _backTopSetVisible(false);
      } else if (_backTopDirAccum < -2) { // 上滑：出现，停手后自动收起
        _backTopSetVisible(true);
        _backTopScheduleIdle();
      } else if (_backTopShown) {
        _backTopScheduleIdle();         // 细微抖动期间顺延自动收起
      }
    });
  }

  function _backTopOnClick(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (e && e.stopPropagation) e.stopPropagation();
    _backTopClearIdle();
    _backTopSetVisible(false);
    _backTopReturning = true;
    setTimeout(function() { _backTopReturning = false; }, 1500);
    try { win.scrollTo({ top: 0, behavior: 'smooth' }); }
    catch (err) { win.scrollTo(0, 0); }
  }

  function backTopEnable() {
    _backTopActive = true;
    _backTopLastY = win.scrollY || 0;
    _backTopDirAccum = 0;
    var el = _getBackTopEl();
    if (!el) return;
    if (!_backTopTick) {
      _backTopTick = true;
      win.addEventListener('scroll', _backTopOnScroll, { passive: true });
      el.addEventListener('click', _backTopOnClick);
    }
    // 进入正文先收起（含恢复滚动位置场景）；用户上滑后再出现
    _backTopReturning = false;
    _backTopClearIdle();
    _backTopSetVisible(false);
  }
  function backTopDisable() {
    _backTopActive = false;
    _backTopReturning = false;
    _backTopDirAccum = 0;
    _backTopClearIdle();
    _backTopSetVisible(false); // 立即隐藏
  }

  function loadTraining(batchPath) {
    // 已删除训练黑名单检查：用户在资源管理中删除的训练不应再打开
    // （本地导入 local- 前缀的不受黑名单管理，由 CXLocalImport.deleteImport 独立处理）
    if (batchPath && batchPath.indexOf('local-') !== 0) {
      try {
        var deletedMap = JSON.parse(win.localStorage.getItem('cx_deleted_trainings') || '{}') || {};
        if (deletedMap[batchPath]) {
          return Promise.reject(new Error('该训练已被删除，请在资源管理中重新安装'));
        }
      } catch (e) {}
    }
    if (_cache[batchPath]) return Promise.resolve(_cache[batchPath]);
    // 本地导入训练（LocalForage）
    if (batchPath.indexOf('local-') === 0 && win.CXLocalImport) {
      return win.CXLocalImport.getTraining(batchPath).then(function (d) {
        if (!d) throw new Error('本地训练不存在，请重新导入');
        _cache[batchPath] = d;
        setTimeout(function () {
          if (win.CXSearch && win.CXSearch._cacheTraining) win.CXSearch._cacheTraining(batchPath, d);
        }, 0);
        return d;
      });
    }
    var root = win.CX_ROOT || './';
    var isNative = !!(win.Capacitor && win.Capacitor.isNativePlatform && win.Capacitor.isNativePlatform());
    // Capacitor 原生 App 无 SW，用时间戳参数绕过 WebView HTTP 缓存，确保取到 APK 包内最新文件。
    // 注意：不使用 {cache:'reload'} ——部分 Android 机型（含华为）该选项会绕过 Capacitor
    //   的 WebView 资产拦截器，向真实网络请求 localhost 而得到 404。
    var jsonUrl = isNative
      ? root + batchPath + '/training.json?_t=' + Date.now()
      : root + batchPath + '/training.json';
    return fetch(jsonUrl)
      .then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .catch(function(fetchErr) {
        // Capacitor 原生：fetch 失败(如 APK 未打包该训练)，尝试从 Cache Storage 兜底；
        // 这确保用户通过资源包/旧版已缓存的历史训练仍可离线打开。
        if (isNative && ('caches' in win)) {
          // 尝试多种可能的 URL 格式（绝对 URL 和相对路径，均不含时间戳）
          var cacheUrls = [
            (win.location.origin || '') + '/' + batchPath + '/training.json',
            root + batchPath + '/training.json'
          ];
          return caches.match(cacheUrls[0]).then(function(r1) {
            return r1 || caches.match(cacheUrls[1]);
          }).then(function(cachedResp) {
            if (cachedResp && cachedResp.ok) return cachedResp.json();
            throw fetchErr;
          });
        }
        throw fetchErr;
      })
      .then(function(data) {
        _cache[batchPath] = data;
        // 异步提取搜索缓存（不阻塞渲染）
        setTimeout(function() {
          if (win.CXSearch && win.CXSearch._cacheTraining) {
            win.CXSearch._cacheTraining(batchPath, data);
          }
        }, 0);
        // 异步预缓存诗歌/标语图片（不阻塞渲染）
        prefetchTrainingImages(batchPath, data);
        return data;
      });
  }

  // 打开训练时顺手把图片（诗歌 hymn_*.png / 标语诗歌）也缓存下来。
  // 图片只在「诗歌」页被请求：用户没点过诗歌页就直接断网，诗歌图不在 Cache Storage
  // 里，离线打开就是空图。这里在 training.json 到手后后台补齐，缓存到 cx-main
  // （与资源管理器的删除逻辑按训练路径前缀清理一致）。
  function prefetchTrainingImages(batchPath, data) {
    try {
      if (!('caches' in win) || !batchPath || batchPath.indexOf('local-') === 0) return;
      if (win.navigator && win.navigator.onLine === false) return;
      // Capacitor 原生 App 的资源在 APK 包内，无需联网缓存
      if (win.Capacitor && win.Capacitor.isNativePlatform && win.Capacitor.isNativePlatform()) return;
    } catch (e) { return; }

    var list = [], seen = {};
    function add(p) {
      if (!p || /^data:/i.test(p) || seen[p]) return;
      seen[p] = 1;
      list.push(p);
    }
    var chapters = (data && data.chapters) || [];
    for (var i = 0; i < chapters.length; i++) {
      var imgs = chapters[i].hymn_images;
      if (imgs && imgs.length) {
        for (var j = 0; j < imgs.length; j++) add(imgs[j]);
      } else if (chapters[i].hymn_image) {
        add(chapters[i].hymn_image);
      }
    }
    var motto = data && data.motto_song_images;
    if (motto && motto.length) {
      for (var k = 0; k < motto.length; k++) add(motto[k]);
    } else if (data && data.motto_song_image) {
      add(data.motto_song_image);
    }
    if (!list.length) return;

    var root = win.CX_ROOT || './';
    var idx = 0;
    caches.open('cx-main').then(function (cache) {
      function next() {
        if (idx >= list.length) return;
        var url = root + batchPath + '/' + list[idx++];
        cache.match(url).then(function (hit) {
          if (hit) return next();
          return fetch(url).then(function (r) {
            if (r && r.ok) return cache.put(url, r.clone());
          }).catch(function() {}).then(next);
        }).catch(function () { next(); });
      }
      next();
    }).catch(function () {});
  }

  // 从经文文本中提取所有引用（与 Python 的 _extract_verse_refs 等价）
  var _BOOK_RE = /([创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚玛太可路约徒罗林加弗腓西帖提门多彼约犹启来])(?:[一二三四五六七八九十后前上下壹贰叁]\d+|\d+):\d+[上下]?/g;
  function extractRefs(text) {
    if (!text) return '';
    var m, out = [], seen = {};
    _BOOK_RE.lastIndex = 0;
    while ((m = _BOOK_RE.exec(text)) !== null) {
      var ref = m[0];
      if (!seen[ref]) { seen[ref] = 1; out.push(ref); }
    }
    return out.join(',');
  }

  // outline_level_class — 与 Python 完全一致
  var _LEVEL_1_CHARS = '壹贰叁肆伍陆柒捌玖拾';
  var _LEVEL_2_CHARS = '一二三四五六七八九十百';
  var _ROMAN = ['I','II','III','IV','V','VI','VII','VIII','IX','X','XI','XII'];
  function outlineLevelClass(s) {
    if (!s) return 'level-1';
    s = String(s).trim();
    if (!s) return 'level-1';
    var i, ok;
    ok = true; for (i=0;i<s.length;i++){ if (_LEVEL_1_CHARS.indexOf(s.charAt(i))<0){ok=false;break;} }
    if (ok) return 'level-1';
    // 罗马数字（多字符组合如 II/IV/VI/VII/IX 等）→ level-1；
    // 但单个小写字母（a b c d e i v x …）是细纲 → level-4，不能被 toUpperCase 误判为罗马数字
    if (_ROMAN.indexOf(s.toUpperCase()) >= 0 && !(s.length === 1 && /^[a-z]$/.test(s))) return 'level-1';
    if (s.length === 1 && /^[A-Z]$/.test(s)) return 'level-1';
    ok = true; for (i=0;i<s.length;i++){ if (_LEVEL_2_CHARS.indexOf(s.charAt(i))<0){ok=false;break;} }
    if (ok) return 'level-2';
    if (/^\d+$/.test(s)) return 'level-3';
    if (s.length === 1 && /^[a-z]$/.test(s)) return 'level-4';
    if ('㈠㈡㈢㈣㈤㈥㈦㈧㈨㈩'.indexOf(s) >= 0) return 'level-5';
    if ('⑴⑵⑶⑷⑸⑹⑺⑻⑼⑽'.indexOf(s) >= 0) return 'level-6';
    return 'level-3';
  }

  // 提取星期：「第一周 • 周一」-> 「周一」
  function extractDay(s) {
    s = String(s||'');
    if (s.indexOf('•') >= 0) return s.split('•')[1].trim();
    return s;
  }

  // 当前星期对应索引（周一=0 ... 周日=6）
  function currentWeekdayIdx() {
    var d = new Date().getDay();
    return d === 0 ? 6 : d - 1;
  }

  // ── 容器与视图切换 ────────────────────────────────────────────────────

  function getApp() { return document.getElementById('app') || document.body; }

  function showApp() {
    if (win._cxShowApp) { win._cxShowApp(); return; }
    var h=document.getElementById('homeView'),a=document.getElementById('app');
    if (h) h.style.display='none';
    if (a) a.style.display='';
  }
  function showHome() {
    if (win._cxShowHome) { win._cxShowHome(); return; }
    var h=document.getElementById('homeView'),a=document.getElementById('app');
    if (h) h.style.display='';
    if (a) a.style.display='none';
    document.title = '特会信息合集';
  }

  function setMeta(training) {
    var m1 = document.querySelector('meta[name="training-title"]');
    if (m1 && training) m1.setAttribute('content', training.title || '');
    var m2 = document.querySelector('meta[name="app-version"]');
    if (m2 && training && training.app_version) m2.setAttribute('content', training.app_version);
  }

  // ── 通用片段：page_navigation + bottom-control-bar ────────────────────

  function buildBottomControlBar() {
    return '' +
      '<div class="bottom-control-bar" id="bottomControlBar" style="display:none;">' +
        '<button class="control-btn play-pause-btn" id="playPauseBtn" title="播放/暂停" aria-label="播放">' +
          '<span class="play-icon">' + cxIcon('play') + '</span>' +
          '<span class="pause-icon" style="display:none;">' + cxIcon('pause') + '</span>' +
        '</button>' +
        '<button class="control-btn loop-btn" id="loopBtn" title="只播放当前页面" aria-label="只播放当前页面">' + cxIcon('repeat') + '</button>' +
        '<div class="progress-section">' +
          '<div class="progress-column">' +
            '<input type="range" id="progressBar" class="progress-bar" aria-label="朗读进度" min="0" max="100" value="0" step="0.1">' +
            '<span class="speech-time" id="speechTime">00:00 / 00:00</span>' +
          '</div>' +
          '<select id="rateSelect" class="control-select" title="语速" aria-label="朗读语速">' +
            '<option value="0.5">0.5x</option>' +
            '<option value="0.75">0.75x</option>' +
            '<option value="1" selected>1x</option>' +
            '<option value="1.25">1.25x</option>' +
            '<option value="1.5">1.5x</option>' +
            '<option value="2">2x</option>' +
          '</select>' +
        '</div>' +
      '</div>';
  }

  function homeLink() {
    var label = isClassicUi() ? '返回主页' : cxIcon('arrow-left') + '首页';
    return '<a href="javascript:void(0)" class="nav-link" title="返回主页" onclick="CXRouter.navigate(\'\')">' + label + '</a>';
  }

  // 标签、目录记忆和书签共用可用视图，旧资源/异机进度可能没有原来的页签。
  var viewNames = {cv:'纲目', cx:'晨读', h:'听抄', ts:'详情', sg:'诗歌', zs:'职事信息', burden:'负担'};
  function chapterViews(chapter) {
    var views = ['cv'];
    if ((chapter.message_content && chapter.message_content.length) || chapter.has_listen_block) views.push('h');
    if (chapter.morning_revivals && chapter.morning_revivals.length) views.push('cx');
    if (hasBurdenContent(chapter)) views.push('burden');
    if (chapter.hymn_number || chapter.hymn_image || (chapter.hymn_lyrics && chapter.hymn_lyrics.length)) views.push('sg');
    if (chapter.ministry_excerpt && String(chapter.ministry_excerpt).trim()) views.push('zs');
    return views;
  }

  function readingView(chapter, saved) {
    var views = chapterViews(chapter);
    if (saved === 'ts' && chapter.detail_sections && chapter.detail_sections.length) return saved;
    if (views.indexOf(saved) !== -1) return saved;
    return views.indexOf('cx') !== -1 ? 'cx' : 'cv';
  }

  function buildPageNavigation(batchPath, chapter, activeView, training) {
    var num = chapter.number;
    function link(view, label) {
      var act = (view === activeView || (view === 'h' && activeView === 'ts')) ? ' active' : '';
      return '<a href="javascript:void(0)" class="nav-link' + act + '" title="' + label + '" onclick="CXRouter.navigate(\'' +
        escAttr(batchPath) + '/' + num + '/' + view + '\')">' + label + '</a>';
    }
    var html = '<div class="page-navigation" role="navigation" aria-label="篇章视图">';
    html += '<a href="javascript:void(0)" class="nav-link" title="返回目录" onclick="CXRouter.navigate(\'' + escAttr(batchPath) + '\')">' + (isClassicUi() ? '' : cxIcon('arrow-left')) + '返回</a>';
    chapterViews(chapter).forEach(function(view) {
      html += link(view, view === 'zs' ? '职事' : viewNames[view]);
    });
    html += navSearchButton();
    html += '</div>';
    html += buildBottomControlBar();
    return html;
  }

  function buildChapterHeader(chapter, chEn, training) {
    var enTitle = chEn ? chEn.title_en : null;
    var titleHtml;
    if (enTitle) {
      // 英中对照：EN 主位；h2 内只能用 span（CSS display 由 .pair-bilingual 控制）
      titleHtml = '<h2 class="chapter-title">' +
        pairHtml(escText(enTitle), '第' + chapter.number + '篇 ' + escText(chapter.title), 'span') +
        '</h2>';
    } else {
      titleHtml = '<h2 class="chapter-title">第' + chapter.number + '篇 ' + escText(chapter.title) + '</h2>';
    }
    return '<div class="header header--chapter">' + headerKicker(training) + titleHtml + '</div>';
  }

  function buildFooter(training) {
    if (!training) return '';
    var label = isClassicUi() ? training.year + '-' + training.season : trainingKicker(training);
    return '<div class="footer"><p>' + escText(label) + '</p></div>';
  }

  // ── 纲目递归（cv 视图 + 晨读 outline）─────────────────────────────────

  /* ctx-box：用可变对象在递归渲染中传播上下文，避免父节点识别出的书卷/章无法传给子节点 */
  function toCtxBox(ctx) {
    if (ctx && typeof ctx === 'object' && 'val' in ctx) return ctx; // 已是 box
    return { val: (typeof ctx === 'string' ? ctx : '') };
  }
  function scanCtxBox(text, box) {
    if (!win.CXRef || !win.CXRef.scanCtx) return;
    var next = win.CXRef.scanCtx(text, box.val);
    if (next) box.val = next;
  }

  // 只隔离编号，题文仍直接挂在朗读段落下，便于按句高亮。全角空格也参与划线坐标，不能删。
  function outlinePrefix(level, subId, collapsed) {
    var gap = '<span class="outline-gap">\u3000</span>';
    if (!subId) return level ? '<span class="outline-number">' + escText(level) + '</span>' + gap : gap;
    return '<span class="outline-number outline-lvl-toggle' + (collapsed ? '' : ' expanded') +
      '" role="button" tabindex="0" aria-label="' + escAttr((level || '') + ' 子纲目') +
      '" aria-expanded="' + !collapsed + '" aria-controls="' + escAttr(subId) +
      '" data-toggle-for="' + escAttr(subId) + '" onclick="toggleSection(this.dataset.toggleFor)">' +
      escText(level) + '</span>' + gap;
  }

  document.addEventListener('keydown', function(e) {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('outline-lvl-toggle')) {
      e.preventDefault();
      if (!e.repeat) e.target.click();
    }
  });

  function renderOutlineSection(sec, depth, parentId, defaultCollapsed, idPrefix, ctx, enSec) {
    parentId = parentId || '';
    idPrefix = idPrefix || '';
    var box = toCtxBox(ctx);
    // 本节点是否启用英中对照：enSec 存在且有英文标题才包 pair；子树对位用原始 enSec
    var enPair = (enSec && enSec.title) ? enSec : null;
    // 若纲目节点有脚注经文提供的 ctx_scripture（阿拉伯格式如"弗4:23"），用它更新上下文
    // 这确保后续的相对引用（如"五1""17节"）能正确回溯到准确的书卷和章号
    if (sec.ctx_scripture && win.CXRef && win.CXRef.scanCtx) {
      var newCtx = win.CXRef.scanCtx(sec.ctx_scripture, box.val);
      if (newCtx) box.val = newCtx;
    }
    // 英文引用补全书卷所需的上下文：取中文标题扫描前的「最近一次引用」，
    // 使「—12:1」「—vv. 1-14」等省略书卷的引用与中文同级引用指向同一处。
    var enCtx = box.val;
    var sectionId = idPrefix + (parentId ? (parentId + '-' + sec.level) : sec.level);
    var hasChildren = sec.children && sec.children.length > 0;
    var lvCls = outlineLevelClass(sec.level);
    var titleKey = sec.level + '\u3000' + sec.title;
    var subId = hasChildren ? 'subsection-' + sectionId : '';
    var titleHtml = outlinePrefix(sec.level, subId, defaultCollapsed) + wrapRefs(sec.title, box.val);
    scanCtxBox(titleKey, box);
    // 英中对照：EN 段（toggle span 复用同一 subId，两侧行均可点击折叠）
    if (enPair) {
      var prefix = hasChildren || enPair.level ? outlinePrefix(enPair.level, subId, defaultCollapsed) : '';
      var enTitleHtml = prefix + wrapEn(enPair.title, enCtx);
      titleHtml = pairHtml(enTitleHtml, titleHtml);
    }

    var html = '<div class="section" id="section-' + escAttr(sectionId) + '" data-level="' + depth + '">';
    // 「拾壹」「十一」以及较长的罗马数字要给箭头额外留位。
    var wide = String(sec.level || '').length > 1 || (enPair && String(enPair.level || '').length > 2);
    html += '<div class="outline-item ' + lvCls + (wide ? ' outline-wide' : '') + '">';
    html += titleHtml;
    html += '</div>';
    if (sec.content && sec.content.length) {
      html += '<div class="outline-node-content">';
      for (var ci = 0; ci < sec.content.length; ci++) {
        var cnContentHtml = wrapRefs(sec.content[ci], box.val);
        var enContent = enPair && enPair.content && enPair.content[ci];
        html += '<div class="outline-content-text">' +
          (enContent ? pairHtml(wrapEn(enContent, box.val), cnContentHtml) : cnContentHtml) + '</div>';
        scanCtxBox(sec.content[ci], box);
      }
      html += '</div>';
    }

    if (hasChildren) {
      var disp = defaultCollapsed ? 'none' : 'block';
      html += '<div class="subsections" id="subsection-' + escAttr(sectionId) +
              '" data-parent-level="' + depth + '" style="display: ' + disp + ';">';
      for (var i = 0; i < sec.children.length; i++) {
        // EN 子树按 index 对位递归（逐节点缺英文时该子树回退纯中文）
        var enChild = (enSec && enSec.children) ? enSec.children[i] : undefined;
        html += renderOutlineSection(sec.children[i], depth + 1, sectionId, defaultCollapsed, '', box, enChild);
      }
      html += '</div>';
    }
    html += '</div>';
    return html;
  }

  // ── 听抄递归（h 视图）— 与 message.html macro 一致 ─────────────────

  function renderMessageSection(sec, depth, ctx) {
    var box = toCtxBox(ctx);
    // 用脚注经文提供的准确 ctx_scripture 校准上下文
    if (sec.ctx_scripture && win.CXRef && win.CXRef.scanCtx) {
      var newCtx = win.CXRef.scanCtx(sec.ctx_scripture, box.val);
      if (newCtx) box.val = newCtx;
    }
    var html = '<div class="section">';
    var titleKey = sec.level + '\u3000' + sec.title;
    html += '<div class="section-level' + depth + '">' + wrapRefs(titleKey, box.val) + '</div>';
    scanCtxBox(titleKey, box);
    if (sec.content && sec.content.length) {
      html += '<div class="section-content">';
      for (var i = 0; i < sec.content.length; i++) {
        html += '<p class="content-text">' + wrapRefs(sec.content[i], box.val) + '</p>';
        scanCtxBox(sec.content[i], box);
      }
      html += '</div>';
    }
    if (sec.children && sec.children.length) {
      html += '<div class="subsections">';
      for (var ci = 0; ci < sec.children.length; ci++) {
        html += renderMessageSection(sec.children[ci], depth + 1, box);
      }
      html += '</div>';
    }
    html += '</div>';
    return html;
  }

  // ── 详情递归（ts 视图）— 与 details.html macro 一致 ──────────────

  function renderDetailSection(sec, ctx) {
    var box = toCtxBox(ctx);
    // 用脚注经文提供的准确 ctx_scripture 校准上下文
    if (sec.ctx_scripture && win.CXRef && win.CXRef.scanCtx) {
      var newCtx = win.CXRef.scanCtx(sec.ctx_scripture, box.val);
      if (newCtx) box.val = newCtx;
    }
    var levelLen = (sec.level || '').length;
    var levelN = levelLen <= 4 ? levelLen : 4;
    if (levelN === 0) levelN = 1;
    var html = '<div class="section" id="section-' + escAttr(sec.level || '') + '">';
    if (sec.level || sec.title) {
      var titleKey = sec.level + '\u3000' + sec.title;
      html += '<div class="section-level' + levelN + '">' + wrapRefs(titleKey, box.val) + '</div>';
      scanCtxBox(titleKey, box);
    }
    if (sec.content && sec.content.length) {
      for (var i = 0; i < sec.content.length; i++) {
        html += '<div class="content-text">' + wrapRefs(sec.content[i], box.val) + '</div>';
        scanCtxBox(sec.content[i], box);
      }
    }
    if (sec.children && sec.children.length) {
      for (var ci = 0; ci < sec.children.length; ci++) {
        html += renderDetailSection(sec.children[ci], box);
      }
    }
    html += '</div>';
    return html;
  }

  // ── 视图: cv（纲目）────────────────────────────────────────────────────

  function renderCv(batchPath, chapter, training, chEn) {
    var nav = buildPageNavigation(batchPath, chapter, 'cv', training);
    var header = buildChapterHeader(chapter, chEn, training);

    var scriptureBlock = '';
    if (chapter.scripture) {
      var scrInner = buildScriptureBanner(chapter.scripture, chapter.scripture_verses);
      var scrEn = chEn ? chEn.scripture_en : null;
      if (scrEn) {
        // 英中对照：'读经：'前缀移入中文段，避免悬在 pair 外
        scriptureBlock = '<div class="scripture-section"><div class="scripture">' +
          pairHtml(wrapEn(scrEn), '读经：' + scrInner) + '</div></div>';
      } else {
        scriptureBlock = '<div class="scripture-section"><div class="scripture">读经：' + scrInner + '</div></div>';
      }
    }

    var controls = '<div class="outline-level-controls">' +
      '<button class="level-btn" data-max-level="1" aria-pressed="false" onclick="expandToLevel(1)" title="只显示大纲（一级）">大纲</button>' +
      '<button class="level-btn" data-max-level="2" aria-pressed="false" onclick="expandToLevel(2)" title="显示大纲和中纲（一二级）">大中纲</button>' +
      '<button class="level-btn active" data-max-level="all" aria-pressed="true" onclick="expandToLevel()" title="显示全部内容">全部</button>' +
      '</div>';

    var sections = '';
    var secs = chapter.outline_sections || [];
    var secsEn = chEn ? chEn.outline_sections_en : null;
    var ctxBox = {val: chapter.scripture || ''};
    for (var i = 0; i < secs.length; i++) {
      sections += renderOutlineSection(secs[i], 1, '', false, '', ctxBox,
        secsEn ? secsEn[i] : undefined);
    }

    var html = '<div class="container">' +
      header +
      '<div class="content"><div class="outline-page">' +
      nav + scriptureBlock + controls +
      '<div class="outline-content">' + sections + '</div>' +
      '</div></div>' +
      buildFooter(training) +
      '</div>';

    setContent(html, 'cv', batchPath, chapter, training);
  }

  // 听抄一级大点与同篇纲目一级大点对应时，借用纲目已校准的 ctx_scripture。
  // 不在听抄一级大点之间共享完整上下文：正文讲述中提到的其他书卷会污染后续
  // 大点标题（如本应继承以弗所书的「一22～23」被带到耶利米书）。
  function findOutlineRootCtx(chapter, detailSec, index) {
    if (!chapter || !detailSec || detailSec.ctx_scripture) return '';
    var outlines = chapter.outline_sections || [];
    function key(s) {
      return (s && s.level || '') + '|' + String(s && s.title || '')
        .replace(/\s+/g, '').replace(/[─—]/g, '—').replace(/～/g, '~');
    }
    var target = key(detailSec);
    var matched = outlines[index];
    if (!matched || key(matched) !== target) {
      matched = null;
      for (var i = 0; i < outlines.length; i++) {
        if (key(outlines[i]) === target) { matched = outlines[i]; break; }
      }
    }
    return matched && matched.ctx_scripture ? matched.ctx_scripture : '';
  }

  // ── 视图: h（听抄）────────────────────────────────────────────────────

  function renderH(batchPath, chapter, training) {
    // 无听抄内容时跳转 cv：
    // TXT 导入路径用 has_listen_block 判断（即使 pre 为空、message_content=[]，detail_sections 仍可有正文）
    // Python 路径直接依赖 message_content 非空
    var hasContent = (chapter.message_content && chapter.message_content.length) || chapter.has_listen_block;
    if (!hasContent) {
      if (win.CXRouter) win.CXRouter.navigateReplace(batchPath + '/' + chapter.number + '/cv');
      return;
    }
    var nav = buildPageNavigation(batchPath, chapter, 'h', training);
    var header = buildChapterHeader(chapter, null, training);

    var scriptureBlock = '';
    if (chapter.scripture) {
      var inner = buildScriptureBanner(chapter.scripture, chapter.scripture_verses);
      scriptureBlock = '<div class="scripture-section"><div class="scripture">读经：' + inner + '</div></div>';
    }

    var content = '';
    var msgs = chapter.message_content || [];
    var msgCtxBox = {val: chapter.scripture || ''};
    for (var mi = 0; mi < msgs.length; mi++) {
      content += '<p class="content-text">' + wrapRefs(msgs[mi], msgCtxBox.val) + '</p>';
      scanCtxBox(msgs[mi], msgCtxBox);
    }
    var detailSecs = chapter.detail_sections || [];
    for (var di = 0; di < detailSecs.length; di++) {
      // 一级大点仍各自从 msgCtxBox.val 起算，避免正文上下文跨大点污染；
      // 仅当同篇纲目有对应节点及 ctx_scripture 时，用该校准上下文覆盖起点。
      var rootCtx = msgCtxBox.val;
      var outlineCtx = findOutlineRootCtx(chapter, detailSecs[di], di);
      if (outlineCtx && win.CXRef && win.CXRef.scanCtx) {
        var calibratedCtx = win.CXRef.scanCtx(outlineCtx, rootCtx);
        if (calibratedCtx) rootCtx = calibratedCtx;
      }
      content += renderMessageSection(detailSecs[di], 1, rootCtx);
    }

    var html = '<div class="container">' +
      header +
      '<div class="content"><div class="message-page">' +
      nav + scriptureBlock +
      '<div class="message-content">' + content + '</div>' +
      '</div></div>' +
      buildFooter(training) +
      '</div>';

    setContent(html, 'h', batchPath, chapter, training);
  }

  // ── 视图: ts（详情）────────────────────────────────────────────────────

  function renderTs(batchPath, chapter, training) {
    var nav = buildPageNavigation(batchPath, chapter, 'ts', training);
    var header = buildChapterHeader(chapter, null, training);
    var scriptureBlock = chapter.scripture
      ? '<div class="scripture">读经：' + buildScriptureBanner(chapter.scripture, chapter.scripture_verses) + '</div>'
      : '';

    var content = '';
    var secs = chapter.detail_sections || [];
    var tsCtxBox = {val: chapter.scripture || ''};
    for (var i = 0; i < secs.length; i++) {
      content += renderDetailSection(secs[i], tsCtxBox);
    }

    var html = '<div class="container">' +
      header +
      '<div class="content"><div class="details-page">' +
      nav + scriptureBlock +
      '<div class="details-content">' + content + '</div>' +
      '</div></div>' +
      buildFooter(training) +
      '</div>';

    setContent(html, 'ts', batchPath, chapter, training);
  }

  // ── 视图: sg（诗歌）────────────────────────────────────────────────────

  function renderSg(batchPath, chapter, training) {
    var nav = buildPageNavigation(batchPath, chapter, 'sg', training);
    var header = buildChapterHeader(chapter, null, training);
    var root = win.CX_ROOT || './';

    var inner = '';
    // 判断是否有诗歌内容（编号、图片或歌词任一即可）
    var hasHymnImages = (chapter.hymn_images && chapter.hymn_images.length) || chapter.hymn_image;
    var hasHymnLyrics = chapter.hymn_lyrics && chapter.hymn_lyrics.length;
    if (chapter.hymn_number || hasHymnImages || hasHymnLyrics) {
      inner = '<div class="hymn-info">';
      if (chapter.hymn_number) {
        inner += '<h3>诗歌</h3>' +
          '<p class="hymn-number-display">' + escText(chapter.hymn_number) + '</p>';
      } else {
        inner += '<h3>诗歌</h3>';
      }

      // 支持多图（hymn_images 优先，向后兼容 hymn_image）
      var images = (chapter.hymn_images && chapter.hymn_images.length)
        ? chapter.hymn_images
        : (chapter.hymn_image ? [chapter.hymn_image] : []);

      // 构建 imgUrl：data URL 直接使用，否则拼接路径
      function hymnUrl(p) {
        if (/^data:/i.test(p)) return p;
        return root + escAttr(batchPath) + '/' + escAttr(p);
      }

      if (images.length > 1) {
        // 多图：直接上下堆叠显示
        inner += '<div class="hymn-images-stack">';
        for (var i = 0; i < images.length; i++) {
          var imgUrl = hymnUrl(images[i]);
          var allUrls = images.map(function(p) { return escAttr(JSON.stringify(hymnUrl(p))); }).join(',');
          inner += '<div class="hymn-image">' +
            '<img src="' + imgUrl + '" alt="诗歌第' + (i + 1) + '页" class="hymn-img-clickable" role="button" tabindex="0" aria-haspopup="dialog" aria-controls="imageViewer"' +
            ' onclick="window.openImageViewer&&openImageViewer(this.src,[' + allUrls + '],' + i + ')">' +
            '</div>';
        }
        inner += '<p class="click-hint">' + cxIcon('expand') + ' 点击图片放大查看</p>';
        inner += '</div>';
      } else if (images.length === 1) {
        var imgUrl = hymnUrl(images[0]);
        inner += '<div class="hymn-image">' +
          '<img src="' + imgUrl + '" alt="诗歌内容" class="hymn-img-clickable" role="button" tabindex="0" aria-haspopup="dialog" aria-controls="imageViewer" onclick="window.openImageViewer&&openImageViewer(this.src)">' +
          '<p class="click-hint">' + cxIcon('expand') + ' 点击图片放大查看</p>' +
          '</div>';
      }
      inner += '</div>';

      // 歌词（来自 EPUB 的 calibre_text_hymns 段落）
      var lyrics = chapter.hymn_lyrics;
      if (lyrics && lyrics.length) {
        inner += '<div class="hymn-lyrics">';
        for (var li = 0; li < lyrics.length; li++) {
          var raw = lyrics[li];
          if (!raw) continue;
          var lines = raw.split('\n');
          inner += '<div class="hymn-stanza">';
          // 第一行如果是纯数字（节号），单独渲染为节号标识
          var startIdx = 0;
          if (lines.length > 1 && /^\d+$/.test(lines[0].trim())) {
            inner += '<span class="hymn-stanza-num">' + escText(lines[0].trim()) + '</span>';
            startIdx = 1;
          }
          for (var lj = startIdx; lj < lines.length; lj++) {
            var lineText = lines[lj].trim();
            if (lineText) {
              inner += '<p class="hymn-lyric-line">' + escText(lineText) + '</p>';
            }
          }
          inner += '</div>';
        }
        inner += '</div>';
      }
    } else {
      // 有图片或歌词但无编号时，仍然渲染诗歌内容（上面已进入 if 分支）
      // 此 else 分支仅在完全无诗歌信息时触发
      inner = '<p class="no-content">暂无诗歌信息</p>';
    }
    inner += '<div class="hymn-note"><p>' + (window.CX_ICON ? window.CX_ICON('lightbulb') : '') + '本诗歌在原始文档中以图片格式存储，完整内容请查阅相应的诗歌本</p></div>';

    var html = '<div class="container">' +
      header +
      '<div class="content"><div class="hymn-page">' + nav + inner + '</div></div>' +
      buildFooter(training) +
      '</div>';

    setContent(html, 'sg', batchPath, chapter, training);
  }

  // ── 视图: zs（职事信息摘录）─ 按 \n\n 分段 ─────────────────────────

  function renderZs(batchPath, chapter, training) {
    var nav = buildPageNavigation(batchPath, chapter, 'zs', training);
    var header = buildChapterHeader(chapter, null, training);
    var scriptureBlock = chapter.scripture
      ? '<div class="scripture">读经：' + buildScriptureBanner(chapter.scripture, chapter.scripture_verses) + '</div>'
      : '';

    var content = '';
    var excerpt = chapter.ministry_excerpt || '';
    if (excerpt) {
      var zsCtxBox = {val: chapter.scripture || ''};
      var paragraphs = excerpt.split(/\n\s*\n/);
      for (var i = 0; i < paragraphs.length; i++) {
        var p = paragraphs[i].trim();
        if (!p) continue;
        if (p.length < 30 && p.indexOf('\n') < 0) {
          content += '<h3 class="ministry-subtitle">' + escText(p) + '</h3>';
        } else {
          content += '<p class="content-text">' + wrapRefs(p, zsCtxBox.val) + '</p>';
          scanCtxBox(p, zsCtxBox);
        }
      }
    } else {
      content = '<p class="no-content">暂无职事信息摘录</p>';
    }

    var html = '<div class="container">' +
      header +
      '<div class="content"><div class="ministry-page">' +
      nav + scriptureBlock +
      '<div class="ministry-content">' + content + '</div>' +
      '</div></div>' +
      buildFooter(training) +
      '</div>';

    setContent(html, 'zs', batchPath, chapter, training);
  }

  // ── 视图: burden（负担应用，抓取自 Notion，仅供参考）─────────────────

  // 负担应用内容（down_resource.py 抓取 → training.json 的 chapter.burden）
  function hasBurdenContent(chapter) {
    return !!(chapter && chapter.burden && chapter.burden.blocks && chapter.burden.blocks.length);
  }

  function burdenMarkClass(token) {
    token = String(token || '');
    if (token === 'b') return 'bm-b';
    if (token === 'u') return 'bm-u';
    if (token === 'i') return 'bm-i';
    if (token === 's') return 'bm-s';
    if (token === 'code') return 'bm-code';
    // 原 Notion 内容以字体颜色为主（color:<color>），少量背景色（bg:<color>）；
    // 兼容旧数据 token：h:/c: 及 color:<color>_background 同样分别映射
    if (token.indexOf('bg:') === 0) {
      var bgColor = token.slice(3).replace(/[^a-z_]/g, '') || 'default';
      return 'bm-bg-' + bgColor;
    }
    if (token.indexOf('color:') === 0 || token.indexOf('h:') === 0 || token.indexOf('c:') === 0) {
      var color = token.slice(token.indexOf(':') + 1).replace(/[^a-z_]/g, '') || 'default';
      if (/_background$/.test(color)) return 'bm-bg-' + (color.slice(0, -11) || 'default');
      return 'bm-color-' + color;
    }
    return '';
  }

  // 按原始片段渲染重点标记（加粗/下划线/字体颜色等），片段内仍支持经文引用弹窗
  function renderBurdenRuns(runs, box) {
    var out = '';
    for (var i = 0; i < runs.length; i++) {
      var r = runs[i] || {};
      var t = String(r.text || '');
      if (!t) continue;
      var inner = wrapRefs(t, box.val);
      scanCtxBox(t, box);
      var cls = '';
      var marks = r.marks || [];
      for (var m = 0; m < marks.length; m++) {
        var c = burdenMarkClass(marks[m]);
        if (c) cls += (cls ? ' ' : '') + c;
      }
      out += cls ? ('<span class="' + cls + '">' + inner + '</span>') : inner;
    }
    return out;
  }

  function renderBurdenBody(chapter) {
    var blocks = (chapter && chapter.burden && chapter.burden.blocks) || [];
    if (!blocks.length) return '';
    var box = toCtxBox(chapter.scripture || '');
    // 页签内标识：仅供参考（内容抓取自 Notion，非官方发布）
    var html = '<div class="burden-notice">' + _uiText('本页内容抓取自 Notion，仅供参考', 'For reference only') + '</div>';
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i] || {};
      var text = String(b.text || '');
      var hasRuns = !!(b.runs && b.runs.length);
      if (!text && !hasRuns) continue;
      var inner = hasRuns ? renderBurdenRuns(b.runs, box) : wrapRefs(text, box.val);
      if (!hasRuns) scanCtxBox(text, box);
      if (b.type === 'heading') {
        var lv = parseInt(b.level, 10);
        if (!(lv >= 1 && lv <= 3)) lv = 1;
        html += '<p class="content-text burden-heading burden-heading-lv' + lv + '">' + inner + '</p>';
      } else {
        html += '<p class="content-text">' + inner + '</p>';
      }
    }
    return html;
  }

  function renderBurden(batchPath, chapter, training) {
    var nav = buildPageNavigation(batchPath, chapter, 'burden', training);
    var header = buildChapterHeader(chapter, null, training);
    var body = hasBurdenContent(chapter)
      ? renderBurdenBody(chapter)
      : '<p class="no-content">暂无负担应用内容</p>';
    var html = '<div class="container">' +
      header +
      '<div class="content"><div class="burden-page">' +
      nav +
      '<div class="burden-content">' + body + '</div>' +
      '</div></div>' +
      buildFooter(training) +
      '</div>';
    setContent(html, 'burden', batchPath, chapter, training);
  }

  // ── 视图: cx（晨读）────────────────────────────────────────────────────

  function renderCx(batchPath, chapter, training, chEn, resume) {
    var nav = buildPageNavigation(batchPath, chapter, 'cx', training);
    var header = buildChapterHeader(chapter, chEn, training);
    var revivals = chapter.morning_revivals || [];

    if (!revivals.length) {
      if (win.CXRouter) win.CXRouter.navigateReplace(batchPath + '/' + chapter.number + '/cv');
      return;
    }

    var dayTabs = '';
    for (var di = 0; di < revivals.length; di++) {
      dayTabs += '<button class="day-link" data-day="' + di + '">' + escText(extractDay(revivals[di].day)) + '</button>';
    }

    var pages = '';
    for (var ri = 0; ri < revivals.length; ri++) {
      var rev = revivals[ri];
      // EN 天级数据按 index 对位（enchs 与 training 天序一致；缺失/无英文时 revEn 为 null）
      var revEn = (chEn && chEn.morning_revivals) ? chEn.morning_revivals[ri] : null;
      var dayPrefix = 'day' + (ri + 1) + '-';
      var feedingRefs = rev.feeding_refs || [];

      var outlineHtml = '';
      var revOutlineEn = revEn ? revEn.outline_en : null;
      if (rev.outline && rev.outline.length) {
        outlineHtml = '<div class="outline-section">';
        var cxOutlineBox = toCtxBox(chapter.scripture || '');
        for (var oi = 0; oi < rev.outline.length; oi++) {
          outlineHtml += renderOutlineSection(rev.outline[oi], 1, '', false, dayPrefix, cxOutlineBox,
            revOutlineEn ? revOutlineEn[oi] : undefined);
        }
        outlineHtml += '</div>';
      }

      var feedingHtml = '';
      var hasFeeding = (rev.feeding_scriptures && rev.feeding_scriptures.length) || (rev.morning_feeding && rev.morning_feeding.length);
      var hasReading = rev.message_reading && rev.message_reading.length;
      if (hasFeeding) {
        feedingHtml = '<div class="feeding-section"><h4>' + _uiText('晨兴喂养', 'Morning Nourishment') + '</h4>';
        var fs = rev.feeding_scriptures || [];
        var fsEn = revEn ? revEn.feeding_scriptures_en : null;
        for (var fi = 0; fi < fs.length; fi++) {
          var frefs = feedingRefs[fi] || '';
          // 英文段复用中文 feeding_refs 作 data-refs（英文引用已转中文标准引用，弹中文经文）
          var fsCn = frefs
            ? '<div class="scripture-block-static" data-refs="' + escAttr(frefs) + '">' + escText(fs[fi]) + '</div>'
            : '<div class="feeding-scripture">' + escText(fs[fi]) + '</div>';
          var fsEnItem = fsEn && fsEn[fi];
          if (fsEnItem) {
            var fsEnHtml = frefs
              ? '<div class="scripture-block-static" data-refs="' + escAttr(frefs) + '">' + wrapEn(fsEnItem) + '</div>'
              : '<div class="feeding-scripture">' + wrapEn(fsEnItem) + '</div>';
            feedingHtml += pairHtml(fsEnHtml, fsCn);
          } else {
            feedingHtml += fsCn;
          }
        }
        var mf = rev.morning_feeding || [];
        var mfEn = revEn ? revEn.morning_feeding_en : null;
        var mfBox = toCtxBox(chapter.scripture || '');
        for (var mfi = 0; mfi < mf.length; mfi++) {
          var mfCn = '<p class="content-text">' + wrapRefs(mf[mfi], mfBox.val) + '</p>';
          var mfEnItem = mfEn && mfEn[mfi];
          feedingHtml += mfEnItem
            ? pairHtml('<p class="content-text">' + wrapEn(mfEnItem, mfBox.val) + '</p>', mfCn)
            : mfCn;
          scanCtxBox(mf[mfi], mfBox);
        }
        feedingHtml += '</div>';
      }

      var readingHtml = '';
      if (hasReading) {
        readingHtml = '<div class="reading-section"><h4>' + _uiText('信息选读', 'Message Selection') + '</h4>';
        var mr = rev.message_reading;
        var mrEn = revEn ? revEn.message_reading_en : null;
        var mrBox = toCtxBox(chapter.scripture || '');
        for (var mri = 0; mri < mr.length; mri++) {
          var mrCn = '<p class="content-text">' + wrapRefs(mr[mri], mrBox.val) + '</p>';
          var mrEnItem = mrEn && mrEn[mri];
          readingHtml += mrEnItem
            ? pairHtml('<p class="content-text">' + wrapEn(mrEnItem, mrBox.val) + '</p>', mrCn)
            : mrCn;
          scanCtxBox(mr[mri], mrBox);
        }
        readingHtml += '</div>';
      }

      var refReadHtml = '';
      if (rev.ref_reading && rev.ref_reading.length) {
        var validRefs = rev.ref_reading.filter(function(l){ return l.indexOf('参读') >= 0; });
        if (validRefs.length) {
          var rrCn = '<p class="content-text">' + validRefs.map(escText).join('<br>') + '</p>';
          var rrEn = revEn && revEn.ref_reading_en
            ? revEn.ref_reading_en.filter(function(l){ return l.indexOf('Further Reading') >= 0; })
            : null;
          if (rrEn && rrEn.length) {
            refReadHtml = pairHtml(
              '<p class="content-text">' + rrEn.map(wrapEn).join('<br>') + '</p>', rrCn);
          } else {
            refReadHtml = rrCn;
          }
        }
      }

      var sep = (hasFeeding || hasReading) ? '<div class="content-separator"></div>' : '';

      pages += '<div class="day-page" data-day="' + (ri + 1) + '" data-page="' + ri + '">' +
        outlineHtml + sep + feedingHtml + readingHtml + refReadHtml +
        '</div>';
    }

    var html = '<div class="container">' +
      header +
      '<div class="content">' +
      '<div class="morning-revival-page">' +
      nav +
      '<div class="day-navigation">' + dayTabs + '</div>' +
      '<div class="pages-container" data-total-pages="' + revivals.length + '">' +
      '<div class="pages-track">' + pages + '</div>' +
      '</div>' +
      '<div class="page-controls">' +
      '<button class="prev-btn" id="prevBtn">' + (window.CX_ICON ? window.CX_ICON('arrow-left') : '<span>←</span>') + '<span class="btn-text">上一天</span></button>' +
      '<span class="page-indicator" id="pageIndicator">1 / ' + revivals.length + '</span>' +
      '<button class="next-btn" id="nextBtn"><span class="btn-text">下一天</span>' + (window.CX_ICON ? window.CX_ICON('arrow-right') : '<span>→</span>') + '</button>' +
      '</div>' +
      '</div>' +
      '</div>' +
      buildFooter(training) +
      '</div>';

    setContent(html, 'cx', batchPath, chapter, training);

    // 确定初始显示天（优先级）：书签跳转天 > 自动进度今日目标天 > 上次朗读的天 > 当前星期。
    // 书签 key 读后即删；朗读 key 读后保留（speech.js 恢复该天进度时按 day 匹配）。
    // 自动进度目标按当日缓存（cx_ap_target），同日重开/重渲染均有效且优先级高于朗读记录，
    // 周五朗读过也不会在周六把自动定位拉回周五；朗读记录只作为其它篇目/未启用自动进度时
    // 的「继续上次听到的那天」位置记忆。
    var bmDayKey = 'cx_bm_day:' + batchPath + '/' + chapter.number + '/cx';
    var bmDayVal = -1;
    try { bmDayVal = parseInt(localStorage.getItem(bmDayKey) || '-1', 10); localStorage.removeItem(bmDayKey); } catch(e){}
    var apDayVal = -1;
    if (bmDayVal < 0) {
      try {
        if (win.CXAutoProgress && typeof win.CXAutoProgress.getTodayDayIndex === 'function') {
          apDayVal = win.CXAutoProgress.getTodayDayIndex(batchPath, chapter.number);
          if (typeof apDayVal !== 'number' || isNaN(apDayVal)) apDayVal = -1;
        }
      } catch(e) { apDayVal = -1; }
    }
    var speechDayVal = -1;
    if (bmDayVal < 0 && apDayVal < 0) {
      try {
        var _spRaw = localStorage.getItem('cx_speech:' + batchPath + '/' + chapter.number + '/cx');
        if (_spRaw) {
          var _sp = JSON.parse(_spRaw);
          if (_sp && typeof _sp.day === 'number' && _sp.day >= 0) speechDayVal = _sp.day;
        }
      } catch(e){}
    }
    var initialPage = (bmDayVal >= 0) ? bmDayVal
      : (apDayVal >= 0 ? apDayVal
      : (speechDayVal >= 0 ? speechDayVal : currentWeekdayIdx()));
    // 仅书签跳转或切换界面恢复原位置，常规打开仍按上面的顺序定位。
    if (resume && Number.isInteger(resume.day) && resume.day >= 0 && resume.day < revivals.length) {
      initialPage = resume.day;
    } else {
      resume = null;
    }
    if (initialPage >= revivals.length) initialPage = 0;
    var pager = getApp().querySelector('.pages-container');
    setTimeout(function(){
      if (!pager || !pager.isConnected) return;
      initDayPager(initialPage);
      if (resume) restoreDayPosition(pager, resume);
    }, 0);
  }

  // ── 天翻页（晨读）─ 与 morning_revival.html 内嵌脚本一致 ──────────

  // 分页器容器高度实时同步（模块级状态）。
  // 晨读各天内容在首帧之后仍会变化：经文块 {N} 注号/[a] 串珠要等 bible-text.json
  // 异步加载完成后才注入、字体加载/字号切换、图片懒加载等都会改变当天高度。
  // 固定时间点重算在慢设备首次加载大 JSON 时可能错过，导致 .pages-container
  // 高度偏小、当天最底部被 overflow:hidden 截断；退出重进或切天时数据已缓存、
  // 高度正确，所以症状是"有时候不显示"。这里用 ResizeObserver 实时跟随。
  var _pagerObserver = null;
  var _pagerSyncHeight = null;
  var _pagerCleanup = null;
  var _afterScriptures = null;

  document.addEventListener('cx:scriptureBlocksRendered', function () {
    if (_pagerSyncHeight) _pagerSyncHeight();
    if (_afterScriptures) _afterScriptures();
  });
  // 页面从后台恢复 / 冷启动深链完成布局时补一次（后台渲染时测量值为 0）
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && _pagerSyncHeight) _pagerSyncHeight();
  });
  win.addEventListener('pageshow', function () {
    if (_pagerSyncHeight) _pagerSyncHeight();
  });

  function releasePagerObserver() {
    if (_pagerCleanup) _pagerCleanup();
    _pagerCleanup = null;
    _afterScriptures = null;
    if (_pagerObserver) {
      try { _pagerObserver.disconnect(); } catch (e) {}
      _pagerObserver = null;
    }
    _pagerSyncHeight = null;
  }

  function initDayPager(initialPage) {
    // 上一次渲染的观察器先释放，避免持续监听已从 DOM 移除的旧节点
    releasePagerObserver();
    var container = document.querySelector('.pages-container');
    if (!container) return;
    var totalPages = parseInt(container.dataset.totalPages, 10) || 0;
    if (!totalPages) return;

    var track = container.querySelector('.pages-track');
    var pages = container.querySelectorAll('.day-page');
    var dayLinks = document.querySelectorAll('.day-link');
    var prevBtn = document.getElementById('prevBtn');
    var nextBtn = document.getElementById('nextBtn');
    var indicator = document.getElementById('pageIndicator');
    var currentPage = 0;

    // 以 1px 精度把容器高度对齐到当前天（rAF 合并多次触发）
    var _hRaf = 0;
    function syncActiveHeight() {
      if (_hRaf) return;
      _hRaf = requestAnimationFrame(function () {
        _hRaf = 0;
        var active = pages[currentPage];
        if (!active || !active.isConnected) return;
        var h = active.offsetHeight;
        if (h > 0 && Math.abs(h - (parseInt(container.style.height, 10) || 0)) > 1) {
          container.style.height = h + 'px';
        }
      });
    }
    _pagerSyncHeight = syncActiveHeight;

    function setTrack(pct, animate) {
      // 重置容器内 scrollTop/scrollLeft，防止浏览器在选中文字时隐式滚动 overflow:hidden 元素，
      // 导致顶部内容被裁剪（overflow:clip 也一起处理，兼容旧版本）
      container.scrollTop = 0;
      container.scrollLeft = 0;
      track.style.transition = animate ? 'transform .3s cubic-bezier(.25,.46,.45,.94)' : 'none';
      track.style.transform = 'translateX(' + pct + '%)';
    }

    function updateHeight(retry) {
      var active = pages[currentPage];
      if (!active) return;
      
      var newHeight = active.offsetHeight;
      var currentHeight = parseInt(container.style.height, 10) || 0;
      
      // 如果高度还没计算出来（为0）或者内容实际高度变化了，更新容器高度
      if (newHeight > 0 && (currentHeight === 0 || Math.abs(newHeight - currentHeight) > 5)) {
        container.style.height = newHeight + 'px';
      } else if (!retry && newHeight === 0) {
        // 如果高度为0，可能是内容还没渲染完，重试一次
        requestAnimationFrame(function() {
          updateHeight(true);
        });
      }
    }

    function showPage(idx, scroll) {
      if (idx < 0 || idx >= totalPages || !container.isConnected || pages[idx].classList.contains('is-active')) return;
      if (win.CXSpeech && win.CXSpeech.cancel) try { win.CXSpeech.cancel(); } catch(e) {}
      currentPage = idx;
      setTrack(-currentPage * 100, scroll !== undefined);
      // 每次翻页也重置各 day-page 的 scrollTop，防止浏览器跟随选区时把内容滚走
      pages.forEach(function(p, i){
        p.scrollTop = 0; p.scrollLeft = 0;
        p.classList.toggle('is-active', i === currentPage);
        // 避免 Tab 键聚焦屏幕外其他天的编号或经文，使翻页容器意外滚动。
        p.toggleAttribute('inert', i !== currentPage);
      });
      dayLinks.forEach(function(l, i){
        l.classList.toggle('active', i === currentPage);
        l.setAttribute('aria-pressed', String(i === currentPage));
      });
      // 翻页时清除可能残留的跨天选区，确保不会带到新页面
      try {
        var sel = win.getSelection();
        if (sel) sel.removeAllRanges();
      } catch(e) {}
      if (prevBtn) prevBtn.disabled = currentPage === 0;
      if (nextBtn) nextBtn.disabled = currentPage === totalPages - 1;
      if (indicator) indicator.textContent = (currentPage+1) + ' / ' + totalPages;
      // 切到某天页时：若该天存在上次朗读记录（记录 day 与当前天一致），恢复进度条/高亮。
      // 朗读记录只在这样的“对上天页”场景使用，不参与初始显示天的选择。
      if (win.CXSpeech && typeof win.CXSpeech.restoreProgress === 'function') {
        try { win.CXSpeech.restoreProgress(); } catch(e) {}
      }
      requestAnimationFrame(function() {
        requestAnimationFrame(function() {
          updateHeight();
        });
      });
      // 翻页后延迟重算，防止异步渲染（经文引用包裹等）导致高度变化底部截断
      setTimeout(function() {
        var active = pages[currentPage];
        if (!active) return;
        var h = active.offsetHeight;
        var cur = parseInt(container.style.height, 10) || 0;
        if (h > 0 && Math.abs(h - cur) > 2) container.style.height = h + 'px';
      }, 300);
      if (scroll === true) win.scrollTo({top:0,behavior:'smooth'});
      // 固定时间点重算之外再补一次 1px 精度的对齐，消除 <5px 的残余偏差
      syncActiveHeight();
    }

    if (prevBtn) prevBtn.addEventListener('click', function(){ if (currentPage > 0) showPage(currentPage - 1, true); });
    if (nextBtn) nextBtn.addEventListener('click', function(){ if (currentPage < totalPages - 1) showPage(currentPage + 1, true); });
    dayLinks.forEach(function(l, i){ l.addEventListener('click', function(){ showPage(i, true); }); });

    var touchStartX = 0, touchStartY = 0, touchStartTime = 0, isDragging = false, isHorizontal = null;
    container.addEventListener('touchstart', function(e){
      var sel = win.getSelection();
      if (sel && sel.toString().length > 0) { isDragging = false; return; }
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchStartTime = Date.now();
      isDragging = true; isHorizontal = null;
      track.style.transition = 'none';
    }, {passive:true});

    container.addEventListener('touchmove', function(e){
      if (!isDragging) return;
      // 选中文字扩选时，浏览器会产生 touchmove；检测到有选区立即放弃翻页手势
      var sel = win.getSelection();
      if (sel && sel.toString().length > 0) { isDragging = false; setTrack(-currentPage * 100, true); return; }
      var dx = e.touches[0].clientX - touchStartX;
      var dy = e.touches[0].clientY - touchStartY;
      if (isHorizontal === null) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        // 水平方向需达到垂直分量的 2 倍，避免斜向滑动误触发翻页
        isHorizontal = Math.abs(dx) >= 2 * Math.abs(dy);
      }
      if (!isHorizontal) { setTrack(-currentPage * 100, true); isDragging = false; return; }
      var pct = -currentPage * 100 + dx / container.offsetWidth * 100;
      if (currentPage === 0 && dx > 0) pct = dx / container.offsetWidth * 30;
      if (currentPage === totalPages - 1 && dx < 0) pct = -currentPage * 100 + dx / container.offsetWidth * 30;
      setTrack(pct, false);
    }, {passive:true});

    container.addEventListener('touchend', function(e){
      if (!isDragging) return;
      isDragging = false;
      if (isHorizontal !== true) { setTrack(-currentPage * 100, true); return; }
      var dx = e.changedTouches[0].clientX - touchStartX;
      var dt = Date.now() - touchStartTime;
      var vel = Math.abs(dx) / (dt || 1); // px/ms
      var ratio = Math.abs(dx) / container.offsetWidth;
      // 超过容器宽度 20% 或速度 > 0.3px/ms（快速轻扫）则翻页
      if ((ratio > 0.20 || vel > 0.3) && dx < 0 && currentPage < totalPages - 1) showPage(currentPage + 1, false);
      else if ((ratio > 0.20 || vel > 0.3) && dx > 0 && currentPage > 0) showPage(currentPage - 1, false);
      else setTrack(-currentPage * 100, true);
    });

    function onPagerKey(e) {
      if (e.defaultPrevented || (e.target.closest && e.target.closest('[role="dialog"]'))) return;
      // 焦点在表单控件（进度条/倍速/搜索框等）时，方向键留给控件本身，
      // 不再劫持为翻页（否则拖动/微调进度条会误触翻页并取消朗读）
      var t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' ||
                t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.key === 'ArrowLeft' && prevBtn) prevBtn.click();
      else if (e.key === 'ArrowRight' && nextBtn) nextBtn.click();
    }

    showPage(initialPage || 0);
    document.addEventListener('keydown', onPagerKey);
    win.addEventListener('resize', updateHeight);
    _pagerCleanup = function() {
      document.removeEventListener('keydown', onPagerKey);
      win.removeEventListener('resize', updateHeight);
    };

    // ── 字体加载及延迟渲染后重新计算高度，防止底部内容被 overflow:hidden 截断 ──
    function _forceUpdateHeight() {
      var active = pages[currentPage];
      if (!active) return;
      var newHeight = active.offsetHeight;
      if (newHeight > 0) container.style.height = newHeight + 'px';
    }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function() {
        requestAnimationFrame(_forceUpdateHeight);
      });
    }
    setTimeout(_forceUpdateHeight, 400);
    setTimeout(_forceUpdateHeight, 1500);

    // ── 实时跟随当天内容高度变化 ──────────────────────────────────────
    // 经文注号/串珠注入、字体加载、字号切换、图片懒加载等均可能发生在上述
    // 固定时间点之后；ResizeObserver 在尺寸变化时立即补齐容器高度。
    if (win.ResizeObserver) {
      _pagerObserver = new win.ResizeObserver(function () { syncActiveHeight(); });
      pages.forEach(function (p) { _pagerObserver.observe(p); });
      // 容器自身也要观察：若初始化时页面不可见/处于后台，测量高度为 0 而未能
      // 写入内联高度，容器会被最高的那一天撑开（当天下方出现大片空白、翻页
      // 按钮被推出视口），此处可在布局完成后自动纠正。
      _pagerObserver.observe(container);
    }

    // ── 防止浏览器在选中文字时隐式滚动 overflow:hidden 容器 ──────────────
    // setTrack/showPage 已在翻页时重置，但静止阅读时选中文字也会触发隐式滚动。
    // 把容器和所有 day-page 的 scrollTop/Left 钉在 0，避免顶部内容被裁剪。
    function _lockScroll(el) {
      el.addEventListener('scroll', function () {
        if (el.scrollTop !== 0 || el.scrollLeft !== 0) {
          el.scrollTop = 0;
          el.scrollLeft = 0;
        }
      }, { passive: true });
    }
    _lockScroll(container);
    pages.forEach(function (p) { _lockScroll(p); });

    // ── 复制隔离：确保复制操作只包含当前活跃天的内容 ──────────────────
    // 防止浏览器 select-all（Ctrl+A / 长按全选）将非活跃天的内容一并复制。
    // 1) selectstart 防护：阻止选区从非活跃天开始
    pages.forEach(function (p, i) {
      p.addEventListener('selectstart', function (e) {
        if (i !== currentPage) {
          e.preventDefault();
        }
      });
    });

    // 2) copy 事件拦截：始终只复制用户实际选中的文本，防止隐藏天的内容被带入
    document.addEventListener('copy', function (e) {
      var activePage = pages[currentPage];
      if (!activePage) return;
      var sel = win.getSelection();
      if (!sel || sel.isCollapsed) return;

      e.preventDefault();
      /* 清理 .fn-ref(注号)/.xref-ref(串珠号) 上标，恢复历史行为：
         复制晨兴喂养经文时不带注号和串珠号。
         原因：CSS 已对二者设 user-select:none，但 Selection.toString()
         不检查 user-select，会把上标文本一并输出，故需在复制时手动剔除。 */
      var plainText = (function () {
        var holder = document.createElement('div');
        for (var i = 0; i < sel.rangeCount; i++) {
          var frag = sel.getRangeAt(i).cloneContents();
          var sups = frag.querySelectorAll('.fn-ref, .xref-ref');
          for (var j = sups.length - 1; j >= 0; j--) {
            sups[j].parentNode.removeChild(sups[j]);
          }
          holder.appendChild(frag);
        }
        /* 手动遍历 DOM 树，在块级元素边界插入换行符。
           不依赖 innerText（未挂载 DOM 时，旧版 Android WebView Chrome/88
           的 innerText 不识别块级边界，丢失所有换行）。
           textContent 则完全不产生换行。*/
        var BLOCK_TAGS = {P:1,DIV:1,H1:1,H2:1,H3:1,H4:1,H5:1,H6:1,
                          LI:1,TR:1,BLOCKQUOTE:1,SECTION:1,ARTICLE:1,
                          HEADER:1,FOOTER:1,MAIN:1,ASIDE:1,DETAILS:1,
                          SUMMARY:1,FIGURE:1,FIGCAPTION:1,DL:1,DT:1,
                          DD:1,PRE:1,ADDRESS:1,HR:1};
        function extractText(node) {
          var parts = [];
          if (node.nodeType === 3) { // TEXT_NODE
            parts.push(node.nodeValue);
          } else if (node.nodeType === 1) { // ELEMENT_NODE
            var tag = node.tagName;
            if (tag === 'BR') {
              parts.push('\n');
            } else {
              var isBlock = !!BLOCK_TAGS[tag];
              for (var c = node.firstChild; c; c = c.nextSibling) {
                parts.push(extractText(c));
              }
              if (isBlock) parts.push('\n');
            }
          }
          return parts.join('');
        }
        var text = extractText(holder).replace(/\n{2,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
        return text || holder.textContent;
      })();
      try {
        if (e.clipboardData) {
          e.clipboardData.setData('text/plain', plainText);
        }
      } catch (ex) {
        try {
          var ta = document.createElement('textarea');
          ta.value = plainText;
          ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        } catch (ex2) {}
      }
    });
  }

  // 书签跳转和界面切换的位置仅供匹配的下一次导航使用。
  var pendingResume = null;
  var dayBlocks = '.outline-item,.outline-content-text,.feeding-scripture,.scripture-block-static,.content-text,h4';

  // 界面切换会改变排版，优先定位到屏幕上缘的同一段，未到正文时才使用像素位置。
  function dayPosition(page) {
    var position = { day: Number(page.dataset.page), y: win.scrollY || 0 };
    if (page.getBoundingClientRect().top > 0) return position;
    var blocks = page.querySelectorAll(dayBlocks);
    for (var i = 0; i < blocks.length; i++) {
      var rect = blocks[i].getBoundingClientRect();
      if (rect.bottom > 0 && rect.height) {
        position.block = i;
        position.offset = rect.top;
        break;
      }
    }
    return position;
  }

  function restoreDayPosition(pager, position) {
    var page = pager.querySelector('.day-page.is-active');
    if (!page || !position.y) return;
    requestAnimationFrame(function() {
      requestAnimationFrame(function() {
        if (!page.isConnected || !page.classList.contains('is-active') || !page.getClientRects().length) return;
        var block = page.querySelectorAll(dayBlocks)[position.block];
        function alignBlock() {
          return win.scrollY + block.getBoundingClientRect().top - position.offset;
        }
        win.scrollTo(0, block ? alignBlock() : position.y);
        // 冷启动的经文注号异步插入，可能使上方多出一行；用户已滚动时不再校准。
        var unrendered = '.scripture-block-static[data-refs]:not([data-rendered])';
        if (block && page.querySelector(unrendered)) {
          var initialY = win.scrollY;
          _afterScriptures = function() {
            if (page.querySelector(unrendered)) return;
            _afterScriptures = null;
            if (win.scrollY === initialY && page.classList.contains('is-active') && block.getClientRects().length) {
              win.scrollTo(0, alignBlock());
            }
          };
        }
      });
    });
  }

  function saveStylePosition() {
    var page = getApp().querySelector('.day-page.is-active');
    if (!page || !win.CXRouter || !page.getClientRects().length) return;
    var position = dayPosition(page);
    position.route = win.CXRouter.currentPath();
    try { sessionStorage.setItem('cx_style_position', JSON.stringify(position)); } catch(e) {}
  }

  function takeResume(route) {
    var target = pendingResume;
    pendingResume = null;
    try {
      var stored = sessionStorage.getItem('cx_style_position');
      sessionStorage.removeItem('cx_style_position');
      if (!target && stored) target = JSON.parse(stored);
    } catch(e) {}
    return target && target.route === route ? target : null;
  }

  // ── 设置内容并初始化全部功能 ─────────────────────────────────────────

  function setContent(html, viewType, batchPath, chapter, training) {
    // 离开晨读分页器时释放高度观察器，避免持续监听已替换的旧节点
    if (viewType !== 'cx') releasePagerObserver();
    showApp();
    var app = getApp();
    rescueThemeBtn(); // 防止按钮随 innerHTML 替换被销毁

    // 提前读取 per-page 记忆滚动位置，在 innerHTML 设置前隐藏 app，
    // 避免"先渲染顶部 → 再跳到记忆位置"的视觉闪屏（cx 视图为分页器，无需记忆窗口滚动）
    var _preScroll = 0;
    if (viewType !== 'cx' && batchPath && chapter && chapter.number) {
      try {
        _preScroll = parseInt(localStorage.getItem('cx_scroll:' + batchPath + '/' + chapter.number + '/' + viewType) || '0', 10) || 0;
        // 向后兼容：听抄页兼容旧 cx_h_scroll key
        if (_preScroll === 0 && viewType === 'h') {
          _preScroll = parseInt(localStorage.getItem('cx_h_scroll:' + batchPath + '/' + chapter.number) || '0', 10) || 0;
        }
      } catch(e){}
    }
    // 冷启动兜底：若 per-page 键无记录，读取全局上次滚动位置
    var _restoreScroll = sessionStorage.getItem('cx_restore_scroll');
    var _savedScrollVal = _restoreScroll ? parseInt(localStorage.getItem('cx_last_scroll') || '0', 10) : 0;
    if (_preScroll === 0 && viewType !== 'cx' && _restoreScroll && _savedScrollVal > 0) {
      _preScroll = _savedScrollVal;
    }
    if (_preScroll > 0) {
      app.style.opacity = '0';
      app.style.transition = '';
    }

    app.innerHTML = html;

    // 语言模式标记：纯英文模式 CSS 左对齐钩子（P3：西文禁用 justify）
    try {
      document.documentElement.setAttribute('data-lang', _isEn() ? 'en' : 'cn');
    } catch(e){}

    try { if(window.Capacitor||window.navigator.standalone||(window.matchMedia&&(window.matchMedia('(display-mode: standalone)').matches||window.matchMedia('(display-mode: fullscreen)').matches||window.matchMedia('(display-mode: minimal-ui)').matches))){sessionStorage.setItem('cx_access','ok');try{document.cookie='cx_access=ok;path=/;max-age=31536000;samesite=lax';}catch(e){};} } catch(e) {}
    setMeta(training);
    document.title = '第' + (chapter ? chapter.number : '') + '篇 - ' + (viewNames[viewType] || '');

    win.CX_TRAINING_PATH = batchPath;  /* 告知 scripture-popup.js 当前训练路径，用于加载 scriptures-data.json */
    if (win.CXScripturePopup && win.CXScripturePopup.init) try { win.CXScripturePopup.init(); } catch(e){}
    if (win.CXFontControl && win.CXFontControl.apply) try { win.CXFontControl.apply(); } catch(e){}
    if (win.CXHighlight && win.CXHighlight.init) try { win.CXHighlight.init(); } catch(e){}
    else if (win.CXHighlight && win.CXHighlight.refresh) try { win.CXHighlight.refresh(); } catch(e){}

    initSearchBtn();
    relocateThemeBtn();
    initSpeechForView(viewType, chapter, batchPath);

    // 消费冷启动恢复标记
    if (_restoreScroll) sessionStorage.removeItem('cx_restore_scroll');

    try {
      var _today = new Date().toISOString().slice(0, 10);
      localStorage.setItem('cx_last_page', win.location.href);
      localStorage.setItem('cx_last_page_date', _today);
      localStorage.setItem('cx_last_page_view', viewType || '');
      localStorage.setItem('cx_last_scroll', '0'); // 重置，等待滚动事件更新
      // 记录每篇的上次访问视图，供目录页恢复导航目标
      if (batchPath && chapter && chapter.number) {
        localStorage.setItem('cx_chapter_view:' + batchPath + '/' + chapter.number, viewType || '');
      }
    } catch(e){}

    // 设置 per-page 滚动保存监听（cx 视图为分页器，不记忆窗口滚动）
    _scrollPageKey = (viewType !== 'cx' && batchPath && chapter && chapter.number)
      ? ('cx_scroll:' + batchPath + '/' + chapter.number + '/' + viewType) : null;
    if (_scrollSaveTimer) { clearTimeout(_scrollSaveTimer); _scrollSaveTimer = null; }
    if (_scrollSaveHandler) {
      win.removeEventListener('scroll', _scrollSaveHandler);
      _scrollSaveHandler = null;
    }
    _scrollSaveHandler = function() {
      if (_scrollSaveTimer) clearTimeout(_scrollSaveTimer);
      _scrollSaveTimer = setTimeout(function() {
        try {
          var _sy = String(win.scrollY || 0);
          localStorage.setItem('cx_last_scroll', _sy);
          if (_scrollPageKey) localStorage.setItem(_scrollPageKey, _sy);
        } catch(e){}
      }, 300);
    };
    win.addEventListener('scroll', _scrollSaveHandler, {passive: true});

    // 恢复滚动位置（除 cx 分页器外，所有视图从 per-page 键恢复；返回导航+冷启动均生效）
    if (viewType !== 'cx') {
      if (_preScroll > 0) {
        // 用双 RAF 代替固定延迟：保证 layout 完成后滚动，
        // 配合入口处的 opacity=0 实现"先定位再淡入"效果，彻底消除闪屏
        requestAnimationFrame(function() {
          requestAnimationFrame(function() {
            try { win.scrollTo(0, _preScroll); } catch(e){}
            var _app = getApp();
            _app.style.transition = 'opacity 0.15s ease';
            _app.style.opacity = '';
            setTimeout(function() { try { _app.style.transition = ''; } catch(e){} }, 200);
          });
        });
      } else {
        // 无记忆位置：确保 opacity 已还原（防御性清理）
        app.style.opacity = '';
        app.style.transition = '';
      }
    }

    if (win.CXSearch && win.CXSearch.handleSearchTargetSPA) {
      setTimeout(function(){ try { win.CXSearch.handleSearchTargetSPA(); } catch(e){} }, 100);
    }
  }

  // ── TTS 初始化 ──────────────────────────────────────────────────────────

  var speechInitTimer = null, viewGeneration = 0;
  // 同篇换视图和返回目录都可能走 replaceState，不能等 hashchange 或新页加载成功才停播。
  // 在旧 DOM 仍在时保存断点；旧训练/双语请求也不能回来重新绑定这一组控件。
  function beginView() {
    viewGeneration++;
    clearInterval(speechInitTimer);
    releasePagerObserver();
    if (win.CXSpeech && win.CXSpeech.destroy) win.CXSpeech.destroy();
    return viewGeneration;
  }

  function initSpeechForView(viewType, chapter, batchPath) {
    clearInterval(speechInitTimer);
    var bar = document.getElementById('bottomControlBar');
    if (!bar || !document.getElementById('playPauseBtn')) {
      if (win.CXSpeech && win.CXSpeech.destroy) win.CXSpeech.destroy();
      return;
    }
    function tryInit() {
      if (bar.isConnected === false) return true;
      if (!win.CXSpeech || !win.CXSpeech.init) return false;
      // TTS 语言跟随阅读模式：英中/纯英文读英文，中文显式 zh-CN
      var lang = _needEnchs() ? 'en-US' : 'zh-CN';
      // 朗读进度持久化 key：按批次/篇/视图隔离；缺任一要素则不启用持久化
      var speechStoreKey = (batchPath && chapter && chapter.number)
        ? ('cx_speech:' + batchPath + '/' + chapter.number + '/' + viewType) : null;
      win.CXSpeech.init({ getElements: buildGetElements(viewType, chapter), lang: lang, storageKey: speechStoreKey });
      return true;
    }
    if (!tryInit()) {
      var attempts = 0;
      speechInitTimer = setInterval(function(){ if (tryInit() || ++attempts > 50) clearInterval(speechInitTimer); }, 100);
    }
  }

  // 返回 [{el}] 供 speech.js 做朗读和高亮映射。
  // 遍历顺序决定朗读顺序，speech.js 负责文本提取并交共享内核生成坐标。
  function buildGetElements(viewType, chapter) {
    return function() {
      var segs = [];
      // 英中模式只读英文段（.pair-en）；纯英文模式无 pair 结构，
      // 走普通选择器路径收集的即是英文内容（TTS lang 已切 en-US）
      var blMode = _isEnchs();
      if (blMode) {
        // 英中模式：只读英文段（.pair-en，EN 主位即朗读顺序）
        var tEn = document.querySelector('.chapter-title .pair-en');
        if (tEn && tEn.textContent.trim()) segs.push({el: tEn});
        var sEn = document.querySelector('.scripture .pair-en');
        if (sEn && sEn.textContent.trim()) segs.push({el: sEn});
      } else {
        var titleEl = document.querySelector('.chapter-title');
        if (titleEl && titleEl.textContent.trim()) segs.push({el: titleEl});
        var scrEl = document.querySelector('.scripture');
        if (scrEl && scrEl.textContent.trim()) segs.push({el: scrEl});
      }

      if (viewType === 'cv') {
        if (blMode) {
          // 纲目区 pair 全在 .outline-content 内（header/scripture 已单独收集，避免重复）
          document.querySelectorAll('.outline-content .pair-en').forEach(function(el){
            if (el.textContent.trim()) segs.push({el: el});
          });
        } else {
          // 纲目节点标题 + 节点下正文段落（.outline-node-content > .outline-content-text）
          // 合并选择器按 DOM 文档顺序收集；漏掉 .outline-content-text 会导致节点下整段不朗读
          document.querySelectorAll('.outline-item, .outline-content-text').forEach(function(el){
            if (el.textContent.trim()) segs.push({el: el});
          });
        }
      } else if (viewType === 'cx') {
        var active = document.querySelector('.day-page.is-active') || document.querySelector('.day-page');
        if (active) {
          if (blMode) {
            active.querySelectorAll('.pair-en').forEach(function(el){
              if (el.textContent.trim()) segs.push({el: el});
            });
          } else {
            // 纲目节点标题 + 节点下正文段落按 DOM 顺序；漏掉 .outline-content-text 会整段不读
            active.querySelectorAll('.outline-item, .outline-content-text').forEach(function(el){
              if (el.textContent.trim()) segs.push({el: el});
            });
            var feedingSec = active.querySelector('.feeding-section');
            if (feedingSec) {
              // 两类经文条目可能交错排列，合并选择器保持 DOM 顺序
              feedingSec.querySelectorAll('.scripture-block-static, .feeding-scripture').forEach(function(s){
                if (s.textContent.trim()) segs.push({el: s});
              });
            }
            active.querySelectorAll('.content-text').forEach(function(el){
              if (el.textContent.trim()) segs.push({el: el});
            });
          }
        }
      } else if (viewType === 'h') {
        var msg = document.querySelector('.message-content');
        if (msg) {
          // 按 DOM 文档顺序单次遍历，递归处理嵌套 subsections，保证朗读顺序与视觉顺序一致
          var pushContent = function(el) {
            if (el && el.textContent.trim()) segs.push({el: el});
          };
          var walkSection = function(sec) {
            var lvl = sec.querySelector(':scope > [class^="section-level"]');
            pushContent(lvl);
            var content = sec.querySelector(':scope > .section-content');
            if (content) {
              content.querySelectorAll(':scope > .content-text').forEach(pushContent);
            }
            var subs = sec.querySelector(':scope > .subsections');
            if (subs) {
              subs.querySelectorAll(':scope > .section').forEach(function(child) {
                walkSection(child);
              });
            }
          };
          for (var ci = 0; ci < msg.children.length; ci++) {
            var child = msg.children[ci];
            if (child.tagName === 'P' && child.classList.contains('content-text')) {
              pushContent(child);
            } else if (child.classList.contains('section')) {
              walkSection(child);
            }
          }
        }
      } else if (viewType === 'ts') {
        document.querySelectorAll('.section').forEach(function(sec){
          var lvl = sec.querySelector('[class^="section-level"]');
          if (lvl && lvl.textContent.trim()) segs.push({el: lvl});
          sec.querySelectorAll(':scope > .content-text').forEach(function(p){
            if (p.textContent.trim()) segs.push({el: p});
          });
        });
      } else if (viewType === 'zs') {
        var zsContainer = document.querySelector('.ministry-content');
        if (zsContainer) {
          zsContainer.querySelectorAll('.ministry-subtitle, .content-text').forEach(function(el){
            if (el.textContent.trim()) segs.push({el: el});
          });
        }
      } else if (viewType === 'burden') {
        var burdenContainer = document.querySelector('.burden-content');
        if (burdenContainer) {
          burdenContainer.querySelectorAll('.content-text').forEach(function(el){
            if (el.textContent.trim()) segs.push({el: el});
          });
        }
      }

      return segs;
    };
  }

  // ── 搜索按钮 ──────────────────────────────────────────────────────────

  function initSearchBtn() {
    // 当前可见容器内的搜索按钮（每次重渲染后都要绑定）
    var active = getApp().querySelector('.page-navigation .nav-link.active');
    if (active) {
      active.setAttribute('aria-current','page');
      // 重复点击不重建整篇，否则会跳回页首并丢掉手选的晨读天。
      if (!/\/ts$/.test(win.location.hash)) active.onclick = function(e){ e.preventDefault(); };
    }
    var btns = getApp().querySelectorAll('#cx-search-btn');
    btns.forEach(function(btn){
      if (btn._cxSearchBound) return;
      btn._cxSearchBound = true;
      btn.addEventListener('click', function(e){
        if (e && e.preventDefault) e.preventDefault();
        if (win.CXSearch && win.CXSearch.open) win.CXSearch.open();
      });
    });
  }

  // ── 设置（主题切换）按钮重定位 ───────────────────────────────────────
  // theme-toggle.js 在 DOMContentLoaded 时把 .theme-toggle-btn 追加到首屏的 .container；
  // SPA 切换视图后，新的 .container 不含按钮 → 把现有按钮移动过来。
  // 若按钮尚未创建（初始加载即到子页），轮询重试。

  // 在 innerHTML 替换前调用：将按钮暂存到 body，防止随容器一起被销毁
  function rescueThemeBtn() {
    var btn = document.querySelector('.theme-toggle-btn');
    if (btn && btn.parentElement !== document.body) {
      document.body.appendChild(btn);
    }
  }

  function relocateThemeBtn(retry) {
    var btn = document.querySelector('.theme-toggle-btn');
    if (!btn) {
      if (retry === undefined) retry = 30;
      if (retry > 0) setTimeout(function(){ relocateThemeBtn(retry - 1); }, 100);
      return;
    }
    var app = document.getElementById('app');
    var home = document.getElementById('homeView');
    var visible = (app && app.style.display !== 'none') ? app : home;
    if (!visible) return;
    // 经典界面：设置按钮按旧版挂在 .container 上；新版挂在 .header 上以对齐页头
    var container = isClassicUi()
      ? visible.querySelector('.container')
      : (visible.querySelector('.header') || visible.querySelector('.container'));
    if (container && btn.parentElement !== container) {
      container.appendChild(btn);
    }
  }

  // ── 批次目录页 ──────────────────────────────────────────────────────────

  function renderBatchIndex(batchPath) {
    var generation = beginView();
    backTopDisable(); // 目录/列表页不显示回到顶部按钮
    // 离开听抄等章节页前，丢弃还未提交的 scroll 防抖 timer，避免 scrollTo(0,0) 触发的 scroll
    // 事件在 300ms 后把 scrollY=0 写回 cx_h_scroll 键，覆盖用户的记忆位置
    if (_scrollSaveTimer) { clearTimeout(_scrollSaveTimer); _scrollSaveTimer = null; }
    if (_scrollSaveHandler) { win.removeEventListener('scroll', _scrollSaveHandler); _scrollSaveHandler = null; }
    _scrollPageKey = null;
    showApp();
    rescueThemeBtn();
    getApp().innerHTML = '<div class="home-status"><div class="home-status-icon">' + (window.CX_ICON ? window.CX_ICON('clock') : '') + '</div>加载中...</div>';

    loadTraining(batchPath)
      .then(function(training) {
        if (generation !== viewGeneration) return;
        try { if(window.Capacitor||window.navigator.standalone||(window.matchMedia&&(window.matchMedia('(display-mode: standalone)').matches||window.matchMedia('(display-mode: fullscreen)').matches||window.matchMedia('(display-mode: minimal-ui)').matches))){sessionStorage.setItem('cx_access','ok');try{document.cookie='cx_access=ok;path=/;max-age=31536000;samesite=lax';}catch(e){};} } catch(e){}
        setMeta(training);

        var h1Text = training.subtitle || training.title;
        var classicIndex = isClassicUi();
        var chapterCount = (training.chapters && training.chapters.length) || 0;
        var issueHtml = !classicIndex && chapterCount
          ? '<span class="page-issue">' + chapterCount + ' 篇</span>'
          : '';

        var navLinks = homeLink() + '<a href="javascript:void(0)" class="nav-link active" title="目录">目录' + issueHtml + '</a>';
        if (training.mottos && training.mottos.length) {
          navLinks += '<a href="javascript:void(0)" class="nav-link" title="标语" onclick="CXRouter.navigate(\'' + escAttr(batchPath) + '/motto\')">标语</a>';
        }
        if (training.motto_song_image) {
          navLinks += '<a href="javascript:void(0)" class="nav-link" title="标语诗歌" onclick="CXRouter.navigate(\'' + escAttr(batchPath) + '/motto_song\')">标语诗歌</a>';
        }
        navLinks += navSearchButton();

        var tocItems = (training.chapters || []).map(function(ch) {
          var savedView = '';
          try { savedView = localStorage.getItem('cx_chapter_view:' + batchPath + '/' + ch.number) || ''; } catch(e){}
          var defView = readingView(ch, savedView);
          return '<a href="javascript:void(0)" class="toc-item" onclick="CXRouter.navigate(\'' +
            escAttr(batchPath) + '/' + ch.number + '/' + defView + '\')" data-chapter="' + ch.number + '">' +
            '<span class="toc-num">第' + ch.number + '篇</span>' +
            '<span class="toc-title">' + escText(ch.title) + '</span>' +
            '<span class="toc-arrow">' + (cxIcon('chevron-right') || '›') + '</span>' +
            '</a>';
        }).join('');

        var indexHeaderHtml = classicIndex
          ? '<div class="header">' + headerH1(h1Text, 'list') + headerSubtitle(training) + '</div>'
          : '<div class="header">' + headerKicker(training) +
            '<div class="headline-row">' + headerH1(h1Text) + '</div>' +
            '</div>';
        var html = '<div class="container">' +
          indexHeaderHtml +
          '<div class="content"><div class="index-page">' +
          '<div class="page-navigation">' + navLinks + '</div>' +
          '<div class="toc-list">' + tocItems + '</div>' +
          '</div></div>' +
          buildFooter(training) +
          '</div>';

        rescueThemeBtn();
        getApp().innerHTML = html;
        if (win.CXHighlight && win.CXHighlight.init) try { win.CXHighlight.init(); } catch(e){}
        document.title = training.title || '目录';
        initSearchBtn();
        relocateThemeBtn();
        try { localStorage.setItem('cx_last_page', win.location.href); } catch(e){}
        // 设置 per-page 滚动保存监听
        _scrollPageKey = 'cx_scroll:idx:' + batchPath;
        _scrollSaveHandler = function() {
          if (_scrollSaveTimer) clearTimeout(_scrollSaveTimer);
          _scrollSaveTimer = setTimeout(function() {
            try { if (_scrollPageKey) localStorage.setItem(_scrollPageKey, String(win.scrollY || 0)); } catch(e){}
          }, 300);
        };
        win.addEventListener('scroll', _scrollSaveHandler, {passive: true});
        // 恢复滚动位置
        try {
          var _idxScroll = parseInt(localStorage.getItem('cx_scroll:idx:' + batchPath) || '0', 10);
          if (_idxScroll > 0) {
            requestAnimationFrame(function() { requestAnimationFrame(function() {
              try { win.scrollTo(0, _idxScroll); } catch(e){}
            }); });
          }
        } catch(e){}
      })
      .catch(function(err) {
        if (generation !== viewGeneration) return;
        var isCapacitor = !!(win.Capacitor && win.Capacitor.isNativePlatform && win.Capacitor.isNativePlatform());
        var packHint = isCapacitor
          ? '<p style="font-size:13px;color:var(--text-secondary)">此训练可能需要下载历史资源包</p>' +
            '<button class="home-retry-btn" onclick="window.CXResourcePack&&CXResourcePack.showPacksDialog()">' + (window.CX_ICON ? window.CX_ICON('package') : '') + ' 下载历史资源</button>'
          : '';
        getApp().innerHTML = '<div class="home-status error"><div class="home-status-icon">' + (window.CX_ICON ? window.CX_ICON('x') : '') + '</div><p>加载失败：' + escText(String(err)) + '</p><button class="home-retry-btn" onclick="location.reload()">重试</button>' + packHint + '</div>';
      });
  }

  // 拆分一条标语的中英文（经 CXBilingual.splitMotto；无模块时整段视为中文）
  function splitMottoItem(text) {
    if (win.CXBilingual && win.CXBilingual.splitMotto) return win.CXBilingual.splitMotto(text);
    return { cn: String(text || ''), en: '' };
  }

  // 标语三态渲染：中文=仅中文；英中对照=英主位+中文（横屏两栏）；纯英文=仅英文（缺英文回退中文）
  function renderMottoParagraphs(mottos) {
    var out = '';
    var lines = [];
    function flushPara() {
      if (!lines.length) return;
      out += '<div class="motto-paragraph">' + lines.join('') + '</div>';
      lines = [];
    }
    for (var i = 0; i < mottos.length; i++) {
      var m = mottos[i];
      if (m === '###PARAGRAPH_SEPARATOR###') { flushPara(); continue; }
      var pair = splitMottoItem(m);
      var cn = pair.cn || '';
      var en = pair.en || '';
      if (_isEn()) {
        var t = en || cn; // 缺英文段兜底中文
        if (t) lines.push('<span class="motto-line">' + escText(t) + '</span>');
      } else if (_isEnchs()) {
        if (en && cn) {
          lines.push('<div class="motto-pair pair-bilingual">' +
            '<div class="pair-en motto-line">' + escText(en) + '</div>' +
            '<div class="pair-cn motto-line">' + escText(cn) + '</div>' +
            '</div>');
        } else if (cn || en) {
          lines.push('<span class="motto-line">' + escText(cn || en) + '</span>');
        }
      } else if (cn) {
        // 中文模式：仅渲染中文；纯英文条目（无中文）跳过
        lines.push('<span class="motto-line">' + escText(cn) + '</span>');
      }
    }
    flushPara();
    return out;
  }

  function renderMotto(batchPath) {
    var generation = beginView();
    backTopDisable(); // 语录页不显示回到顶部按钮
    if (_scrollSaveTimer) { clearTimeout(_scrollSaveTimer); _scrollSaveTimer = null; }
    if (_scrollSaveHandler) { win.removeEventListener('scroll', _scrollSaveHandler); _scrollSaveHandler = null; }
    _scrollPageKey = null;
    showApp();
    rescueThemeBtn();
    loadTraining(batchPath).then(function(training) {
      var draw = function(enchsDoc) {
      if (generation !== viewGeneration) return;
      var nav = '<div class="page-navigation">' + homeLink() +
        '<a href="javascript:void(0)" class="nav-link" title="目录" onclick="CXRouter.navigate(\'' + escAttr(batchPath) + '\')">目录</a>' +
        '<a href="javascript:void(0)" class="nav-link active" title="标语">标语</a>' +
        (training.motto_song_image ? '<a href="javascript:void(0)" class="nav-link" title="标语诗歌" onclick="CXRouter.navigate(\'' + escAttr(batchPath) + '/motto_song\')">标语诗歌</a>' : '') +
        navSearchButton() +
        '</div>';

      // 英中/纯英文模式优先用 training-enchs.json 的 mottos；缺失时回退 training.json。
      // 中文模式无需加载 enchs（拆出中文即可，纯英文条目跳过）
      var mottos = (enchsDoc && enchsDoc.mottos && enchsDoc.mottos.length)
        ? enchsDoc.mottos
        : (training.mottos || []);
      var paragraphs = renderMottoParagraphs(mottos);

      var h1Text = training.subtitle || training.title;
      var mottoHeaderHtml = isClassicUi()
        ? headerH1(h1Text, 'flag') + headerSubtitle(training)
        : headerKicker(training) + headerH1(h1Text);
      var html = '<div class="container"><div class="header">' + mottoHeaderHtml + '</div>' +
        '<div class="content"><div class="motto-page">' + nav +
        '<div class="motto-container">' + (paragraphs || '<div class="no-motto">本次训练暂无标语</div>') + '</div>' +
        '</div></div>' +
        buildFooter(training) +
        '</div>';
      rescueThemeBtn();
      getApp().innerHTML = html;
      if (win.CXHighlight && win.CXHighlight.init) try { win.CXHighlight.init(); } catch(e){}
      try { if(window.Capacitor||window.navigator.standalone||(window.matchMedia&&(window.matchMedia('(display-mode: standalone)').matches||window.matchMedia('(display-mode: fullscreen)').matches||window.matchMedia('(display-mode: minimal-ui)').matches))){sessionStorage.setItem('cx_access','ok');try{document.cookie='cx_access=ok;path=/;max-age=31536000;samesite=lax';}catch(e){};} } catch(e){}
      document.title = '标语 - ' + (training.title || '');
      setMeta(training);
      initSearchBtn();
      relocateThemeBtn();
      // 设置 per-page 滚动保存监听
      _scrollPageKey = 'cx_scroll:motto:' + batchPath;
      _scrollSaveHandler = function() {
        if (_scrollSaveTimer) clearTimeout(_scrollSaveTimer);
        _scrollSaveTimer = setTimeout(function() {
          try { if (_scrollPageKey) localStorage.setItem(_scrollPageKey, String(win.scrollY || 0)); } catch(e){}
        }, 300);
      };
      win.addEventListener('scroll', _scrollSaveHandler, {passive: true});
      try {
        var _mottoScroll = parseInt(localStorage.getItem('cx_scroll:motto:' + batchPath) || '0', 10);
        if (_mottoScroll > 0) {
          requestAnimationFrame(function() { requestAnimationFrame(function() {
            try { win.scrollTo(0, _mottoScroll); } catch(e){}
          }); });
        }
      } catch(e){}
      };
      if (_needEnchs() && win.CXBilingual && win.CXBilingual.loadEnchs) {
        return win.CXBilingual.loadEnchs(batchPath).then(function(enchsDoc) { draw(enchsDoc); });
      }
      draw(null);
    }).catch(function(err){
      if (generation !== viewGeneration) return;
      var isCapacitor = !!(win.Capacitor && win.Capacitor.isNativePlatform && win.Capacitor.isNativePlatform());
      var packHint = isCapacitor
        ? '<p style="font-size:13px;color:var(--text-secondary)">此训练可能需要下载历史资源包</p>' +
          '<button class="home-retry-btn" onclick="window.CXResourcePack&&CXResourcePack.showPacksDialog()">' + (window.CX_ICON ? window.CX_ICON('package') : '') + ' 下载历史资源</button>'
        : '';
      getApp().innerHTML = '<div class="home-status error"><p>加载失败</p>' + packHint + '</div>';
    });
  }

  function renderMottoSong(batchPath) {
    var generation = beginView();
    backTopDisable(); // 诗歌页不显示回到顶部按钮
    if (_scrollSaveTimer) { clearTimeout(_scrollSaveTimer); _scrollSaveTimer = null; }
    if (_scrollSaveHandler) { win.removeEventListener('scroll', _scrollSaveHandler); _scrollSaveHandler = null; }
    _scrollPageKey = null;
    showApp();
    rescueThemeBtn();
    var root = win.CX_ROOT || './';
    loadTraining(batchPath).then(function(training) {
      if (generation !== viewGeneration) return;
      var nav = '<div class="page-navigation">' + homeLink() +
        '<a href="javascript:void(0)" class="nav-link" title="目录" onclick="CXRouter.navigate(\'' + escAttr(batchPath) + '\')">目录</a>' +
        (training.mottos && training.mottos.length ? '<a href="javascript:void(0)" class="nav-link" title="标语" onclick="CXRouter.navigate(\'' + escAttr(batchPath) + '/motto\')">标语</a>' : '') +
        '<a href="javascript:void(0)" class="nav-link active" title="标语诗歌">标语诗歌</a>' +
        navSearchButton() +
        '</div>';

      var h1Text = training.subtitle || training.title;

      // 支持多图（motto_song_images 优先，向后兼容 motto_song_image）
      var songImages = (training.motto_song_images && training.motto_song_images.length)
        ? training.motto_song_images
        : (training.motto_song_image ? [training.motto_song_image] : []);

      var imagesHtml = '';
      if (songImages.length > 1) {
        var allUrls = songImages.map(function(p) { return escAttr(JSON.stringify(root + batchPath + '/' + p)); }).join(',');
        for (var i = 0; i < songImages.length; i++) {
          var iUrl = root + escAttr(batchPath) + '/' + escAttr(songImages[i]);
          imagesHtml += '<div class="song-image-wrapper">' +
            '<img src="' + iUrl + '" alt="标语诗歌第' + (i + 1) + '页" class="song-image" role="button" tabindex="0" aria-haspopup="dialog" aria-controls="imageViewer"' +
            ' onclick="window.openImageViewer&&openImageViewer(this.src,[' + allUrls + '],' + i + ')">' +
            '</div>';
        }
        imagesHtml += '<p class="click-hint">' + cxIcon('expand') + ' 点击图片放大查看</p>';
      } else if (songImages.length === 1) {
        var imgUrl = root + escAttr(batchPath) + '/' + escAttr(songImages[0]);
        imagesHtml = '<div class="song-image-wrapper">' +
          '<img src="' + imgUrl + '" alt="标语诗歌" class="song-image" role="button" tabindex="0" aria-haspopup="dialog" aria-controls="imageViewer" onclick="window.openImageViewer&&openImageViewer(this.src)">' +
          '<p class="click-hint">' + cxIcon('expand') + ' 点击图片放大查看</p>' +
          '</div>';
      }

      var songHeaderHtml = isClassicUi()
        ? headerH1(h1Text, 'music') + headerSubtitle(training)
        : headerKicker(training) + headerH1(h1Text);
      var html = '<div class="container"><div class="header">' + songHeaderHtml + '</div>' +
        '<div class="content"><div class="song-page">' + nav +
        '<div class="song-container">' + imagesHtml + '</div></div></div>' +
        buildFooter(training) +
        '</div>';
      rescueThemeBtn();
      getApp().innerHTML = html;
      if (win.CXHighlight && win.CXHighlight.init) try { win.CXHighlight.init(); } catch(e){}
      try { if(window.Capacitor||window.navigator.standalone||(window.matchMedia&&(window.matchMedia('(display-mode: standalone)').matches||window.matchMedia('(display-mode: fullscreen)').matches||window.matchMedia('(display-mode: minimal-ui)').matches))){sessionStorage.setItem('cx_access','ok');try{document.cookie='cx_access=ok;path=/;max-age=31536000;samesite=lax';}catch(e){};} } catch(e){}
      document.title = '标语诗歌 - ' + (training.title || '');
      setMeta(training);
      initSearchBtn();
      relocateThemeBtn();
      // 设置 per-page 滚动保存监听
      _scrollPageKey = 'cx_scroll:motto_song:' + batchPath;
      _scrollSaveHandler = function() {
        if (_scrollSaveTimer) clearTimeout(_scrollSaveTimer);
        _scrollSaveTimer = setTimeout(function() {
          try { if (_scrollPageKey) localStorage.setItem(_scrollPageKey, String(win.scrollY || 0)); } catch(e){}
        }, 300);
      };
      win.addEventListener('scroll', _scrollSaveHandler, {passive: true});
      try {
        var _songScroll = parseInt(localStorage.getItem('cx_scroll:motto_song:' + batchPath) || '0', 10);
        if (_songScroll > 0) {
          requestAnimationFrame(function() { requestAnimationFrame(function() {
            try { win.scrollTo(0, _songScroll); } catch(e){}
          }); });
        }
      } catch(e){}
    }).catch(function(err){
      if (generation !== viewGeneration) return;
      var isCapacitor = !!(win.Capacitor && win.Capacitor.isNativePlatform && win.Capacitor.isNativePlatform());
      var packHint = isCapacitor
        ? '<p style="font-size:13px;color:var(--text-secondary)">此训练可能需要下载历史资源包</p>' +
          '<button class="home-retry-btn" onclick="window.CXResourcePack&&CXResourcePack.showPacksDialog()">' + (window.CX_ICON ? window.CX_ICON('package') : '') + ' 下载历史资源</button>'
        : '';
      getApp().innerHTML = '<div class="home-status error"><p>加载失败</p>' + packHint + '</div>';
    });
  }

  function renderHome() {
    beginView();
    backTopDisable(); // 离开正文页，隐藏回到顶部按钮
    if (_scrollSaveTimer) { clearTimeout(_scrollSaveTimer); _scrollSaveTimer = null; }
    if (_scrollSaveHandler) { win.removeEventListener('scroll', _scrollSaveHandler); _scrollSaveHandler = null; }
    _scrollPageKey = 'cx_scroll:home';
    showHome();
    if (win.CXHighlight && win.CXHighlight.init) try { win.CXHighlight.init(); } catch(e){}
    try { if(window.Capacitor||window.navigator.standalone||(window.matchMedia&&(window.matchMedia('(display-mode: standalone)').matches||window.matchMedia('(display-mode: fullscreen)').matches||window.matchMedia('(display-mode: minimal-ui)').matches))){sessionStorage.setItem('cx_access','ok');try{document.cookie='cx_access=ok;path=/;max-age=31536000;samesite=lax';}catch(e){};} } catch(e) {}
    try { localStorage.setItem('cx_last_page', win.location.href); } catch(e) {}
    // 设置主页滚动保存监听
    _scrollSaveHandler = function() {
      if (_scrollSaveTimer) clearTimeout(_scrollSaveTimer);
      _scrollSaveTimer = setTimeout(function() {
        try { localStorage.setItem('cx_scroll:home', String(win.scrollY || 0)); } catch(e){}
      }, 300);
    };
    win.addEventListener('scroll', _scrollSaveHandler, {passive: true});
    // 恢复主页滚动位置
    // 注意：trainingsGrid 内容由异步 refreshHomeGrid() 填充，需在内容更新后再恢复；
    // 用 MutationObserver 监听 grid 子节点变化（内容加载完成时触发），同时保留 double RAF
    // 作为返回导航场景的立即兜底（grid 已预填充、高度充足时直接生效）。
    try {
      var _homeScroll = parseInt(localStorage.getItem('cx_scroll:home') || '0', 10);
      if (_homeScroll > 0) {
        var _homeObsActive = false;
        var _homeObs = null;
        var _doHomeScroll = function() {
          try { win.scrollTo(0, _homeScroll); } catch(e){}
        };
        // 立即尝试（返回导航场景：grid 已预填充，高度足够）
        requestAnimationFrame(function() { requestAnimationFrame(function() { _doHomeScroll(); }); });
        // MutationObserver：grid 内容更新后再次恢复（冷启动场景：grid 异步加载后修正位置）
        var _gridEl = document.getElementById('trainingsGrid');
        if (_gridEl && typeof MutationObserver !== 'undefined') {
          _homeObs = new MutationObserver(function() {
            if (_homeObs) { try { _homeObs.disconnect(); } catch(e){} _homeObs = null; }
            _doHomeScroll();
          });
          _homeObs.observe(_gridEl, { childList: true });
          // 2s 后若 grid 未触发变化则清理 observer（防止悬挂）
          setTimeout(function() {
            if (_homeObs) { try { _homeObs.disconnect(); } catch(e){} _homeObs = null; }
          }, 2000);
        }
      }
    } catch(e){}
    relocateThemeBtn();
  }

  // ── 章节视图分发 ────────────────────────────────────────────────────────

  function renderChapterView(batchPath, chNum, viewType) {
    var generation = beginView();
    var resume = takeResume([batchPath, chNum, viewType].join('/'));
    backTopEnable(); // 正文阅读页启用回到顶部按钮
    showApp();
    rescueThemeBtn();
    getApp().innerHTML = '<div class="home-status"><div class="home-status-icon">' + (window.CX_ICON ? window.CX_ICON('clock') : '') + '</div>加载中...</div>';
    loadTraining(batchPath)
      .then(function(training) {
        if (generation !== viewGeneration) return;
        var chapter = null;
        var chapters = training.chapters || [];
        for (var i = 0; i < chapters.length; i++) {
          if (chapters[i].number === chNum) { chapter = chapters[i]; break; }
        }
        if (!chapter) {
          if (resume) { win.CXRouter.navigateReplace(batchPath); return; }
          getApp().innerHTML = '<p class="no-content">未找到第' + chNum + '篇</p>';
          return;
        }
        if (resume) {
          var available = readingView(chapter, viewType);
          if (available !== viewType) {
            win.CXRouter.navigateReplace([batchPath, chNum, available].join('/'));
            return;
          }
        }
        // 英中/纯英文模式：先加载 enchs（失败 resolve null 静默降级中文）再分发；
        // 中文模式 chEn=null，渲染函数走原路径，输出与纯中文逐字节一致
        var blOn = _needEnchs();
        var dispatch = function(chEn) {
          if (generation !== viewGeneration) return;
          if (viewType === 'cv') renderCv(batchPath, chapter, training, chEn);
          else if (viewType === 'cx') renderCx(batchPath, chapter, training, chEn, resume);
          else if (viewType === 'h')  renderH(batchPath, chapter, training);
          else if (viewType === 'ts') renderTs(batchPath, chapter, training);
          else if (viewType === 'sg') renderSg(batchPath, chapter, training);
          else if (viewType === 'zs') renderZs(batchPath, chapter, training);
          else if (viewType === 'burden') renderBurden(batchPath, chapter, training);
          else renderCv(batchPath, chapter, training, chEn);
        };
        if (!blOn || !win.CXBilingual || !win.CXBilingual.loadEnchs) { dispatch(null); return; }
        return win.CXBilingual.loadEnchs(batchPath).then(function(enchsDoc) {
          dispatch(findEnchsChapter(enchsDoc, chNum));
        });
      })
      .catch(function(err) {
        if (generation !== viewGeneration) return;
        var isCapacitor = !!(win.Capacitor && win.Capacitor.isNativePlatform && win.Capacitor.isNativePlatform());
        var packHint = isCapacitor
          ? '<p style="font-size:13px;color:var(--text-secondary)">此训练可能需要下载历史资源包</p>' +
            '<button class="home-retry-btn" onclick="window.CXResourcePack&&CXResourcePack.showPacksDialog()">' + (window.CX_ICON ? window.CX_ICON('package') : '') + ' 下载历史资源</button>'
          : '';
        getApp().innerHTML = '<div class="home-status error"><p>加载失败：' + escText(String(err)) + '</p>' +
          '<button class="home-retry-btn" onclick="CXRouter.navigate(\'' + escAttr(batchPath+'/'+chNum+'/'+viewType) + '\')">重试</button>' + packHint + '</div>';
      });
  }

  win.CXRenderer = {
    renderHome: renderHome,
    // 自动进度也会设置 cx_bm_day，只有用户明确选中的书签才恢复滚动高度。
    prepareBookmark: function(bookmark) {
      pendingResume = {route: bookmark.path, day: bookmark.dayIndex, y: Number(bookmark.scrollY) || 0};
    },
    saveStylePosition: saveStylePosition,
    renderBatchIndex: renderBatchIndex,
    renderChapterView: renderChapterView,
    renderMotto: renderMotto,
    renderMottoSong: renderMottoSong,
    preserveSyncedScroll: preserveSyncedScroll,
    extractRefs: extractRefs,
    outlineLevelClass: outlineLevelClass,
    // 供自动进度等模块复用统一的训练读取/缓存/离线兜底逻辑
    loadTraining: loadTraining,
    // 供测试/诊断：视图朗读元素收集器（返回 [{el}]，顺序与 initSpeechForView 一致）
    buildGetElements: buildGetElements,
    // 清除指定训练的内存缓存（删除训练时调用，避免删除后仍从内存秒开）
    invalidateCache: function (batchPath) {
      if (!batchPath) return;
      delete _cache[batchPath];
      if (win.CXSearch && win.CXSearch.evictTraining) {
        try { win.CXSearch.evictTraining(batchPath); } catch (e) {}
      }
    }
  };

  // ── 退出/后台时立即保存滚动位置（跳过防抖，防止 300ms 内退出导致位置丢失）──────
  function flushScrollSave() {
    if (_scrollSaveTimer) { clearTimeout(_scrollSaveTimer); _scrollSaveTimer = null; }
    if (!_scrollPageKey || _scrollPageKey === _syncedScrollKey) return;
    try {
      var _sy = String(win.scrollY || 0);
      localStorage.setItem(_scrollPageKey, _sy);
      localStorage.setItem('cx_last_scroll', _sy);
    } catch(e) {}
  }
  document.addEventListener('visibilitychange', function() {
    if (document.hidden) flushScrollSave();
  });
  win.addEventListener('pagehide', flushScrollSave);   // iOS Safari / Capacitor
  win.addEventListener('beforeunload', flushScrollSave);

  // ── search.js 兼容补丁 ────────────────────────────────────────────────
  function patchSearch() {
    var s = win.CXSearch;
    if (!s || s._spaPatch) return;
    s._spaPatch = true;
    if (s._currentContext) {
      s._currentContext = function() {
        var path = win.CXRouter ? win.CXRouter.currentPath() : '';
        var parts = path.split('/').filter(Boolean);
        if (parts.length >= 3) return { trainingPath: parts[0], chapter: parseInt(parts[1],10) };
        if (parts.length === 1) return { trainingPath: parts[0], chapter: null };
        return null;
      };
    }
  }
  if (win.CXSearch) patchSearch();
  else {
    var siv = setInterval(function(){ if (win.CXSearch) { patchSearch(); clearInterval(siv); } }, 100);
    setTimeout(function(){ clearInterval(siv); }, 5000);
  }

}(window));
