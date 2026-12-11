/**
 * 主题切换和字体控制功能模块
 * 支持暖色/冷色模式切换和字体大小调整
 */

// ── 笔记备份/恢复守卫：防止升级或意外 reload 导致 cx_highlights 丢失 ─────────
(function() {
    'use strict';
    var NOTES_KEY   = 'cx_highlights';
    var BACKUP_KEY  = 'cx_highlights_bak';
    var BACKUP_TS_KEY = 'cx_highlights_bak_ts';

    // 已迁移到 IndexedDB：备份守卫置空，旧 localStorage 备份键无意义
    try {
        if (localStorage.getItem('cx_hl_migrated') === '1') {
            window.CX = window.CX || {};
            window.CX.notesGuard = { save: function() {} };
            return;
        }
    } catch(e) {}

    // 启动时：若主键为空但备份存在（30天内），静默恢复
    try {
        var current = localStorage.getItem(NOTES_KEY);
        var backup  = localStorage.getItem(BACKUP_KEY);
        var backupTs = parseInt(localStorage.getItem(BACKUP_TS_KEY) || '0', 10);
        var day30 = 30 * 24 * 60 * 60 * 1000;
        if ((!current || current === '{}' || current === '[]') &&
            backup && backup.length > 2 &&
            backupTs && (Date.now() - backupTs) < day30) {
            localStorage.setItem(NOTES_KEY, backup);
            console.log('[笔记守卫] 从备份恢复笔记，备份时间:', new Date(backupTs).toLocaleString());
        }
    } catch(e) {}

    // 当 app 切入后台时刷新备份（visibilitychange 比 beforeunload 在移动端更可靠）
    function saveNotesBackup() {
        try {
            var notes = localStorage.getItem(NOTES_KEY);
            if (notes && notes.length > 2 && notes !== '{}' && notes !== '[]') {
                localStorage.setItem(BACKUP_KEY, notes);
                localStorage.setItem(BACKUP_TS_KEY, Date.now().toString());
            }
        } catch(e) {}
    }

    document.addEventListener('visibilitychange', function() {
        if (document.hidden) saveNotesBackup();
    });
    window.addEventListener('beforeunload', saveNotesBackup);

    // 暴露给外部调用（如 clearAllCachesAndMemory 清除 cx_ 键时同步清备份）
    window.CX = window.CX || {};
    window.CX.notesGuard = { save: saveNotesBackup };
})();


// ── 错误日志收集器 ──────────────────────────────────────────────────────────
(function() {
    'use strict';
    var LOG_KEY     = 'cx_error_log';
    var LOG_VER_KEY = 'cx_error_log_ver'; // 记录日志对应的版本号
    var MAX_ENTRIES = 40;

    // 获取当前版本：PWA 用 cx_pwa_version，APK 用 cx_apk_version，取最新有值的
    function getCurrentVersion() {
        try {
            return localStorage.getItem('cx_apk_version') ||
                   localStorage.getItem('cx_pwa_version') || '';
        } catch(e) { return ''; }
    }

    // 版本升级时清理旧日志（防止把老版本的错误误报为当前版本）
    function clearStaleErrorLog() {
        try {
            var savedVer = localStorage.getItem(LOG_VER_KEY);
            if (!savedVer) return;
            var curVer = getCurrentVersion();
            if (curVer && curVer !== savedVer) {
                localStorage.removeItem(LOG_KEY);
                localStorage.removeItem(LOG_VER_KEY);
            }
        } catch(e) {}
    }
    clearStaleErrorLog();

    function appendLog(entry) {
        try {
            var arr = [];
            try { arr = JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); } catch(e) {}
            if (!Array.isArray(arr)) arr = [];
            // 写入当前版本（首条时记录，此后保持不变以标识日志所属版本）
            if (arr.length === 0) {
                try { localStorage.setItem(LOG_VER_KEY, getCurrentVersion()); } catch(e) {}
            }
            arr.push(entry);
            if (arr.length > MAX_ENTRIES) arr = arr.slice(arr.length - MAX_ENTRIES);
            localStorage.setItem(LOG_KEY, JSON.stringify(arr));
        } catch(e) {}
    }

    // 捕获同步错误
    var _origOnerror = window.onerror;
    window.onerror = function(msg, src, line, col, err) {
        // 过滤已知无关噪音
        var m = String(msg || '');
        if (m.indexOf('Script error') === 0) return false;
        appendLog({
            t: Date.now(),
            m: m.substring(0, 250),
            s: (src || '').replace(/^.*\//, '') + ':' + line
        });
        if (_origOnerror) return _origOnerror.apply(this, arguments);
        return false;
    };

    // 捕获 Promise 未处理异常
    window.addEventListener('unhandledrejection', function(e) {
        var msg = '';
        try {
            msg = e.reason ? (e.reason.message || String(e.reason)) : 'unhandledrejection';
        } catch(ex) { msg = 'unhandledrejection'; }
        appendLog({ t: Date.now(), m: msg.substring(0, 250) });
    });

    // 暴露工具方法
    window.CX = window.CX || {};
    window.CX.errorLog = {
        get:   function() { try { return JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); } catch(e) { return []; } },
        clear: function() { try { localStorage.removeItem(LOG_KEY); localStorage.removeItem(LOG_VER_KEY); } catch(e) {} }
    };
})();


// ── Native 崩溃日志收集（APK 专用）──────────────────────────────────────────
// 应用启动时向 CrashLogPlugin 请求上次崩溃的堆栈，存入 localStorage；
// 反馈时自动附带；读取后原生侧文件即删除（一次性）。
// 版本升级后自动清理旧版本残留的崩溃日志，避免误报。
(function() {
    'use strict';
    var CRASH_KEY         = 'cx_native_crash';
    var CRASH_VERSION_KEY = 'cx_native_crash_ver'; // 记录日志对应的 APK 版本
    function fetchNativeCrash() {
        try {
            var p = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CrashLog;
            if (!p || typeof p.getLastCrash !== 'function') return;
            p.getLastCrash().then(function(res) {
                if (res && res.log) {
                    // 从日志第一行提取 "Version: x.x.x"
                    var verLine = res.log.split('\n')[0] || '';
                    var verMatch = verLine.match(/^Version:\s*(.+)/);
                    var logVer = verMatch ? verMatch[1].trim() : '';
                    try {
                        localStorage.setItem(CRASH_KEY, res.log);
                        if (logVer) localStorage.setItem(CRASH_VERSION_KEY, logVer);
                    } catch(e) {}
                }
            }).catch(function() {});
        } catch(e) {}
    }
    // 版本升级时清理旧日志
    function clearStaleVersionLog() {
        try {
            var storedCrashVer = localStorage.getItem(CRASH_VERSION_KEY);
            if (!storedCrashVer) return; // 无版本记录，不清理
            var currentVer = localStorage.getItem('cx_apk_version') || '';
            if (currentVer && currentVer !== storedCrashVer) {
                localStorage.removeItem(CRASH_KEY);
                localStorage.removeItem(CRASH_VERSION_KEY);
            }
        } catch(e) {}
    }
    // bridge 就绪后再调（DOMContentLoaded 后 Capacitor 已初始化）
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function() {
            clearStaleVersionLog();
            fetchNativeCrash();
        });
    } else {
        setTimeout(function() { clearStaleVersionLog(); fetchNativeCrash(); }, 0);
    }
    window.CX = window.CX || {};
    window.CX.nativeCrashLog = {
        get:   function() { try { return localStorage.getItem(CRASH_KEY) || ''; } catch(e) { return ''; } },
        clear: function() { try { localStorage.removeItem(CRASH_KEY); localStorage.removeItem(CRASH_VERSION_KEY); } catch(e) {} }
    };
})();


