(function() {
    'use strict';

    // 页面加载时间戳：用于过滤 iOS/Android PWA 在加载后短时间内触发的虚假 popstate
    var _loadedAt = Date.now();
    var _GRACE_MS = 500;  // 500ms 内忽略 popstate（已知 iOS Safari PWA 会在启动时触发虚假事件）

    function isCapacitor() {
        return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
    }

    function isPWA() {
        return (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches || window.matchMedia('(display-mode: fullscreen)').matches || window.matchMedia('(display-mode: minimal-ui)').matches)) || window.navigator.standalone === true;
    }

    function handleBackCommon(targetHandler) {
        if (window.__cxHandlingBack || window.__cxExiting) {
            return;
        }
        window.__cxHandlingBack = true;
        try {
            targetHandler();
        } finally {
            setTimeout(function() {
                window.__cxHandlingBack = false;
            }, 50);
        }
    }

    function setupBackHandler(handleBack) {
        if (!isCapacitor() && !isPWA()) return;

        if (isCapacitor()) {
            window.Capacitor.Plugins.App.addListener('backButton', function() {
                // backStack 有内容，说明某个弹框/面板注册了关闭回调
                // 调 history.back() 会触发 WebView 的 popstate，进而消耗 backStack 栏顶
                if (window.CX && window.CX.backStack && window.CX.backStack.size() > 0) {
                    try { history.back(); } catch(e) {}
                    return;
                }
                handleBackCommon(handleBack);
            });
        } else if (isPWA()) {
            // PWA 的 popstate 由 CX.backStack 统一监听；注册页面跳转为兜底
            if (window.CX && window.CX.backStack) {
                window.CX.backStack.setFallback(function() {
                    if (window.__cxExiting) return;
                    // 忽略页面加载后短时间内的虚假 popstate（iOS/Android PWA 已知问题）
                    if (Date.now() - _loadedAt < _GRACE_MS) return;
                    console.log('[NavStack] fallback 触发 hash="' + window.location.hash + '" backStackSize=' + window.CX.backStack.size());
                    handleBackCommon(handleBack);
                });
            }
        }
    }

    // 内容页回退 → 目录页
    function initContentPage() {
        setupBackHandler(function() {
            window.location.replace('./index.html');
        });
    }

    // 目录页回退 → 主页
    function initDirectoryPage() {
        setupBackHandler(function() {
            window.location.replace('../index.html');
        });
    }

    // 主页回退 — Capacitor APK 与 PWA 逻辑完全分开
    // APK:  backButton 在 hash 变化【前】触发 → 读当前路径、显式路由
    // PWA:  popstate   在 hash 变化【后】触发 → 读 __cxCurrentPath（router 在 dispatch 时写入）
    //       浏览器已通过 history.back() 改变了 hash，router 的 hashchange 会自动渲染目标页，
    //       fallback 只需处理"已在主页按返回 → 退出"的情况。
    function initHomePage() {
        if (isCapacitor()) {
            window.Capacitor.Plugins.App.addListener('backButton', function() {
                if (window.CX && window.CX.backStack && window.CX.backStack.size() > 0) {
                    try { history.back(); } catch(e) {}
                    return;
                }
                handleBackCommon(function() {
                    // backButton 在 hash 变化前触发，__cxCurrentPath 与 location.hash 均可信
                    var path = (typeof window.__cxCurrentPath === 'string')
                        ? window.__cxCurrentPath
                        : window.location.hash.replace(/^#\/?/, '');
                    var parts = path.split('/').filter(Boolean);
                    console.log('[NavStack] Capacitor backButton path="' + path + '" parts=' + JSON.stringify(parts));
                    if (parts.length >= 3) {
                        // 章节视图 → 批次目录
                        if (window.CXRouter) { window.CXRouter.navigate(parts[0]); return; }
                    } else if (parts.length >= 1) {
                        // 批次目录 → 主页
                        if (window.CXRouter) { window.CXRouter.navigate(''); return; }
                    }
                    // 已在主页 → 退出 APP
                    window.Capacitor.Plugins.App.exitApp();
                });
            });
        } else if (isPWA()) {
            if (window.CX && window.CX.backStack) {
                window.CX.backStack.setFallback(function() {
                    if (window.__cxExiting) return;
                    if (Date.now() - _loadedAt < _GRACE_MS) return;
                    // popstate 在 hash 变化【后】触发：
                    //   path = __cxCurrentPath = 返回前所在路径（router dispatch 时写入）
                    var path = (typeof window.__cxCurrentPath === 'string')
                        ? window.__cxCurrentPath
                        : window.location.hash.replace(/^#\/?/, '');
                    var parts = path.split('/').filter(Boolean);
                    console.log('[NavStack] PWA fallback from="' + path + '" parts=' + JSON.stringify(parts));

                    // 与 Capacitor 分支完全一致的显式层级跳转，使用 navigateReplace 不新增历史条目，
                    // 且 replaceState 会覆盖可能存在的 ghost entry，无需专门检测。
                    handleBackCommon(function() {
                        if (parts.length >= 3) {
                            // 章节视图 → 批次目录
                            if (window.CXRouter) { window.CXRouter.navigateReplace(parts[0]); return; }
                        } else if (parts.length >= 1) {
                            // 批次目录 → 主页
                            if (window.CXRouter) { window.CXRouter.navigateReplace(''); return; }
                        }
                        // 已在主页 → 尝试退出 PWA
                        window.__cxExiting = true;
                        window.close();
                        setTimeout(function() {
                            window.history.back();
                            setTimeout(function() { window.__cxExiting = false; }, 400);
                        }, 150);
                    });
                });
            }
        }
    }

    // 标语页回退 → 目录页
    function initMottoPage() {
        setupBackHandler(function() {
            window.location.replace('./index.html');
        });
    }

    // 标语诗歌页回退 → 目录页
    function initMottoSongPage() {
        setupBackHandler(function() {
            window.location.replace('./index.html');
        });
    }

    window.CXNavStack = {
        initContentPage: initContentPage,
        initDirectoryPage: initDirectoryPage,
        initHomePage: initHomePage,
        initMottoPage: initMottoPage,
        initMottoSongPage: initMottoSongPage
    };
})();

// ——— 浮动导航栏：内容页向下滚动后，点击空白处从顶部滑入快捷 tab 栏 ———
(function() {
    'use strict';

    var _el = null;        // 浮动导航栏 DOM 元素
    var _ttsEl = null;     // 浮动朗读栏 DOM 元素（克隆）
    var _timer = null;     // 5 秒自动隐藏定时器
    var HIDE_DELAY = 7000;
    // 供 renderer.js 回到顶部按钮复用同一空闲收起时长，避免两处常量各自维护
    try {
        window.CX = window.CX || {};
        window.CX.FLOAT_BARS_HIDE_DELAY = HIDE_DELAY;
    } catch (e) {}
    function resetTimer() {
        clearTimeout(_timer);
        _timer = setTimeout(hide, HIDE_DELAY);
    }
    var _ttsSyncCleanup = null;

    /* 获取当前页面的 .page-navigation（章节 tab 栏） */
    function getPageNav() {
        return document.querySelector('.page-navigation');
    }

    /* .page-navigation 是否仍在视口内 */
    function isPageNavVisible() {
        var nav = getPageNav();
        if (!nav) return true; // 无 tab 栏的页面（主页/目录页）视为"可见"，不弹浮动栏
        return nav.getBoundingClientRect().bottom > 0;
    }

    /* 创建或复用浮动栏 DOM */
    function ensureEl() {
        if (!_el) {
            _el = document.createElement('div');
            _el.className = 'cx-float-nav';
            _el.setAttribute('role', 'toolbar');
            _el.setAttribute('aria-orientation', 'horizontal');
            _el.setAttribute('aria-label', '快捷导航');
            document.body.appendChild(_el);

            // 浮动栏内部点击：阻止冒泡（防止触发外部 document 隐藏逻辑）
            // nav-link 点击后立即 hide（同章节视图切换用 replaceState，不触发 hashchange）
            // 设置按钮有自己的 onclick 处理
            // 点击非交互区域（间隙）→ 收起浮动栏
            _el.addEventListener('click', function(e) {
                e.stopPropagation();
                var t = e.target;
                while (t && t !== _el) {
                    if (t.classList && t.classList.contains('nav-link')) {
                        hide(); return; // 路由跳转已在 onclick 里触发，hide 收起浮动栏
                    }
                    if (t.classList && t.classList.contains('cx-float-nav-settings')) {
                        return; // 设置按钮有自己的 onclick，不额外处理
                    }
                    t = t.parentElement;
                }
                hide(); // 点击间隙区域收起
            });
        }
        return _el;
    }

    /* 将当前 .page-navigation 的内容同步到浮动栏 */
    function syncContent() {
        var pageNav = getPageNav();
        if (!pageNav) return false;
        var el = ensureEl();

        // 克隆 tab 栏，清除 id 防止页面出现重复 id（如 cx-search-btn）
        var cloned = pageNav.cloneNode(true);
        var withId = cloned.querySelectorAll('[id]');
        for (var i = 0; i < withId.length; i++) {
            // 搜索按钮的点击是按 id 绑定的（renderer.js initSearchBtn / search.js init），
            // 克隆体清除 id 后监听会丢失 → 先打 data 标记，下方补绑打开搜索
            if (withId[i].getAttribute('id') === 'cx-search-btn') {
                withId[i].setAttribute('data-cx-search-clone', '1');
            }
            withId[i].removeAttribute('id');
        }

        // 克隆的搜索按钮补绑：打开全文搜索并收起浮动栏
        var cloneSearchBtn = cloned.querySelector('[data-cx-search-clone]');
        if (cloneSearchBtn) {
            cloneSearchBtn.addEventListener('click', function(e) {
                if (e && e.preventDefault) e.preventDefault();
                hide();
                if (window.CXSearch && window.CXSearch.open) {
                    window.CXSearch.open();
                } else {
                    // 兜底：转发点击给页内原始搜索按钮
                    var orig = document.getElementById('cx-search-btn');
                    if (orig) orig.click();
                }
            });
        }

        // 章节标题上下文（取当前页章节标题，提供定位信息）
        var titleEl = document.createElement('div');
        titleEl.className = 'cx-float-nav-title';
        titleEl.setAttribute('aria-hidden', 'true');
        var titleSrc = document.querySelector('.header--chapter .chapter-title');
        titleEl.textContent = titleSrc ? titleSrc.textContent.trim() : '当前内容';

        // 设置按钮（⚙）移到右上角（绝对定位，见 style.css）
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cx-float-nav-settings';
        btn.title = '设置';
        btn.setAttribute('aria-label', '设置');
        btn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 1v6m0 6v6M1 12h6m6 0h6"/><path d="M4.2 4.2l4.3 4.3m5.5 5.5l4.3 4.3M4.2 19.8l4.3-4.3m5.5-5.5l4.3-4.3"/></svg>';
        btn.onclick = function(e) {
            e.stopPropagation();
            hide();
            if (window.toggleThemePanel) window.toggleThemePanel();
        };

        var head = document.createElement('div');
        head.className = 'cx-float-nav-head';
        head.appendChild(titleEl);
        head.appendChild(btn);

        el.innerHTML = '';
        el.appendChild(head);
        el.appendChild(cloned);
        return true;
    }

    // ——— 浮动朗读栏：克隆原始 bottomControlBar 为固定覆盖层 ———
    function getTtsBar() {
        var bar = document.getElementById('bottomControlBar');
        if (!bar || bar.style.display === 'none') return null;
        return bar;
    }

    function ensureTtsEl() {
        if (!_ttsEl) {
            _ttsEl = document.createElement('div');
            _ttsEl.className = 'cx-float-tts-bar';
            _ttsEl.setAttribute('aria-label', '朗读控制');
            document.body.appendChild(_ttsEl);
            _ttsEl.addEventListener('click', function(e) { e.stopPropagation(); });
        }
        return _ttsEl;
    }

    function syncTtsContent() {
        var orig = getTtsBar();
        if (!orig) return false;
        var el = ensureTtsEl();

        // 克隆朗读栏，清除 id 防止重复
        var cloned = orig.cloneNode(true);
        cloned.removeAttribute('id');  // 根节点自身也带 id，必须一并清除
        var withId = cloned.querySelectorAll('[id]');
        for (var i = 0; i < withId.length; i++) withId[i].removeAttribute('id');

        // 清理旧的同步观察者
        if (_ttsSyncCleanup) { _ttsSyncCleanup(); _ttsSyncCleanup = null; }

        var origProgress  = document.getElementById('progressBar');
        var origTime      = document.getElementById('speechTime');
        var origRate      = document.getElementById('rateSelect');
        var origPlayPause = document.getElementById('playPauseBtn');
        var cloneProgress  = cloned.querySelector('.progress-bar');
        var cloneTime      = cloned.querySelector('.speech-time');
        var cloneRate      = cloned.querySelector('.control-select');
        var cloneBtns      = cloned.querySelectorAll('.control-btn');
        var isSeekingClone = false;

        // ── 原始 → 克隆：镜像朗读状态变化 ──
        // 原生 range 的 value 是 IDL 属性，JS 赋值不会同步到 value 特性，
        // MutationObserver(attributes) 收不到 → 克隆条进度永远停在 0。
        // 改为定时轮询同步（仅在浮动栏显示期间运行，开销可忽略）。
        var observers = [];
        if (origProgress && cloneProgress) {
            var syncTimer = setInterval(function() {
                if (!cloneProgress.isConnected || !origProgress.isConnected) return;
                if (!isSeekingClone) cloneProgress.value = origProgress.value;
                if (origTime && cloneTime) cloneTime.textContent = origTime.textContent;
                if (origRate && cloneRate) cloneRate.value = origRate.value;
            }, 250);
            observers.push({ disconnect: function() { clearInterval(syncTimer); } });
        }
        if (origTime && cloneTime) {
            var timeIdx = observers.length;
            observers.push(new MutationObserver(function() {
                cloneTime.textContent = origTime.textContent;
            }));
            observers[timeIdx].observe(origTime, { childList: true, characterData: true, subtree: true });
        }
        if (origPlayPause) {
            var ppIdx = observers.length;
            observers.push(new MutationObserver(function() {
                var clonePP = cloned.querySelector('.play-pause-btn');
                if (clonePP) clonePP.innerHTML = origPlayPause.innerHTML;
            }));
            observers[ppIdx].observe(origPlayPause, { childList: true, subtree: true });
        }
        _ttsSyncCleanup = function() {
            for (var j = 0; j < observers.length; j++) observers[j].disconnect();
        };

        // ── 克隆 → 原始：转发交互事件 ──
        // 进度条拖动由本层按坐标换算百分比后写入原始进度条（浮层与原条位置/宽度不同，
        // 直接转发触摸坐标会算错）；松手用 change 事件通知 speech.js 提交跳转。
        if (cloneProgress && origProgress) {
            var CLONE_THUMB = 16;
            function clonePctAt(clientX) {
                var rect = cloneProgress.getBoundingClientRect();
                if (!rect.width) return 0;
                var usable = Math.max(1, rect.width - CLONE_THUMB);
                var p = ((clientX - rect.left - CLONE_THUMB / 2) / usable) * 100;
                return Math.max(0, Math.min(100, p));
            }
            function cloneBegin(clientX) {
                isSeekingClone = true;
                resetTimer();  // 拖动期间顺延自动收起
                // 通知 speech.js 进入拖动状态（等同原始条的 mousedown）。
                // 必须带坐标：无坐标的 clientX=0 会让原条先被算成 0%
                var init = { bubbles: true };
                if (typeof clientX === 'number') init.clientX = clientX;
                origProgress.dispatchEvent(new MouseEvent('mousedown', init));
            }
            function cloneApply(pct) {
                cloneProgress.value = String(pct);
                origProgress.value = String(pct);
                origProgress.dispatchEvent(new Event('input', { bubbles: true }));
            }
            function cloneCommit() {
                if (!isSeekingClone) return;
                isSeekingClone = false;
                origProgress.dispatchEvent(new Event('change', { bubbles: true }));
            }
            cloneProgress.addEventListener('touchstart', function(e) {
                if (!e.touches || !e.touches.length) return;
                cloneBegin(e.touches[0].clientX);
                cloneApply(clonePctAt(e.touches[0].clientX));
            }, { passive: true });
            cloneProgress.addEventListener('touchmove', function(e) {
                if (!isSeekingClone || !e.touches || !e.touches.length) return;
                if (e.cancelable) e.preventDefault();
                cloneApply(clonePctAt(e.touches[0].clientX));
            }, { passive: false });
            // 同 speech.js：touchend preventDefault 抑制真机补发的兼容鼠标事件，
            // 否则合成 mousedown 会经 cloneBegin 以克隆坐标系 clientX 派发给原条，
            // 原条按自身 rect 算出错误 pct 并提交（点按跳错位置）。
            cloneProgress.addEventListener('touchend', function(e) {
                if (e.cancelable) e.preventDefault();
                cloneCommit();
            });
            cloneProgress.addEventListener('touchcancel', cloneCommit);
            cloneProgress.addEventListener('mousedown', function(e) {
                cloneBegin(typeof e.clientX === 'number' ? e.clientX : undefined);
            });
            cloneProgress.addEventListener('input', function() {
                origProgress.value = cloneProgress.value;
                origProgress.dispatchEvent(new Event('input', { bubbles: true }));
            });
            cloneProgress.addEventListener('change', function() {
                cloneCommit();
            });
            cloneProgress.addEventListener('mouseup', function() {
                cloneCommit();
            });
        }
        if (cloneRate && origRate) {
            cloneRate.addEventListener('change', function() {
                origRate.value = cloneRate.value;
                origRate.dispatchEvent(new Event('change', { bubbles: true }));
            });
        }
        // 按钮点击转发（播放/暂停、循环）
        for (var b = 0; b < cloneBtns.length; b++) {
            (function(cloneBtn, idx) {
                cloneBtn.addEventListener('click', function() {
                    if (orig.querySelectorAll('.control-btn')[idx]) {
                        orig.querySelectorAll('.control-btn')[idx].click();
                    }
                });
            })(cloneBtns[b], b);
        }

        el.innerHTML = '';
        el.appendChild(cloned);
        return true;
    }

    /* 显示浮动栏 */
    function show() {
        if (!syncContent()) return;
        var el = ensureEl();
        el.classList.add('show');
        // 浮动栏（上导航 + 下朗读条）显示期间隐藏回到顶部按钮，避免两块浮层同时压在正文上
        document.documentElement.classList.add('cx-float-bars-visible');
        resetTimer();
        // 交互（滚动 tab 行）时重置自动隐藏计时
        var pn = el.querySelector('.page-navigation');
        if (pn) pn.addEventListener('scroll', resetTimer, { passive: true });
        // 键盘可达：聚焦首个 tab
        var first = el.querySelector('.nav-link');
        if (first && first.focus) {
            try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); }
        }
        // 朗读控制条始终与浮动导航栏成对出现：
        // idle 时点克隆的播放键同样可开始/继续朗读，避免想朗读时必须滚回顶部找原始控制条
        syncTtsContent();
        if (_ttsEl) {
            _ttsEl.classList.add('show');
        }
    }

    /* 隐藏浮动栏 */
    function hide() {
        clearTimeout(_timer);
        document.documentElement.classList.remove('cx-float-bars-visible');
        if (_el) _el.classList.remove('show');
        if (_ttsEl) _ttsEl.classList.remove('show');
        if (_ttsSyncCleanup) { _ttsSyncCleanup(); _ttsSyncCleanup = null; }
    }

    /* 上滑回到原始 tab 栏可见范围时自动隐藏浮动栏 */
    window.addEventListener('scroll', function() {
        if (_el && _el.classList.contains('show') && isPageNavVisible()) {
            hide();
        }
    }, { passive: true });

    /* 路由变化时销毁浮动栏（下次进入新页面时重建，保证 tab 内容与页面同步） */
    window.addEventListener('hashchange', function() {
        hide();
        if (_el && _el.parentNode) _el.parentNode.removeChild(_el);
        _el = null;
        if (_ttsEl && _ttsEl.parentNode) _ttsEl.parentNode.removeChild(_ttsEl);
        _ttsEl = null;
    });

    /* 判断点击是否落在"空白"区域（无交互意图） */
    function isEmptyAreaClick(e) {
        var el = e.target;
        while (el && el !== document.body) {
            // 浮动栏自身交由内部处理
            if (el.classList && (el.classList.contains('cx-float-nav') || el.classList.contains('cx-float-tts-bar'))) return false;
            // 弹框内点击不触发目录栏显示
            if (el.id === 'scripture-popup-overlay' || 
                (el.parentElement && el.parentElement.id === 'scripture-popup-overlay') ||
                el.closest('#scripture-popup-overlay')) return false;
            // CX.openDialog 创建的弹框
            if (el.classList && el.classList.contains('cx-dialog-mask')) return false;
            var tag = (el.tagName || '').toLowerCase();
            if (tag === 'a' || tag === 'button' || tag === 'input' ||
                tag === 'select' || tag === 'textarea' || tag === 'label') return false;
            if (el.getAttribute && el.getAttribute('onclick')) return false;
            if (el.classList) {
                var cls = el.classList;
                if (cls.contains('outline-lvl-toggle') || cls.contains('outline-title') ||
                    cls.contains('scripture-ref')       || cls.contains('verse-ref') ||
                    cls.contains('fn-ref')              || cls.contains('xref-ref') ||
                    cls.contains('speech-btn')          || cls.contains('play-btn') ||
                    cls.contains('highlight-trigger')   || cls.contains('cx-dialog-mask') ||
                    cls.contains('theme-panel')         || cls.contains('theme-toggle-btn') ||
                    cls.contains('toc-item')            || cls.contains('scripture-popup') ||
                    cls.contains('scripture-popup-overlay') || cls.contains('scripture-popup-body') ||
                    cls.contains('scripture-popup-header') ||
                    cls.contains('theme-panel-overlay')        || cls.contains('hl-modal-mask') ||
                    cls.contains('cx-search-overlay')         || cls.contains('image-viewer-overlay') ||
                    cls.contains('cx-highlight')        || cls.contains('cx-note-icon')) return false;
            }
            el = el.parentElement;
        }
        return true;
    }

    /* 是否是内容页（hash 格式：#/{batchPath}/{num}/{view}，中间段为数字） */
    function isContentPage() {
        return /^#\/[^\/]+\/\d+\//.test(window.location.hash);
    }

    /* ── 触摸设备时序问题 ──────────────────────────────────────────
       touchstart → ~300ms → click。highlight.js 的 touchstart handler 会
       提前隐藏菜单（_hideSelMenu），等 click 到达时菜单已关，
       clickOutsideFloatingMenu 检查不到"有弹框开着"而放行 → 顶栏误弹。
       解法：用 capture 阶段 touchstart（比 highlight.js 的 bubble 先执行）
       在菜单被隐藏前拍快照，click 时用快照判断。 */
    var _menuOpenAtTouchStart = false;

    document.addEventListener('touchstart', function () {
        _menuOpenAtTouchStart = _anyFloatingMenuOpen();
    }, true); /* capture=true：先于 highlight.js 的 bubble 阶段执行 */

    /* 检查此刻是否有任何浮动菜单/弹框正开着 */
    function _anyFloatingMenuOpen() {
        var ids = ['hl-selection-menu', 'hl-annotation-menu', 'hl-note-modal'];
        for (var i = 0; i < ids.length; i++) {
            var el = document.getElementById(ids[i]);
            if (el && window.getComputedStyle(el).display !== 'none') return true;
        }
        var themePanel = document.getElementById('themePanel');
        if (themePanel && themePanel.classList.contains('show')) return true;
        var scriptureOverlay = document.getElementById('scripture-popup-overlay');
        if (scriptureOverlay && scriptureOverlay.classList.contains('scripture-popup-overlay--open')) return true;
        return false;
    }

    /* 检查点击是否落在某个正开着的浮动菜单/弹框外部（即正在关闭它） */
    function clickOutsideFloatingMenu(e) {
        /* 优先用 touchstart 快照（解决触摸设备时序问题） */
        if (_menuOpenAtTouchStart) return true;
        /* 桌面端无 touchstart，直接查当前 DOM 状态 */
        return _anyFloatingMenuOpen();
    }

    /* 全局点击监听 */
    document.addEventListener('click', function(e) {
        /* 点击已被其他模块消费（如关闭弹框），不再触发浮动栏 */
        if (e._cxConsumed) return;
        /* 有浮动菜单/面板正开着时，本次点击属于操作弹框（关闭或内部交互），不弹浮动栏 */
        if (clickOutsideFloatingMenu(e)) return;
        // 浮动栏已显示 → 浮动栏外任意点击收起（浮动栏内部点击已被 stopPropagation，不会到达这里）
        if (_el && _el.classList.contains('show')) {
            hide();
            return;
        }
        // 浮动栏未显示 → 仅内容页且 tab 栏不可见且空白处点击时弹出
        if (isContentPage() && !isPageNavVisible() && isEmptyAreaClick(e)) {
            show();
        }
    }, false);
})();
