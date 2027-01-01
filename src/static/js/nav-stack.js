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
    var _timer = null;
    var _pressed = false;  // 按住或拖动中，松手再计时
    var _keepFocus = false; // 键盘操作或原生语速选择器打开中
    var _pageObserver = null;
    var HIDE_DELAY = 7000;
    // 供 renderer.js 回到顶部按钮复用同一空闲收起时长，避免两处常量各自维护
    try {
        window.CX = window.CX || {};
        window.CX.FLOAT_BARS_HIDE_DELAY = HIDE_DELAY;
    } catch (e) {}
    function resetTimer() {
        clearTimeout(_timer);
        if (_pressed || _keepFocus || !_el || !_el.classList.contains('show')) return;
        _timer = setTimeout(hide, HIDE_DELAY);
    }
    var _ttsSyncCleanup = null;

    function bindActivity(bar) {
        function press(e) {
            _pressed = true;
            _keepFocus = e.target.tagName === 'SELECT';
            resetTimer();
        }
        bar.addEventListener('touchstart', press, { passive: true });
        bar.addEventListener('mousedown', press);
        bar.addEventListener('focusin', function(e) {
            // 普通点按也会留下焦点，不能因此永久取消 7s 收起。
            _keepFocus = !_pressed || e.target.tagName === 'SELECT';
            resetTimer();
        });
        bar.addEventListener('keydown', function() {
            _keepFocus = true;
            resetTimer();
        });
        bar.addEventListener('focusout', function() {
            _keepFocus = false;
            resetTimer();
        });
    }

    // 鼠标可能在栏外松开；捕获阶段处理，不依赖目标是否阻止冒泡。
    function release() {
        if (!_pressed) return;
        _pressed = false;
        resetTimer();
    }
    document.addEventListener('mouseup', release, true);
    document.addEventListener('touchend', release, true);
    document.addEventListener('touchcancel', release, true);
    window.addEventListener('blur', release);

    function setBarVisible(bar, visible) {
        if (!bar) return;
        bar.classList.toggle('show', visible);
        if (visible) {
            bar.removeAttribute('inert');
            bar.removeAttribute('aria-hidden');
        } else {
            if (bar.contains(document.activeElement)) document.activeElement.blur();
            bar.setAttribute('inert', '');
            bar.setAttribute('aria-hidden', 'true');
            // 旧 WebView 不支持 inert；每次显示都会重新克隆，无需恢复旧节点的 tabIndex。
            if (!('inert' in bar)) {
                var controls = bar.querySelectorAll('a,button,input,select,[tabindex]');
                for (var i = 0; i < controls.length; i++) controls[i].tabIndex = -1;
            }
        }
    }

    // 界面风格：classic = 旧版界面（设置面板「界面风格」写入 localStorage.cx_ui_style）
    function isClassicUi() {
        try {
            if (window.CX_IS_CLASSIC_UI) return !!window.CX_IS_CLASSIC_UI();
            return !!(document.documentElement && document.documentElement.getAttribute('data-ui-style') === 'classic');
        } catch (e) { return false; }
    }

    /* 获取当前页面的 .page-navigation（章节 tab 栏；跳过浮动栏里的克隆） */
    function getPageNav() {
        var all = document.querySelectorAll('.page-navigation');
        for (var i = 0; i < all.length; i++) {
            if (!(all[i].closest && all[i].closest('.cx-float-nav'))) return all[i];
        }
        return null;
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
            _el.setAttribute('role', 'navigation');
            _el.setAttribute('aria-label', '章节导航');
            bindActivity(_el);
            document.body.appendChild(_el);

            // 浮动栏内部点击：阻止冒泡（防止触发外部 document 隐藏逻辑）
            // 返回/搜索/设置按钮各自有 onclick 处理（内部已 hide）；其余 nav-link 点击后立即 hide
            // 点击非交互区域（间隙）→ 收起浮动栏
            _el.addEventListener('click', function(e) {
                e.stopPropagation();
                var t = e.target;
                while (t && t !== _el) {
                    if (t.classList) {
                        if (t.classList.contains('cx-float-nav-back') ||
                            t.classList.contains('cx-float-nav-search') ||
                            t.classList.contains('cx-float-nav-settings')) {
                            return; // 各自有独立的 onclick
                        }
                        if (t.classList.contains('nav-link')) {
                            hide(); return; // 路由跳转已在 onclick 里触发，hide 收起浮动栏
                        }
                    }
                    t = t.parentElement;
                }
                hide(); // 点击间隙区域收起
            });
        }
        return _el;
    }

    /* 图标：优先用全站图标集（与页头 theme-toggle-btn 同一齿轮），缺失时用内联兜底 */
    var ICON_BACK = '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>';
    var ICON_SETTINGS = '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>';
    function iconHtml(name, fallback) {
        var html = '';
        try {
            if (typeof window.CX_ICON === 'function') html = window.CX_ICON(name);
        } catch (e) {}
        if (html) return html;
        return '<svg class="cx-icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + fallback + '</svg>';
    }

    // 两版共享克隆逻辑：原生 cloneNode 会复制内联 onclick，但不会复制页内防重跳的事件处理器。
    function cloneNavigation(pageNav) {
        var cloned = pageNav.cloneNode(true);
        var withId = cloned.querySelectorAll('[id]');
        for (var i = 0; i < withId.length; i++) {
            // 搜索按钮点击按 id 绑定；克隆体清 id 后监听丢失 → 打标记后补绑
            if (withId[i].getAttribute('id') === 'cx-search-btn') {
                withId[i].setAttribute('data-cx-search-clone', '1');
            }
            withId[i].removeAttribute('id');
        }

        var activeLink = cloned.querySelector('.nav-link.active');
        if (activeLink) {
            activeLink.setAttribute('aria-current', 'page');
            if (!/\/ts$/.test(window.location.hash)) {
                activeLink.onclick = function(e) { if (e && e.preventDefault) e.preventDefault(); };
            }
        }
        return cloned;
    }

    /* 经典界面：旧版浮动栏 DOM（章节标题 + 右上设置按钮 + 克隆的 tab 栏） */
    function syncContentClassic(el, pageNav) {
        var cloned = cloneNavigation(pageNav);
        var cloneSearchBtn = cloned.querySelector('[data-cx-search-clone]');
        if (cloneSearchBtn) {
            cloneSearchBtn.addEventListener('click', function(e) {
                if (e && e.preventDefault) e.preventDefault();
                hide();
                if (window.CXSearch && window.CXSearch.open) {
                    window.CXSearch.open();
                } else {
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

        // 经典版保留原来的星芒按钮，和新版共用设置面板。
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cx-float-nav-settings';
        btn.title = '设置';
        btn.setAttribute('aria-label', '设置');
        btn.innerHTML = '<svg class="cx-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 1v6m0 10v6M1 12h6m10 0h6"/><path d="M4.2 4.2l4.3 4.3m7 7 4.3 4.3M4.2 19.8l4.3-4.3m7-7 4.3-4.3"/></svg>';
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

    /* 将当前 .page-navigation 的内容同步到浮动栏（单行 48px：返回 | 视图 tab | 搜索 | 设置） */
    function syncContent(pageNav) {
        var el = ensureEl();
        if (isClassicUi()) return syncContentClassic(el, pageNav);

        var cloned = cloneNavigation(pageNav);

        // 搜索：从 tab 行移出、固定在右侧。旧样式靠 #cx-search-btn 命中，
        // 克隆清 id 后全部失效 → 改用类名 .cx-float-nav-search 承载样式
        var searchBtn = cloned.querySelector('[data-cx-search-clone]');
        if (searchBtn) {
            searchBtn.classList.remove('nav-link');
            searchBtn.classList.add('cx-float-nav-search');
            searchBtn.removeAttribute('data-cx-search-clone');
            if (searchBtn.parentNode) searchBtn.parentNode.removeChild(searchBtn);
            searchBtn.addEventListener('click', function(e) {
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

        // 返回：从 tab 行移出，做成左侧图标按钮（跳转与视图切换分层级）
        var backLink = cloned.querySelector('.nav-link');
        var hasBack = !!(backLink && backLink.textContent && backLink.textContent.trim() === '返回');
        if (hasBack) backLink.parentNode.removeChild(backLink);
        var batchPath = '';
        var hashMatch = (window.location.hash || '').match(/^#\/([^\/]+)\//);
        if (hashMatch) batchPath = hashMatch[1];

        // 设置（齿轮与页头 theme-toggle-btn 同一图标）
        var settingsBtn = document.createElement('button');
        settingsBtn.type = 'button';
        settingsBtn.className = 'cx-float-nav-settings';
        settingsBtn.title = '设置';
        settingsBtn.setAttribute('aria-label', '设置');
        settingsBtn.innerHTML = iconHtml('settings', ICON_SETTINGS);
        settingsBtn.onclick = function(e) {
            e.stopPropagation();
            hide();
            if (window.toggleThemePanel) window.toggleThemePanel();
        };

        el.innerHTML = '';
        var row = document.createElement('div');
        row.className = 'cx-float-nav-row';

        if (hasBack) {
            var backBtn = document.createElement('button');
            backBtn.type = 'button';
            backBtn.className = 'cx-float-nav-back';
            backBtn.title = '返回目录';
            backBtn.setAttribute('aria-label', '返回目录');
            backBtn.innerHTML = iconHtml('arrow-left', ICON_BACK);
            backBtn.onclick = function(e) {
                e.stopPropagation();
                hide();
                if (batchPath && window.CXRouter && typeof window.CXRouter.navigate === 'function') {
                    window.CXRouter.navigate(batchPath);
                }
            };
            row.appendChild(backBtn);
            var sep = document.createElement('span');
            sep.className = 'cx-float-nav-sep';
            sep.setAttribute('aria-hidden', 'true');
            row.appendChild(sep);
        }

        row.appendChild(cloned);
        if (searchBtn) row.appendChild(searchBtn);
        row.appendChild(settingsBtn);
        el.appendChild(row);

        // 篇名只作可读上下文，不再单独占一行
        var titleSrc = document.querySelector('.header--chapter .chapter-title');
        var titleText = titleSrc ? titleSrc.textContent.trim() : '';
        el.setAttribute('aria-label', titleText ? ('章节导航：' + titleText) : '章节导航');
        return true;
    }

    // ——— 浮动朗读栏：克隆原始 bottomControlBar 为固定覆盖层 ———
    function getTtsBar() {
        var bar = document.getElementById('bottomControlBar');
        if (!bar || bar.hidden || bar.style.display === 'none') return null;
        return bar;
    }

    function ensureTtsEl() {
        if (!_ttsEl) {
            _ttsEl = document.createElement('div');
            _ttsEl.className = 'cx-float-tts-bar';
            _ttsEl.setAttribute('role', 'group');
            _ttsEl.setAttribute('aria-label', '朗读控制');
            bindActivity(_ttsEl);
            document.body.appendChild(_ttsEl);
            _ttsEl.addEventListener('click', function(e) { e.stopPropagation(); resetTimer(); });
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
        var origBtns      = orig.querySelectorAll('.control-btn');
        var cloneProgress  = cloned.querySelector('.progress-bar');
        var cloneTime      = cloned.querySelector('.speech-time');
        var cloneRate      = cloned.querySelector('.control-select');
        var cloneBtns      = cloned.querySelectorAll('.control-btn');
        var isSeekingClone = false;
        var lastProgress;
        var live = true;

        // ── 原始 → 克隆：镜像朗读状态变化 ──
        // 原生 range 的 value 是 IDL 属性，JS 赋值不会同步到 value 特性，
        // MutationObserver(attributes) 收不到 → 克隆条进度永远停在 0。
        // 改为定时轮询同步（仅在浮动栏显示期间运行，开销可忽略）。
        function syncValues() {
            if (!isSeekingClone && origProgress && cloneProgress) {
                cloneProgress.value = origProgress.value;
                lastProgress = cloneProgress.value;
            }
            if (origRate && cloneRate && cloneRate.value !== origRate.value && document.activeElement !== cloneRate) {
                cloneRate.value = origRate.value;
            }
        }
        syncValues(); // cloneNode 不复制 select 当前选中项
        var syncTimer = setInterval(syncValues, 250);
        var observers = [];
        if (origTime && cloneTime) {
            var timeObserver = new MutationObserver(function() {
                cloneTime.textContent = origTime.textContent;
                cloneTime.style.cssText = origTime.style.cssText;
                // Android 插件延迟初始化后仍不可用时，原条会隐藏控件并显示提示。
                if (origProgress && cloneProgress) cloneProgress.style.display = origProgress.style.display;
                if (origRate && cloneRate) cloneRate.style.display = origRate.style.display;
            });
            timeObserver.observe(origTime, { childList: true, characterData: true, subtree: true, attributeFilter: ['style'] });
            observers.push(timeObserver);
        }

        // speech.js 通过图标 style 切换播放态、替换 SVG 切换循环态；通知栏操作也走同一原按钮。
        // 只更新按钮内容与状态，保留克隆按钮自身的焦点和监听器。
        function bindButton(source, button) {
            var attrs = ['class', 'style', 'title', 'aria-label', 'aria-pressed', 'disabled'];
            var observer = new MutationObserver(function() {
                attrs.forEach(function(name) {
                    if (source.hasAttribute(name)) button.setAttribute(name, source.getAttribute(name));
                    else button.removeAttribute(name);
                });
                button.innerHTML = source.innerHTML;
            });
            observer.observe(source, { attributes: true, childList: true, subtree: true });
            observers.push(observer);
            button.addEventListener('click', function() {
                if (!live || !source.isConnected || source.disabled) return;
                // 原按钮上直接绑定了 speech.js；不冒泡，否则 document 会把转发判作栏外点击。
                source.dispatchEvent(new MouseEvent('click', { cancelable: true }));
            });
        }
        for (var b = 0; b < cloneBtns.length; b++) bindButton(origBtns[b], cloneBtns[b]);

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
            function cloneApply(pct) {
                if (!live || !origProgress.isConnected) return;
                // input 本身就会让 speech.js 进入预览态，不能把浮层坐标传给原条换算。
                isSeekingClone = true;
                resetTimer();
                cloneProgress.value = String(pct);
                lastProgress = cloneProgress.value;
                origProgress.value = lastProgress;
                origProgress.dispatchEvent(new Event('input', { bubbles: true }));
            }
            cloneProgress.addEventListener('touchstart', function(e) {
                if (!e.touches || !e.touches.length) return;
                cloneApply(clonePctAt(e.touches[0].clientX));
            }, { passive: true });
            cloneProgress.addEventListener('touchmove', function(e) {
                if (!isSeekingClone || !e.touches || !e.touches.length) return;
                if (e.cancelable) e.preventDefault();
                cloneApply(clonePctAt(e.touches[0].clientX));
            }, { passive: false });
            // 同 speech.js：抑制真机补发兼容鼠标事件，避免二次提交。
            cloneProgress.addEventListener('touchend', function(e) {
                if (e.cancelable) e.preventDefault();
                cloneCommit();
            });
            cloneProgress.addEventListener('touchcancel', cloneCommit);
            cloneProgress.addEventListener('mousedown', function(e) {
                if (e.button === 0) cloneApply(clonePctAt(e.clientX));
            });
            cloneProgress.addEventListener('input', function() {
                cloneApply(cloneProgress.value);
            });
            cloneProgress.addEventListener('change', function() {
                // 键盘或辅助技术可能只有 change；补齐预览，但不重复提交刚松手的同一个值。
                if (lastProgress !== cloneProgress.value) cloneApply(cloneProgress.value);
                cloneCommit();
            });
            document.addEventListener('mouseup', cloneCommit, true);
            window.addEventListener('blur', cloneCommit);
        }
        function cloneCommit() {
            if (!isSeekingClone || !origProgress.isConnected) return;
            isSeekingClone = false;
            origProgress.dispatchEvent(new Event('change', { bubbles: true }));
            resetTimer();
        }
        if (cloneRate && origRate) {
            cloneRate.addEventListener('change', function() {
                if (!live || !origRate.isConnected) return;
                origRate.value = cloneRate.value;
                origRate.dispatchEvent(new Event('change', { bubbles: true }));
                _pressed = _keepFocus = false; // 原生选择器可能吞掉 mouseup
                resetTimer();
            });
        }
        _ttsSyncCleanup = function() {
            live = false;
            clearInterval(syncTimer);
            for (var j = 0; j < observers.length; j++) observers[j].disconnect();
            document.removeEventListener('mouseup', cloneCommit, true);
            window.removeEventListener('blur', cloneCommit);
            cloneCommit(); // 主动收起也要结束原条上的预览态
        };

        el.innerHTML = '';
        el.appendChild(cloned);
        return true;
    }

    // 同篇切签等 replaceState 导航不触发 hashchange。只观察 #app 和两栏直接父级，
    // 避免每次经文渲染或朗读高亮都扫描正文，隐藏期间重绘也能释放旧控件引用。
    function watchPage(pageNav) {
        if (_pageObserver) _pageObserver.disconnect();
        var source = document.getElementById('bottomControlBar');
        _pageObserver = new MutationObserver(function() {
            if (!pageNav.isConnected || (source && !source.isConnected)) {
                destroy();
                return;
            }
            if (!_el.classList.contains('show')) return;
            var showing = _ttsEl && _ttsEl.classList.contains('show');
            if (showing && !getTtsBar()) hideTts();
            else if (!showing && syncTtsContent()) setBarVisible(_ttsEl, true);
        });
        var app = document.getElementById('app');
        if (app) _pageObserver.observe(app, { childList: true });
        _pageObserver.observe(pageNav.parentNode, { childList: true });
        if (source) {
            _pageObserver.observe(source.parentNode, { childList: true });
            _pageObserver.observe(source, { attributeFilter: ['hidden', 'style'] });
        }
    }

    /* 显示浮动栏 */
    function show() {
        var pageNav = getPageNav();
        if (!pageNav || !syncContent(pageNav)) return;
        var el = ensureEl();
        setBarVisible(el, true);
        watchPage(pageNav);
        // 浮动栏（上导航 + 下朗读条）显示期间隐藏回到顶部按钮，避免两块浮层同时压在正文上
        document.documentElement.classList.add('cx-float-bars-visible');
        resetTimer();
        // 交互（滚动 tab 行）时重置自动隐藏计时
        var pn = el.querySelector('.page-navigation');
        if (pn) pn.addEventListener('scroll', resetTimer, { passive: true });
        // 不自动 focus 首个 tab：本浮层由指针点击唤出，程序性聚焦会让 :focus-visible 在触摸端亮出焦点圈；
        // 键盘用户仍可用 Tab 正常进入浮层（:focus-visible 样式见 style.css）
        // 窄屏多 tab 时把当前激活 tab 滚入视野，避免打开后看不到当前位置
        var activeTab = el.querySelector('.page-navigation .nav-link.active');
        if (activeTab && typeof activeTab.scrollIntoView === 'function') {
            try { activeTab.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) {}
        }
        // 朗读控制条始终与浮动导航栏成对出现：
        // idle 时点克隆的播放键同样可开始/继续朗读，避免想朗读时必须滚回顶部找原始控制条
        if (syncTtsContent()) setBarVisible(_ttsEl, true);
    }

    function hideTts() {
        setBarVisible(_ttsEl, false);
        if (_ttsSyncCleanup) { _ttsSyncCleanup(); _ttsSyncCleanup = null; }
    }

    /* 隐藏浮动栏 */
    function hide() {
        clearTimeout(_timer);
        document.documentElement.classList.remove('cx-float-bars-visible');
        setBarVisible(_el, false);
        hideTts();
        _pressed = _keepFocus = false;
    }

    /* 上滑回到原始 tab 栏可见范围时自动隐藏浮动栏 */
    window.addEventListener('scroll', function() {
        if (_el && _el.classList.contains('show') && isPageNavVisible()) {
            hide();
        }
    }, { passive: true });

    /* 路由变化时销毁浮动栏（下次进入新页面时重建，保证 tab 内容与页面同步） */
    function destroy() {
        if (_pageObserver) { _pageObserver.disconnect(); _pageObserver = null; }
        hide();
        if (_el && _el.parentNode) _el.parentNode.removeChild(_el);
        _el = null;
        if (_ttsEl && _ttsEl.parentNode) _ttsEl.parentNode.removeChild(_ttsEl);
        _ttsEl = null;
    }
    window.addEventListener('hashchange', destroy);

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

    /* 桌面精确指针（鼠标/触控板）不参与“点空白唤出”：该手势只服务于触屏；
       混合设备（同时有 coarse）与 jsdom（无 matchMedia）保持原行为 */
    function isFinePointerOnly() {
        try {
            if (!window.matchMedia) return false;
            return window.matchMedia('(pointer: fine)').matches && !window.matchMedia('(pointer: coarse)').matches;
        } catch (e) {
            return false;
        }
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
        // 浮动栏未显示 → 仅内容页、触屏（非纯桌面指针）、tab 栏不可见且空白处点击时弹出
        if (isContentPage() && !isPageNavVisible() && !isFinePointerOnly() && isEmptyAreaClick(e)) {
            show();
        }
    }, false);
})();