// ── CX.backStack：统一对话框/弹框返回键调度器 ──────────────────────────────
// 所有弹框/面板通过 push(closeFn) 注册，popstate 统一消费；
// nav-stack.js 通过 setFallback 注册页面跳转，作为最终兜底。
(function() {
    'use strict';
    window.CX = window.CX || {};
    var _stack = [];
    var _skip = 0;
    window.addEventListener('popstate', function() {
        if (_skip > 0) { _skip--; return; }
        if (_stack.length > 0) {
            var fn = _stack.pop();
            if (fn) fn();
        } else if (window.CX.backStack._fallback) {
            window.CX.backStack._fallback();
        }
    });
    window.CX.backStack = {
        _fallback: null,
        push: function(fn) {
            _stack.push(fn);
            try { history.pushState({ cxBack: true }, ''); } catch(e) {}
        },
        pop: function() {
            if (_stack.length > 0) {
                _stack.pop();
                _skip++;
                try { history.back(); } catch(e) {}
            }
        },
        size: function() { return _stack.length; },
        setFallback: function(fn) { this._fallback = fn; },
        // 移除指定回调，不执行回调本身。
        // 同时用 replaceState 消耗对应的 cxBack 历史条目：
        // 将当前条目的 state 从 {cxBack:true} 替换为 null，
        // 既防止幽灵条目，又不触发 popstate/hashchange（不会导致路由重渲染）。
        remove: function(fn) {
            var idx = _stack.lastIndexOf(fn);
            if (idx >= 0) {
                _stack.splice(idx, 1);
                try { history.replaceState(null, ''); } catch(e) {}
            }
        },
        // 批量清理：一次性移除栈顶 count 条回调 + history.go(-count) 回退
        // 适用于 closeModal 等需要一次清空多层导航的场景
        // history.go(-n) 只产生 1 个 popstate，设 _skip=1 跳过即可
        clear: function(count) {
            var n = Math.min(count || 0, _stack.length);
            if (n <= 0) return;
            _stack.splice(-n, n);
            _skip++;
            try { history.go(-n); } catch(e) {}
        },
        // Android Chrome PWA 在 location.hash 赋值后会错误触发 popstate；
        // 路由跳转前调用此方法跳过下一次 popstate，避免误触 fallback。
        skipNext: function() { _skip++; },
        // 弃置栈顶 entry（不调 history.back()），用于弹框内发起导航跳转的场景。
        // _skip++ 确保该 pushState 占位条目触发的 popstate 被静默吸收。
        abandon: function() {
            if (_stack.length > 0) { _stack.pop(); _skip++; }
        },
        // 丢弃栈顶 entry，既不调 history.back() 也不增加 _skip。
        // 用于弹框关闭后立即用 replaceState 替换对应 history 条目的场景（如搜索跳转），
        // 此时 pushState 占位条目已被 replaceState 覆盖，无需额外的 _skip 吸收。
        discard: function() {
            if (_stack.length > 0) { _stack.pop(); }
        }
    };

    // ── CX.lockOverlayScroll：弹框遮罩层防滚动穿透 + 防点击穿透（通用工具）──
    // 绑定 touchstart/touchmove/touchend 到 overlay：
    //   • touchmove     — 防滚动穿透（自动识别内部可滚动子元素并处理边界）
    //   • touchend      — 防点击穿透：直接点遮罩时调 preventDefault 阻止浏览器合成 click，
    //                     同时触发可选的 onTapOverlay 回调（由调用方传入关闭逻辑）
    // 返回 cleanup 函数（可选调用，DOM 移除后 GC 自动回收）。
    window.CX.lockOverlayScroll = function(overlay, onTapOverlay) {
        var _tsY = 0;
        function _onTouchStart(e) {
            if (e.touches && e.touches.length) _tsY = e.touches[0].clientY;
        }
        function _onTouchMove(e) {
            // 向上查找 overlay 内最近的可滚动祖先
            var el = e.target;
            var scrollable = null;
            while (el && el !== overlay) {
                var tag = (el.tagName || '').toLowerCase();
                var oy  = window.getComputedStyle(el).overflowY;
                // textarea / select 等表单控件天然可滚动，部分 WebView 的 getComputedStyle 不返回 auto
                if (((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight) ||
                    (tag === 'textarea' && el.scrollHeight > el.clientHeight)) {
                    scrollable = el;
                    break;
                }
                el = el.parentElement;
            }
            if (scrollable) {
                var down  = e.touches[0].clientY < _tsY;
                var atTop = scrollable.scrollTop <= 0;
                var atBot = scrollable.scrollTop + scrollable.clientHeight >= scrollable.scrollHeight - 1;
                if ((atTop && !down) || (atBot && down)) e.preventDefault();
            } else {
                e.preventDefault();
            }
        }
        function _onTouchEnd(e) {
            // 手指落在遮罩空白区（非内部元素）：阻止合成 click（防穿透），并通知调用方
            if (e.target === overlay) {
                e.preventDefault();
                e.stopPropagation();
                if (onTapOverlay) onTapOverlay();
            }
        }
        overlay.addEventListener('touchstart', _onTouchStart, { passive: true });
        overlay.addEventListener('touchmove',  _onTouchMove,  { passive: false });
        overlay.addEventListener('touchend',   _onTouchEnd,   { passive: false });
        return function() {
            overlay.removeEventListener('touchstart', _onTouchStart);
            overlay.removeEventListener('touchmove',  _onTouchMove);
            overlay.removeEventListener('touchend',   _onTouchEnd);
        };
    };

    // ── CX.openDialog：通用弹框工厂 ─────────────────────────────────────────
    // 统一处理：遮罩创建、lockOverlayScroll、backStack 注册、遮罩点击关闭。
    // opts: { id, html, className, onClose }
    //   id        — 重复打开守卫（可选）
    //   html      — 遮罩内的 innerHTML
    //   className — 遮罩 class，默认 'cx-dialog-mask'
    //   onClose   — 关闭后回调（可选）
    // 返回 { mask, close } 或 null（id 重复时）
    window.CX.openDialog = function(opts) {
        if (opts.id && document.getElementById(opts.id)) return null;
        var mask = document.createElement('div');
        if (opts.id) mask.id = opts.id;
        mask.className = opts.className || 'cx-dialog-mask';
        mask.innerHTML = opts.html || '';
        document.body.appendChild(mask);
        var _closed = false;
        function _destroy() {
            if (_closed) return; _closed = true;
            if (mask.parentNode) mask.parentNode.removeChild(mask);
            if (opts.onClose) opts.onClose();
        }
        // 系统返回键（popstate）触发：只移除 DOM，无需再调 history.back()
        window.CX.backStack.push(function() { _destroy(); });
        // 主动关闭（按钮/遮罩点击）：移除 DOM + 消耗 history 记录
        function close() { _destroy(); window.CX.backStack.pop(); }
        // lockOverlayScroll 统一处理防滚动穿透 + 防点击穿透（touchend → history.back）
        // 点遮罩空白：优先走 history.back()，让 backStack 决定行为（回退历史层或关闭弹框）
        window.CX.lockOverlayScroll(mask, function() { try { history.back(); } catch(e) {} });
        // 桌面/鼠标端：click 处理（移动端因 touchend 已 preventDefault，不会重复触发）
        mask.addEventListener('click', function(e) {
            if (e.target === mask) { e.stopPropagation(); try { history.back(); } catch(e) {} }
        });
        return { mask: mask, close: close };
    };
})();

// 初始化主题切换和字体控制功能
(function() {
    'use strict';
    
    // 字体大小配置
    const fontSizes = [14, 16, 18, 20, 22, 24, 26, 28];
    const defaultSizeIndex = 2; // 默认18px
    let currentSizeIndex = defaultSizeIndex;
    // 状态栏 / meta[name=theme-color]：cool/dark 用 --surface，warm 用 --surface-alt（比 surface 暖但不偏深）
    const themeMetaColors = {
        cool: '#fafbff',
        warm: '#F7F2E8',
        dark: '#181b21'
    };
    let pageScrollLockCount = 0;

    // 是否为本地开发环境（localhost / 127.0.0.1 / file://）
    // 这些环境下页面与 CX_SERVERS.cloudflare 跨域，发 HEAD 会被 CORS 策略拦截并打印红字，
    // 且 opaque 响应无法读取状态码，故在本地直接跳过探测。
    // 注意：Capacitor APK 也以 localhost 提供页面，但它是生产环境，不应跳过探测。
    function _isLocalDevOrigin() {
        // Capacitor 原生平台：hostname 虽为 localhost，但不是本地开发，不跳过探测
        if (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) {
            return false;
        }
        var h = location.hostname;
        return h === 'localhost' || h === '127.0.0.1' || h === '::1' || location.protocol === 'file:';
    }

    // ── 服务器可达性检查（应用启动时执行）──────────────────────────────
    // 检查远程服务器是否可达，结果存入 window.CX_SERVERS_REACHABLE
    // 优化：完全复用 CX.getVersionInfo() 的 HEAD 竞速结果
    //       HEAD 成功 = 服务器可达 + 找到最快镜像；HEAD 失败 = 不可达
    //       不再单独发任何请求
    var _reachabilityCache = { result: null, ts: 0, TTL: 5 * 60 * 1000 }; // 5分钟缓存

    function checkServerReachability(opts) {
        // skipIfAutoCheckOff=true 时，关闭自动检查更新则跳过探测（用于启动时自动调用）
        // 不传或 false 时始终执行（用于用户手动操作）
        // 跳过时返回 null 表示"未知"，调用方可据此做降级处理（如按钮默认显示）
        if (opts && opts.skipIfAutoCheckOff) {
            try {
                if (localStorage.getItem('cx_auto_check_update') !== '1') {
                    window.CX_SERVERS_REACHABLE = null; // 未知：未探测
                    // 不写入 _reachabilityCache，让后续手动调用时能真正探测
                    return Promise.resolve(null);
                }
            } catch(e) {}
        }
        // 命中缓存直接返回
        if (_reachabilityCache.result !== null && Date.now() - _reachabilityCache.ts < _reachabilityCache.TTL) {
            window.CX_SERVERS_REACHABLE = _reachabilityCache.result;
            return Promise.resolve(_reachabilityCache.result);
        }
        var servers = (window.CX_SERVERS && window.CX_SERVERS.cloudflare) || [];
        if (!servers.length) {
            window.CX_SERVERS_REACHABLE = false;
            _reachabilityCache = { result: false, ts: Date.now(), TTL: _reachabilityCache.TTL };
            return Promise.resolve(false);
        }
        // 本地开发：跳过跨域探测，直接判不可达
        if (_isLocalDevOrigin()) {
            window.CX_SERVERS_REACHABLE = false;
            _reachabilityCache = { result: false, ts: Date.now(), TTL: _reachabilityCache.TTL };
            return Promise.resolve(false);
        }
        // 复用 CX.getVersionInfo()：它内部做 HEAD 竞速，已设置 CX_SERVERS_REACHABLE
        if (window.CX && window.CX.getVersionInfo) {
            return window.CX.getVersionInfo().then(function(v) {
                var reachable = !!v; // 有版本信息 = 可达
                _reachabilityCache = { result: reachable, ts: Date.now(), TTL: _reachabilityCache.TTL };
                window.CX_SERVERS_REACHABLE = reachable;
                return reachable;
            }).catch(function() {
                _reachabilityCache = { result: false, ts: Date.now(), TTL: _reachabilityCache.TTL };
                window.CX_SERVERS_REACHABLE = false;
                return false;
            });
        }
        // getVersionInfo 未就绪：app-update.js 是动态加载，DOMContentLoaded 时可能尚未执行完。
        // 等待其出现后再复用（APK/PWA 场景），避免降级单点 HEAD 被 CORS 拦截而误判"不可达"，
        // 导致依赖网络可用性的按钮（检查更新/反馈）被隐藏且无人再刷新。
        // 最多等 6s（app-update.js 为本地资源，加载极快）；超时仍未就绪（纯浏览器无 app-update.js）
        // 才退回单点 HEAD 探测，保持原 web 行为。
        return new Promise(function(resolve) {
            var waited = 0;
            var waitIv = setInterval(function() {
                waited += 200;
                if (window.CX && window.CX.getVersionInfo) {
                    clearInterval(waitIv);
                    window.CX.getVersionInfo().then(function(v) {
                        var reachable = !!v;
                        _reachabilityCache = { result: reachable, ts: Date.now(), TTL: _reachabilityCache.TTL };
                        window.CX_SERVERS_REACHABLE = reachable;
                        resolve(reachable);
                    }).catch(function() {
                        _reachabilityCache = { result: false, ts: Date.now(), TTL: _reachabilityCache.TTL };
                        window.CX_SERVERS_REACHABLE = false;
                        resolve(false);
                    });
                } else if (waited >= 6000) {
                    clearInterval(waitIv);
                    // 超时无 getVersionInfo（非 APK/PWA 环境）：单次 HEAD 探测首个服务器
                    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
                    var timer = setTimeout(function() {
                        if (ctrl) try { ctrl.abort(); } catch(e) {}
                        _reachabilityCache = { result: false, ts: Date.now(), TTL: _reachabilityCache.TTL };
                        window.CX_SERVERS_REACHABLE = false;
                        resolve(false);
                    }, 5000);
                    var opts = { method: 'HEAD', cache: 'no-cache' };
                    if (ctrl) opts.signal = ctrl.signal;
                    fetch(servers[0], opts).then(function(r) {
                        clearTimeout(timer);
                        var reachable = r.ok;
                        _reachabilityCache = { result: reachable, ts: Date.now(), TTL: _reachabilityCache.TTL };
                        window.CX_SERVERS_REACHABLE = reachable;
                        resolve(reachable);
                    }).catch(function() {
                        clearTimeout(timer);
                        _reachabilityCache = { result: false, ts: Date.now(), TTL: _reachabilityCache.TTL };
                        window.CX_SERVERS_REACHABLE = false;
                        resolve(false);
                    });
                }
            }, 200);
        });
    }

    // 根据服务器可达性更新依赖网络的 UI 元素
    // reachable: true=可达, false=不可达, null=未知（未探测，按可达显示按钮）
    function updateServerDependentButtons(reachable) {
        var updateBtn = document.getElementById('checkUpdateBtn');
        var feedbackBtn = document.getElementById('feedbackBtn');
        var autoCheckSection = document.getElementById('autoCheckSection');

        if (reachable === false) {
            if (updateBtn) updateBtn.style.display = 'none';
            if (feedbackBtn) feedbackBtn.style.display = 'none';
            if (autoCheckSection) autoCheckSection.style.display = 'none';
        } else {
            // reachable === true 或 null（未知）：按可达显示按钮
            // 恢复检查更新按钮（仅对应环境）
            if (updateBtn) {
                var _isCap = !!(window.Capacitor && window.Capacitor.isNativePlatform &&
                                 window.Capacitor.isNativePlatform());
                var _isSA  = (window.navigator.standalone === true) ||
                             (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches ||
                                                    window.matchMedia('(display-mode: fullscreen)').matches ||
                                                    window.matchMedia('(display-mode: minimal-ui)').matches));
                if (_isCap || (_isSA && ('caches' in window))) {
                    updateBtn.style.display = 'inline-flex';
                }
            }
            // 恢复问题反馈按钮
            if (feedbackBtn) feedbackBtn.style.display = 'inline-flex';
            // 恢复自动检查更新偏好设置
            if (autoCheckSection) {
                var _isCap2 = !!(window.Capacitor && window.Capacitor.isNativePlatform &&
                                  window.Capacitor.isNativePlatform());
                var _isSA2  = (window.navigator.standalone === true) ||
                              (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches ||
                                                     window.matchMedia('(display-mode: fullscreen)').matches ||
                                                     window.matchMedia('(display-mode: minimal-ui)').matches));
                if (_isCap2 || (_isSA2 && ('caches' in window))) {
                    autoCheckSection.style.display = '';
                }
            }
        }
    }

    // 暴露给外部（app-update.js 竞速完成后刷新依赖可达性的按钮状态）
    window.CX = window.CX || {};
    window.CX.updateServerDependentButtons = updateServerDependentButtons;

    function getStoredTheme() {
        try {
            const theme = localStorage.getItem('readingTheme');
            return theme === 'cool' || theme === 'warm' || theme === 'dark' ? theme : null;
        } catch (e) {
            return null;
        }
    }

    function getPreferredTheme() {
        const savedTheme = getStoredTheme();
        return savedTheme || 'cool';
    }

    function syncThemeColor(theme) {
        var color = themeMetaColors[theme] || themeMetaColors.cool;
        const metaThemeColor = document.querySelector('meta[name="theme-color"]');
        if (metaThemeColor) {
            metaThemeColor.setAttribute('content', color);
        }
        // 同步 Capacitor 原生状态栏颜色（DOMContentLoaded 后调用，bridge 已就绪）
        try {
            var sb = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.StatusBar;
            if (sb) {
                sb.setBackgroundColor({ color: color });
                // Capacitor StatusBar setStyle 语义：
                //   'DARK'  → setAppearanceLightStatusBars(false) → 白色图标，用于深色背景
                //   'LIGHT' → setAppearanceLightStatusBars(true)  → 黑色图标，用于浅色背景
                sb.setStyle({ style: theme === 'dark' ? 'DARK' : 'LIGHT' });
            }
        } catch (e) {}
    }

    function lockPageScroll() {
        pageScrollLockCount += 1;
        document.documentElement.classList.add('cx-scroll-locked');
        document.body.classList.add('cx-scroll-locked');
    }

    function unlockPageScroll() {
        pageScrollLockCount = Math.max(0, pageScrollLockCount - 1);
        if (pageScrollLockCount === 0) {
            document.documentElement.classList.remove('cx-scroll-locked');
            document.body.classList.remove('cx-scroll-locked');
        }
    }
    
    // 页面加载时创建主题切换UI
    function initDevConsole()  { window.CXDevConsole && window.CXDevConsole.init(); }
    function destroyDevConsole() { window.CXDevConsole && window.CXDevConsole.destroy(); }

    function initThemeToggle() {
        // 启动即应用已保存的正文字体（此前要打开设置面板才生效），并执行系统字体注入
        (function() {
            var f = getInitialReadingFont();
            if (f !== 'system' && !getReadingFontAvailability(f)) f = 'system';
            applyReadingFont(f);
            applySystemFontInjection();
        })();
        // 内页启动缓存检测：非主页 + PWA standalone + 缓存缺失 → 跳回主页触发安装
        (function() {
            var root = window.CX_ROOT || './';
            if (root === './') return; // 主页自己处理
            var isStandalone = window.navigator.standalone === true ||
                               (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches ||
                                                      window.matchMedia('(display-mode: fullscreen)').matches ||
                                                      window.matchMedia('(display-mode: minimal-ui)').matches));
            var isCapacitor = !!(window.Capacitor && window.Capacitor.isNativePlatform &&
                                 window.Capacitor.isNativePlatform());
            if (!isStandalone || isCapacitor || !('caches' in window)) return;
            var storedVersion = null;
            try { storedVersion = localStorage.getItem('cx_pwa_version'); } catch(e) {}
            // 未记录版本（从未安装缓存）：直接跳回主页
            if (!storedVersion) {
                window.location.replace(root + 'index.html');
                return;
            }
            // 有版本记录但缓存可能已被清除：检查 cx-main 是否存在
            caches.keys().then(function(keys) {
                var hasCoreCache = keys.some(function(k) {
                    return k === 'cx-main' || k.indexOf('cx-main-') === 0;
                });
                if (!hasCoreCache) {
                    window.location.replace(root + 'index.html');
                }
            }).catch(function() {});
        })();
        // 查找container元素（优先使用.container，如果没有则使用body）
        const containerEl = document.querySelector('.container') || document.body;
        
        // 创建设置按钮
        const toggleBtn = document.createElement('div');
        toggleBtn.className = 'theme-toggle-btn';
        toggleBtn.onclick = toggleThemePanel;
        toggleBtn.title = '设置';
        toggleBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 1v6m0 6v6M1 12h6m6 0h6"/><path d="M4.2 4.2l4.3 4.3m5.5 5.5l4.3 4.3M4.2 19.8l4.3-4.3m5.5-5.5l4.3-4.3"/></svg>';
        containerEl.appendChild(toggleBtn);
        
        // 创建遮罩层
        const overlay = document.createElement('div');
        overlay.className = 'theme-panel-overlay';
        overlay.id = 'themePanelOverlay';
        overlay.onclick = function(e) { e._cxConsumed = true; window.toggleThemePanel(); };
        document.body.appendChild(overlay);

        // 创建设置面板
        const panel = document.createElement('div');
        panel.className = 'theme-panel';
        panel.id = 'themePanel';
        panel.innerHTML = `
            <div class="theme-panel-header">
                <div class="theme-panel-title">设置</div>
                <button class="theme-panel-close" onclick="toggleThemePanel()" title="关闭">×</button>
            </div>
            
            <div class="theme-section">
                <div class="theme-section-title">阅读模式</div>
                <div class="theme-options">
                    <div class="theme-option" data-theme="warm" onclick="setTheme('warm')">
                        <div class="theme-preview warm"><div class="tp-bar"></div><div class="tp-body"><div class="tp-line"></div><div class="tp-line short"></div><div class="tp-line"></div></div></div>
                        <div class="theme-option-content">
                            <div class="theme-radio"></div>
                            <div class="theme-label">暖色</div>
                        </div>
                    </div>
                    <div class="theme-option" data-theme="cool" onclick="setTheme('cool')">
                        <div class="theme-preview cool"><div class="tp-bar"></div><div class="tp-body"><div class="tp-line"></div><div class="tp-line short"></div><div class="tp-line"></div></div></div>
                        <div class="theme-option-content">
                            <div class="theme-radio"></div>
                            <div class="theme-label">冷色</div>
                        </div>
                    </div>
                    <div class="theme-option" data-theme="dark" onclick="setTheme('dark')">
                        <div class="theme-preview dark"><div class="tp-bar"></div><div class="tp-body"><div class="tp-line"></div><div class="tp-line short"></div><div class="tp-line"></div></div></div>
                        <div class="theme-option-content">
                            <div class="theme-radio"></div>
                            <div class="theme-label">夜间</div>
                        </div>
                    </div>

                </div>
            </div>
            
            <div class="theme-section">
                <div class="theme-section-title">阅读语言</div>
                <div class="theme-options">
                    <div class="theme-option lang-option" data-lang="cn" onclick="setLangMode('cn')">
                        <div class="theme-option-content">
                            <div class="theme-radio"></div>
                            <div class="theme-label">中文</div>
                        </div>
                    </div>
                    <div class="theme-option lang-option" data-lang="enchs" onclick="setLangMode('enchs')">
                        <div class="theme-option-content">
                            <div class="theme-radio"></div>
                            <div class="theme-label">英中对照</div>
                        </div>
                    </div>
                    <div class="theme-option lang-option" data-lang="en" onclick="setLangMode('en')">
                        <div class="theme-option-content">
                            <div class="theme-radio"></div>
                            <div class="theme-label">纯英文</div>
                        </div>
                    </div>
                </div>
            </div>
            
            <div class="theme-section font-combo-section">
                <button type="button" class="font-combo-head" id="fontComboToggle" aria-expanded="false" aria-controls="fontComboBody">
                    <span class="font-combo-title">阅读字体</span>
                    <span class="font-combo-summary" id="fontComboSummary">跟随系统 · 18px</span>
                    <span class="font-combo-chevron" aria-hidden="true">›</span>
                </button>
                <div class="font-combo-body" id="fontComboBody" style="display:none">
                    <div class="font-seg" id="fontSeg">
                        <button type="button" class="font-seg-btn font-option" data-font="system" onclick="setReadingFont('system')"><span class="theme-label">跟随系统</span></button>
                        <button type="button" class="font-seg-btn font-option" data-font="songti" onclick="setReadingFont('songti')"><span class="theme-label">宋体</span></button>
                        <button type="button" class="font-seg-btn font-option" data-font="heiti" onclick="setReadingFont('heiti')"><span class="theme-label">黑体</span></button>
                    </div>
                    <div class="font-size-row">
                        <button type="button" class="font-step-btn" id="fontSizeMinus" title="减小字号" aria-label="减小字号">A−</button>
                        <input type="range" class="font-size-slider" id="fontSizeSlider"
                               min="0" max="7" step="1" value="2" aria-label="字体大小"
                               oninput="handleFontSliderChange(this.value)">
                        <button type="button" class="font-step-btn font-step-large" id="fontSizePlus" title="增大字号" aria-label="增大字号">A+</button>
                        <span class="font-size-value" id="fontSizeDisplay" title="点按恢复默认 18px">18px</span>
                    </div>
                </div>
            </div>

            <div class="theme-section" id="settingsActionsSection" style="display:none">
                <div class="theme-section-title">内容与数据</div>
                <div class="actions-grid">
                    <button class="action-btn" id="resourceMgrBtn">
                        <span class="cache-icon">📦</span><span class="cache-text">资源管理</span>
                    </button>
                    <button class="action-btn" id="bookmarkListBtn">
                        <span class="cache-icon">📑</span><span class="cache-text">我的书签</span>
                    </button>
                    <button class="action-btn danger" id="clearDataBtn" style="display:none">
                        <span class="cache-icon">🧹</span><span class="cache-text">清理数据</span>
                    </button>
                </div>
                <div class="theme-section-title" style="margin-top:14px">应用</div>
                <div class="actions-grid">
                    <button class="action-btn" id="installBtn" style="display:none">
                        <span class="cache-icon">📲</span><span class="cache-text">发送桌面</span>
                    </button>
                    <button class="action-btn" id="androidApkBtn" style="display:none">
                        <span class="cache-icon">📱</span><span class="cache-text">安卓APK</span>
                    </button>
                    <button class="action-btn" id="checkUpdateBtn" style="display:none">
                        <span class="cache-icon">🔄</span><span class="cache-text">检查更新</span>
                    </button>
                    <button class="action-btn" id="guideBtn">
                        <span class="cache-icon">📖</span><span class="cache-text">使用说明</span>
                    </button>
                    <button class="action-btn feedback" id="feedbackBtn" style="display:none">
                        <span class="cache-icon">💬</span><span class="cache-text">问题反馈</span>
                    </button>
                    <button class="action-btn sponsor" id="sponsorBtn" style="display:none">
                        <span class="cache-icon">❤️</span><span class="cache-text">顾念微工</span>
                    </button>
                </div>
                <div class="cache-status" id="actionStatus"></div>
            </div>
            <div class="theme-section" id="autoCheckSection" style="display:none">
                <div class="theme-section-title">偏好设置</div>
                <div class="pref-row">
                    <div class="pref-label-wrap">
                        <span class="pref-title">自动检查更新</span>
                        <span class="pref-desc">启动时自动检查是否有新版本</span>
                    </div>
                    <label class="pref-toggle">
                        <input type="checkbox" id="autoCheckUpdateToggle">
                        <span class="pref-toggle-slider"></span>
                    </label>
                </div>
            </div>
        `;
        document.body.appendChild(panel);

        // 防滚动穿透：遮罩层外触摸不穿透，面板内触摸正常滚动
        // 传入 toggleThemePanel 作为遮罩点击回调，保证移动端 touchend 也能关闭面板
        window.CX.lockOverlayScroll(overlay, function() { window.toggleThemePanel(); });

        // 加载保存的主题
        const initialTheme = getPreferredTheme();
        document.documentElement.setAttribute('data-theme', initialTheme);
        updateThemeUI(initialTheme);
        syncThemeColor(initialTheme);
        // 加载阅读语言选中态
        updateLangUI(getInitialLangMode());
        
        // 加载保存的字体大小
        const savedSize = localStorage.getItem('globalFontSize');
        if (savedSize) {
            const savedIndex = fontSizes.indexOf(parseInt(savedSize));
            if (savedIndex !== -1) {
                currentSizeIndex = savedIndex;
                applyFontSize(savedSize);
            }
        }
        updateFontSizeUI();
        // 加载正文字体设置（未设置 = 跟随系统）；已存模式若本机缺字体则回退跟随系统
        var savedFont = getInitialReadingFont();
        if (savedFont !== 'system' && !getReadingFontAvailability(savedFont)) {
            savedFont = 'system'; // applyReadingFont('system') 会同步清掉存储键
        }
        applyReadingFont(savedFont);
        updateFontUI(savedFont);
        // 跟随系统字体：把原生解析出的系统主题字体族名注入 WebView 默认族
        // （安卓/鸿蒙 WebView 用自己的字体配置解析 CSS 泛型，系统主题字体通常不
        //  注册进去；注入后 CSS 落到 sans-serif 的正文与控件即可渲染为系统字体）
        applySystemFontInjection();
        // 字体合并控件：字体分段与字号滑块同处一个折叠区（设置面板更紧凑）
        initFontCombo();

        // 点击外部关闭面板（对话框弹层内的点击不触发）
        document.addEventListener('click', function(e) {
            const panel = document.getElementById('themePanel');
            const btn = document.querySelector('.theme-toggle-btn');
            if (panel && panel.classList.contains('show') && !panel.contains(e.target) && !btn.contains(e.target)) {
                // 若点击发生在任意弹出对话框内（含已从 DOM 移除的，closest 对 detached 仍有效），不关闭面板
                if (e.target.closest && e.target.closest('.cx-dialog-mask')) return;
                var masks = document.querySelectorAll('.cx-dialog-mask');
                for (var i = 0; i < masks.length; i++) {
                    if (masks[i].contains(e.target)) return;
                }
                e._cxConsumed = true;
                window.toggleThemePanel(); // 通过统一入口关闭，消耗 history
            }
        });

        // ESC键关闭面板
        document.addEventListener('keydown', function(e) {
            if (e.key === 'Escape') {
                const panel = document.getElementById('themePanel');
                if (panel && panel.classList.contains('show')) {
                window.toggleThemePanel(); // 通过统一入口关闭，消耗 history
                }
            }
        });

        // 初始化操作区按钮（所有页面通用）
        initSettingsActions();

        // 如已开启开发者模式，自动初始化控制台
        try { if (localStorage.getItem('cx_dev_mode') === '1') initDevConsole(); } catch(e) {}

        // 不再跟随系统深浅色自动切换，默认始终为冷色
    }

    // 初始化设置面板操作区（唯一实现；页面通过 window.CX.xxx 注册钩子覆盖默认行为）
    function initSettingsActions() {
        window.CX = window.CX || {};
        var section = document.getElementById('settingsActionsSection');
        if (section) section.style.display = 'block';
        var statusEl = document.getElementById('actionStatus');

        // ── 顾念微工：默认隐藏，等可达性检查完成后在 then 回调中决定是否探测 ──

        // ── 使用说明（所有页面）──────────────────────────────────────
        (function() {
            var guideBtn = document.getElementById('guideBtn');
            if (guideBtn) {
                guideBtn.addEventListener('click', showGuideDialog);
            }
        })();

        // ── 朗读诊断：入口已移入「问题反馈」弹窗（见 showFeedbackDialog），APK 环境动态注入 ──

        // ── 反馈问题（服务器可达时显示）────────────────────────────
        (function() {
            var feedbackBtn = document.getElementById('feedbackBtn');
            if (!feedbackBtn) return;
            // 默认隐藏（HTML 模板已设 display:none），仅在确认服务器可达时才显示
            // 可达性检查是异步的，检查完成后由 updateServerDependentButtons 恢复显示
            // CX_SERVERS_REACHABLE 为 null 时表示未探测（关闭自动更新），按可达显示
            if (window.CX_SERVERS_REACHABLE !== false) {
                feedbackBtn.style.display = 'inline-flex';
            }
            feedbackBtn.addEventListener('click', showFeedbackDialog);
        })();

        // ── 资源管理（所有用户可见）────────────────────────────────
        (function() {
            var resMgrBtn = document.getElementById('resourceMgrBtn');
            if (!resMgrBtn) return;
            resMgrBtn.addEventListener('click', function() {
                if (window.CXResourcePack && window.CXResourcePack.showCachedDialog)
                    window.CXResourcePack.showCachedDialog();
            });
        })();

        // ── 我的书签（所有页面）────────────────────────────────────
        (function() {
            var bmListBtn = document.getElementById('bookmarkListBtn');
            if (bmListBtn) {
                bmListBtn.addEventListener('click', function() {
                    console.log('[书签] 按钮点击 CXBookmark=' + (typeof window.CXBookmark));
                    // Close settings panel first
                    if (typeof window.toggleThemePanel === 'function') window.toggleThemePanel();
                    // Then open bookmark list
                    setTimeout(function() {
                        if (window.CXBookmark && window.CXBookmark.showList) {
                            window.CXBookmark.showList();
                        } else {
                            console.warn('[书签] CXBookmark 未就绪');
                        }
                    }, 300);
                });
            }
        })();

        // 字体诊断入口已移入「问题反馈」弹窗（见 showFeedbackDialog，APK 环境动态注入）

        // 环境检测
        var ua = navigator.userAgent;
        var isCapacitor = !!(window.Capacitor && window.Capacitor.isNativePlatform &&
                             window.Capacitor.isNativePlatform());
        var isAndroid = /Android/i.test(ua);
        var isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
        var isStandalone = (window.navigator.standalone === true) ||
                           (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches ||
                                                  window.matchMedia('(display-mode: fullscreen)').matches ||
                                                  window.matchMedia('(display-mode: minimal-ui)').matches));

        // ── 清理数据（所有页面）──────────────────────────
        var clearBtn = document.getElementById('clearDataBtn');
        if (clearBtn) {
            clearBtn.style.display = 'inline-flex';
            clearBtn.addEventListener('click', function() {
                if (window.CX.clearData) { window.CX.clearData(); }
                else { defaultPromptClearData(); }
            });
        }

        // ── 检查更新（Capacitor APK / PWA standalone，服务器可达时显示）─────
        var updateBtn = document.getElementById('checkUpdateBtn');
        var updateBtnEnvMatch = false;
        if (isCapacitor) {
            updateBtnEnvMatch = true;
            if (updateBtn) {
                updateBtn.addEventListener('click', function() {
                    if (window.AppUpdate && window.AppUpdate.showCloudflareUpdateDialog) {
                        window.AppUpdate.showCloudflareUpdateDialog();
                    }
                });
            }
        } else if (isStandalone && ('caches' in window)) {
            updateBtnEnvMatch = true;
            if (updateBtn) {
                updateBtn.addEventListener('click', function() {
                    var root = window.CX_ROOT || './';
                    if (window.AppUpdate && window.AppUpdate.showPwaUpdateDialog) {
                        window.AppUpdate.showPwaUpdateDialog({ root: root, statusEl: statusEl });
                    }
                });
            }
        }
        // 默认隐藏（HTML 模板已设 display:none），仅确认服务器可达且环境匹配时才显示
        // 可达性检查是异步的，检查完成后由 updateServerDependentButtons 恢复显示
        // CX_SERVERS_REACHABLE 为 null 时表示未探测（关闭自动更新），按可达显示
        if (updateBtn) {
            updateBtn.style.display = (updateBtnEnvMatch && window.CX_SERVERS_REACHABLE !== false) ? 'inline-flex' : 'none';
        }

        // ── 自动检查更新偏好设置（Capacitor APK / PWA standalone，服务器可达时显示）──
        var autoCheckEnvMatch = isCapacitor || (isStandalone && ('caches' in window));
        if (autoCheckEnvMatch) {
            var autoCheckSection = document.getElementById('autoCheckSection');
            var autoCheckToggle  = document.getElementById('autoCheckUpdateToggle');
            if (autoCheckSection) autoCheckSection.style.display = (window.CX_SERVERS_REACHABLE !== false) ? '' : 'none';
            if (autoCheckToggle) {
                try { autoCheckToggle.checked = localStorage.getItem('cx_auto_check_update') === '1'; } catch(e) {}
                autoCheckToggle.addEventListener('change', function() {
                    try {
                        if (this.checked) {
                            localStorage.setItem('cx_auto_check_update', '1');
                        } else {
                            localStorage.removeItem('cx_auto_check_update');
                        }
                    } catch(e) {}
                });
            }
        }

        // ── 触发服务器可达性检查，完成后更新按钮可见性 ──────────────────
        // 关闭自动更新时跳过启动时的网络探测，用户手动操作时仍可触发
        checkServerReachability({ skipIfAutoCheckOff: true }).then(function(reachable) {
            updateServerDependentButtons(reachable);
        });

        // ── 赞助按钮：按累计前台使用时长显示 ──────────────────────────────
        // 显示条件：sponsorEnabled 开启，且累计前台活跃时长 ≥ sponsorShowMinutes 分钟。
        // 活跃时长按「页面可见才计时」累计（切后台/锁屏暂停），非墙钟时间。
        window.CX = window.CX || {};

        // 全局活跃时长跟踪器（只初始化一次，供每次打开设置面板复用）
        if (!window.CX.activeTimeTracker) {
            window.CX.activeTimeTracker = (function() {
                var KEY = 'cx_active_ms';
                var start = null; // 当前前台会话的起始时间戳（内存），null 表示处于后台

                function loadTotal() {
                    try { return parseInt(localStorage.getItem(KEY) || '0', 10) || 0; }
                    catch(e) { return 0; }
                }
                function saveTotal(ms) {
                    try { localStorage.setItem(KEY, String(ms)); } catch(e) {}
                }
                function onVisible() {
                    if (start === null) start = Date.now();
                }
                function onHidden() {
                    if (start === null) return;
                    var added = Date.now() - start;
                    start = null;
                    saveTotal(loadTotal() + added);
                }

                // 累计前台时长（含当前仍在进行的会话）
                function getActiveMs() {
                    var total = loadTotal();
                    if (start !== null) total += (Date.now() - start);
                    return total;
                }

                // 初始化：若当前可见则开始计时
                if (document.visibilityState !== 'hidden') onVisible();
                document.addEventListener('visibilitychange', function() {
                    if (document.hidden) onHidden();
                    else onVisible();
                });
                // 切后台/卸载兜底保存
                window.addEventListener('pagehide', onHidden);
                window.addEventListener('beforeunload', onHidden);

                return { getActiveMs: getActiveMs, onVisible: onVisible, onHidden: onHidden };
            })();
        }

        (function() {
            // 统一评估入口（幂等）：动态获取当前 DOM 按钮，防止重复 init 后旧按钮 detached。
            // 触发点：初始化 / 切回前台 / 打开设置面板（toggleThemePanel 内调用）。
            window.CX.evaluateSponsor = function() {
                var btn = document.getElementById('sponsorBtn');
                if (!btn) return;
                // 读取配置（remote-config.js 注入），缺省默认 5 分钟
                var cfg = window.CX_SERVERS || {};
                if (cfg.sponsorEnabled === false) return;   // 配置关闭则永不显示
                if (btn.dataset.probed) return;
                var showMinutes = (typeof cfg.sponsorShowMinutes === 'number' && cfg.sponsorShowMinutes > 0)
                    ? cfg.sponsorShowMinutes : 5;
                var thresholdMs = showMinutes * 60 * 1000;
                if (window.CX.activeTimeTracker && window.CX.activeTimeTracker.getActiveMs() >= thresholdMs) {
                    btn.dataset.probed = '1';
                    btn.style.display = 'inline-flex';
                    btn.addEventListener('click', showSponsorDialog);
                }
            };

            // 立即评估一次
            window.CX.evaluateSponsor();

            // 切回前台时再评估（全局去重：SPA 多次 init 只注册一个监听）
            if (!window.CX._sponsorVisBound) {
                window.CX._sponsorVisBound = true;
                document.addEventListener('visibilitychange', function() {
                    if (!document.hidden) window.CX.evaluateSponsor();
                });
            }
        })();



        // ── 安卓离线 APK（Android 浏览器，非 Capacitor，所有页面可用）──
        var apkBtn = document.getElementById('androidApkBtn');
        if (isAndroid && !isCapacitor) {
            if (apkBtn) {
                apkBtn.style.display = 'inline-flex';
                apkBtn.addEventListener('click', function() {
                    if (window.CX.downloadApk) { window.CX.downloadApk(); return; }
                    if (statusEl) { statusEl.textContent = '正在获取最新版本...'; statusEl.className = 'cache-status'; }
                    // 复用全局版本缓存，避免重复请求 version.json
                    (window.CX.getVersionInfo ? window.CX.getVersionInfo() : fetch((window.CX_ROOT || './') + 'version.json?t=' + Date.now(), { cache: 'no-cache' }).then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }))
                        .then(function(v) {
                            if (!v) throw new Error('无版本信息');
                            var f = v.apk_file || ('TeHui-v' + (v.apk_version || v.version) + '.apk');
                            var sz = v.apk_size ? ' (' + (v.apk_size / 1024 / 1024).toFixed(1) + ' MB)' : '';
                            if (statusEl) { statusEl.textContent = '正在下载 v' + (v.apk_version || v.version) + sz + '...'; statusEl.className = 'cache-status success'; }
                            var root = window.CX_ROOT || './';
                            window.open(root + f, '_blank');
                        })
                        .catch(function(e) {
                            if (statusEl) { statusEl.textContent = '获取失败: ' + e.message; statusEl.className = 'cache-status error'; }
                        });
                });
            }
        }

        // ── 安装到桌面（PWA / iOS）────────────────────────
        var installBtn = document.getElementById('installBtn');
        if (installBtn) {
            if (isIOS && !isStandalone) {
                // iOS：直接显示，点击给出操作指引
                installBtn.style.display = 'inline-flex';
                installBtn.addEventListener('click', function() {
                    if (window.CX.installIOS) { window.CX.installIOS(); return; }
                    if (statusEl) {
                        statusEl.innerHTML = '请点击浏览器底部 <strong>分享按钮 ↑</strong>，然后选择 <strong>"添加到主屏幕"</strong>';
                        statusEl.className = 'cache-status';
                    }
                });
            } else {
                // Chrome/Edge：等 beforeinstallprompt 后显示
                window.addEventListener('beforeinstallprompt', function(e) {
                    e.preventDefault();
                    window._pwaInstallPrompt = e;
                    installBtn.style.display = 'inline-flex';
                });
                installBtn.addEventListener('click', function() {
                    if (window.CX.installPWA) { window.CX.installPWA(); return; }
                    var p = window._pwaInstallPrompt;
                    if (!p) return;
                    window._pwaInstallPrompt = null;
                    p.prompt();
                    p.userChoice.then(function() { installBtn.style.display = 'none'; });
                });
            }
        }

    }

    // 清除数据对话框（所有页面共用）
    // onConfirm(selected) selected = 'regular' | 'notes'
    function showClearDialog(onConfirm) {
        var selected = 'regular';
        var dlg = window.CX.openDialog({
            id: 'cxClearDialogMask',
            html: [
                '<div class="cx-dialog">',
                '  <div class="cx-dialog-title">清除数据</div>',
                '  <div class="cx-dialog-desc">选择要清除的内容</div>',
                '  <div class="cx-dialog-opts">',
                '    <div class="cx-dialog-opt selected" data-val="regular">',
                '      <div class="cx-dialog-opt-icon">🧾</div>',
                '      <div class="cx-dialog-opt-body">',
                '        <div class="cx-dialog-opt-title">常规数据</div>',
                '        <div class="cx-dialog-opt-sub">离线缓存、阅读进度、字体语速设置<br>保留划线笔记</div>',
                '      </div>',
                '    </div>',
                '    <div class="cx-dialog-opt" data-val="notes">',
                '      <div class="cx-dialog-opt-icon">📝</div>',
                '      <div class="cx-dialog-opt-body">',
                '        <div class="cx-dialog-opt-title">划线笔记</div>',
                '        <div class="cx-dialog-opt-sub">仅清除所有划线和高亮<br>保留其他设置</div>',
                '      </div>',
                '    </div>',
                '  </div>',
                '  <div class="cx-dialog-actions">',
                '    <button class="cx-dialog-cancel" data-action="cancel">取消</button>',
                '    <button class="cx-dialog-confirm" data-action="confirm">确定清除</button>',
                '  </div>',
                '</div>'
            ].join('')
        });
        if (!dlg) return;

        // 用事件委托代替多个 getElementById，避免时序问题
        dlg.mask.addEventListener('click', function(e) {
            var t = e.target;
            // 选项卡片点击
            var opt = t.closest ? t.closest('.cx-dialog-opt') : null;
            if (opt && opt.getAttribute('data-val')) {
                selected = opt.getAttribute('data-val');
                var opts = dlg.mask.querySelectorAll('.cx-dialog-opt');
                for (var i = 0; i < opts.length; i++) { opts[i].classList.remove('selected'); }
                opt.classList.add('selected');
                return;
            }
            // 取消按钮（t === mask 由 openDialog 统一处理）
            if (t.getAttribute('data-action') === 'cancel') {
                dlg.close();
                return;
            }
            // 确定清除按钮
            if (t.getAttribute('data-action') === 'confirm') {
                dlg.close();
                var statusEl = document.getElementById('actionStatus');
                if (statusEl) { statusEl.textContent = '🧹 正在清理中，请稍候...'; statusEl.className = 'cache-status'; }
                if (onConfirm) { onConfirm(selected); return; }
                // 内置实现（非主页）
                if (selected === 'notes') {
                    var doReload = function() {
                        try { localStorage.removeItem('cx_highlights'); } catch(e) {}
                        try { localStorage.removeItem('cx_highlights_bak'); } catch(e) {}
                        try { localStorage.removeItem('cx_highlights_bak_ts'); } catch(e) {}
                        try { localStorage.removeItem('cx_hl_migrated'); } catch(e) {}
                        if (statusEl) { statusEl.textContent = '✓ 划线笔记已清除，即将刷新...'; statusEl.className = 'cache-status success'; }
                        window.location.reload(true);
                    };
                    var clearP = (window.CXHighlight && window.CXHighlight.clearAllHighlightsForce)
                        ? window.CXHighlight.clearAllHighlightsForce()
                        : Promise.resolve();
                    clearP.then(doReload).catch(doReload);
                    return;
                }
                var steps = [];
                if ('serviceWorker' in navigator) {
                    steps.push(navigator.serviceWorker.getRegistrations().then(function(regs) {
                        return Promise.all(regs.map(function(r) { return r.unregister(); }));
                    }).catch(function() {}));
                }
                if ('caches' in window) {
                    steps.push(caches.keys().then(function(keys) {
                        return Promise.all(keys.map(function(k) { return caches.delete(k); }));
                    }).catch(function() {}));
                }
                if (window.localforage) {
                    steps.push(window.localforage.keys().then(function(keys) {
                        return Promise.all(keys.filter(function(k) { return k && k.indexOf('cx_search') === 0; }).map(function(k) { return window.localforage.removeItem(k); }));
                    }).catch(function() {}));
                }
                try {
                    var theme = localStorage.getItem('readingTheme');
                    var fontSize = localStorage.getItem('globalFontSize');
                    var fontFamily = localStorage.getItem('globalFontFamily');  // 保留正文字体设置
                    var highlights = localStorage.getItem('cx_highlights');
                    var activeMs = localStorage.getItem('cx_active_ms');  // 保留累计使用时长（顾念微工显示进度）
                    for (var i = localStorage.length - 1; i >= 0; i--) {
                        var k = localStorage.key(i); if (k) localStorage.removeItem(k);
                    }
                    if (theme)      localStorage.setItem('readingTheme', theme);
                    if (fontSize)   localStorage.setItem('globalFontSize', fontSize);
                    if (fontFamily) localStorage.setItem('globalFontFamily', fontFamily);
                    if (highlights) localStorage.setItem('cx_highlights', highlights);
                    if (activeMs)   localStorage.setItem('cx_active_ms', activeMs);
                } catch(ex) {}
                Promise.all(steps).then(function() {
                    // 完整页面重载而非 hash 切换，确保 SW 真正注销
                    try{window.history.replaceState(null,'',window.location.pathname);}catch(e){}
                    window.location.reload();
                });
            }
        });
    }
    window.CX = window.CX || {};
    window.CX.showClearDialog = showClearDialog;

    function defaultPromptClearData() { showClearDialog(); }

    // 使用说明对话框
    function showGuideDialog() {
        var _guideSec = function(title, items) {
            var rows = items.map(function(it) {
                return '<div style="display:flex;gap:8px;padding:5px 0;align-items:flex-start">' +
                    '<span style="flex-shrink:0;width:20px;text-align:center">' + it[0] + '</span>' +
                    '<div style="flex:1;min-width:0"><span style="font-weight:500;color:var(--heading)">' + it[1] + '</span>' +
                    (it[2] ? '<div style="font-size:12px;color:var(--text-secondary);margin-top:2px;line-height:1.5">' + it[2] + '</div>' : '') +
                    '</div></div>';
            }).join('');
            return '<div style="margin-bottom:14px">' +
                '<div style="font-size:14px;font-weight:600;color:var(--brand);margin-bottom:8px;padding-bottom:5px;border-bottom:1px solid var(--border)">' + title + '</div>' +
                rows + '</div>';
        };

        var html = '<div class="cx-dialog" style="max-width:420px;padding:0;position:relative;max-height:80vh;display:flex;flex-direction:column">' +
            '<div style="padding:14px 16px 10px;font-size:16px;font-weight:600;color:var(--heading);flex-shrink:0;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center">' +
                '<span>📖 使用说明</span>' +
                '<button id="cxGuideClose" style="width:28px;height:28px;border-radius:50%;border:none;background:transparent;color:var(--text-secondary);cursor:pointer;font-size:18px;display:flex;align-items:center;justify-content:center" title="关闭">×</button>' +
            '</div>' +
            '<div style="flex:1;overflow-y:auto;padding:12px 16px 16px;line-height:1.6;font-size:13px;color:var(--text)">' +
                _guideSec('🎨 阅读设置', [
                    ['🌓', '主题切换', '暖色 / 冷色 / 夜间三种模式，未手动选择时跟随手机深浅色自动切换'],
                    ['🔤', '字体大小', '拖动滑块调节字号，设置自动保存，所有页面生效']
                ]) +
                _guideSec('📚 内容浏览', [
                    ['📋', '纲目', '大纲结构视图，顶部有「大纲 / 大中纲 / 全部」按钮控制展开层级，点击每级前的符号可单独展开或收起'],
                    ['📖', '听抄', '信息全文，多层级结构（大点、中点、小点等），适合深度阅读'],
                    ['🌅', '晨读翻页', '顶部星期标签可快速跳转，左右滑动或点箭头按钮切换，打开时自动定位到当天'],
                    ['🌄', '晨读内容', '每天含纲目、晨兴喂养、信息选读、参读等板块'],
                    ['🎵', '诗歌', '诗歌图片浏览，点击图片可放大查看'],
                    ['📝', '职事摘录', '职事信息摘录，按段落分段展示'],
                    ['📜', '标语', '训练标语浏览，从目录页顶部导航进入'],
                    ['🖼️', '标语诗歌', '标语诗歌图片浏览，从目录页或标语页进入'],
                    ['📑', '视图记忆', '每篇自动记住上次的视图（纲目 / 听抄 / 晨读等），下次打开直接进入']
                ]) +
                _guideSec('🔊 朗读功能', [
                    ['▶️', '播放控制', '底部控制栏：播放 / 暂停、进度条拖动、时间显示'],
                    ['⏩', '变速朗读', '支持 0.5x ~ 2x 六档语速，朗读中也可随时切换'],
                    ['🔄', '循环播放', '点击循环按钮，反复朗读当前页面'],
                    ['💡', '朗读高亮', '朗读时自动高亮当前句子，跟随进度移动，方便跟读'],
                    ['📖', '经文朗读', '朗读时经文缩写自动读为完整书名（如「太五3」读作「马太福音五章三节」）'],
                    ['📱', '后台朗读', '支持锁屏和后台朗读，通知栏显示标题和控制按钮'],
                    ['🎧', '锁屏控制', '锁屏界面显示篇章标题，可直接控制播放 / 暂停 / 停止']
                ]) +
                _guideSec('📜 经文系统', [
                    ['✝️', '经文弹框', '点击经文引用（如「太五3」），弹出窗口显示完整经文'],
                    ['🔗', '串珠经文', '弹框内点击串珠编号，展开相关经文，可继续点击查看'],
                    ['📌', '注脚查看', '弹框内点击注脚编号，展开对应注解内容'],
                    ['🔍', '自动识别', '正文中的中文经文引用（如「罗马书五章十七节」）自动识别为可点击链接'],
                    ['📖', '读经横幅', '每篇顶部「读经」栏可点击，查看所有引用经文']
                ]) +
                _guideSec('🔍 全文搜索', [
                    ['🔎', '搜索入口', '主页和各页面顶部的 🔍 按钮均可打开搜索'],
                    ['📝', '多词搜索', '输入多个词（空格分隔），匹配任意一个即显示'],
                    ['📂', '分组展示', '结果按训练分组，显示篇号、类型和预览'],
                    ['📍', '精准跳转', '点击结果直接跳转到对应段落，关键词高亮显示']
                ]) +
                _guideSec('✏️ 划线笔记', [
                    ['🖍️', '添加划线', '长按选择文字即可添加高亮、颜色标记或下划线'],
                    ['🗑️', '删除标记', '点击已有划线，在弹出菜单中点击「删除」移除'],
                    ['🎨', '修改标记', '点击已有划线，选择「修改 ▾」更改颜色或样式'],
                    ['📓', '添加笔记', '点击划线旁的 📝 图标，或选择「笔记」按钮输入内容'],
                    ['📝', '编辑笔记', '选择「修改笔记」编辑内容，或点击「删除」移除笔记'],
                    ['👁️', '查看笔记', '有笔记的划线旁显示 📝 图标，点击可预览全文'],
                    ['💾', '自动保存', '划线和笔记保存在本机，卸载应用前不会丢失']
                ]) +
                _guideSec('📦 内容与数据', [
                    ['📦', '资源管理', '设置「内容与数据」中的「资源管理」可管理训练包，包含三个标签页'],
                    ['📋', '默认标签', '当前内置的训练，可删除或重新安装'],
                    ['📚', '历史标签', '可下载的历史合辑训练包，支持单个或全部下载'],
                    ['📥', '导入标签', '导入本地 TXT 文件（使用电脑版 iSilo 将 PDB 转换成 TXT）'],
                    ['📴', '离线使用', '安装到桌面后可完全离线阅读，无需网络'],
                    ['📑', '我的书签', '设置「内容与数据」中的「我的书签」可查看和管理所有书签'],
                    ['🧹', '清理数据', '设置「内容与数据」中的「清理数据」可选清除缓存和设置，或仅清除划线笔记']
                ]) +
                _guideSec('⚙️ 应用', [
                    ['🧭', '浮动导航栏', '向下滚动后点击空白敌方顶部出现快捷导航，含视图切换和设置按钮，5 秒无操作自动收起'],
                    ['↩️', '返回导航', '按返回键逐层回退：内容→目录→主页→退出；弹框打开时返回键关闭弹框'],
                    ['📍', '位置记忆', '自动记住每个页面（含晨读每天）的阅读位置，下次打开自动恢复'],
                    ['🖼️', '图片查看器', '单图：双指缩放、双击放大 / 还原、拖动平移；多图：上下滑动浏览'],
                    ['🔄', '检查更新', '设置「应用」中的「检查更新」可查看是否有新版本'],
                    ['📲', '安装桌面', '添加到手机桌面后像原生应用一样使用，支持离线打开']
                ]) +
            '</div>' +
            '</div>';

        var dlg = window.CX.openDialog({
            id: 'cxGuideDialogMask',
            html: html
        });
        if (!dlg) return;

        var closeBtn = document.getElementById('cxGuideClose');
        if (closeBtn) closeBtn.addEventListener('click', dlg.close);
    }

    // 讯飞语记官方下载页（引擎引导跳转目标；不代发 APK，避免重新分发授权问题）
    var IFLYTEK_URL = 'https://www.iflyrec.com/html/yujifluency.html';

    // 朗读诊断对话框（仅 Capacitor APK 显示，位于「应用」区）
    // 用途：排查荣耀/华为等设备「朗读完全没声音」问题。
    // 数据来源：speech.js 的 CXSpeech.getDiagnostics()（环境/运行时/引擎/中文语音包）。
    function showTtsDiagnosticsDialog() {
        var dlg = window.CX.openDialog({
            id: 'cxTtsDiagMask',
            html: [
                '<div class="cx-dialog" style="max-width:420px;padding:0;position:relative;max-height:80vh;display:flex;flex-direction:column">',
                '  <div style="padding:14px 16px 10px;font-size:16px;font-weight:600;color:var(--heading);flex-shrink:0;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center">',
                '    <span>🔍 朗读诊断</span>',
                '    <button id="cxTtsDiagClose" style="width:28px;height:28px;border-radius:50%;border:none;background:transparent;color:var(--text-secondary);cursor:pointer;font-size:18px;display:flex;align-items:center;justify-content:center" title="关闭">×</button>',
                '  </div>',
                '  <div style="flex:1;overflow-y:auto;padding:12px 16px 16px;line-height:1.6;font-size:13px;color:var(--text)" id="cxTtsDiagBody">',
                '    <div style="text-align:center;color:var(--text-muted);padding:18px 0">正在检测朗读环境…</div>',
                '  </div>',
                '  <div style="flex-shrink:0;display:flex;border-top:1px solid var(--border)">',
                '    <button id="cxTtsDiagCopy" style="flex:1;padding:13px;background:none;border:none;font-size:14px;color:var(--text-secondary);cursor:pointer;border-right:1px solid var(--border);-webkit-tap-highlight-color:transparent">复制诊断信息</button>',
                '    <button id="cxTtsDiagSettings" style="flex:1;padding:13px;background:none;border:none;font-size:14px;font-weight:600;color:var(--brand);cursor:pointer;-webkit-tap-highlight-color:transparent">打开系统TTS设置</button>',
                '  </div>',
                '</div>'
            ].join('')
        });
        if (!dlg) return;

        var closeBtn = document.getElementById('cxTtsDiagClose');
        if (closeBtn) closeBtn.addEventListener('click', dlg.close);

        var bodyEl = document.getElementById('cxTtsDiagBody');
        if (!bodyEl) return;

        // ── 文案工具 ────────────────────────────────────────────────
        function esc(s) {
            return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        }
        function row(label, val) {
            return '<div style="display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px dashed var(--border)">' +
                '<span style="color:var(--text-secondary);flex-shrink:0">' + label + '</span>' +
                '<span style="text-align:right;word-break:break-all">' + val + '</span></div>';
        }
        function sec(title) {
            return '<div style="font-size:14px;font-weight:600;color:var(--brand);margin:12px 0 6px;padding-bottom:4px;border-bottom:1px solid var(--border)">' + title + '</div>';
        }
        function badge(ok, t) {
            return ok ? '<span style="color:var(--success-text)">✓ ' + t + '</span>' : '<span style="color:var(--danger-text)">✗ ' + t + '</span>';
        }

        // 收集诊断数据（Promise，最多等 4s）
        var collected = { copyText: '', ts: 0 };
        function doRender(d) {
            if (!bodyEl) return;
            var h = [];
            var n = d.native || {};
            var env = d.env || {};
            var rt  = d.runtime || {};

            h.push(sec('📱 设备'));
            h.push(row('厂商', esc(n.manufacturer || '') + ' ' + esc(n.brand || '')));
            h.push(row('型号', esc(n.model || '')));
            h.push(row('系统', n.isHarmony ? '鸿蒙 (HarmonyOS)' : 'Android API ' + esc(n.sdkVersion)));

            h.push(sec('🗣️ 引擎状态'));
            h.push(row('引擎', n.engineName ? esc(n.engineName) : '<span style="color:var(--danger-text)">未初始化</span>'));
            h.push(row('引擎标签', esc(n.engineInfo || '')));
            // 已装引擎数（Java 侧 getEngines 枚举；旧 APK 无此字段时显示 — 不误报）
            var engines = (n.engines && n.engines.length != null) ? n.engines : null;
            var engineCount = engines ? engines.length : null;
            h.push(row('已装 TTS 引擎', engineCount != null
                ? (engineCount > 0
                    ? '<span style="color:var(--success-text)">' + engineCount + ' 个</span>'
                    : '<span style="color:var(--danger-text)">0 个（无可用引擎）</span>')
                : '—（需升级 APK）'));
            h.push(row('TTS 就绪', n.ttsReady === true ? badge(true, '是') : badge(false, '否')));
            h.push(row('中文语音包', n.zhAvailable === true ? badge(true, '可用') : badge(false, '缺失/不可用')));
            h.push(row('鸿蒙快速降级', n.isHarmony ? (esc(n.harmonyInfo || '') + '（失败1次即降级）') : '非鸿蒙设备'));
            h.push(row('媒体音量', n.mediaVolume ? esc(n.mediaVolume) : '—（需升级 APK）'));

            h.push(sec('🛠️ 运行时'));
            h.push(row('当前引擎', esc(rt.engine === 'native' ? '原生 TTS' : (rt.engine === 'web' ? '浏览器朗读' : '未启动'))));
            h.push(row('是否降级', rt.degraded ? badge(false, '已切换到浏览器朗读') : badge(true, '未降级')));
            h.push(row('原生失败次数', esc(rt.nativeFailCount) + ' / ' + esc(rt.nativeFailTotal)));
            h.push(row('最近错误', rt.lastError ? esc(rt.lastError) : '—'));
            h.push(row('首音延迟', rt.lastSpeakMs ? rt.lastSpeakMs + ' ms' : '—'));
            h.push(row('朗读请求', rt.nativeSpeakCalls != null ? esc(rt.nativeSpeakCalls) + ' 次（本次会话）' : '—'));
            // 鸿蒙 speakDirect「假成功」关键线索：直读模式 + 位置停滞
            h.push(row('直读模式', n.isSpeakDirect === true ? badge(false, 'speakDirect（降级直读）') : (n.isSpeakDirect === false ? '否（文件播放）' : '—')));
            h.push(row('位置推进', rt.posStalled === true
                ? '<span style="color:var(--danger-text)">停滞（疑似假出声）</span>'
                : (rt.posStalled === false ? '正常' : '—')));
            if (rt.lastDegradeReason) {
                var reasonMap = { stall: '位置停滞', timeout: '播放超时', 'native-fail': '原生连续失败', 'no-plugin': '插件缺失' };
                h.push(row('降级原因', esc(reasonMap[rt.lastDegradeReason] || rt.lastDegradeReason)));
            }

            // ── Web Speech API 详情（独立分区）──────────────────────────
            var ws = d.webSpeech || {};
            h.push(sec('🌐 Web 语音 (浏览器朗读)'));
            // 三态：已测可用 / 已测不可用 / 未测
            var wsBadge;
            if (rt.webSpeechUsable === true) {
                wsBadge = badge(true, '可用（已测）');
            } else if (rt.webSpeechUsable === false) {
                wsBadge = badge(false, '不可用（已测）');
            } else {
                wsBadge = '<span style="color:var(--text-muted)">— 未测（需实际朗读触发）</span>';
            }
            h.push(row('可用性', wsBadge));
            h.push(row('API 支持', env.hasWebSpeech ? badge(true, 'speechSynthesis') : badge(false, '不支持')));
            if (ws.error) {
                h.push(row('状态', '<span style="color:var(--danger-text)">' + esc(ws.error) + '</span>'));
            } else {
                h.push(row('语音总数', esc(ws.voiceCount)));
                h.push(row('中文语音', ws.zhVoices && ws.zhVoices.length
                    ? '<span style="color:var(--success-text)">' + ws.zhVoices.length + ' 个</span><br><span style="font-size:11px;color:var(--text-muted)">' + esc(ws.zhVoices.join('；')) + '</span>'
                    : '<span style="color:var(--danger-text)">0 个（系统缺中文语音包）</span>'));
                h.push(row('合成状态', ws.speaking ? '朗读中' : (ws.paused ? '已暂停' : '空闲')));
            }

            // 结论/建议（区分四种场景：无引擎 / 有引擎但未就绪 / 有引擎缺语音包 / 其他）
            // 无引擎判定：engines 字段存在且为空（旧 APK 无该字段时退回原逻辑）
            var noEngine = (n.engines && n.engines.length === 0);
            // 有引擎但 TTS 从未就绪：引擎是空壳/绑定初始化失败（鸿蒙安卓容器常见，如 engines=1 但 ttsReady=false）
            var engineBroken = !!(n.engines && n.engines.length > 0 && n.ttsReady === false);
            var tips = [];
            if (noEngine) {
                tips.push('未检测到任何 TTS 语音引擎（纯血鸿蒙安卓容器常见）。请点下方「获取讯飞语记」安装引擎，安装后回到本页点「打开系统TTS设置」将首选引擎切换为讯飞语记并下载中文语音包，再重试朗读。若安装后仍无声，请复制诊断信息反馈给我们。');
            } else if (engineBroken) {
                tips.push('检测到 TTS 引擎但引擎始终未就绪（安卓容器的空壳引擎常见）。请先完全退出应用后重新打开，排除初始化竞态；若仍无声，点下方「获取讯飞语记」安装引擎，安装后点「打开系统TTS设置」将首选引擎切换为讯飞语记并下载中文语音包，再重试朗读。若仍无效，请复制诊断信息反馈给我们。');
            } else if (!n.ttsReady || n.zhAvailable === false) {
                tips.push('TTS 引擎未就绪或缺少中文语音包。请点下方「打开系统TTS设置」，确认已下载中文语音包后重试朗读。');
            } else if (rt.degraded) {
                tips.push('当前已切换为浏览器朗读。若仍无声，请确认系统已下载中文语音包并允许本应用在后台运行。');
            } else if (env.useNativeTTS && !rt.nativeSpeakCalls && rt.lastSpeakMs == null) {
                tips.push('尚未进行朗读。请先点击正文中的播放按钮朗读一次，再打开本诊断查看首音延迟。');
            } else if (env.useNativeTTS && rt.nativeSpeakCalls > 0 && !rt.lastSpeakAt && !rt.degraded && !rt.nativeFailTotal) {
                tips.push('本次会话已发起 ' + rt.nativeSpeakCalls + ' 次朗读请求，但引擎始终未出声。请先调高媒体音量（边播放边按音量上键），再打开系统「文字转语音」设置试听引擎；若试听有声而本应用无声，请复制诊断信息反馈给我们。');
            } else {
                tips.push('当前未发现明显异常。若仍无声，请复制诊断信息，重新打开「问题反馈」粘贴发送给我们。');
            }
            h.push(sec('💡 建议'));
            tips.forEach(function(t) {
                h.push('<div style="padding:6px 8px;background:var(--bg-secondary,rgba(0,0,0,.04));border-radius:6px;margin-top:6px;font-size:12px;color:var(--text-secondary);line-height:1.5">' + esc(t) + '</div>');
            });

            // 无引擎或引擎空壳时：引擎下载引导按钮（跳官方下载页，不代发 APK）
            if (noEngine || engineBroken) {
                h.push('<button id="cxTtsDiagGetEngine" style="display:block;width:100%;margin-top:8px;padding:10px;background:var(--brand);color:#fff;border:none;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;-webkit-tap-highlight-color:transparent">获取讯飞语记（TTS 引擎）</button>');
            }

            bodyEl.innerHTML = h.join('');

            // 引擎下载引导：打开讯飞语记官方页面
            var getEngineBtn = document.getElementById('cxTtsDiagGetEngine');
            if (getEngineBtn) {
                getEngineBtn.addEventListener('click', function() {
                    var nativeTTS = null;
                    try {
                        if (window.Capacitor && window.Capacitor.Plugins) {
                            nativeTTS = window.Capacitor.Plugins.NativeTTS || window.Capacitor.Plugins.TTSPlugin || null;
                        }
                    } catch(e) {}
                    if (nativeTTS && typeof nativeTTS.openEngineDownload === 'function') {
                        // Java 侧打开（可选实现，兼容旧 APK 走浏览器分支）
                        nativeTTS.openEngineDownload().catch(function() {
                            window.open(IFLYTEK_URL, '_blank');
                        });
                    } else {
                        window.open(IFLYTEK_URL, '_blank');
                    }
                });
            }

            // 复制用纯文本
            var lines = [];
            function L(k, v) { lines.push(k + ': ' + v); }
            L('诊断时间', new Date().toLocaleString('zh-CN'));
            L('厂商', (n.manufacturer || '') + ' ' + (n.brand || ''));
            L('型号', n.model || '');
            L('系统', (n.isHarmony ? '鸿蒙' : 'Android API') + (n.sdkVersion ? ' ' + n.sdkVersion : ''));
            L('TTS引擎', n.engineName || '');
            L('引擎标签', n.engineInfo || '');
            L('已装TTS引擎', n.engines ? n.engines.length + '个' : '');
            L('TTS就绪', n.ttsReady);
            L('中文语音包', n.zhAvailable);
            L('鸿蒙快速降级', n.isHarmony);
            L('当前引擎', rt.engine || '');
            L('是否降级', rt.degraded);
            L('失败次数', rt.nativeFailCount + '/' + rt.nativeFailTotal);
            L('最近错误', rt.lastError || '');
            L('首音延迟', rt.lastSpeakMs ? rt.lastSpeakMs + 'ms' : '');
            L('朗读请求', rt.nativeSpeakCalls != null ? rt.nativeSpeakCalls + '次' : '');
            L('直读模式', n.isSpeakDirect === true ? 'speakDirect' : (n.isSpeakDirect === false ? '否' : ''));
            L('位置推进', rt.posStalled === true ? '停滞（疑似假出声）' : (rt.posStalled === false ? '正常' : ''));
            L('降级原因', rt.lastDegradeReason || '');
            L('媒体音量', n.mediaVolume || '');
            var ws = d.webSpeech || {};
            L('Web语音可用性', rt.webSpeechUsable === true ? '可用' : (rt.webSpeechUsable === false ? '不可用' : '未测'));
            L('Web语音API', env.hasWebSpeech ? '支持' : '不支持');
            L('Web语音总数', ws.voiceCount != null ? ws.voiceCount : '');
            L('Web中文语音', ws.zhVoices ? ws.zhVoices.length + '个' : '');
            L('Web语音详情', ws.zhVoices ? ws.zhVoices.join(';') : '');
            L('Web合成状态', ws.speaking ? '朗读中' : (ws.paused ? '已暂停' : '空闲'));
            L('运行环境', env.isNative ? 'APK' : '浏览器');
            collected.copyText = lines.join('\n');
            collected.ts = new Date().toISOString();
        }

        if (window.CXSpeech && window.CXSpeech.getDiagnostics) {
            window.CXSpeech.getDiagnostics().then(doRender).catch(function(e) {
                if (bodyEl) bodyEl.innerHTML = '<div style="text-align:center;color:var(--danger-text);padding:18px 0">诊断失败：' + esc(String((e && e.message) || e)) + '</div>';
            });
        } else {
            bodyEl.innerHTML = '<div style="text-align:center;color:var(--danger-text);padding:18px 0">诊断接口未就绪，请确认已加载最新版本</div>';
        }

        // ── 复制诊断信息 ─────────────────────────────────────────────
        var copyBtn = document.getElementById('cxTtsDiagCopy');
        if (copyBtn) {
            copyBtn.addEventListener('click', function() {
                var text = collected.copyText || '';
                if (!text) { copyBtn.textContent = '检测中…'; return; }
                var done = function() {
                    copyBtn.textContent = '✓ 已复制';
                    setTimeout(function() { copyBtn.textContent = '复制诊断信息'; }, 2000);
                };
                function fallbackCopy(t) {
                    var ta = document.createElement('textarea');
                    ta.value = t;
                    ta.style.position = 'fixed';
                    ta.style.opacity = '0';
                    document.body.appendChild(ta);
                    ta.select();
                    try { document.execCommand('copy'); } catch(e) {}
                    document.body.removeChild(ta);
                }
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(text).then(done).catch(function() { fallbackCopy(text); done(); });
                } else { fallbackCopy(text); done(); }
            });
        }

        // ── 打开系统 TTS 设置 ────────────────────────────────────────
        var settingsBtn = document.getElementById('cxTtsDiagSettings');
        if (settingsBtn) {
            settingsBtn.addEventListener('click', function() {
                var nativeTTS = null;
                try {
                    if (window.Capacitor && window.Capacitor.Plugins) {
                        nativeTTS = window.Capacitor.Plugins.NativeTTS || window.Capacitor.Plugins.TTSPlugin || null;
                    }
                } catch(e) {}
                if (nativeTTS && typeof nativeTTS.openTtsSettings === 'function') {
                    nativeTTS.openTtsSettings();
                }
            });
        }
    }

    // 赞助对话框
    function showSponsorDialog() {
        var SPONSOR_SERVERS = (window.CX_SERVERS && window.CX_SERVERS.cloudflare) || [];
        var SPONSOR_LINKS = (window.CX_SERVERS && window.CX_SERVERS.sponsorLinks) || [];
        var SPONSOR_IMAGES = (window.CX_SERVERS && window.CX_SERVERS.sponsorImages) || {};
        // 兜底：remote-config 未下发图片路径时用旧路径（兼容老版本配置）
        var imgFiles = { wx: SPONSOR_IMAGES.wx || 'images/zanzhu-wx.png', zfb: SPONSOR_IMAGES.zfb || 'images/zanzhu-zfb.jpg' };

        // 构建外部链接 HTML（只渲染一个按钮；点击时对全部配置链接竞速探测，自动打开首个可达者）
        var linksHtml = '';
        if (SPONSOR_LINKS.length) {
            linksHtml = '<div class="cx-sponsor-links">' +
                '<button class="cx-sponsor-link" data-link-idx="0">' +
                '<span>🔗</span><span>' + (SPONSOR_LINKS[0].text || '外部链接') + '</span></button>' +
                '</div>';
        }

        var dlg = window.CX.openDialog({
            id: 'cxSponsorMask',
            html: [
                '<div class="cx-sponsor-box">',
                '  <div class="cx-sponsor-close" id="cxSponsorClose">×</div>',
                '  <div class="cx-sponsor-title">❤️ 顾念微工</div>',
                '  <div class="cx-sponsor-desc">蒙福有余，可助这盏灯不灭 🌟</div>',
                '  <div class="cx-sponsor-tabs">',
                '    <button class="cx-sponsor-tab active" data-type="wx">🟢 微信</button>',
                '    <button class="cx-sponsor-tab" data-type="zfb">🔵 支付宝</button>',
                '  </div>',
                '  <div class="cx-sponsor-img-wrap" id="cxSponsorImgWrap"></div>',
                linksHtml,
                '</div>'
            ].join('')
        });
        if (!dlg) return;

        // 关闭 & 标签切换（t === mask 空白区由 openDialog 统一处理）
        dlg.mask.addEventListener('click', function(e) {
            var t = e.target;
            if (t.id === 'cxSponsorClose') { dlg.close(); return; }
            var tab = t.closest ? t.closest('.cx-sponsor-tab') : (t.classList.contains('cx-sponsor-tab') ? t : null);
            if (tab && tab.dataset.type) {
                dlg.mask.querySelectorAll('.cx-sponsor-tab').forEach(function(b) { b.classList.remove('active'); });
                tab.classList.add('active');
                loadImg(tab.dataset.type);
                return;
            }
            // 外部链接点击：多链接竞速择优跳转
            var linkBtn = t.closest ? t.closest('.cx-sponsor-link') : (t.classList.contains('cx-sponsor-link') ? t : null);
            if (linkBtn && linkBtn.dataset.linkIdx != null) {
                openSponsorLink(parseInt(linkBtn.dataset.linkIdx, 10));
            }
        });

        // 使用统一图片加载工具
        function loadImg(type) {
            var imgWrap = document.getElementById('cxSponsorImgWrap');
            if (!imgWrap) return;
            CX.loadRemoteImage(imgWrap, SPONSOR_SERVERS, imgFiles[type],
                type === 'wx' ? '微信赞助二维码' : '支付宝赞助二维码',
                {
                    className: 'cx-sponsor-qr',
                    loadingText: '加载中…',
                    errorText: '加载失败',
                    onLoad: function(img) {
                        img.style.cursor = 'zoom-in';
                        img.addEventListener('click', function() {
                            if (window.openImageViewer) window.openImageViewer(img.src);
                        });
                    },
                    onError: function() {
                        // 所有服务器图片均加载失败，隐藏按钮避免再次点击
                        var sponsorBtn = document.getElementById('sponsorBtn');
                        if (sponsorBtn) sponsorBtn.style.display = 'none';
                    }
                }
            );
        }

        // 外部链接竞速跳转：多链接并发 HEAD 探测，首个可达者获胜；全部不可达时回退到第一个 URL 直接打开
        function openSponsorLink(linkIdx) {
            if (linkIdx < 0 || linkIdx >= SPONSOR_LINKS.length) return;
            var targetUrl = SPONSOR_LINKS[linkIdx].url;
            if (!targetUrl) return;
            // 单链接直接打开
            if (SPONSOR_LINKS.length === 1) {
                window.open(targetUrl, '_blank');
                return;
            }
            // 多链接：用 raceFastest HEAD 竞速，首个可达者获胜
            var urls = SPONSOR_LINKS.map(function(l) { return l.url; }).filter(Boolean);
            if (window.CX && window.CX.raceFastest) {
                window.CX.raceFastest(urls, {
                    fetchOptions: { method: 'HEAD', cache: 'no-cache' },
                    timeout: 5000,
                    logPrefix: '[赞助链接]',
                    validate: function(r) { return r.ok; }
                }).then(function(result) {
                    window.open(result.url, '_blank');
                }).catch(function() {
                    // 全部不可达，回退到第一个 URL 直接打开
                    window.open(targetUrl, '_blank');
                });
            } else {
                // 无 raceFastest 时直接打开点击的链接
                window.open(targetUrl, '_blank');
            }
        }

        // 初始加载微信
        loadImg('wx');
    }

    // 反馈问题对话框
    // APK 环境时在正文底部注入「朗读诊断」入口，点击关闭本弹窗并打开诊断弹窗
    // （朗读无声音场景的排查链路：反馈 → 诊断 → 建议/复制 → 回到反馈发送）
    function showFeedbackDialog() {
        var PUSH_URLS = (window.CX_SERVERS && window.CX_SERVERS.push) || [];
        var MAX_LEN = 500;
        var isCapacitor = !!(window.Capacitor && window.Capacitor.isNativePlatform &&
                             window.Capacitor.isNativePlatform());

        var dlg = window.CX.openDialog({
            id: 'cxFeedbackMask',
            html: [
                '<div class="cx-feedback-box">',
                '  <div class="cx-feedback-header">',
                '    <div class="cx-feedback-title">💬 反馈问题</div>',
                '    <button class="cx-feedback-close" id="cxFeedbackClose">×</button>',
                '  </div>',
                '  <div class="cx-feedback-body">',
                '    <textarea class="cx-feedback-textarea" id="cxFeedbackText" maxlength="' + MAX_LEN + '" placeholder="请描述您遇到的问题或建议…"></textarea>',
                '    <div class="cx-feedback-count" id="cxFeedbackCount">0/' + MAX_LEN + '</div>',
                '    <div class="cx-feedback-tip">⚠️ 请先确认已是最新版本，部分问题在新版中已修复。</div>',
                isCapacitor ? '    <div class="cx-feedback-ttsdiag" id="cxFeedbackTtsDiag">🔍 <span>朗读没声音？试试</span><button type="button" id="cxFeedbackTtsDiagBtn">朗读诊断</button></div>' : '',
                isCapacitor ? '    <div class="cx-feedback-ttsdiag" id="cxFeedbackFontDiag">🔤 <span>字体显示不对？试试</span><button type="button" id="cxFeedbackFontDiagBtn">字体诊断</button></div>' : '',
                '    <div class="cx-feedback-status" id="cxFeedbackStatus"></div>',
                '  </div>',
                '  <div class="cx-feedback-actions">',
                '    <button class="cx-feedback-cancel" id="cxFeedbackCancelBtn">取消</button>',
                '    <button class="cx-feedback-submit" id="cxFeedbackSubmitBtn">发送</button>',
                '  </div>',
                '</div>'
            ].join('')
        });
        if (!dlg) return;

        setTimeout(function() {
            var ta = document.getElementById('cxFeedbackText');
            if (ta) ta.focus();
        }, 100);

        var closeBtn = document.getElementById('cxFeedbackClose');
        if (closeBtn) closeBtn.addEventListener('click', dlg.close);

        // ── 朗读诊断入口（仅 APK 渲染）：关闭本弹窗并打开诊断弹窗 ─────────
        // 用 dlg.close()（pop 回调）而非直接关反馈弹层，保证返回栈只消耗一层，
        // 随后打开诊断弹窗新 push 一层，返回键依次回到反馈 → 设置面板。
        var ttsDiagEntry = document.getElementById('cxFeedbackTtsDiagBtn');
        if (ttsDiagEntry) {
            ttsDiagEntry.addEventListener('click', function() {
                dlg.close();
                showTtsDiagnosticsDialog();
            });
        }

        // ── 字体诊断入口（仅 APK + SystemFont 插件可用时显示）：同上跳转逻辑 ──
        // 打开字体诊断弹窗（原生系统字体注册表 + 注入状态），返回键回到反馈。
        var fontDiagEntry = document.getElementById('cxFeedbackFontDiagBtn');
        if (fontDiagEntry) {
            var sysFontPlugin = window.Capacitor && window.Capacitor.Plugins &&
                                window.Capacitor.Plugins.SystemFont;
            if (!sysFontPlugin || typeof sysFontPlugin.getDiagnostics !== 'function') {
                var fontDiagRow = document.getElementById('cxFeedbackFontDiag');
                if (fontDiagRow) fontDiagRow.style.display = 'none';
            } else {
                fontDiagEntry.addEventListener('click', function() {
                    dlg.close();
                    showFontDiagnostics();
                });
            }
        }

        var cancelBtn = document.getElementById('cxFeedbackCancelBtn');
        if (cancelBtn) cancelBtn.addEventListener('click', dlg.close);

        var textarea = document.getElementById('cxFeedbackText');
        var countEl = document.getElementById('cxFeedbackCount');
        if (textarea && countEl) {
            var _composing = false;
            function updateCount() {
                countEl.textContent = textarea.value.length + '/' + MAX_LEN;
            }
            textarea.addEventListener('compositionstart', function() { _composing = true; });
            textarea.addEventListener('compositionend', function() { _composing = false; updateCount(); });
            textarea.addEventListener('input', function() { if (!_composing) updateCount(); });
        }

        var submitBtn = document.getElementById('cxFeedbackSubmitBtn');
        var statusEl = document.getElementById('cxFeedbackStatus');
        if (submitBtn) {
            submitBtn.addEventListener('click', function() {
                var text = textarea ? textarea.value.trim() : '';
                if (!text) {
                    if (statusEl) { statusEl.textContent = '请输入反馈内容'; statusEl.className = 'cx-feedback-status error'; }
                    return;
                }
                submitBtn.disabled = true;
                submitBtn.textContent = '发送中…';
                if (statusEl) { statusEl.textContent = ''; statusEl.className = 'cx-feedback-status'; }

                // 收集设备信息
                var ua = navigator.userAgent || '';
                var platform = navigator.platform || '';
                var screenInfo = (screen.width || 0) + 'x' + (screen.height || 0);
                var appVer = '';
                try {
                    var vEl = document.querySelector('meta[name="app-version"]');
                    if (vEl) appVer = vEl.getAttribute('content') || '';
                    if (!appVer) appVer = localStorage.getItem('cx_apk_version') || localStorage.getItem('cx_pwa_version') || '';
                } catch(e) {}

                // 运行环境：APK / PWA / 浏览器
                var runEnv = '浏览器';
                try {
                    if (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) {
                        runEnv = 'APK';
                    } else if (window.navigator.standalone === true ||
                               (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches ||
                                                      window.matchMedia('(display-mode: fullscreen)').matches ||
                                                      window.matchMedia('(display-mode: minimal-ui)').matches))) {
                        runEnv = 'PWA';
                    }
                } catch(e) {}

                // 拆解 UA 字段
                function parseUA(uaStr) {
                    var lines = [];
                    // OS + 机型
                    var os = '';
                    var m;
                    if ((m = uaStr.match(/Android\s+([\d.]+)/i))) {
                        os = 'Android ' + m[1];
                        // 精确匹配 "; 设备型号 Build/" 或 "; 设备型号)"，不用贪婪 [^)]*
                        var dev = uaStr.match(/;\s*([^;()]+?)\s+Build\//i) ||
                                  uaStr.match(/;\s*([^;()]+?)\s*\)/i);
                        if (dev) {
                            var model = dev[1].trim();
                            // 排除 "Android X.X" 本身
                            if (!/^Android\s/i.test(model) && !/^Linux$/i.test(model)) {
                                os += ' / ' + model;
                            }
                        }
                    } else if ((m = uaStr.match(/iPhone OS ([\d_]+)/i))) {
                        os = 'iOS ' + m[1].replace(/_/g, '.');
                    } else if ((m = uaStr.match(/iPad.*OS ([\d_]+)/i))) {
                        os = 'iPadOS ' + m[1].replace(/_/g, '.');
                    } else if ((m = uaStr.match(/Windows NT ([\d.]+)/i))) {
                        var winMap = {'10.0':'10/11','6.3':'8.1','6.2':'8','6.1':'7'};
                        os = 'Windows ' + (winMap[m[1]] || m[1]);
                    } else if ((m = uaStr.match(/Mac OS X ([\d_]+)/i))) {
                        os = 'macOS ' + m[1].replace(/_/g, '.');
                    } else if (/Linux/i.test(uaStr)) {
                        os = 'Linux';
                    }
                    if (os) lines.push('系统: ' + os);
                    // 浏览器 / WebView
                    var browser = '';
                    if (/wv\)/.test(uaStr) || /; wv/.test(uaStr)) {
                        var wvVer = uaStr.match(/Chrome\/([\d.]+)/i);
                        browser = 'WebView (Chrome/' + (wvVer ? wvVer[1] : '?') + ')';
                    } else if ((m = uaStr.match(/Edg\/([\d.]+)/i))) {
                        browser = 'Edge ' + m[1];
                    } else if ((m = uaStr.match(/OPR\/([\d.]+)/i))) {
                        browser = 'Opera ' + m[1];
                    } else if ((m = uaStr.match(/Chrome\/([\d.]+)/i))) {
                        browser = 'Chrome ' + m[1];
                    } else if ((m = uaStr.match(/Firefox\/([\d.]+)/i))) {
                        browser = 'Firefox ' + m[1];
                    } else if ((m = uaStr.match(/Version\/([\d.]+).*Safari/i))) {
                        browser = 'Safari ' + m[1];
                    }
                    if (browser) lines.push('浏览器: ' + browser);
                    return lines;
                }
                var uaLines = parseUA(ua);

                function doSend(ip, region) {
                    var ipStr = region ? ip + ' (' + region + ')' : ip;
                    var deviceLines = [
                        'IP: ' + ipStr,
                        '环境: ' + runEnv,
                        '平台: ' + platform,
                        '屏幕: ' + screenInfo,
                        appVer ? '版本: ' + appVer : '',
                    ].concat(uaLines).filter(Boolean).join('\n');

                    // 附加 JS 错误日志
                    var errorLog = (window.CX && window.CX.errorLog) ? window.CX.errorLog.get() : [];
                    var logLines = '';
                    if (errorLog.length > 0) {
                        var fmt = errorLog.slice(-12).map(function(e) {
                            var d = new Date(e.t);
                            var ts = (d.getMonth()+1) + '/' + d.getDate() + ' '
                                   + String(d.getHours()).padStart(2,'0') + ':'
                                   + String(d.getMinutes()).padStart(2,'0') + ':'
                                   + String(d.getSeconds()).padStart(2,'0');
                            return '[' + ts + '] ' + (e.s ? e.s + ' ' : '') + e.m;
                        }).join('\n');
                        logLines = '\n\n--- 错误日志 ---\n' + fmt;
                    }

                    // 附加原生崩溃日志（APK 闪退后下次启动时写入）
                    var crashLog = (window.CX && window.CX.nativeCrashLog) ? window.CX.nativeCrashLog.get() : '';
                    if (crashLog) {
                        logLines += '\n\n--- 崩溃日志 ---\n' + crashLog.substring(0, 1200);
                    }

                    var content = text + '\n\n---\n' + deviceLines + logLines;

                    function tryPush(idx) {
                        if (idx >= PUSH_URLS.length) {
                            submitBtn.disabled = false;
                            submitBtn.textContent = '发送';
                            if (statusEl) { statusEl.textContent = '发送失败，请稍后重试'; statusEl.className = 'cx-feedback-status error'; }
                            return;
                        }
                        var ctrl = new AbortController();
                        var timer = setTimeout(function() { ctrl.abort(); }, 10000);
                        fetch(PUSH_URLS[idx], {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ title: '用户反馈', content: content }),
                            signal: ctrl.signal
                        })
                        .then(function(r) {
                            clearTimeout(timer);
                            if (!r.ok) throw new Error('HTTP ' + r.status);
                            return r.json();
                        })
                        .then(function() {
                            // 发送成功，清除错误日志和崩溃日志
                            if (window.CX && window.CX.errorLog) window.CX.errorLog.clear();
                            if (window.CX && window.CX.nativeCrashLog) window.CX.nativeCrashLog.clear();
                            if (statusEl) { statusEl.textContent = '✓ 发送成功，感谢您的反馈！'; statusEl.className = 'cx-feedback-status success'; }
                            setTimeout(dlg.close, 1800);
                        })
                        .catch(function() { clearTimeout(timer); tryPush(idx + 1); });
                    }
                    tryPush(0);
                }

                // 获取真实 IP 及归属地（多级降级，每次最多等 5s）
                // ipip.net 直接返回 "IP: 1.2.3.4 来自于：中国 广东 广州"，一次拿到 IP+地区
                // ipinfo.io / ipapi.co 只返回纯 IP，额外请求 ipapi.co/json 补充地区
                var _ip = window.CX_SERVERS && window.CX_SERVERS.ipApis;
                var IP_APIS = [
                    {
                        url: (_ip && _ip[0]) || '',
                        parse: function(t) {
                            var m = t.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
                            if (!m) return null;
                            var ip = m[1];
                            var rm = t.match(/来自于[：:]\s*(.+)/);
                            var region = rm ? rm[1].trim().replace(/\s+/g, ' ') : '';
                            return { ip: ip, region: region };
                        }
                    },
                    {
                        url: (_ip && _ip[1]) || '',
                        parse: function(t) {
                            try {
                                var d = JSON.parse(t);
                                var ip = d.ip || '';
                                var parts = [d.country, d.region, d.city].filter(Boolean);
                                return ip ? { ip: ip, region: parts.join(' ') } : null;
                            } catch(e) { return null; }
                        }
                    }
                ];
                function fetchIp(idx) {
                    if (idx >= IP_APIS.length) { doSend('未知', ''); return; }
                    var api = IP_APIS[idx];
                    var ctrl = new AbortController();
                    var timer = setTimeout(function() { ctrl.abort(); }, 5000);
                    fetch(api.url, { cache: 'no-cache', signal: ctrl.signal })
                        .then(function(r) { clearTimeout(timer); return r.text(); })
                        .then(function(t) {
                            var res = api.parse(t);
                            if (res && res.ip) { doSend(res.ip, res.region || ''); } else { fetchIp(idx + 1); }
                        })
                        .catch(function() { clearTimeout(timer); fetchIp(idx + 1); });
                }
                fetchIp(0);
            });
        }
    }

    function closeThemePanelInternal(panel, overlay) {
        panel.classList.remove('show');
        if (overlay) overlay.classList.remove('show');
        unlockPageScroll();
    }

    // 切换主题面板显示/隐藏
    window.toggleThemePanel = function() {
        var panel = document.getElementById('themePanel');
        if (!panel) return;
        var overlay = document.getElementById('themePanelOverlay');
        var willShow = !panel.classList.contains('show');
        if (willShow) {
            panel.classList.add('show');
            if (overlay) overlay.classList.add('show');
            lockPageScroll();
            // 打开面板时重新评估赞助按钮（面板停留期间跨过阈值也能显示）
            try { if (window.CX.evaluateSponsor) window.CX.evaluateSponsor(); } catch(e) {}
            // 打开：push 关闭回调
            window.CX.backStack.push(function() {
                closeThemePanelInternal(panel, overlay);
            });
        } else {
            closeThemePanelInternal(panel, overlay);
            // 手动关闭：消耗对应 history 记录
            window.CX.backStack.pop();
        }
    };
    
    // 设置主题（CSS 变量瞬间切换，不使用全局 transition 避免大规模重绘闪屏）
    window.setTheme = function(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        try {
            localStorage.setItem('readingTheme', theme);
        } catch (e) {}
        updateThemeUI(theme);
        syncThemeColor(theme);
    };
    
    // 更新主题UI状态（仅 data-theme 选项，避免误清 lang-option 的 active）
    function updateThemeUI(theme) {
        document.querySelectorAll('.theme-option[data-theme]').forEach(function(option) {
            if (option.getAttribute('data-theme') === theme) {
                option.classList.add('active');
            } else {
                option.classList.remove('active');
            }
        });
    }

    // ── 阅读语言（中文 / 英中对照 / 纯英文）────────────────────────────
    // 初始 lang 模式（优先走 CXBilingual 三态 API，防御性直接读 localStorage）
    function getInitialLangMode() {
        try {
            if (window.CXBilingual && window.CXBilingual.getLangMode) {
                return window.CXBilingual.getLangMode();
            }
            var v = localStorage.getItem('cx_lang_mode');
            return (v === 'enchs' || v === 'en') ? v : 'cn';
        } catch (e) { return 'cn'; }
    }

    // 设置阅读语言：写持久化（经 CXBilingual.setLangMode）→ 更新选中态 →
    // 正文视图（3 段路径）立即 navigateReplace 重渲染；面板保持打开
    // （面板是 body 级 overlay，不受 app innerHTML 替换影响）
    window.setLangMode = function(mode) {
        mode = (mode === 'enchs' || mode === 'en') ? mode : 'cn';
        try {
            if (window.CXBilingual && window.CXBilingual.setLangMode) {
                window.CXBilingual.setLangMode(mode);
            } else if (mode === 'enchs' || mode === 'en') {
                localStorage.setItem('cx_lang_mode', mode);
            } else {
                localStorage.removeItem('cx_lang_mode');
            }
        } catch (e) {}
        updateLangUI(mode);
        try {
            var path = (window.CXRouter && window.CXRouter.currentPath) ? window.CXRouter.currentPath() : '';
            var parts = String(path || '').split('/').filter(Boolean);
            if (parts.length >= 3 && window.CXRouter && window.CXRouter.navigateReplace) {
                window.CXRouter.navigateReplace(path); // 英中数据异步加载，重渲染自动等待 enchs
            }
        } catch (e) {}
    };

    // 更新阅读语言选中态（独立 lang-option，不与主题选项互相干扰）
    function updateLangUI(mode) {
        document.querySelectorAll('.lang-option').forEach(function(option) {
            if (option.getAttribute('data-lang') === mode) {
                option.classList.add('active');
            } else {
                option.classList.remove('active');
            }
        });
    }
    
    // ── 正文字体（跟随系统 / 宋体 / 黑体）──────────────────────────────
    // 'system' 不写入 localStorage 且清空 body 内联字体，回退到 style.css 系统字体栈；
    // 宋体/黑体走 body.style.fontFamily 内联覆盖（同 applyFontSize 的 body 内联模式）。
    // 安卓/鸿蒙 WebView 通常没有桌面端宋体字体，切换会落回同一默认字体——
    // 因此启动时探测本机可用性，缺失的选项置灰标注"本机不可用"并禁止选中。
    // 黑体即系统无衬线风格（栈尾 sans-serif 兜底），任何设备均可用。
    var READING_FONTS = {
        songti: '"Songti SC","STSong",SimSun,"Noto Serif CJK SC","Source Han Serif SC",serif',
        heiti:  '"Heiti SC","Heiti TC",STHeiti,"Source Han Sans SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif'
    };

    // 各模式候选命名字体（不含 serif/sans-serif 通用族），任一存在即视为可用
    var READING_FONT_CANDIDATES = {
        songti: ['Songti SC', 'STSong', 'SimSun', 'Noto Serif CJK SC', 'Source Han Serif SC'],
        heiti:  ['Heiti SC', 'Heiti TC', 'STHeiti', 'Source Han Sans SC', 'Noto Sans CJK SC', 'Microsoft YaHei']
    };

    // 可用性探测结果缓存（true=可用 false=本机缺失，null=未探测）
    var readingFontAvailability = { system: true, songti: null, heiti: null };

    // 当前生效的正文字体模式（供设置面板摘要/预览使用）
    var currentReadingFont = 'system';

    // canvas 墨迹度量：CJK 汉字宽度在不同字体下常相同（全角等宽），
    // 必须结合上下墨迹边界（actualBoundingBox*）才能区分字体。
    // 注意：实测 document.fonts.check 不可靠（Chromium 对本机不存在的字体名也返回 true），
    // 故统一以 canvas 墨迹比对为准，不做 fonts.check 快捷路径。
    function measureFontInk(fontSpec) {
        var ctx = document.createElement('canvas').getContext('2d');
        ctx.font = '48px ' + fontSpec;
        var m = ctx.measureText('永国楷鸣信');
        return { w: m.width, a: m.actualBoundingBoxAscent, d: m.actualBoundingBoxDescent };
    }

    function inkMetricsEqual(a, b) {
        return Math.abs(a.w - b.w) <= 0.5 &&
               Math.abs(a.a - b.a) <= 0.5 &&
               Math.abs(a.d - b.d) <= 0.5;
    }

    // 探测单个命名字体是否真实存在：候选字体渲染结果须与 sans-serif、serif
    // 双参照均不同才视为存在（字体缺失时浏览器会 fallback 到与参照相同的渲染）。
    // 墨迹 API 缺失（旧内核 actualBoundingBox 未定义）时保守放行，保持旧行为。
    function detectNamedFont(name) {
        try {
            var probe = measureFontInk('"' + name + '"');
            if (probe.a === undefined || probe.d === undefined) return true;
            return !inkMetricsEqual(probe, measureFontInk('sans-serif')) &&
                   !inkMetricsEqual(probe, measureFontInk('serif'));
        } catch (e) {
            return true; // canvas 不可用时保守放行
        }
    }

    // 设备是否存在与黑体不同的衬线中文字体（部分安卓 ROM 内置 Noto Serif）：
    // 宋体选项的兜底救援判定——没有命名字体但 serif 渲染与黑体不同也算可用
    function detectSerifDistinct() {
        try {
            var probe = measureFontInk('serif');
            if (probe.a === undefined || probe.d === undefined) return true;
            return !inkMetricsEqual(probe, measureFontInk('sans-serif'));
        } catch (e) { return true; }
    }

    function getReadingFontAvailability(mode) {
        if (readingFontAvailability[mode] !== null) return readingFontAvailability[mode];
        var result = false;
        if (mode === 'system' || mode === 'heiti') {
            // 黑体栈以 sans-serif 兜底，缺失命名字体时即系统默认无衬线，始终可用
            result = true;
        } else {
            var names = READING_FONT_CANDIDATES[mode] || [];
            for (var i = 0; i < names.length; i++) {
                if (detectNamedFont(names[i])) { result = true; break; }
            }
            if (!result && mode === 'songti' && detectSerifDistinct()) result = true;
        }
        readingFontAvailability[mode] = result;
        return result;
    }

    // 当前正文字体模式（无存储或非法值 = 跟随系统）
    function getInitialReadingFont() {
        try {
            var v = localStorage.getItem('globalFontFamily');
            if (v === 'kaiti') v = 'heiti'; // 旧版「楷体」选项已换为「黑体」，同位置迁移已存选择
            return READING_FONTS[v] ? v : 'system';
        } catch (e) { return 'system'; }
    }

    // 应用正文字体：设置/清除 body 内联 font-family，并派发 resize 触发翻页容器高度重算
    // 注意 currentReadingFont 在存储读写之前赋值：即使 localStorage 抛异常
    // （隐私模式等），摘要/预览也与 body 实际字体保持一致
    function applyReadingFont(mode) {
        var stack = READING_FONTS[mode];
        currentReadingFont = stack ? mode : 'system';
        try {
            if (stack) {
                document.body.style.fontFamily = stack;
                localStorage.setItem('globalFontFamily', mode);
            } else {
                document.body.style.removeProperty('font-family');
                localStorage.removeItem('globalFontFamily');
            }
        } catch (e) {}
        try { window.dispatchEvent(new Event('resize')); } catch (e) {}
    }

    // 设置正文字体（面板卡片点击入口）：无效模式与本机缺字体的模式忽略
    window.setReadingFont = function(mode) {
        if (mode !== 'system' && !READING_FONTS[mode]) return;
        if (mode !== 'system' && !getReadingFontAvailability(mode)) return;
        applyReadingFont(mode);
        updateFontUI(mode);
    };

    // ── 跟随系统字体：系统字体注入（族名注入 + 主题字体文件注入）──────────
    // 安卓 WebView(Chromium) 用自己的字体配置解析 CSS 泛型（sans-serif 等），
    // 用户在系统设置里换的主题字体通常不注册进去，「跟随系统」拿不到该字体。
    // 三级策略（每级先墨迹验证再采用）：
    //   0) system-ui：CSS 栈首已引用（style.css）——它正是浏览器「系统字体」
    //      入口，MIUI/HyperOS 的主题字体挂载在 WebView 标准族这条路径上，
    //      渲染与 sans-serif 不同即已生效，无需任何原生调用；
    //   1) 族名注入：resolvedFontFamily 可解析时直接用；否则探测 fonts.xml 的
    //      miui 族（主题字体槽位），墨迹不同即注入 WebView 标准族；
    //   2) 字体文件注入（小米等 ROM 的可靠路径）：小米把主题字体放在
    //      /data/system/theme/fonts（可读）且 /data/system/fonts/theme_webview/
    //      专为 WebView 准备，但这些字体不注册进 WebView 字体配置、族名也解析
    //      不出——因此直接分块读字体文件字节，FontFace 加载为 'CXSysFont'，
    //      canvas 墨迹验证渲染确实变化后写入 body 字体栈（同目录 Bold 文件一并
    //      注册加粗字重）。候选顺序：theme_webview 目录 → Miui-Regular →
    //      MiuiEx-Regular → Roboto-Regular → /system/fonts/MiSansVF_Overlay.ttf。
    // 全部尝试与结果记录进 window.__cxFontInjection，供「字体诊断」输出。
    function _inkOf(fontSpec) {
        try { return measureFontInk(fontSpec); } catch (e) { return null; }
    }
    function _inkDiffers(a, b) {
        if (!a || !b) return false;
        return a.w !== b.w || a.a !== b.a || a.d !== b.d;
    }

    // 分块读取字体文件 → ArrayBuffer。每块独立 atob 解码后拼接字节——
    // 不能先 join 再整体 atob：每块 base64 自带 '=' 填充符，拼接后中间出现
    // 填充符会报 "The string to be decoded is not correctly encoded"（本轮
    // 真机诊断实测的失败点）。块大小取 3 的倍数（304128≈297KB），每段 base64
    // 无填充，双保险；单块仍低于原生 512KB 上限。
    function _readFontFile(plugin, path) {
        var CHUNK = 304128; // 3 × 101376
        var parts = [];
        function readAt(offset) {
            return plugin.readFontChunk({ path: path, offset: offset, length: CHUNK }).then(function (r) {
                var bin = atob(r.chunk);
                var arr = new Uint8Array(bin.length);
                for (var j = 0; j < bin.length; j++) arr[j] = bin.charCodeAt(j);
                parts.push(arr);
                var next = r.offset + r.read;
                if (r.read > 0 && next < r.total) return readAt(next);
                return null;
            });
        }
        return readAt(0).then(function () {
            var total = 0, i;
            for (i = 0; i < parts.length; i++) total += parts[i].length;
            var buf = new Uint8Array(total);
            var p = 0;
            for (i = 0; i < parts.length; i++) { buf.set(parts[i], p); p += parts[i].length; }
            return buf.buffer;
        });
    }

    function _registerFontFace(family, buffer, weight) {
        var face = new FontFace(family, buffer, { weight: weight, style: 'normal' });
        return face.load().then(function (loaded) {
            document.fonts.add(loaded);
            return loaded;
        });
    }

    function _applyInjectedBodyStyle() {
        var st = document.getElementById('cxSysFontStyle');
        if (!st) {
            st = document.createElement('style');
            st.id = 'cxSysFontStyle';
            // head 末尾追加：晚于 style.css 的 body 规则，同特异性后者胜
            document.head.appendChild(st);
        }
        st.textContent = "body{font-family:'CXSysFont',system-ui,-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif}";
    }

    // 候选构建：theme_webview（MIUI 专为 WebView 放的主题字体）优先，
    // 然后主题目录的 Miui/MiuiEx/Roboto 槽位，最后系统默认 sans-serif 字体文件
    function _buildFontFileCandidates(info) {
        var out = [];
        var dirs = (info && info.dirs) || [];
        function rank(name) {
            if (/miui-?regular/i.test(name)) return 0;
            if (/miuiex-?regular/i.test(name)) return 1;
            if (/roboto-?regular/i.test(name)) return 2;
            if (/regular/i.test(name)) return 3;
            if (/bold/i.test(name)) return 4;
            return 5;
        }
        function pushDir(dir) {
            if (!dir || !dir.readable || !dir.files || !dir.files.length) return;
            var files = dir.files.filter(function (f) {
                return f.rd && /\.(ttf|otf|ttc)$/i.test(f.name);
            });
            files.sort(function (a, b) { return rank(a.name) - rank(b.name); });
            var picked = 0;
            for (var i = 0; i < files.length && picked < 3; i++) {
                var f = files[i];
                var boldPath = null;
                var boldName = f.name.replace(/regular/i, 'Bold');
                for (var j = 0; j < files.length; j++) {
                    if (files[j].name === boldName) {
                        boldPath = dir.path + '/' + files[j].name;
                        break;
                    }
                }
                out.push({
                    path: dir.path + '/' + f.name,
                    kb: f.kb,
                    boldPath: boldPath,
                    vf: /vf/i.test(f.name)
                });
                picked++;
            }
        }
        if (dirs[0]) pushDir(dirs[0]); // /data/system/fonts/theme_webview
        if (dirs[1]) pushDir(dirs[1]); // /data/system/theme/fonts
        var known = (info && info.knownFiles) || [];
        for (var k = 0; k < known.length; k++) {
            if (known[k] && known[k].rd) {
                out.push({ path: known[k].path, kb: known[k].kb, boldPath: null, vf: /vf/i.test(known[k].path) });
            }
        }
        return out;
    }

    function _tryFontFileInjection(plugin, record) {
        var baseInk = _inkOf('sans-serif');
        record.inkBase = baseInk ? [baseInk.w, baseInk.a, baseInk.d] : null;
        plugin.getThemeFontInfo().then(function (info) {
            var candidates = _buildFontFileCandidates(info);
            record.candidates = candidates.map(function (c) { return c.path; });
            function tryNext(i) {
                if (i >= candidates.length) {
                    record.ok = false;
                    record.stage = 'no-match';
                    window.__cxFontInjection = record;
                    return;
                }
                var c = candidates[i];
                _readFontFile(plugin, c.path).then(function (buffer) {
                    _registerFontFace('CXSysProbe', buffer, '400').then(function (face) {
                        // 待 face 就绪后测墨迹；与当前 sans-serif 相同则换下一候选
                        setTimeout(function () {
                            var ink = _inkOf('CXSysProbe');
                            try { document.fonts.delete(face); } catch (e) {}
                            record.tried.push({
                                path: c.path, kb: c.kb,
                                ink: ink ? [ink.w, ink.a, ink.d] : null
                            });
                            if (_inkDiffers(ink, baseInk)) {
                                // 采纳：注册正式 CXSysFont（VF 用 100-900 字重区间）+ Bold
                                var mainWeight = c.vf ? '100 900' : '400';
                                _registerFontFace('CXSysFont', buffer, mainWeight).then(function () {
                                    var boldStep = Promise.resolve(null);
                                    if (!c.vf && c.boldPath) {
                                        (function (bp) {
                                            boldStep = _readFontFile(plugin, bp).then(function (bbuf) {
                                                return _registerFontFace('CXSysFont', bbuf, '700');
                                            }).catch(function () { return null; });
                                        })(c.boldPath);
                                    }
                                    boldStep.then(function () {
                                        _applyInjectedBodyStyle();
                                        record.ok = true;
                                        record.adopted = c.path;
                                        record.bold = c.boldPath;
                                        var fin = _inkOf('CXSysFont');
                                        record.inkFinal = fin ? [fin.w, fin.a, fin.d] : null;
                                        window.__cxFontInjection = record;
                                        try { window.dispatchEvent(new Event('resize')); } catch (e) {}
                                    });
                                }).catch(function (e) {
                                    record.tried[record.tried.length - 1].error = String(e && e.message || e);
                                    tryNext(i + 1);
                                });
                            } else {
                                tryNext(i + 1);
                            }
                        }, 80);
                    }).catch(function (e) {
                        record.tried.push({ path: c.path, error: String(e && e.message || e) });
                        tryNext(i + 1);
                    });
                }).catch(function (e) {
                    record.tried.push({ path: c.path, error: String(e && e.message || e) });
                    tryNext(i + 1);
                });
            }
            tryNext(0);
        }).catch(function (e) {
            record.ok = false;
            record.stage = 'info-error';
            record.err = String(e && e.message || e);
            window.__cxFontInjection = record;
        });
    }

    function applySystemFontInjection() {
        // 幂等：启动与设置面板初始化可能各触发一次，只探测一次
        if (window.__cxFontInjection || window.__cxFontInjectionPending) return;
        window.__cxFontInjectionPending = true;
        // 级 0：system-ui（CSS 栈首已引用）——它就是浏览器「系统字体」入口，
        // MIUI/HyperOS 上解析到 WebView 标准族（主题字体挂载路径）。与
        // sans-serif 墨迹不同说明正文已实际跟随系统字体，无需任何原生调用。
        try {
            var sansInk0 = _inkOf('sans-serif');
            var sysInk0 = _inkOf('system-ui');
            if (_inkDiffers(sysInk0, sansInk0)) {
                window.__cxFontInjection = {
                    mode: 'css-system-ui', ok: true,
                    inkSans: sansInk0 && [sansInk0.w, sansInk0.a, sansInk0.d],
                    inkSystem: sysInk0 && [sysInk0.w, sysInk0.a, sysInk0.d]
                };
                return;
            }
        } catch (e) {}
        var plugin = window.Capacitor && window.Capacitor.Plugins &&
                     window.Capacitor.Plugins.SystemFont;
        if (!plugin || typeof plugin.getDiagnostics !== 'function' ||
            typeof plugin.setWebFontFamilies !== 'function') return;
        var STANDARD_FAMILIES = ['sans-serif', 'serif', 'monospace', 'system-ui', 'cursive', 'fantasy'];
        // 延后少量时间，等 Capacitor 桥完全就绪；仍赶在首屏内容渲染前完成
        setTimeout(function() {
            plugin.getDiagnostics().then(function(info) {
                var fam = info && info.resolvedFontFamily;
                fam = fam ? String(fam).trim() : '';
                var valid = !!fam && fam !== '(unresolved)' && fam.indexOf('ERR:') !== 0 &&
                            STANDARD_FAMILIES.indexOf(fam.toLowerCase()) < 0;
                if (!valid) {
                    // 级 1b：MIUI 主题字体槽位族（fonts.xml name="miui" 指向
                    // /data/system/theme/fonts 槽位文件）；墨迹与 sans-serif 不同才采用
                    var sansInk = _inkOf('sans-serif');
                    var miuiInk = _inkOf('miui');
                    if (_inkDiffers(miuiInk, sansInk)) { fam = 'miui'; valid = true; }
                }
                if (valid) {
                    // 级 1：WebView standard/sans-serif 默认族指向主题字体族名
                    // （reload 一次生效，sessionStorage 防循环）
                    var wantReload = true;
                    try {
                        wantReload = sessionStorage.getItem('cx_font_inj_reload') !== '1';
                        if (wantReload) sessionStorage.setItem('cx_font_inj_reload', '1');
                    } catch (e) {}
                    var opts = { family: fam };
                    if (wantReload) opts.reload = true;
                    plugin.setWebFontFamilies(opts).then(function() {
                        window.__cxFontInjection = { mode: 'family', family: fam, ok: true, reloaded: !!opts.reload };
                        try { window.dispatchEvent(new Event('resize')); } catch (e) {}
                    }).catch(function(err) {
                        window.__cxFontInjection = { mode: 'family', family: fam, ok: false, err: String(err && err.message || err) };
                    });
                    return;
                }
                // 级 2：主题字体文件注入（读文件 → WebFont → 墨迹验证 → CSS 栈首）
                if (typeof plugin.getThemeFontInfo !== 'function' ||
                    typeof plugin.readFontChunk !== 'function') {
                    window.__cxFontInjection = { ok: false, stage: 'no-plugin-api' };
                    return;
                }
                var record = { mode: 'file', tried: [] };
                window.__cxFontInjection = record;
                _tryFontFileInjection(plugin, record);
            }).catch(function(e) {
                window.__cxFontInjection = { ok: false, err: String(e && e.message || e) };
            });
        }, 300);
    }

    // 更新正文字体卡片选中态；本机缺字体的卡片置灰并标注"本机不可用"
    function updateFontUI(mode) {
        document.querySelectorAll('.font-option').forEach(function(option) {
            var fontMode = option.getAttribute('data-font');
            if (fontMode === mode) {
                option.classList.add('active');
            } else {
                option.classList.remove('active');
            }
            var unavailable = fontMode !== 'system' && !getReadingFontAvailability(fontMode);
            var label = option.querySelector('.theme-label');
            var badge = label ? label.querySelector('.font-unavailable-badge') : null;
            if (unavailable) {
                option.classList.add('font-option-disabled');
                if (label && !badge) {
                    badge = document.createElement('span');
                    badge.className = 'font-unavailable-badge';
                    badge.textContent = '本机不可用';
                    label.appendChild(badge);
                }
            } else {
                option.classList.remove('font-option-disabled');
                if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
            }
        });
        updateFontComboSummary();
    }

    // ── 字体合并控件：字体选择 + 字号调节同处一个折叠区 ───────────────
    // 原先「正文字体」「字体大小」两个独立分区，合并为一张摘要卡：
    // 收起时只占一行（当前字体 · 当前字号），点开即可换字体、拖字号并实时预览。
    var FONT_COMBO_OPEN_KEY = 'cx_font_combo_open';
    var FONT_MODE_LABELS = { system: '跟随系统', songti: '宋体', heiti: '黑体' };

    function isFontComboOpen() {
        try { return localStorage.getItem(FONT_COMBO_OPEN_KEY) === '1'; } catch (e) { return false; }
    }

    function setFontComboOpen(open) {
        var head = document.getElementById('fontComboToggle');
        var body = document.getElementById('fontComboBody');
        if (!head || !body) return;
        body.style.display = open ? '' : 'none';
        head.setAttribute('aria-expanded', open ? 'true' : 'false');
        head.classList.toggle('collapsed', !open);
        try { localStorage.setItem(FONT_COMBO_OPEN_KEY, open ? '1' : '0'); } catch (e) {}
    }

    window.toggleFontCombo = function() {
        var body = document.getElementById('fontComboBody');
        setFontComboOpen(!!body && body.style.display === 'none');
    };

    // 折叠头摘要：当前字体 · 当前字号
    function updateFontComboSummary() {
        var el = document.getElementById('fontComboSummary');
        if (el) {
            el.textContent = (FONT_MODE_LABELS[currentReadingFont] || '跟随系统') +
                             ' · ' + (fontSizes[currentSizeIndex] || 18) + 'px';
        }
    }

    function initFontCombo() {
        var head = document.getElementById('fontComboToggle');
        if (head) head.addEventListener('click', window.toggleFontCombo);
        var minus = document.getElementById('fontSizeMinus');
        var plus = document.getElementById('fontSizePlus');
        if (minus) minus.addEventListener('click', window.decreaseFontSize);
        if (plus) plus.addEventListener('click', window.increaseFontSize);
        var display = document.getElementById('fontSizeDisplay');
        if (display) display.addEventListener('click', window.resetFontSize);
        // 各分段按钮用自身字体渲染标签，直观对比宋体/黑体差异
        document.querySelectorAll('.font-seg-btn[data-font]').forEach(function(btn) {
            var stack = READING_FONTS[btn.getAttribute('data-font')];
            if (stack) btn.style.fontFamily = stack;
        });
        setFontComboOpen(isFontComboOpen());
        updateFontComboSummary();
    }

    // ── 字体诊断（实验：查「跟随系统」拿不到用户自定义系统字体的根因）──────
    // 原生 SystemFontPlugin 吐出系统字体注册表与主题字体目录扫描；
    // Web 侧附加 canvas 墨迹探针（各泛型/已知字体在本机 WebView 的实际渲染指纹，
    // 交叉比对可知 sans-serif 泛型实际解析到了哪个字体）。
    var FONT_PROBE_FAMILIES = [
        'system-ui', 'sans-serif', 'serif', 'monospace', 'sans-serif-medium',
        'Roboto', 'HarmonyOS Sans', 'HarmonyOS Sans SC', 'HarmonyOS Sans Compact',
        'EMUI Sans', 'HwSans', 'MiSans', 'PingFang SC',
        'Noto Sans CJK SC', 'Noto Serif CJK SC',
        'miui', 'mipro', 'CXSysFont'
    ];

    function collectWebFontProbe() {
        var probe = {};
        try { probe.bodyComputed = getComputedStyle(document.body).fontFamily; } catch (e) {}
        try { probe.storedMode = localStorage.getItem('globalFontFamily') || 'system'; } catch (e) {}
        try { probe.injection = window.__cxFontInjection || null; } catch (e) {}
        probe.ink = {};
        for (var i = 0; i < FONT_PROBE_FAMILIES.length; i++) {
            var name = FONT_PROBE_FAMILIES[i];
            try {
                var ctx = document.createElement('canvas').getContext('2d');
                ctx.font = '48px "' + name + '"';
                var m = ctx.measureText('永国楷鸣信');
                probe.ink[name] = [Math.round(m.width),
                                   Math.round(m.actualBoundingBoxAscent || 0),
                                   Math.round(m.actualBoundingBoxDescent || 0)];
            } catch (e) { probe.ink[name] = 'ERR'; }
        }
        return probe;
    }

    function showFontDiagnostics() {
        var plugin = window.Capacitor && window.Capacitor.Plugins &&
                     window.Capacitor.Plugins.SystemFont;
        if (!plugin || typeof plugin.getDiagnostics !== 'function') return;
        plugin.getDiagnostics().then(function(native) {
            var report = { native: native, web: collectWebFontProbe() };
            // 主题字体目录详情（各字体文件大小/可读性）与注入过程记录一并输出
            if (typeof plugin.getThemeFontInfo === 'function') {
                plugin.getThemeFontInfo().then(function(themeInfo) {
                    report.themeFontInfo = themeInfo;
                    openFontDiagDialog(report);
                }).catch(function() { openFontDiagDialog(report); });
            } else {
                openFontDiagDialog(report);
            }
        }).catch(function(err) {
            openFontDiagDialog({
                nativeError: String(err && err.message || err),
                web: collectWebFontProbe()
            });
        });
    }

    // 诊断结果弹框：完整 JSON 放只读 textarea，一键复制后发给开发者
    function openFontDiagDialog(report) {
        var text;
        try { text = JSON.stringify(report, null, 1); } catch (e) { text = String(report); }
        var dlg = window.CX.openDialog({
            id: 'cxFontDiagMask',
            html: [
                '<div class="cx-dialog" style="width:min(360px,calc(100vw - 40px))">',
                '  <div class="cx-dialog-title">🔤 字体诊断</div>',
                '  <div class="cx-dialog-desc">点「复制全部」后粘贴发给开发者，用于分析系统字体注入方案</div>',
                '  <div style="padding:0 16px 12px">',
                '    <textarea class="cx-feedback-textarea" id="cxFontDiagText" readonly ',
                '      style="height:300px;font-size:11px;line-height:1.45;font-family:monospace"></textarea>',
                '    <div class="cx-feedback-tip" id="cxFontDiagTip">长按文本也可手动全选复制</div>',
                '  </div>',
                '  <div class="cx-dialog-actions">',
                '    <button class="cx-dialog-cancel" id="cxFontDiagClose">关闭</button>',
                '    <button class="cx-dialog-confirm" id="cxFontDiagCopy" style="color:var(--brand)">复制全部</button>',
                '  </div>',
                '</div>'
            ].join('')
        });
        if (!dlg) return;
        var ta = document.getElementById('cxFontDiagText');
        if (ta) ta.value = text;
        dlg.mask.addEventListener('click', function(e) {
            if (e.target.id === 'cxFontDiagClose') { dlg.close(); return; }
            if (e.target.id === 'cxFontDiagCopy') {
                var tip = document.getElementById('cxFontDiagTip');
                var ok = false;
                try {
                    if (ta) { ta.focus(); ta.select(); }
                    ok = document.execCommand('copy');
                } catch (e2) {}
                if (tip) tip.textContent = ok ? '已复制到剪贴板 ✓' : '复制失败，请长按文本手动复制';
                e.stopPropagation();
            }
        });
    }

    // 应用字体大小
    function applyFontSize(size) {
        document.body.style.fontSize = size + 'px';
        localStorage.setItem('globalFontSize', size);
    }
    
    // 更新字体大小UI
    function updateFontSizeUI() {
        const size = fontSizes[currentSizeIndex];
        const display = document.getElementById('fontSizeDisplay');
        if (display) {
            display.textContent = size + 'px';
        }
        
        // 更新滑块位置
        const slider = document.getElementById('fontSizeSlider');
        if (slider) {
            slider.value = currentSizeIndex;
        }
        // 步进按钮到达两端时置灰
        const minus = document.getElementById('fontSizeMinus');
        const plus = document.getElementById('fontSizePlus');
        if (minus) minus.disabled = currentSizeIndex <= 0;
        if (plus) plus.disabled = currentSizeIndex >= fontSizes.length - 1;
        // 摘要与预览同步当前字号
        updateFontComboSummary();
    }
    
    // 滑块变化处理
    window.handleFontSliderChange = function(value) {
        const index = parseInt(value);
        if (index >= 0 && index < fontSizes.length) {
            currentSizeIndex = index;
            const size = fontSizes[currentSizeIndex];
            applyFontSize(size);
            updateFontSizeUI();
        }
    };
    
    // 减小字体
    window.decreaseFontSize = function() {
        if (currentSizeIndex > 0) {
            currentSizeIndex--;
            const size = fontSizes[currentSizeIndex];
            applyFontSize(size);
            updateFontSizeUI();
        }
    };
    
    // 增大字体
    window.increaseFontSize = function() {
        if (currentSizeIndex < fontSizes.length - 1) {
            currentSizeIndex++;
            const size = fontSizes[currentSizeIndex];
            applyFontSize(size);
            updateFontSizeUI();
        }
    };
    
    // 重置字体
    window.resetFontSize = function() {
        currentSizeIndex = defaultSizeIndex;
        const size = fontSizes[currentSizeIndex];
        applyFontSize(size);
        updateFontSizeUI();
    };
    
    // 导出函数供底部控制栏使用
    window.CXFontControl = {
        decrease: decreaseFontSize,
        increase: increaseFontSize,
        reset: resetFontSize
    };
    
    // DOM加载完成后初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initThemeToggle);
    } else {
        initThemeToggle();
    }
})();
