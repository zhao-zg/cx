/**
 * Service Worker for 特会信息合集
 * 纯路由版：不管理版本，缓存生命周期由安装对话框负责
 */

const CACHE_NAME = 'cx-main';
const SCOPE = self.registration.scope;
const SCOPE_PATH = new URL(SCOPE).pathname;
const HOT_META_CACHE = 'hot-meta';
const HOT_META_KEY = 'https://hot.local/meta';
// 只合并并发读取，不跨请求保留旧值；即使刷新早于消息送达也能读到新桶。
let pendingHotMeta = null;
async function readHotMeta(force) {
  if (!force && pendingHotMeta) return pendingHotMeta;
  const pending = (async () => {
    try {
      const cache = await caches.open(HOT_META_CACHE);
      const res = await cache.match(HOT_META_KEY);
      return res ? await res.json() : null;
    } catch (e) { return null; }
  })();
  pendingHotMeta = pending;
  try { return await pending; }
  finally { if (pendingHotMeta === pending) pendingHotMeta = null; }
}

function activeHotCacheFromMeta(meta) {
  if (!meta || meta.app !== 'cx' || !meta.activeVersion) return '';
  const name = 'hot-' + meta.app + '-' + meta.activeVersion;
  if (meta.activeCache == null) return name;
  return meta.activeCache === name || meta.activeCache === name + '-alt' ? meta.activeCache : '';
}

const CONFIG = {
  TIMEOUT: 5000,
  CACHEABLE_TYPES: ['basic', 'cors']
};

// --------------------------------------------------------------------------
// 1. 生命周期
// --------------------------------------------------------------------------

