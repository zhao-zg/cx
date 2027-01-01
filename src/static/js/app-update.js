/**
 * APK 内部更新功能
 * 支持应用内下载和安装APK
 */
(function() {
    'use strict';

    // ==================== 全局版本信息单例缓存 ====================
    // 避免多个模块重复请求 version.json，同一会话内只请求一次
    // 统一走 smartFetch 策略：先直取最快镜像（1次），失败竞速重探，再失败降级本地
    // GET 成功 = 服务器可达，连通性检测也一并完成
    window.CX = window.CX || {};
    window.CX._versionPromise = null;
    window.CX._fastestServerIdx = undefined; // smartFetch 首次调用时从 localStorage 恢复

    // ── 服务器赞助配置覆盖 ──────────────────────────────────────────────
    // 检查更新时从 version.json 读取 sponsor_enabled / sponsor_schedule，
    // 覆盖 remote-config.js 的本地值，实现服务端动态开关/定时开放顾念微工（无需重新打包 APK）
    // 远程配置覆盖（定时开放 / 总开关 / 时长门槛 / 链接），实现见 sponsor-core.js，三端同一份
    function applyServerSponsorConfig(versionInfo) {
        if (!versionInfo || !window.CX_SERVERS) return;
        if (window.CXUsage && window.CXUsage.applyUsageStatsConfig) {
            window.CXUsage.applyUsageStatsConfig(window.CX_SERVERS, versionInfo);
        }
        if (!window.CXSponsor || !window.CXSponsor.applySponsorConfig) return;
        var patch = window.CXSponsor.applySponsorConfig(window.CX_SERVERS, versionInfo);
        if (!patch) return;
        if (patch.sponsorEnabled === false) {
            // 关闭：隐藏已显示的按钮，重置探测标记
            var btn = document.getElementById('sponsorBtn');
            if (btn) { btn.style.display = 'none'; btn.dataset.probed = ''; }
        }
        // 重新评估：开启时按累计时长显示；定时窗口外会自动隐藏
        if (window.CX.evaluateSponsor) window.CX.evaluateSponsor();
    }

    window.CX.getVersionInfo = function() {
        if (window.CX._versionPromise) return window.CX._versionPromise;

        var servers = (window.CX_SERVERS && window.CX_SERVERS.cloudflare) || [];
        var root = window.CX_ROOT || './';
        var ts = Date.now();
        var isPwa = window.CX_ENV && window.CX_ENV.isStandalone && !window.CX_ENV.isCapacitorApp;

        if (servers.length && !isPwa) {
            // 走 smartFetch：直取最快镜像 → 竞速重探 → 降级本地
            window.CX._versionPromise = window.CX.smartFetch(servers, 'version.json?t=' + ts, {
                timeout: 10000,
                logPrefix: '[版本信息]',
                validate: function(r) { return r && r.ok; },
                transform: function(r) { return r.json(); },
                fallbackPath: 'version.json'
            }).then(function(result) {
                if (!result) {
                    // 所有镜像 + 本地均失败
                    window.CX_SERVERS_REACHABLE = false;
                    refreshServerDependentButtons();
                    return null;
                }
                // 成功（镜像或本地）
                if (result.idx >= 0) {
                    // 镜像命中，smartFetch 内部已更新 _fastestServerIdx
                    window.CX_SERVERS_REACHABLE = true;
                    console.log('[版本信息] 命中镜像 #' + (result.idx + 1));
                } else {
                    // 降级本地命中：本地版本信息可用，App 仍能正常工作
                    // 视为"可用"而非"不可达"，避免锁死检查更新/反馈等依赖网络可用性的按钮
                    window.CX_SERVERS_REACHABLE = true;
                    console.warn('[版本信息] 所有镜像失败，使用本地版本信息');
                }
                refreshServerDependentButtons();
                applyServerSponsorConfig(result.value);
                return result.value;
            }).catch(function() {
                window.CX_SERVERS_REACHABLE = false;
                refreshServerDependentButtons();
                return null;
            });

            // null 时清 _versionPromise，允许下次重试
            window.CX._versionPromise = window.CX._versionPromise.then(function(v) {
                if (v === null) window.CX._versionPromise = null;
                return v;
            });
        } else {
            // PWA 的版本必须与实际下载资源的站点一致，不能取到其它镜像的版本。
            var localPromise = fetch(root + 'version.json' + (isPwa ? '?t=' + ts : ''), { cache: 'no-cache' })
                .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
                .then(function(v) { applyServerSponsorConfig(v); return v; })
                .catch(function() { return null; });
            // null 时清 _versionPromise，允许下次重试
            localPromise.then(function(v) {
                if (v === null) { window.CX._versionPromise = null; }
            });
            window.CX._versionPromise = localPromise;
        }
        return window.CX._versionPromise;
    };

    // 竞速完成后刷新依赖服务器可达性的按钮状态（theme-toggle.js 暴露）
    // 防止启动早期 getVersionInfo 未就绪时按钮被误隐藏后无法恢复
    function refreshServerDependentButtons() {
        try {
            if (window.CX && window.CX.updateServerDependentButtons) {
                window.CX.updateServerDependentButtons(window.CX_SERVERS_REACHABLE);
            }
        } catch(e) {}
    }

    // 清除最快镜像缓存记录（域名失效时调用，使后续请求重新竞速）
    window.CX.invalidateFastestMirror = function() {
        var old = window.CX._fastestServerIdx;
        window.CX._fastestServerIdx = undefined;
        try { localStorage.removeItem('cx_fastest_mirror'); } catch(e) {}
        if (old !== undefined) console.log('[smartFetch] 最快镜像记录已清除 (旧 #' + (old + 1) + ')');
    };

    // ==================== 智能请求策略：先最快镜像直取，失败再竞速重探 ====================
    //
    // 日常：1次请求（走 localStorage 记住的最快镜像）
    // 失败：竞速所有镜像重探，更新最快记录，返回结果
    // 再失败：降级本地 root + fallbackPath
    //
    // serverUrls  : CF 镜像 URL 数组（已含末尾 /）
    // pathSuffix   : 拼接在镜像 URL 后的路径，如 'changelog.json?t=123'
    // options.transform : Response → value 的转换函数（默认 r.json()）
    // options.validate  : Response 合法性检查（默认 r.ok）
    // options.timeout   : 竞速总超时 ms（默认 10000）
    // options.logPrefix : 日志前缀
    // options.fallbackPath: 降级本地路径（如 'changelog.json'），不含 bust 参数
    // 注：内部固定 fetch cache: 'no-cache'，调用方无需传 fetchOptions

    window.CX.smartFetch = function(serverUrls, pathSuffix, options) {
        options = options || {};
        var transform = options.transform || function(r) { return r.json(); };
        var validate  = options.validate  || function(r) { return r && r.ok; };
        var timeout   = options.timeout  || 10000;
        var logPrefix = options.logPrefix || '[smartFetch]';
        var root = window.CX_ROOT || './';

        if (!serverUrls || !serverUrls.length) {
            // 无镜像配置，降级本地
            var localUrl = root + (options.fallbackPath || pathSuffix.split('?')[0]);
            return fetch(localUrl, { cache: 'no-cache' })
                .then(function(r) {
                    if (!validate(r)) throw new Error('HTTP ' + r.status);
                    return transform(r);
                })
                .catch(function() { return null; });
        }

        // ── 第一步：走最快镜像直取（1次请求） ──
        var fastestIdx = window.CX._fastestServerIdx;
        // 首次访问：从 localStorage 恢复上次记录
        if (fastestIdx === undefined) {
            try { fastestIdx = parseInt(localStorage.getItem('cx_fastest_mirror') || '-1', 10); } catch(e) { fastestIdx = -1; }
            if (fastestIdx >= 0 && fastestIdx < serverUrls.length) {
                window.CX._fastestServerIdx = fastestIdx;
            } else {
                fastestIdx = undefined;
            }
        }
        if (fastestIdx !== undefined && fastestIdx >= 0 && fastestIdx < serverUrls.length) {
            var url = serverUrls[fastestIdx] + pathSuffix;
            return fetch(url, { cache: 'no-cache' })
                .then(function(r) {
                    if (!validate(r)) throw new Error('HTTP ' + r.status);
                    return transform(r, fastestIdx, serverUrls[fastestIdx]);
                })
                .then(function(value) {
                    console.log(logPrefix, '直取命中镜像 #' + (fastestIdx + 1));
                    return { value: value, idx: fastestIdx, url: serverUrls[fastestIdx] };
                })
                .catch(function(err) {
                    // 最快镜像失败 → 进入竞速重探
                    console.warn(logPrefix, '直取镜像 #' + (fastestIdx + 1) + ' 失败 (' + (err.message || err) + ')，竞速重探');
                    return doRaceAndFallback(serverUrls, pathSuffix, options);
                });
        }

        // 无最快镜像记录 → 直接竞速
        return doRaceAndFallback(serverUrls, pathSuffix, options);
    };

    // ── 竞速重探 + 降级本地 ──
    function doRaceAndFallback(serverUrls, pathSuffix, options) {
        options = options || {};
        var transform = options.transform || function(r) { return r.json(); };
        var validate  = options.validate  || function(r) { return r && r.ok; };
        var timeout   = options.timeout  || 10000;
        var logPrefix = options.logPrefix || '[smartFetch]';
        var root = window.CX_ROOT || './';

        var urls = serverUrls.map(function(s, i) {
            return { url: s + pathSuffix, idx: i, base: s };
        });

        // 使用 raceFastest 竞速
        if (window.CX && window.CX.raceFastest) {
            var fetchUrls = urls.map(function(u) { return u.url; });
            return window.CX.raceFastest(fetchUrls, {
                timeout: timeout,
                logPrefix: logPrefix,
                validate: validate,
                transform: function(r, idx) { return transform(r, idx, serverUrls[idx]); }
            }).then(function(result) {
                // 竞速成功 → 更新最快镜像记录
                var newIdx = result.idx;
                window.CX._fastestServerIdx = newIdx;
                try { localStorage.setItem('cx_fastest_mirror', String(newIdx)); } catch(e) {}
                console.log(logPrefix, '竞速命中镜像 #' + (newIdx + 1) + '，已更新记录');
                return { value: result.value, idx: newIdx, url: serverUrls[newIdx] };
            }).catch(function() {
                // 竞速全败 → 降级本地
                return localFallback(root, options, transform, validate, logPrefix);
            });
        }

        // 无 raceFastest → 顺序 fallback
        return (function tryNext(i) {
            if (i >= urls.length) {
                return localFallback(root, options, transform, validate, logPrefix);
            }
            return fetch(urls[i].url, { cache: 'no-cache' })
                .then(function(r) {
                    if (!validate(r)) throw new Error('HTTP ' + r.status);
                    return transform(r, urls[i].idx, urls[i].base);
                })
                .then(function(value) {
                    var idx = urls[i].idx;
                    window.CX._fastestServerIdx = idx;
                    try { localStorage.setItem('cx_fastest_mirror', String(idx)); } catch(e) {}
                    console.log(logPrefix, '顺序命中镜像 #' + (idx + 1) + '，已更新记录');
                    return { value: value, idx: idx, url: urls[i].base };
                })
                .catch(function() { return tryNext(i + 1); });
        })(0);
    }

    function localFallback(root, options, transform, validate, logPrefix) {
        var fallbackPath = options.fallbackPath;
        if (!fallbackPath) return Promise.resolve(null);
        var url = root + fallbackPath;
        console.warn(logPrefix, '所有镜像均失败，降级本地:', url);
        return fetch(url, { cache: 'no-cache' })
            .then(function(r) {
                if (!validate(r)) throw new Error('HTTP ' + r.status);
                return transform(r, -1, url);
            })
            .then(function(value) { return { value: value, idx: -1, url: url }; })
            .catch(function() { return null; });
    }

    // ==================== Changelog 缓存（60秒 TTL）====================
    var _changelogCache = { data: null, ts: 0, TTL: 60 * 1000 };
    
    // ==================== 公共工具函数 ====================
    
    // 获取 CapacitorHttp（兼容多种访问方式）
    function getCapacitorHttp() {
        if (!window.Capacitor) return null;
        if (window.Capacitor.CapacitorHttp) return window.Capacitor.CapacitorHttp;
        if (window.Capacitor.Plugins) {
            if (window.Capacitor.Plugins.CapacitorHttp) return window.Capacitor.Plugins.CapacitorHttp;
            if (window.Capacitor.Plugins.Http) return window.Capacitor.Plugins.Http;
        }
        return null;
    }
    
    // 下载文件（返回 Blob）
    async function downloadFile(url, onProgress, options) {
        options = options || {};
        var CapacitorHttp = getCapacitorHttp();
        var startTime = Date.now();
        var blob;

        // 优先使用 fetch + ReadableStream 实现实时进度和速率
        var useStreamingFetch = typeof fetch === 'function';

        if (useStreamingFetch) {
            var request = { method: 'GET', cache: 'no-cache' };
            if (options.controller) request.signal = options.controller.signal;
            var response = await fetch(url, request);
            if (!response.ok) throw new Error('HTTP ' + response.status);

            var contentLength = parseInt(response.headers.get('Content-Length') || '0', 10);
            var reader = response.body ? response.body.getReader() : null;

            if (reader) {
                // 流式读取：实时计算进度和速率
                var chunks = [];
                var receivedLength = 0;
                var lastReportTime = 0;
                var lastReportedBytes = 0;
                var currentSpeed = 0;

                while (true) {
                    var result = await reader.read();
                    if (result.done) break;

                    chunks.push(result.value);
                    receivedLength += result.value.length;

                    var now = Date.now();
                    // 每 500ms 报告一次进度
                    if (onProgress && (now - lastReportTime >= 500 || receivedLength === result.value.length)) {
                        var elapsed = (now - startTime) / 1000;
                        currentSpeed = elapsed > 0 ? Math.round(receivedLength / 1024 / elapsed) : 0;
                        var pct = contentLength > 0 ? Math.min(Math.round(receivedLength / contentLength * 70) + 10, 79) : 10;
                        var downloadedMB = (receivedLength / 1024 / 1024).toFixed(2);
                        var msg = contentLength > 0
                            ? '正在下载... ' + downloadedMB + ' / ' + (contentLength / 1024 / 1024).toFixed(2) + ' MB'
                            : '正在下载... ' + downloadedMB + ' MB';
                        onProgress(msg, pct, currentSpeed, receivedLength);
                        lastReportTime = now;
                        lastReportedBytes = receivedLength;
                    }
                }

                // 确保最后一次字节也被报告
                if (onProgress && receivedLength > lastReportedBytes) {
                    var finalElapsed = (Date.now() - startTime) / 1000;
                    currentSpeed = finalElapsed > 0 ? Math.round(receivedLength / 1024 / finalElapsed) : 0;
                    onProgress('正在下载... ' + (receivedLength / 1024 / 1024).toFixed(2) + ' MB', 79, currentSpeed, receivedLength);
                }

                blob = new Blob(chunks, { type: 'application/vnd.android.package-archive' });

                // 完整性校验：下载大小与 Content-Length 比对
                if (contentLength > 0 && blob.size !== contentLength) {
                    throw new Error('下载不完整: 已下载 ' + blob.size + ' 字节, 期望 ' + contentLength + ' 字节');
                }
            } else {
                // body 不可读，降级为整体读取
                blob = await response.blob();
            }
        } else if (CapacitorHttp) {
            // 无 fetch 环境，降级使用 CapacitorHttp（无实时进度）
            var httpResponse = await CapacitorHttp.get({
                url: url,
                responseType: 'blob',
                connectTimeout: options.connectTimeout || 60000,
                readTimeout: options.readTimeout || 300000,
                headers: options.headers || {}
            });

            if (httpResponse.status !== 200 && httpResponse.status !== 206) {
                throw new Error('HTTP ' + httpResponse.status);
            }

            if (httpResponse.data instanceof Blob) {
                blob = httpResponse.data;
            } else if (typeof httpResponse.data === 'string') {
                var binaryString = atob(httpResponse.data);
                var bytes = new Uint8Array(binaryString.length);
                for (var i = 0; i < binaryString.length; i++) {
                    bytes[i] = binaryString.charCodeAt(i);
                }
                blob = new Blob([bytes], { type: 'application/vnd.android.package-archive' });
            } else {
                throw new Error('未知的响应数据类型');
            }
        } else {
            throw new Error('无可用下载方式');
        }

        // 计算平均速率
        var elapsed = (Date.now() - startTime) / 1000;
        var avgSpeed = elapsed > 0 ? Math.round(blob.size / 1024 / elapsed) : 0;
        if (onProgress) {
            onProgress('下载完成: ' + (blob.size / 1024 / 1024).toFixed(2) + ' MB (平均 ' + formatSpeed(avgSpeed) + ')', 80, avgSpeed, blob.size);
        }

        return blob;
    }
    
    // Blob 转 base64
    async function blobToBase64(blob, onProgress) {
        var arrayBuffer = await blob.arrayBuffer();
        var bytes = new Uint8Array(arrayBuffer);
        var binary = '';
        var chunkSize = 8192;
        
        for (var i = 0; i < bytes.length; i += chunkSize) {
            var chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
            binary += String.fromCharCode.apply(null, chunk);
            if (onProgress && i % (chunkSize * 10) === 0) {
                onProgress(Math.round((i / bytes.length) * 100));
            }
        }
        return btoa(binary);
    }
    
    // 保存文件到 Capacitor Filesystem
    async function saveToFilesystem(filepath, base64Data, directory, checkCancelled) {
        var Filesystem = window.Capacitor.Plugins.Filesystem;
        if (!Filesystem) throw new Error('Filesystem 插件未加载');
        
        var dirPath = filepath.substring(0, filepath.lastIndexOf('/'));
        if (dirPath) {
            try {
                await Filesystem.mkdir({ path: dirPath, directory: directory, recursive: true });
            } catch (e) { }
        }
        
        if (checkCancelled) checkCancelled();
        await Filesystem.writeFile({ path: filepath, data: base64Data, directory: directory, recursive: true });
        if (checkCancelled) checkCancelled();
        var getUriResult = await Filesystem.getUri({ path: filepath, directory: directory });
        return getUriResult.uri;
    }

    // ==================== AppUpdate 对象 ====================

    const AppUpdate = {
        config: {
            versionUrl: null,
            currentVersion: null,
            get mirrors() {
                return (window.CX_SERVERS && window.CX_SERVERS.githubMirrors) || [];
            }
        },
        isCapacitor: false,

        init: function() {
            this.isCapacitor = window.Capacitor && window.Capacitor.isNativePlatform();
            if (!this.isCapacitor) return;
            console.log('[更新] 初始化更新模块');
            this.cleanupOldApks();
            this.loadConfig();
            // 自动检查更新（需用户开启）
            // 不等固定延迟：复用启动时的版本探测，探测完成（含竞速结束）后自动执行
            // 若启动时未探测（如自动检查刚开启），silentCheckUpdate 内部会主动探测一次
            try {
                if (!window.CXHotUpdate && localStorage.getItem('cx_auto_check_update') === '1') {
                    AppUpdate.silentCheckUpdate();
                }
            } catch(e) {}
        },

        // 清理上次更新遗留的 APK 文件（安装完成后重启时执行）
        cleanupOldApks: async function() {
            var Filesystem = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Filesystem;
            if (!Filesystem) return;
            var dirs = [
                { dir: 'EXTERNAL', path: 'Download' },
                { dir: 'CACHE',    path: 'downloads' },
                { dir: 'DATA',     path: 'downloads' }
            ];
            for (var i = 0; i < dirs.length; i++) {
                try {
                    var result = await Filesystem.readdir({ path: dirs[i].path, directory: dirs[i].dir });
                    var files = result && result.files;
                    if (!files) continue;
                    for (var j = 0; j < files.length; j++) {
                        var entry = files[j];
                        var name = typeof entry === 'string' ? entry : (entry && entry.name);
                        if (name && name.endsWith('.apk')) {
                            try {
                                await Filesystem.deleteFile({ path: dirs[i].path + '/' + name, directory: dirs[i].dir });
                                console.log('[更新] 已清理旧 APK:', name);
                            } catch (e) { /* 删除失败忽略 */ }
                        }
                    }
                } catch (e) { /* 目录不存在忽略 */ }
            }
        },

        loadConfig: function() {
            // 优先从 localStorage 读取已缓存的版本号（Capacitor 启动时由 App.getInfo() 写入）
            var self = this;
            var cached = null;
            try { cached = localStorage.getItem('cx_apk_version'); } catch(e) {}
            if (cached) {
                self.config.currentVersion = cached;
                console.log('[更新] 当前版本 (cached):', cached);
                return Promise.resolve();
            }
            // 降级：尝试相对路径 fetch
            return fetch('./app_config.json', { cache: 'no-cache' })
                .then(function(response) {
                    if (!response.ok) throw new Error('HTTP ' + response.status);
                    return response.text();
                })
                .then(function(text) {
                    if (!text || !text.trim()) throw new Error('empty response');
                    var config = JSON.parse(text);
                    self.config.currentVersion = config.version;
                    console.log('[更新] 当前版本:', self.config.currentVersion);
                })
                .catch(function(error) { console.warn('[更新] 加载配置失败（已忽略）:', error.message || error); });
        },

        compareVersion: function(v1, v2) {
            if (v1 === '未知' || v2 === '未知') return null;
            var parts1 = v1.replace('v', '').split('.').map(function(n) { return parseInt(n) || 0; });
            var parts2 = v2.replace('v', '').split('.').map(function(n) { return parseInt(n) || 0; });
            for (var i = 0; i < Math.max(parts1.length, parts2.length); i++) {
                var p1 = parts1[i] || 0, p2 = parts2[i] || 0;
                if (p1 > p2) return 1;
                if (p1 < p2) return -1;
            }
            return 0;
        },

        downloadApk: async function(url, onProgress, onComplete, onError, expectedSize) {
            if (!window.Capacitor || !window.Capacitor.Plugins) {
                if (onError) onError(new Error('非 Capacitor 环境'));
                return;
            }
            
            var Filesystem = window.Capacitor.Plugins.Filesystem;
            if (!Filesystem) {
                if (onError) onError(new Error('Filesystem 插件未加载'));
                return;
            }
            
            var CapacitorHttp = getCapacitorHttp();
            var filename = url.split('/').pop();
            var saveAttempts = [
                { dir: 'EXTERNAL', path: 'Download/' + filename, name: 'Download 目录' },
                { dir: 'CACHE', path: 'downloads/' + filename, name: '缓存目录' },
                { dir: 'DATA', path: 'downloads/' + filename, name: '数据目录' }
            ];
            
            try {
                var blob, downloadUrl;
                var startDownloadTime = Date.now();
                
                // 确定下载 URL：优先使用竞速记录的最快 CF 服务器，失败时清除记录并降级
                var isGitHubUrl = url.indexOf('github.com') !== -1 || url.indexOf('githubusercontent.com') !== -1;
                var CLOUDFLARE_SERVERS = (window.CX_SERVERS && window.CX_SERVERS.cloudflare) || [];
                if (isGitHubUrl) {
                    var fastestIdx = window.CX._fastestServerIdx;
                    // 如果之前竞速有记录且 CF 镜像可用，直接使用最快服务器
                    if (fastestIdx !== undefined && CLOUDFLARE_SERVERS.length > 0 && CLOUDFLARE_SERVERS[fastestIdx]) {
                        var apkFileName = url.split('/').pop();
                        downloadUrl = CLOUDFLARE_SERVERS[fastestIdx] + apkFileName;
                        console.log('[APK下载] 复用竞速结果，跳过测速，直接使用 CF 镜像 #' + (fastestIdx + 1));
                    } else if (CapacitorHttp) {
                        if (onProgress) onProgress('正在选择最快线路...', 0, 0, 0);
                    
                    // 构建测速线路：CF 镜像 + 原始 GitHub URL
                    var downloadSources = [];
                    CLOUDFLARE_SERVERS.forEach(function(cfUrl, i) {
                        var apkFile = url.split('/').pop();
                        downloadSources.push({ name: 'CF 镜像 #' + (i + 1), url: cfUrl + apkFile, serverIdx: i });
                    });
                    downloadSources.push({ name: 'GitHub', url: url, serverIdx: -1 });
                    
                    // 竞速测速：Range GET 前 100KB
                    var testPromises = downloadSources.map(function(source) {
                        return new Promise(function(resolve) {
                            var startTime = Date.now();
                            var timeout = setTimeout(function() {
                                resolve({ source: source, responseTime: Infinity, success: false });
                            }, 5000);
                            
                            CapacitorHttp.get({
                                url: source.url,
                                headers: { 'Range': 'bytes=0-102399' },
                                connectTimeout: 5000,
                                readTimeout: 5000
                            }).then(function(response) {
                                clearTimeout(timeout);
                                var responseTime = Date.now() - startTime;
                                if (response.status === 200 || response.status === 206) {
                                    console.log('[测速]', source.name, ':', responseTime, 'ms');
                                    resolve({ source: source, responseTime: responseTime, success: true });
                                } else {
                                    resolve({ source: source, responseTime: Infinity, success: false });
                                }
                            }).catch(function() {
                                clearTimeout(timeout);
                                resolve({ source: source, responseTime: Infinity, success: false });
                            });
                        });
                    });
                    
                    // 等待最快的源
                    var fastestSource = null, fastestTime = Infinity;
                    var racePromise = Promise.race(testPromises.map(function(p) {
                        return p.then(function(r) { return r.success ? r : new Promise(function(){}); });
                    }));
                    
                    var quickResult = await Promise.race([
                        racePromise,
                        new Promise(function(resolve) { setTimeout(function() { resolve(null); }, 2000); })
                    ]);
                    
                    if (quickResult && quickResult.success) {
                        fastestSource = quickResult.source;
                        fastestTime = quickResult.responseTime;
                    } else {
                        var testResults = await Promise.all(testPromises);
                        testResults.forEach(function(r) {
                            if (r.success && r.responseTime < fastestTime) {
                                fastestTime = r.responseTime;
                                fastestSource = r.source;
                            }
                        });
                    }
                    
                    if (!fastestSource) throw new Error('所有下载线路都不可用');
                    
                    console.log('[APK下载] 测速选择:', fastestSource.name, '(', fastestTime, 'ms)');
                    downloadUrl = fastestSource.url;
                    // 更新最快镜像记录（CF 镜像才更新）
                    if (fastestSource.serverIdx >= 0) {
                        window.CX._fastestServerIdx = fastestSource.serverIdx;
                        try { localStorage.setItem('cx_fastest_mirror', String(fastestSource.serverIdx)); } catch(e) {}
                        console.log('[APK下载] 已更新最快镜像记录: #' + (fastestSource.serverIdx + 1));
                    }
                    } else {
                        // 无最快镜像记录且无 CapacitorHttp，直接用原始 URL
                        downloadUrl = url;
                        console.log('[APK下载] GitHub URL，无测速条件，使用原始链接');
                    }
                } else {
                    downloadUrl = url;
                }
                
                // 下载文件
                console.log('[APK下载] 开始下载:', downloadUrl);
                if (onProgress) onProgress('正在下载...', 10, 0, 0);
                blob = await downloadFile(downloadUrl, onProgress);

                // 完整性校验：比对 version.json 中的 apk_size（如有）
                if (expectedSize && expectedSize > 0 && blob.size !== expectedSize) {
                    throw new Error('APK 大小不匹配: 已下载 ' + blob.size + ' 字节, 期望 ' + expectedSize + ' 字节（可能下载不完整）');
                }

                var downloadTime = ((Date.now() - startDownloadTime) / 1000).toFixed(1);
                console.log('[APK下载] 下载完成:', (blob.size / 1024 / 1024).toFixed(2), 'MB, 耗时:', downloadTime, 's');
                
                if (onProgress) onProgress('下载完成，正在保存...', 80, 0, blob.size);
                
                var base64 = await blobToBase64(blob, function(progress) {
                    if (onProgress) onProgress('正在处理文件 (' + progress + '%)...', 80 + Math.round(progress * 0.1), 0, blob.size);
                });
                
                if (onProgress) onProgress('正在保存到本地...', 90, 0, blob.size);
                
                var fileUri = null, savedDir = null;
                for (var i = 0; i < saveAttempts.length; i++) {
                    try {
                        fileUri = await saveToFilesystem(saveAttempts[i].path, base64, saveAttempts[i].dir);
                        savedDir = saveAttempts[i].name;
                        console.log('[APK下载] 文件已保存到:', savedDir, fileUri);
                        break;
                    } catch (e) {
                        if (i === saveAttempts.length - 1) throw new Error('无法保存文件: ' + e.message);
                    }
                }
                
                if (!fileUri) throw new Error('文件保存失败');
                
                if (onProgress) onProgress('准备安装...', 95, 0, blob.size);
                
                // 安装 APK
                var installed = false;
                var ApkInstaller = window.Capacitor.Plugins && window.Capacitor.Plugins.ApkInstaller;
                
                if (ApkInstaller) {
                    try {
                        if (onProgress) onProgress('打开安装程序...', 98, 0, blob.size);
                        await ApkInstaller.install({ filePath: fileUri });
                        installed = true;
                    } catch (e) {
                        console.error('[APK安装] ApkInstaller 失败:', e);
                    }
                }
                
                if (!installed) {
                    alert('无法自动打开安装器\n\n文件已下载到: ' + savedDir + '\n文件: ' + filename + '\n\n请手动到文件管理器安装');
                }
                
                if (onProgress) onProgress('完成', 100, 0, blob.size);
                if (onComplete) onComplete();
                
            } catch (error) {
                console.error('[APK下载] 失败:', error);
                // 如果使用的是 CF 镜像下载失败，清除最快镜像记录 + 版本缓存，允许后续重新竞速
                if (downloadUrl && CLOUDFLARE_SERVERS.some(function(s) { return downloadUrl.indexOf(s) === 0; })) {
                    console.warn('[APK下载] CF 镜像下载失败，清除最快镜像记录');
                    if (window.CX && window.CX.invalidateFastestMirror) window.CX.invalidateFastestMirror();
                    window.CX._versionPromise = null; // 清版本缓存，下次 getVersionInfo 会重新竞速
                    // 降级到 GitHub 原始 URL 重试一次
                    if (isGitHubUrl && downloadUrl !== url) {
                        console.log('[APK下载] 降级 GitHub 原始 URL 重试');
                        downloadUrl = url;
                        try {
                            if (onProgress) onProgress('镜像失败，切换线路重试...', 10, 0, 0);
                            blob = await downloadFile(downloadUrl, onProgress);
                            // 重试后完整性校验
                            if (expectedSize && expectedSize > 0 && blob.size !== expectedSize) {
                                throw new Error('APK 大小不匹配（重试）: 已下载 ' + blob.size + ' 字节, 期望 ' + expectedSize + ' 字节');
                            }
                            // 重试成功 → 继续后续保存安装流程
                            var downloadTime = ((Date.now() - startDownloadTime) / 1000).toFixed(1);
                            console.log('[APK下载] 重试下载完成:', (blob.size / 1024 / 1024).toFixed(2), 'MB, 耗时:', downloadTime, 's');
                            if (onProgress) onProgress('下载完成，正在保存...', 80, 0, blob.size);
                            var base64 = await blobToBase64(blob, function(progress) {
                                if (onProgress) onProgress('正在处理文件 (' + progress + '%)...', 80 + Math.round(progress * 0.1), 0, blob.size);
                            });
                            if (onProgress) onProgress('正在保存到本地...', 90, 0, blob.size);
                            var fileUri = null, savedDir = null;
                            for (var i = 0; i < saveAttempts.length; i++) {
                                try {
                                    fileUri = await saveToFilesystem(saveAttempts[i].path, base64, saveAttempts[i].dir);
                                    savedDir = saveAttempts[i].name;
                                    break;
                                } catch (e) {
                                    if (i === saveAttempts.length - 1) throw new Error('无法保存文件: ' + e.message);
                                }
                            }
                            if (!fileUri) throw new Error('文件保存失败');
                            if (onProgress) onProgress('准备安装...', 95, 0, blob.size);
                            var installed = false;
                            var ApkInstaller = window.Capacitor.Plugins && window.Capacitor.Plugins.ApkInstaller;
                            if (ApkInstaller) {
                                try {
                                    if (onProgress) onProgress('打开安装程序...', 98, 0, blob.size);
                                    await ApkInstaller.install({ filePath: fileUri });
                                    installed = true;
                                } catch (e) { console.error('[APK安装] ApkInstaller 失败:', e); }
                            }
                            if (!installed) alert('无法自动打开安装器\n\n文件已下载到: ' + savedDir + '\n文件: ' + filename + '\n\n请手动到文件管理器安装');
                            if (onProgress) onProgress('完成', 100, 0, blob.size);
                            if (onComplete) onComplete();
                            return; // 重试成功，提前返回
                        } catch (retryErr) {
                            console.error('[APK下载] GitHub 重试也失败:', retryErr);
                            if (onError) onError(retryErr);
                            return;
                        }
                    }
                }
                if (onError) onError(error);
            }
        }
    };

    // ==================== UI 工具函数 ====================
    
    // 实际运行版本：安装过热更时取热更版本（如 0.8.6），否则取安装包版本（如 0.8.0）。
    // 包更弹窗显示「当前版本」若只取安装包 versionName，0.8.6 用户会看到 0.8.0，以为版本先退回去了
    function preferRunningVersion(apkVersion) {
        try {
            if (window.CXHotUpdate && typeof window.CXHotUpdate.getState === 'function') {
                return Promise.resolve(window.CXHotUpdate.getState()).then(function(st) {
                    var av = (st && st.activeVersion) ? String(st.activeVersion) : '';
                    // 只认正式版号 X.Y.Z；开发版标签（如 0.9.1045-dev.3.abc）留给开发版通道处理，避免版本比较算出乱值
                    return /^\d+\.\d+\.\d+$/.test(av) ? av : apkVersion;
                }).catch(function() { return apkVersion; });
            }
        } catch (e) {}
        return Promise.resolve(apkVersion);
    }

    // 获取当前 APK 版本（异步）
    async function getCurrentApkVersion() {
        var version;
        try {
            var app = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
            if (app) {
                var info = await app.getInfo();
                version = info && info.version;
            }
        } catch (err) { console.warn('获取 Capacitor 版本失败:', err); }
        try {
            if (version) localStorage.setItem('cx_apk_version', version);
            else version = localStorage.getItem('cx_apk_version');
        } catch (err) { console.warn('无法访问安装包版本缓存:', err); }
        // 原生接口和缓存均不可用时，仍可能有正在运行的热更。
        return preferRunningVersion(version || '未知');
    }
    
    // 格式化速率（KB/s 或 MB/s）
    function formatSpeed(speedKB) {
        if (speedKB >= 1024) return (speedKB / 1024).toFixed(1) + ' MB/s';
        return speedKB + ' KB/s';
    }
    
    // APK 下载进度对话框
    function showApkDownloadProgress(message, progress, speed, downloaded) {
        var dialogId = 'apkDownloadProgressDialog';
        var oldDialog = document.getElementById(dialogId);
        if (oldDialog) oldDialog.remove();
        var icon = window.CX_ICON ? window.CX_ICON('upload') : '';

        var html = '<div class="cx-update-overlay" id="' + dialogId + '">';
        html += '<div class="cx-update-dialog">';
        html += '<div class="cx-update-title">' + icon + '正在下载 APK</div>';
        html += '<p class="cx-update-progress-msg" id="apkProgressMessage">' + message + '</p>';

        html += '<p class="cx-update-progress-info" id="apkProgressInfo">';
        if (speed > 0) html += '速度: ' + formatSpeed(speed);
        if (downloaded > 0) {
            if (speed > 0) html += ' | ';
            html += '已下载: ' + (downloaded / 1024 / 1024).toFixed(2) + ' MB';
        }
        html += '</p>';

        html += '<div class="cx-update-progress-bar">';
        html += '<span id="apkProgressBar" style="width: ' + progress + '%;"></span>';
        html += '</div>';

        html += '<p class="cx-update-percent" id="apkProgressPercent">' + progress + '%</p>';
        html += '</div></div>';

        document.body.insertAdjacentHTML('beforeend', html);
        window.CX.lockOverlayScroll(document.getElementById(dialogId));
    }
    
    function updateApkDownloadProgress(message, progress, speed, downloaded) {
        var msgEl = document.getElementById('apkProgressMessage');
        var barEl = document.getElementById('apkProgressBar');
        var pctEl = document.getElementById('apkProgressPercent');
        var infoEl = document.getElementById('apkProgressInfo');
        
        if (msgEl) msgEl.textContent = message;
        if (barEl) barEl.style.width = progress + '%';
        if (pctEl) pctEl.textContent = progress + '%';
        
        if (infoEl) {
            var info = '';
            if (speed > 0) info += '速度: ' + formatSpeed(speed);
            if (downloaded > 0) {
                if (info) info += ' | ';
                info += '已下载: ' + (downloaded / 1024 / 1024).toFixed(2) + ' MB';
            }
            infoEl.textContent = info || ' ';
        }
    }
    
    function closeApkDownloadProgress() {
        var dialog = document.getElementById('apkDownloadProgressDialog');
        if (dialog) dialog.remove();
    }
    
    // 显示 APK 更新对话框
    function showApkUpdateDialog(release, apk, currentVersion, comparison) {
        var latestVersion = release.tag_name;
        var isVersionUnknown = (currentVersion === '未知');
        var iconName = isVersionUnknown ? 'smartphone' : (comparison > 0 ? 'sparkles' : (comparison === 0 ? 'check' : 'smartphone'));
        var titleText = isVersionUnknown ? 'APK 下载' : (comparison > 0 ? '发现新版本' : (comparison === 0 ? '已是最新版本' : '版本信息'));
        var icon = window.CX_ICON ? window.CX_ICON(iconName) : '';

        // 内部 box（外层遮罩由 CX.openDialog 统一创建）
        var html = '<div class="cx-update-dialog">';
        html += '<div class="cx-update-title">' + icon + titleText + '</div>';

        html += '<div class="cx-update-versions">';
        html += '<p style="margin:0 0 10px;">';
        html += '<strong>当前版本：</strong>' + (isVersionUnknown ? '未知' : 'v' + currentVersion) + '<br>';
        html += '<strong>最新版本：</strong>' + latestVersion;
        html += '</p>';

        if (isVersionUnknown) {
            html += '<div class="cx-update-note">';
            html += '无法获取当前版本号，建议下载最新版本';
            html += '</div>';
        } else if (comparison === 0) {
            html += '<div class="cx-update-note">';
            html += '您使用的已经是最新版本';
            html += '</div>';
        } else if (comparison > 0) {
            html += '<div class="cx-update-note">';
            html += '发现新版本，可立即更新';
            html += '</div>';
        } else if (comparison < 0) {
            html += '<div class="cx-update-note">';
            html += '您的版本比最新版本还新（测试版）';
            html += '</div>';
        }

        // 按钮
        var sizeText = apk ? ' (' + (apk.size / 1024 / 1024).toFixed(1) + ' MB)' : '';
        if (isVersionUnknown || comparison > 0) {
            var btnText = isVersionUnknown ? '立即下载' : '立即更新';
            var apkSizeAttr = apk ? apk.size : '';
            html += '<button class="cx-update-btn" onclick="window.AppUpdate.downloadApkWithUI(\'' + apk.browser_download_url + '\'' + (apkSizeAttr ? ', ' + apkSizeAttr : '') + ')">' +
                (window.CX_ICON ? window.CX_ICON('download') : '');
            html += btnText + sizeText;
            html += '</button>';
        } else {
            html += '<button class="cx-update-btn secondary" onclick="window.AppUpdate.downloadApkWithUI(\'' + apk.browser_download_url + '\'' + (apkSizeAttr ? ', ' + apkSizeAttr : '') + ')">' +
                (window.CX_ICON ? window.CX_ICON('download') : '');
            html += '重新下载' + sizeText;
            html += '</button>';
        }

        html += '</div>';
        html += '<button class="cx-update-btn ghost" id="apkUpdateDialogCloseBtn">关闭</button>';
        html += '</div>';

        var dlg = window.CX.openDialog({ id: 'apkUpdateDialog', html: html });
        if (!dlg) return;
        document.getElementById('apkUpdateDialogCloseBtn').addEventListener('click', dlg.close);
    }
    
    // ==================== 公开接口 ====================
    
    AppUpdate.getCurrentVersion = getCurrentApkVersion;
    
    // 带 UI 的下载 APK 函数
    AppUpdate.downloadApkWithUI = function(url, expectedSize) {
        console.log('[APK下载] 开始下载:', url);
        
        if (!window.Capacitor || !window.Capacitor.Plugins) {
            console.log('[APK下载] 非 Capacitor 环境，使用浏览器下载');
            var link = document.createElement('a');
            link.href = url;
            link.download = url.split('/').pop();
            link.style.display = 'none';
            document.body.appendChild(link);
            link.click();
            setTimeout(function() {
                document.body.removeChild(link);
            }, 100);
            return;
        }
        
        if (!window.AppUpdate) {
            alert('AppUpdate 模块未加载');
            return;
        }
        
        showApkDownloadProgress('正在准备下载...', 0, 0, 0);
        
        window.AppUpdate.downloadApk(
            url,
            function(message, progress, speed, downloaded) {
                updateApkDownloadProgress(message, progress, speed, downloaded);
            },
            function() {
                setTimeout(function() {
                    closeApkDownloadProgress();
                }, 500);
            },
            function(error) {
                closeApkDownloadProgress();
                if (confirm('APK 下载失败\n\n' + error.message + '\n\n是否在浏览器中打开下载链接？')) {
                    window.open(url, '_blank');
                }
            },
            expectedSize
        );
    };
    
    // ——————————————————————————————————
    // Changelog 辅助函数
    // ——————————————————————————————————

    // 从服务器 fetch changelog.json，失败时返回 null
    function fetchChangelog(serverUrl) {
        return fetch(serverUrl + 'changelog.json?t=' + Date.now(), { cache: 'no-cache' })
            .then(function(resp) { return resp.ok ? resp.json() : null; })
            .catch(function() { return null; });
    }

    // 智能拉取 changelog.json：先最快镜像直取，失败再竞速重探（带60秒缓存）
    function fetchChangelogRace(serverUrls) {
        // 命中缓存直接返回
        if (_changelogCache.data && Date.now() - _changelogCache.ts < _changelogCache.TTL) {
            return Promise.resolve(_changelogCache.data);
        }
        if (!serverUrls || !serverUrls.length) return Promise.resolve(null);

        var ts = Date.now();
        var pathSuffix = 'changelog.json?t=' + ts;
        return window.CX.smartFetch(serverUrls, pathSuffix, {
            timeout: 8000,
            logPrefix: '[changelog]',
            validate: function(r) { return r && r.ok; },
            transform: function(r) { return r.json(); },
            fallbackPath: 'changelog.json'
        }).then(function(result) {
            if (!result) return null;
            var data = result.value;
            _changelogCache = { data: data, ts: Date.now(), TTL: _changelogCache.TTL };
            return data;
        }).catch(function() { return null; });
    }

    // 筛选 fromVer < v <= toVer 的版本列表，版本号倒序
    function getVersionsBetween(changelog, fromVer, toVer) {
        if (!changelog) return [];
        var from = fromVer.replace('v', '');
        var to = toVer.replace('v', '');
        return Object.keys(changelog).filter(function(v) {
            return AppUpdate.compareVersion(v, from) > 0 && AppUpdate.compareVersion(v, to) <= 0;
        }).sort(function(a, b) {
            var c = AppUpdate.compareVersion(b, a);
            return c > 0 ? -1 : (c < 0 ? 1 : 0);
        });
    }

    // 渲染单版本 changelog HTML
    function renderSingleVersionHtml(version, entry) {
        var html = '<div class="cx-changelog-version">';
        html += '<div class="cx-changelog-head">v' + version;
        if (entry.date) html += '<span class="cx-changelog-date">' + entry.date + '</span>';
        html += '</div>';
        if (entry['new'] && entry['new'].length) {
            html += '<div class="cx-changelog-group new"><span class="cx-changelog-label">新增</span>';
            html += '<ul>';
            entry['new'].forEach(function(item) { html += '<li>' + item + '</li>'; });
            html += '</ul></div>';
        }
        if (entry['opt'] && entry['opt'].length) {
            html += '<div class="cx-changelog-group opt"><span class="cx-changelog-label">优化</span>';
            html += '<ul>';
            entry['opt'].forEach(function(item) { html += '<li>' + item + '</li>'; });
            html += '</ul></div>';
        }
        if (entry['fix'] && entry['fix'].length) {
            html += '<div class="cx-changelog-group fix"><span class="cx-changelog-label">修复</span>';
            html += '<ul>';
            entry['fix'].forEach(function(item) { html += '<li>' + item + '</li>'; });
            html += '</ul></div>';
        }
        html += '</div>';
        return html;
    }

    // 填充对话框 changelog（两面板版本）
    // comparison > 0：更新内容内联区显示 (currentVer, latestVer] 区间
    // 历史版本面板显示 <= currentVer 的版本
    function fillChangelogPanel(dialogId, changelog, currentVer, latestVer, comparison) {
        var clInline    = document.getElementById(dialogId + '-cl-inline');
        var histContent = document.getElementById(dialogId + '-hist-content');
        var histBtn     = document.getElementById(dialogId + '-hist-btn');

        var currentClean = currentVer.replace('v', '');
        var latestClean  = latestVer.replace('v', '');

        // 更新内容内联区（仅 comparison > 0 时填充）
        if (comparison > 0 && clInline) {
            var displayVersions = getVersionsBetween(changelog, currentClean, latestClean);
            if (displayVersions.length > 0) {
                var html = '';
                if (displayVersions.length > 1) {
                    html += '<div class="cx-changelog-intro">本次更新包含以下版本：</div>';
                }
                displayVersions.forEach(function(v) {
                    if (changelog[v]) html += renderSingleVersionHtml(v, changelog[v]);
                });
                clInline.innerHTML = html;
            } else {
                clInline.innerHTML = '<div class="cx-update-loading">暂无更新说明</div>';
            }
            clInline.style.display = 'block';
        }

        // 历史版本面板（<= currentVer），倒序，每次显示 5 条
        var historyVersions = Object.keys(changelog).filter(function(v) {
            return AppUpdate.compareVersion(v, currentClean) <= 0;
        }).sort(function(a, b) {
            return AppUpdate.compareVersion(b, a); // 倒序：最新在前
        });
        if (histContent && historyVersions.length > 0) {
            var _PAGE = 5;
            var _histShown = 0;
            function _renderHistPage() {
                var end = Math.min(_histShown + _PAGE, historyVersions.length);
                var frag = '';
                for (var i = _histShown; i < end; i++) {
                    if (changelog[historyVersions[i]]) frag += renderSingleVersionHtml(historyVersions[i], changelog[historyVersions[i]]);
                }
                _histShown = end;
                var oldMore = histContent.querySelector('.hist-more-btn');
                if (oldMore) histContent.removeChild(oldMore);
                var tmp = document.createElement('div');
                tmp.innerHTML = frag;
                while (tmp.firstChild) histContent.appendChild(tmp.firstChild);
                if (_histShown < historyVersions.length) {
                    var moreBtn = document.createElement('button');
                    moreBtn.className = 'hist-more-btn';
                    moreBtn.className = 'hist-more-btn cx-update-more';
                    moreBtn.textContent = '更多（还有 ' + (historyVersions.length - _histShown) + ' 个版本）';
                    moreBtn.onclick = _renderHistPage;
                    histContent.appendChild(moreBtn);
                }
            }
            _renderHistPage();
            if (histBtn) histBtn.style.display = 'block';
        }
    }

    // 创建通用更新对话框（两面板：主面板 / 历史版本）
    function createUpdateDialog(dialogId, title, statusId, btnId) {
        var icon = window.CX_ICON ? window.CX_ICON('refresh-cw') : '';

        // 内部 box + 两面板（外层遮罩由 CX.openDialog 统一创建）
        var html = '<div class="cx-update-dialog" style="width:min(380px,calc(100vw - 32px));padding:0;">';

        // ── 主面板 ──
        html += '<div id="' + dialogId + '-panel-main" style="display:block;">';
        html += '<div style="padding:20px;">';
        html += '<div class="cx-update-title">' + icon + title + '</div>';
        html += '<div id="' + statusId + '" class="cx-update-status" role="status">正在检查...</div>';
        html += '<button id="' + btnId + '" class="cx-update-btn" style="display:none;">立即更新应用</button>';
        html += '</div>';
        html += '<div style="padding:0 20px 20px;">';
        html += '<div id="' + dialogId + '-cl-inline" class="cx-update-changelog"></div>';
        html += '<button id="' + dialogId + '-hist-btn" class="cx-update-btn secondary" style="display:none;">' +
            (window.CX_ICON ? window.CX_ICON('history') : '') + '历史版本' +
            (window.CX_ICON ? window.CX_ICON('chevron-right') : '') + '</button>';
        html += '<button id="' + dialogId + '-close" class="cx-update-btn ghost">关闭</button>';
        html += '</div></div>'; // end panel-main

        // ── 历史版本面板 ──
        html += '<div id="' + dialogId + '-panel-hist" style="display:none;">';
        html += '<div style="padding:20px 20px 12px;">';
        html += '<div class="cx-update-title" style="margin-bottom:10px;">';
        html += '<button id="' + dialogId + '-hist-back" class="cx-update-back">' +
            (window.CX_ICON ? window.CX_ICON('arrow-left') : '') + '返回</button>';
        html += '<span style="margin-left:auto;">历史版本</span></div>';
        html += '</div>';
        html += '<div id="' + dialogId + '-hist-content" class="cx-update-changelog" style="display:block;max-height:calc(80vh - 88px);margin:0 20px 20px;"></div>';
        html += '</div>'; // end panel-hist

        html += '</div>'; // end box

        var dlg = window.CX.openDialog({ id: dialogId, html: html });
        if (!dlg) return function() {};

        // ── 面板切换 ──
        var _panel = 'main';

        function _show(name) {
            ['main', 'hist'].forEach(function(p) {
                var el = document.getElementById(dialogId + '-panel-' + p);
                if (el) el.style.display = (p === name) ? 'block' : 'none';
            });
            _panel = name;
            var target = document.getElementById(dialogId + (name === 'main' ? '-hist-btn' : '-hist-back'));
            if (target) target.focus();
        }

        // 进入子面板：向 CX.backStack 注册一条「回主面板」回调
        function _navTo(name) {
            function backToMain() { _show('main'); }
            backToMain.dialogMask = dlg.mask;
            window.CX.backStack.push(backToMain);
            _show(name);
        }

        // 关闭对话框：若在子面板先消耗子面板 backStack 记录，再调 openDialog 的 close
        function _close() {
            if (_panel !== 'main') window.CX.backStack.pop();
            dlg.close();
        }

        // 绑定按钮事件
        var el;
        el = document.getElementById(dialogId + '-hist-btn');
        if (el) el.onclick = function() { _navTo('hist'); };
        el = document.getElementById(dialogId + '-hist-back');
        if (el) el.onclick = function() { history.back(); };
        el = document.getElementById(dialogId + '-close');
        if (el) el.onclick = _close;

        return _close;
    }
    
    // 处理版本比较结果并更新 UI
    function handleVersionComparison(statusEl, btnEl, comparison, currentVersion, latestVersion, sizeText, downloadUrl, expectedSize) {
        var currentClean = currentVersion.replace('v', '');
        var latestClean = latestVersion.replace('v', '');
        
        if (comparison > 0) {
            statusEl.innerHTML = '<strong>发现新版本</strong><br>当前: v' + currentClean + '<br>最新: v' + latestClean + sizeText;
            btnEl.style.display = 'block';
            btnEl.textContent = '立即更新' + sizeText;
            btnEl.onclick = function() {
                console.log('[APK更新] 开始下载:', downloadUrl);
                AppUpdate.downloadApkWithUI(downloadUrl, expectedSize);
            };
        } else if (comparison === 0) {
            statusEl.innerHTML = '<strong>已是最新版本</strong><br>版本: v' + currentClean;
            btnEl.style.display = 'block';
            btnEl.textContent = '重新下载' + sizeText;
            btnEl.onclick = function() {
                console.log('[APK更新] 重新下载:', downloadUrl);
                AppUpdate.downloadApkWithUI(downloadUrl, expectedSize);
            };
        } else if (comparison === null) {
            statusEl.innerHTML = '<strong>无法比较版本</strong><br>当前: ' + currentVersion + '<br>最新: v' + latestClean;
            btnEl.style.display = 'block';
            btnEl.textContent = '下载最新版' + sizeText;
            btnEl.onclick = function() {
                console.log('[APK更新] 下载最新版:', downloadUrl);
                AppUpdate.downloadApkWithUI(downloadUrl, expectedSize);
            };
        } else {
            statusEl.innerHTML = '当前: v' + currentClean + '<br>远程: v' + latestClean;
        }
    }
    
    // Cloudflare 更新检查
    AppUpdate.showCloudflareUpdateDialog = function(options) {
        // 热更容器：统一走 CXHotUpdate 检查（用户确认后再更新）；forceLegacy 用于用户确认后的整包更新
        if (window.CXHotUpdate && !(options && options.forceLegacy)) {
            if (typeof window.CXHotUpdate.checkForUpdates === 'function') {
                window.CXHotUpdate.checkForUpdates({ manual: true });
            }
            return;
        }
        var CLOUDFLARE_SERVERS = (window.CX_SERVERS && window.CX_SERVERS.cloudflare) || [];
        
        console.log('[更新检查] 显示 Cloudflare 更新对话框');
        
        createUpdateDialog('cloudflareUpdateDialog', '检查更新', 'cfCheckStatus', 'cfUpdateBtn');
        
        var statusEl = document.getElementById('cfCheckStatus');
        var btnEl = document.getElementById('cfUpdateBtn');
        
        if (!statusEl || !btnEl) {
            console.error('[更新检查] 找不到状态元素');
            return;
        }
        
        getCurrentApkVersion().then(function(currentVersion) {
            statusEl.innerHTML = '当前版本: ' + currentVersion + '<br>正在检查远程版本...';

            // 使用全局版本信息缓存，避免重复请求 version.json
            if (!window.CX || !window.CX.getVersionInfo) {
                statusEl.innerHTML = '版本检查工具未加载';
                return;
            }

            // 手动检查 = 强制重新探测：清除会话缓存，避免复用启动时降级本地/失败的旧结果
            window.CX._versionPromise = null;

            return window.CX.getVersionInfo().then(function(versionInfo) {
                if (!versionInfo) {
                    statusEl.innerHTML = '所有服务器均无法访问';
                    return;
                }
                // 找到命中服务器的 URL（用于拼接 APK 下载路径）
                var fastestIdx = window.CX._fastestServerIdx;
                var serverUrl = (fastestIdx !== undefined && CLOUDFLARE_SERVERS[fastestIdx])
                    ? CLOUDFLARE_SERVERS[fastestIdx]
                    : (CLOUDFLARE_SERVERS[0] || '');
                console.log('[更新检查] 使用镜像 #' + (fastestIdx !== undefined ? fastestIdx + 1 : 1));

                var latestVersion = versionInfo.apk_version || versionInfo.version || '未知';
                var apkFile = versionInfo.apk_file || ('TeHui-v' + latestVersion + '.apk');
                var apkSize = versionInfo.apk_size;
                var currentVersionClean = currentVersion.replace('v', '');
                var latestVersionClean = latestVersion.replace('v', '');

                var downloadUrl = serverUrl + apkFile;
                var comparison = AppUpdate.compareVersion(latestVersionClean, currentVersionClean);
                var sizeText = apkSize ? ' (' + (apkSize / 1024 / 1024).toFixed(1) + ' MB)' : '';

                handleVersionComparison(statusEl, btnEl, comparison, currentVersion, latestVersion, sizeText, downloadUrl, apkSize);

                // 发现新版本时预显示 changelog 加载占位
                if (comparison > 0) {
                    var clInline = document.getElementById('cloudflareUpdateDialog-cl-inline');
                    if (clInline) {
                        clInline.style.display = 'block';
                        clInline.innerHTML = '<div class="cx-update-loading">正在加载更新内容...</div>';
                    }
                }

                // 并行获取 changelog（也使用缓存），不阻塞主流程
                fetchChangelogRace(CLOUDFLARE_SERVERS).then(function(changelog) {
                    if (changelog) fillChangelogPanel('cloudflareUpdateDialog', changelog, currentVersion, latestVersion, comparison);
                });
            }).catch(function(error) {
                statusEl.innerHTML = '所有服务器均无法访问';
                console.error('[更新检查] 所有服务器均失败:', error.message);
            });
        }).catch(function(error) {
            console.error('[更新检查] 失败:', error);
            if (statusEl.innerHTML.indexOf('检查失败') === -1) {
                statusEl.innerHTML = '检查失败: ' + error.message;
            }
        });
    };
    
    // GitHub 更新检查
    AppUpdate.showGitHubUpdateDialog = function() {
        var GITHUB_API_URL = (window.CX_SERVERS && window.CX_SERVERS.githubApi) || '';
        if (!GITHUB_API_URL) { console.error('[\u66f4\u65b0\u68c0\u67e5] githubApi \u672a\u914d\u7f6e'); return; }
        
        console.log('[更新检查] 显示 GitHub 更新对话框');
        
        createUpdateDialog('githubUpdateDialog', '检查更新 (GitHub)', 'ghCheckStatus', 'ghUpdateBtn');
        
        var statusEl = document.getElementById('ghCheckStatus');
        var btnEl = document.getElementById('ghUpdateBtn');
        
        if (!statusEl || !btnEl) {
            console.error('[更新检查] 找不到状态元素');
            return;
        }
        
        getCurrentApkVersion().then(function(currentVersion) {
            statusEl.innerHTML = '当前版本: ' + currentVersion + '<br>正在检查远程版本...';
            
            return fetch(GITHUB_API_URL)
                .then(function(response) {
                    if (!response.ok) throw new Error('HTTP ' + response.status);
                    return response.json();
                })
                .then(function(release) {
                    var apk = release.assets.find(function(a) {
                        return a.name.endsWith('.apk');
                    });
                    
                    if (!apk) {
                        statusEl.innerHTML = '未找到 APK 文件';
                        return;
                    }
                    
                    var latestVersion = release.tag_name;
                    var comparison = AppUpdate.compareVersion(latestVersion.replace('v', ''), currentVersion.replace('v', ''));
                    var sizeText = ' (' + (apk.size / 1024 / 1024).toFixed(1) + ' MB)';

                    handleVersionComparison(statusEl, btnEl, comparison, currentVersion, latestVersion, sizeText, apk.browser_download_url, apk.size);

                    // 发现新版本时预显示 changelog 加载占位
                    if (comparison > 0) {
                        var clInline = document.getElementById('githubUpdateDialog-cl-inline');
                        if (clInline) {
                            clInline.style.display = 'block';
                            clInline.innerHTML = '<div class="cx-update-loading">正在加载更新内容...</div>';
                        }
                    }

                    // 从 Cloudflare 服务器获取 changelog（GitHub API 不提供，使用 raceFastest 并发竞速）
                    var CL_SERVERS = (window.CX_SERVERS && window.CX_SERVERS.cloudflare) || [];
                    fetchChangelogRace(CL_SERVERS).then(function(changelog) {
                        if (changelog) fillChangelogPanel('githubUpdateDialog', changelog, currentVersion, latestVersion, comparison);
                    }).catch(function() {});
                });
        }).catch(function(error) {
            console.error('[更新检查] 失败:', error);
            statusEl.innerHTML = '检查失败: ' + error.message;
        });
    };
    
    // PWA 更新检查对话框
    AppUpdate.showPwaUpdateDialog = function(options) {
        // 热更容器：内容与应用壳由 CXHotUpdate 管理，不再走旧的全量缓存更新流程
        if (window.CXHotUpdate && !(options && options.forceLegacy)) {
            var hotStatus = (options && options.statusEl) || null;
            if (typeof window.CXHotUpdate.checkForUpdates === 'function') {
                window.CXHotUpdate.checkForUpdates({ manual: true, statusEl: hotStatus });
            }
            return;
        }
        var root = (options && options.root) || './';
        var extStatusEl = (options && options.statusEl) || null;

        console.log('[更新检查] 显示 PWA 更新对话框');

        var closeDialog = createUpdateDialog('pwaUpdateDialog', '检查更新', 'pwaCheckStatus', 'pwaUpdateBtn');

        var statusEl = document.getElementById('pwaCheckStatus');
        var btnEl    = document.getElementById('pwaUpdateBtn');
        if (!statusEl || !btnEl) return;

        var currentVersion = '';
        try { currentVersion = localStorage.getItem('cx_pwa_version') || ''; } catch(e) {}

        statusEl.innerHTML = (currentVersion ? '当前版本: v' + currentVersion + '<br>' : '') + '正在检查远程版本...';

        // 手动检查 = 强制重新探测：清除会话缓存，避免复用启动时降级本地/失败的旧结果
        if (window.CX) window.CX._versionPromise = null;

        // 复用全局版本缓存，避免重复请求 version.json
        var versionPromise = (window.CX && window.CX.getVersionInfo)
            ? window.CX.getVersionInfo()
            : fetch(root + 'version.json?t=' + Date.now(), { cache: 'no-cache' })
                .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });

        versionPromise
            .then(function(v) {
                if (!v) { statusEl.innerHTML = '版本信息获取失败'; return; }
                var remoteVersion = v.version || v.apk_version;
                if (!remoteVersion) throw new Error('版本信息缺少版本号');
                var comparison = currentVersion
                    ? AppUpdate.compareVersion(remoteVersion, currentVersion)
                    : 1; // 无本地版本 = 视为有更新

                if (comparison <= 0 && currentVersion) {
                    // 已是最新
                    statusEl.innerHTML = '<strong>已是最新版本</strong><br>版本: v' + remoteVersion;
            if (extStatusEl) { extStatusEl.textContent = '已是最新版本 v' + remoteVersion; extStatusEl.className = 'cache-status success'; }
                    btnEl.style.display = 'block';
                    btnEl.textContent = '强制重新加载';
                } else {
                    // 有新版本
                    var currentClean = (currentVersion || '').replace('v', '');
                    var remoteClean  = remoteVersion.replace('v', '');
                    statusEl.innerHTML = '<strong>发现新版本</strong><br>' +
                        (currentClean ? '当前: v' + currentClean + '<br>' : '') +
                        '最新: v' + remoteClean;
                    if (extStatusEl) { extStatusEl.textContent = '发现新版本 v' + remoteVersion; extStatusEl.className = 'cache-status'; }

                    // 预显示 changelog 加载占位
                    var clInline = document.getElementById('pwaUpdateDialog-cl-inline');
                    if (clInline) {
                        clInline.style.display = 'block';
                        clInline.innerHTML = '<div class="cx-update-loading">正在加载更新内容...</div>';
                    }

                    btnEl.style.display = 'block';
                    btnEl.textContent = '立即更新';
                }
                btnEl.onclick = function() {
                    if (!window.CX || !window.CX.refreshPwaCache) {
                        statusEl.textContent = '无法启动更新，请重新打开应用后重试';
                        return;
                    }
                    closeDialog();
                    window.CX.refreshPwaCache(remoteVersion);
                };

                // 异步填充 changelog，不阻塞主流程
                fetchChangelog(root).then(function(changelog) {
                    if (changelog) fillChangelogPanel('pwaUpdateDialog', changelog, currentVersion || '0', remoteVersion, comparison);
                });
            })
            .catch(function(e) {
            statusEl.innerHTML = '检查失败: ' + e.message;
                if (extStatusEl) { extStatusEl.textContent = '检查失败：' + e.message; extStatusEl.className = 'cache-status error'; }
            });
    };

    // ── 静默后台检查更新（自动检查更新偏好设置开启时调用）────────────
    AppUpdate.silentCheckUpdate = function() {
        // 热更容器：自动检查由 CXHotUpdate.checkForUpdates 统一管理，不再重复请求
        if (window.CXHotUpdate) return;
        // 同会话已弹过则跳过
        try { if (sessionStorage.getItem('cx_update_toast_shown')) return; } catch(e) {}

        // 服务器不可达时跳过自动检查
        if (window.CX_SERVERS_REACHABLE === false) {
            console.log('[更新] 服务器不可达，跳过自动检查更新');
            return;
        }

        // 等待启动时的版本探测结束（复用其结果，不重复请求）：
        // 启动时 index.html 已调用 getVersionInfo 发起镜像竞速（最长 10s），
        // 这里等它 settle 后读取最新版本即可，避免与竞速抢跑或重复探测。
        // 若启动时未探测（如自动检查刚开启），getVersionInfo 会主动探测一次。
        var versionPromise = (window.CX && window.CX.getVersionInfo)
            ? window.CX.getVersionInfo()
            : Promise.resolve(null);

        var isCapacitor = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
        var isStandalone = (window.navigator.standalone === true) ||
                           (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches ||
                                                  window.matchMedia('(display-mode: fullscreen)').matches ||
                                                  window.matchMedia('(display-mode: minimal-ui)').matches));

        if (isCapacitor) {
            // Capacitor：等待版本探测结果
            var CLOUDFLARE_SERVERS = (window.CX_SERVERS && window.CX_SERVERS.cloudflare) || [];
            if (!CLOUDFLARE_SERVERS.length) return;
            getCurrentApkVersion().then(function(currentVersion) {
                versionPromise.then(function(versionInfo) {
                    if (!versionInfo) return;
                    var latest = versionInfo.apk_version || versionInfo.version || '';
                    if (!latest) return;
                    var cmp = AppUpdate.compareVersion(latest.replace('v', ''), currentVersion.replace('v', ''));
                    if (cmp > 0) showUpdateToast(latest, 'capacitor');
                }).catch(function() {});
            }).catch(function() {});
        } else if (isStandalone) {
            // PWA standalone：等待版本探测结果
            var currentPwa = '';
            try { currentPwa = localStorage.getItem('cx_pwa_version') || ''; } catch(e) {}
            versionPromise
                .then(function(v) {
                    if (!v) return;
                    var latest = v.version || v.apk_version || '';
                    if (!latest) return;
                    var cmp = currentPwa
                        ? AppUpdate.compareVersion(latest, currentPwa)
                        : 1;
                    if (cmp > 0) showUpdateToast(latest, 'pwa');
                }).catch(function() {});
        }
    };

    // ── 更新 toast 横幅（顶部非阻塞提示）────────────────────────────
    function showUpdateToast(version, type) {
        try { if (sessionStorage.getItem('cx_update_toast_shown')) return; } catch(e) {}
        try { sessionStorage.setItem('cx_update_toast_shown', '1'); } catch(e) {}

        if (document.getElementById('cxUpdateToast')) return;

        var toast = document.createElement('div');
        toast.id = 'cxUpdateToast';
        toast.className = 'cx-update-toast';
        toast.innerHTML =
            '<span class="cx-update-toast-text">' + (window.CX_ICON ? window.CX_ICON('sparkles') : '') + ' 发现新版本 v' + version + '</span>' +
            '<button class="cx-update-toast-action" id="cxUpdateToastAction">查看详情</button>' +
            '<button class="cx-update-toast-close" id="cxUpdateToastClose" aria-label="关闭">' +
                (window.CX_ICON ? window.CX_ICON('x') : '') + '</button>';
        document.body.appendChild(toast);

        function dismiss() {
            toast.style.transition = 'opacity .3s, transform .3s';
            toast.style.opacity = '0';
            toast.style.transform = 'translateY(-100%)';
            setTimeout(function() { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 350);
        }

        document.getElementById('cxUpdateToastClose').addEventListener('click', dismiss);
        document.getElementById('cxUpdateToastAction').addEventListener('click', function() {
            dismiss();
            if (type === 'capacitor') {
                if (window.AppUpdate && window.AppUpdate.showCloudflareUpdateDialog) {
                    window.AppUpdate.showCloudflareUpdateDialog();
                }
            } else {
                var root = window.CX_ROOT || './';
                if (window.AppUpdate && window.AppUpdate.showPwaUpdateDialog) {
                    window.AppUpdate.showPwaUpdateDialog({ root: root });
                }
            }
        });

        // 5s 后自动消失
        setTimeout(dismiss, 5000);
    }

    // 初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function() { AppUpdate.init(); });
    } else {
        AppUpdate.init();
    }

    // PWA standalone 页面无 AppUpdate.init 启动路径，补充自动检查
    (function() {
        var isCapacitor = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
        if (isCapacitor || window.CXHotUpdate) return; // v3 统一热更接管自动检查
        var isStandalone = (window.navigator.standalone === true) ||
                           (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches ||
                                                  window.matchMedia('(display-mode: fullscreen)').matches ||
                                                  window.matchMedia('(display-mode: minimal-ui)').matches));
        if (!isStandalone) return;
        try {
            if (localStorage.getItem('cx_auto_check_update') === '1') {
                // 不等固定延迟：复用启动时的版本探测，探测完成（含竞速结束）后自动执行
                AppUpdate.silentCheckUpdate();
            }
        } catch(e) {}
        // 处理 index.html 中在 app-update.js 加载前设置的待处理更新通知（用 toast 替代直接弹框）
        if (window.__cxPwaUpdateReady) {
            window.__cxPwaUpdateReady = false;
            try { sessionStorage.removeItem('cx_update_toast_shown'); } catch(e) {}
            setTimeout(function() {
                AppUpdate.silentCheckUpdate();
            }, 300);
        }
    })();

    // ==================== 开发版 APK（GitHub 直链 + 镜像，跳过正式站 CF 镜像） ====================
    function _devDownloadSources(url, mirrors) {
        var list = [];
        function add(u) { if (u && list.indexOf(u) === -1) list.push(u); }
        add(url);
        (mirrors || []).forEach(function(m) {
            var mm = String(m || '');
            if (!mm) return;
            if (!/\/$/.test(mm)) mm += '/';
            add(mm + url);
        });
        return list;
    }

    async function _devRankSources(sources) {
        var CapacitorHttp = getCapacitorHttp();
        if (!CapacitorHttp || sources.length <= 1) return sources.slice();
        var results = await Promise.all(sources.map(function(u, i) {
            var st = Date.now();
            return new Promise(function(resolve) {
                var timer = setTimeout(function() { resolve({ i: i, ok: false, ms: Infinity }); }, 5000);
                CapacitorHttp.get({ url: u, headers: { 'Range': 'bytes=0-102399' }, connectTimeout: 5000, readTimeout: 5000 })
                    .then(function(resp) { clearTimeout(timer); resolve({ i: i, ok: !!resp && (resp.status === 200 || resp.status === 206), ms: Date.now() - st }); })
                    .catch(function() { clearTimeout(timer); resolve({ i: i, ok: false, ms: Infinity }); });
            });
        }));
        var ok = results.filter(function(r) { return r.ok; }).sort(function(a, b) { return a.ms - b.ms; });
        var okSet = {};
        ok.forEach(function(r) { okSet[r.i] = true; });
        var ranked = ok.map(function(r) { return sources[r.i]; });
        sources.forEach(function(u, i) { if (!okSet[i]) ranked.push(u); });
        return ranked;
    }

    async function _devSha256Hex(blob) {
        var bytes;
        try {
            bytes = new Uint8Array(await blob.arrayBuffer());
        } catch (e) { return ''; }
        try {
            if (window.crypto && window.crypto.subtle && typeof window.crypto.subtle.digest === 'function') {
                var buf = await window.crypto.subtle.digest('SHA-256', bytes);
                var arr = new Uint8Array(buf), hex = '';
                for (var i = 0; i < arr.length; i++) { var h = arr[i].toString(16); hex += h.length === 1 ? '0' + h : h; }
                return hex;
            }
        } catch (e) {}
        try {
            if (window.CXHotUpdate && window.CXHotUpdate._internal && typeof window.CXHotUpdate._internal.sha256Hex === 'function') {
                return await window.CXHotUpdate._internal.sha256Hex(bytes);
            }
            if (window.CXHotUpdate && window.CXHotUpdate._internal && typeof window.CXHotUpdate._internal.sha256Pure === 'function') {
                return window.CXHotUpdate._internal.sha256Pure(bytes);
            }
        } catch (e) {}
        return '';
    }

    // 返回键、遮罩、取消按钮都由宿主对话框统一关闭。只允许取消到交给系统安装器之前。
    function openDevApkProgress() {
        var controller, cancelWait, cancelled = false, finished = false;
        var stop = new Promise(function(resolve) { cancelWait = resolve; });
        var dialog = window.CX.openDialog({
            id: 'devApkProgress',
            html: '<div class="cx-dialog" role="dialog" aria-label="下载开发版安装包" style="padding:20px;box-sizing:border-box;max-height:85vh;overflow-y:auto;text-align:center;">' +
                '<strong>下载开发版安装包</strong><p role="status">正在选择下载线路...</p>' +
                '<progress max="100" value="5" style="width:100%"></progress><div data-info></div>' +
                '<button type="button" style="margin-top:12px;min-height:44px;width:100%;color:inherit;background:transparent;border:1px solid currentColor;border-radius:8px;">取消下载</button></div>',
            onClose: function() {
                if (finished) return;
                cancelled = true;
                cancelWait();
                if (controller) controller.abort();
            }
        });
        if (!dialog) throw new Error('已有开发版安装包正在下载');
        dialog.mask.querySelector('button').addEventListener('click', function(e) {
            e.stopPropagation();
            if (!cancelled && !finished) dialog.close();
        });
        function checkCancelled() { if (cancelled) throw new Error('已取消下载'); }
        return {
            checkCancelled: checkCancelled,
            isCancelled: function() { return cancelled; },
            newRequest: function() {
                controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
                return { controller: controller };
            },
            // 原生测速等接口不支持中断，取消后忽略迟到的结果。
            wait: async function(task) {
                var value = await Promise.race([task, stop]);
                checkCancelled();
                return value;
            },
            update: function(message, pct, speed, bytes) {
                if (cancelled || finished) return;
                dialog.mask.querySelector('p').textContent = message;
                dialog.mask.querySelector('progress').value = pct;
                dialog.mask.querySelector('[data-info]').textContent = pct + '%' +
                    (bytes ? ' · ' + (bytes / 1048576).toFixed(2) + ' MB' : '') +
                    (speed ? ' · ' + Math.round(speed) + ' KB/s' : '');
            },
            finish: function() {
                if (cancelled || finished) return;
                finished = true;
                dialog.close();
            }
        };
    }

    AppUpdate.downloadDevApk = async function(meta, opts) {
        opts = opts || {};
        if (!meta || !opts.url) { alert('开发版安装包地址无效'); return { status: 'error', error: '开发版安装包地址无效' }; }
        // 清单来自远端，不能把目录或编码后的分隔符传给原生文件系统。
        var filename = meta.file || opts.url.split(/[?#]/)[0].split('/').pop();
        if (typeof filename !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.apk$/i.test(filename)) {
            alert('开发版安装包文件名无效');
            return { status: 'error', error: '开发版安装包文件名无效' };
        }
        var mirrors = opts.mirrors || ((window.CX_SERVERS && window.CX_SERVERS.githubMirrors) || []);
        if (!window.Capacitor || !window.Capacitor.Plugins) {
            var link = document.createElement('a');
            link.href = opts.url;
            link.download = filename;
            link.style.display = 'none';
            document.body.appendChild(link);
            link.click();
            setTimeout(function() { document.body.removeChild(link); }, 100);
            return { status: 'done' };
        }
        var Filesystem = window.Capacitor.Plugins.Filesystem;
        if (!Filesystem) { alert('Filesystem 插件未加载'); return { status: 'error', error: 'Filesystem 插件未加载' }; }
        var saveAttempts = [
            { dir: 'EXTERNAL', path: 'Download/' + filename, name: 'Download 目录' },
            { dir: 'CACHE', path: 'downloads/' + filename, name: '缓存目录' },
            { dir: 'DATA', path: 'downloads/' + filename, name: '数据目录' }
        ];
        var progress;
        try {
            progress = openDevApkProgress();
            var sources = await progress.wait(_devRankSources(_devDownloadSources(opts.url, mirrors)));
            var blob = null, lastErr = null;
            for (var i = 0; i < sources.length; i++) {
                try {
                    progress.checkCancelled();
                    progress.update(i > 0 ? ('线路下载或校验失败，切换线路（' + (i + 1) + '/' + sources.length + '）...') : '正在下载开发版安装包...', 10, 0, 0);
                    var candBlob = await progress.wait(downloadFile(sources[i], progress.update, progress.newRequest()));
                    if (!candBlob) throw new Error('下载结果为空');
                    if (meta.size && candBlob.size !== meta.size) throw new Error('APK 大小不匹配: 已下载 ' + candBlob.size + ' 字节, 期望 ' + meta.size + ' 字节');
                    if (meta.sha256) {
                        var candSha = await progress.wait(_devSha256Hex(candBlob));
                        if (!candSha || candSha !== String(meta.sha256).toLowerCase()) throw new Error('APK 校验失败（sha256 不匹配）');
                    }
                    blob = candBlob;
                    lastErr = null;
                    break;
                } catch (e) {
                    progress.checkCancelled();
                    lastErr = e;
                    blob = null;
                    console.warn('[开发版APK下载] 线路失败:', sources[i], e && e.message ? e.message : e);
                }
            }
            if (!blob) throw (lastErr || new Error('所有下载线路都失败'));
            progress.update('下载完成，正在保存...', 80, 0, blob.size);
            var base64 = await progress.wait(blobToBase64(blob, function(pct) {
                progress.update('正在处理文件 (' + pct + '%)...', 80 + Math.round(pct * 0.1), 0, blob.size);
            }));
            progress.update('正在保存到本地...', 90, 0, blob.size);
            var fileUri = null, savedDir = null;
            for (var s = 0; s < saveAttempts.length; s++) {
                try {
                    progress.checkCancelled();
                    fileUri = await saveToFilesystem(saveAttempts[s].path, base64, saveAttempts[s].dir, progress.checkCancelled);
                    savedDir = saveAttempts[s].name;
                    break;
                } catch (e) {
                    progress.checkCancelled();
                    if (s === saveAttempts.length - 1) throw new Error('无法保存文件: ' + e.message);
                }
            }
            progress.checkCancelled();
            if (!fileUri) throw new Error('文件保存失败');
            progress.finish();
            var installed = false;
            var ApkInstaller = window.Capacitor.Plugins && window.Capacitor.Plugins.ApkInstaller;
            if (ApkInstaller) {
                try {
                    await ApkInstaller.install({ filePath: fileUri });
                    installed = true;
                } catch (e) { console.error('[APK安装] ApkInstaller 失败:', e); }
            }
            if (!installed) alert('无法自动打开安装器\n\n文件已下载到: ' + savedDir + '\n文件: ' + filename + '\n\n请手动到文件管理器安装');
            return { status: 'done' };
        } catch (error) {
            if (progress && progress.isCancelled()) return { status: 'cancelled' };
            console.error('[开发版APK下载] 失败:', error);
            var message = error && error.message ? error.message : '未知错误';
            alert('开发版安装包下载失败\n\n' + message);
            return { status: 'error', error: message };
        } finally {
            if (progress) progress.finish();
        }
    };

    window.AppUpdate = AppUpdate;
})();