self.addEventListener('install', event => {
  // 无需预缓存；缓存由安装对话框管理
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

// --------------------------------------------------------------------------
// 2. URL 规范化 (处理中文路径)
// --------------------------------------------------------------------------

function normalizeUrl(urlStr) {
  try {
    let url = new URL(urlStr);
    let decodedPath = decodeURIComponent(url.pathname);
    
    if (decodedPath.endsWith('/index.html')) {
      decodedPath = decodedPath.slice(0, -10);
    }
    
    // 目录补全斜杠
    if (!decodedPath.split('/').pop().includes('.') && !decodedPath.endsWith('/')) {
      decodedPath += '/';
    }

    return url.origin + decodedPath;
  } catch (e) {
    return urlStr;
  }
}

// --------------------------------------------------------------------------
// 3. 请求拦截
// --------------------------------------------------------------------------

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  const request = event.request;
  // 热更发布文件（release/manifest）始终走网络，不缓存
  try {
    const url = new URL(request.url);
    if (url.pathname.indexOf('/hot/') !== -1) return;
    // 禁用 HTTP 缓存可能将 no-cache 改写为 reload，热更下载仍必须直连网络。
    if (request.mode !== 'navigate' && url.searchParams.get('__hot') === '1') return;
  } catch (e) {}
  const normalizedUrl = normalizeUrl(request.url);
  const path = request.url.startsWith(SCOPE) ? new URL(request.url).pathname.slice(SCOPE_PATH.length) : null;
  // 旧 /app/ scope PWA 迁移：普通资源一律不拦截；
  // 但旧桌面图标（start_url 仍指向 /app/）离线导航时必须给出跳回根入口的过渡页，
  // 否则会直接走网络报 ERR_INTERNET_DISCONNECTED（根入口由本 SW 的缓存壳承接）。
  if (path !== null && /(^|\/)app(\/|$)/.test(path)) {
    if (request.mode === 'navigate') {
      event.respondWith(handleLegacyAppNavigation(request));
    }
    return;
  }

  // 安装/更新时 cacheAllTrainings 使用 cache:'no-cache' 发起请求，
  // 由页面侧显式调用 cache.put 管理，SW 不再介入，避免双重写缓存竞争。
  // no-store 请求（热更文件下载 / 版本探测等）同样显式走网络，避免命中旧缓存导致热更大小校验失败。
  // 注意：Chrome 刷新页面时导航请求的 cache 属性也是 'no-cache'，
  // 必须排除导航请求，否则离线刷新会跳过拦截导致 ERR_INTERNET_DISCONNECTED。
  if ((request.cache === 'no-cache' || request.cache === 'no-store') && request.mode !== 'navigate') return;

  // 版本检查不能用离线旧版本冒充当前部署。
  if (path === 'version.json') {
    event.respondWith(fetch(request, { cache: 'no-store' }));
    return;
  }

  const shell = path !== null && (path === '' || path === 'index.html' || path === 'manifest.json'
    || /^(js|css|vendor)\//.test(path));
  const batch = path && /^(\d{4}-\d{2})\//.exec(path);
  let hotCache = '';
  async function matchBucket(name, url, original) {
    if (!name) return null;
    try {
      const options = { cacheName: name };
      return await caches.match(url, options) || (url.endsWith('/') && await caches.match(url + 'index.html', options))
        || (original && await caches.match(original, options));
    } catch (e) { return null; }
  }
  async function findCached() {
    // 已激活的热更桶优先于历史缓存，保证内容版本一致
    const hotHit = await matchBucket(hotCache, normalizedUrl, request);
    if (hotHit) return hotHit;
    // 显式缓存的最新训练优先于历史资源包或旧 SW 写入 cx-main 的同名文件。
    if (batch) {
      const options = { cacheName: 'cx-' + batch[1] };
      const cached = await caches.match(request, options) || await caches.match(normalizedUrl, options);
      if (cached) return cached;
    }
    const main = await matchBucket(CACHE_NAME, normalizedUrl, request);
    if (main || shell) return main;
    // 保留旧资源包的非标准批次目录，不全局搜索未激活的热更桶。
    for (const key of await caches.keys()) {
      if (!key.startsWith('cx-') || key === CACHE_NAME) continue;
      const hit = await matchBucket(key, normalizedUrl, request);
      if (hit) return hit;
    }
  }

  async function fetchAndCache() {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CONFIG.TIMEOUT);
    try {
      const options = { signal: controller.signal };
      if (shell) options.cache = 'no-cache';
      const response = await fetch(request, options);
      const type = response.headers.get('Content-Type') || '';
      if (shell && (/^text\/html\b/i.test(type) && path !== '' && path !== 'index.html')) {
        throw new Error('Invalid shell response: ' + path);
      }

      // 登录/提示页标记为 no-store，不能覆盖离线首页。
      if (response.status === 200 && CONFIG.CACHEABLE_TYPES.includes(response.type)
          && !/\bno-store\b/i.test(response.headers.get('Cache-Control') || '')) {
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.put(normalizedUrl, copy))
          .catch(err => console.warn('[SW] 缓存写入失败:', err)));
      }
      return response;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  const responsePromise = (async () => {
    const hotMeta = await readHotMeta(request.mode === 'navigate');
    hotCache = activeHotCacheFromMeta(hotMeta);
    if (!shell) return await findCached() || await fetchAndCache();
    // 核心页面及脚本重新验证 HTTP 缓存；离线才使用 Cache Storage。
    const hotHit = await matchBucket(hotCache, normalizedUrl, request);
    if (hotHit) return hotHit;
    try {
      const response = await fetchAndCache();
      if (response.status < 500) return response;
      return await findCached() || response;
    } catch (err) {
      const cached = await findCached();
      if (cached) return cached;
      throw err;
    }
  })();

  event.respondWith(responsePromise.catch(async err => {
    if (request.mode === 'navigate') {
      // 先尝试缓存的 index.html（SPA fallback），避免直接返回离线空壳
      return await matchBucket(hotCache, SCOPE) || await matchBucket(CACHE_NAME, SCOPE)
        || new Response(getOfflineHTML(), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
    }
    throw err;
  }));
});

// --------------------------------------------------------------------------
// 4. 工具
// --------------------------------------------------------------------------

// 旧 /app/ scope 桌面图标的离线过渡页：保留 query 与 hash 跳回根入口。
// 根入口的 index.html 已由本 SW 缓存在 cx-main / hot 桶中，跳转后即可离线渲染。
function legacyAppRedirectHTML() {
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="refresh" content="0;url=../">' +
    '<title>正在进入…</title></head><body>' +
    '<p style="text-align:center;margin-top:40px;font-family:sans-serif;">' +
    '正在进入，如未自动跳转请<a id="go" href="../">点此进入</a>。</p>' +
    '<script>(function(){var t="../"+(location.search||"")+(location.hash||"");' +
    'try{location.replace(t);}catch(e){location.href=t;}})();</script>' +
    '</body></html>';
}

async function handleLegacyAppNavigation(request) {
  // 在线：保持原有行为，由服务端 /app/ 兼容页负责跳回根入口。
  // 注意：导航请求的 redirect 是 manual，服务端 308 会得到 opaque redirect（status 0），
  // 部分 WebKit 版本回传这种响应会导航失败；非 2xx/3xx 一律走下面的过渡页兜底。
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONFIG.TIMEOUT);
  try {
    const response = await fetch(request, { signal: controller.signal });
    if (response && response.type !== 'opaqueredirect' && response.status >= 200 && response.status < 400) return response;
  } catch (e) {
    // 离线/超时：走下方离线兜底
  } finally {
    clearTimeout(timeoutId);
  }
  return new Response(legacyAppRedirectHTML(), {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

function getOfflineHTML() {
  return `<!DOCTYPE html><html lang="zh-CN"><body><div style="text-align:center;margin-top:50px;"><h1>📱 离线状态</h1><p>当前页面尚未缓存</p><button onclick="location.reload()">刷新重试</button></div></body></html>`;
}

self.addEventListener('message', event => {
  if (!event.data) return;

  if (event.data.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data === 'HOT_META_CHANGED' || event.data.type === 'HOT_META_CHANGED') {
    pendingHotMeta = null;
  }

  if (event.data.type === 'CLEAR_ALL_CACHES') {
    event.waitUntil(
      caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k))))
    );
  }

  // 查询当前缓存状态（通过 MessageChannel port 回复）
  if (event.data.type === 'CACHE_INFO') {
    const port = event.ports && event.ports[0];
    if (!port) return;
    event.waitUntil(
      caches.keys().catch(() => []).then(allKeys => {
        const trainingCacheCount = allKeys.filter(k => k.startsWith('cx-') && k !== 'cx-main').length;
        port.postMessage({
          trainingCacheCount: trainingCacheCount,
          ok: allKeys.includes('cx-main')
        });
      }).catch(err => {
        port.postMessage({ ok: false });
      })
    );
  }

  // 仅清除 cx-* 离线缓存，保留用户 localStorage 数据
  if (event.data.type === 'CLEAR_CACHE') {
    const port = event.ports && event.ports[0];
    event.waitUntil(
      caches.keys()
        .then(keys => Promise.all(keys.filter(k => k.startsWith('cx-')).map(k => caches.delete(k))))
        .then(() => { if (port) port.postMessage({ ok: true }); })
        .catch(err => { if (port) port.postMessage({ ok: false, error: err.message }); })
    );
  }
});
