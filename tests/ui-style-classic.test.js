'use strict';
/* 双界面切换（新版 modern / 经典版 classic）回归测试
 *
 * 经典版 = 2026-12 界面改版（a0a77053~1 之前）的旧版界面：
 * - index.html：head 早期脚本读 localStorage.cx_ui_style → html[data-ui-style]；
 *   classic 模式启用 css/classic.css、停用 css/style.css + css/home-modern.css；
 *   首页页头 / 卡片 / 年份行输出旧版结构。
 * - renderer.js：目录 / 标语 / 诗歌页页头恢复 logo-mark + 年份-季节副标题，无 kicker；
 *   章节页无 kicker；设置按钮重新挂回 .container。
 * - nav-stack.js：浮动导航恢复旧版“标题行 + 设置按钮 + 克隆 tab 栏”。
 * - theme-toggle.js：设置面板新增「界面风格」新版 / 经典版切换。
 *
 * 运行：node --test tests/ui-style-classic.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const INDEX_SRC = fs.readFileSync(path.join(ROOT, 'src/static/index.html'), 'utf8');
const CLASSIC_CSS = fs.readFileSync(path.join(ROOT, 'src/static/css/classic.css'), 'utf8');
const HOME_MODERN_CSS = fs.readFileSync(path.join(ROOT, 'src/static/css/home-modern.css'), 'utf8');
const RENDERER_SRC = fs.readFileSync(path.join(ROOT, 'src/static/js/renderer.js'), 'utf8');
const NAV_STACK_SRC = fs.readFileSync(path.join(ROOT, 'src/static/js/nav-stack.js'), 'utf8');
const THEME_SRC = fs.readFileSync(path.join(ROOT, 'src/static/js/theme-toggle.js'), 'utf8');
const ICONS_SRC = fs.readFileSync(path.join(ROOT, 'src/static/js/icons.js'), 'utf8');
const TRAINING = JSON.parse(fs.readFileSync(path.join(ROOT, 'output/2026-04/training.json'), 'utf8'));

const NAV_TOP = 200;
const NAV_HEIGHT = 40;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

test('静态资源：双样式表与切换入口已就位', function () {
  assert.match(INDEX_SRC, /id="cxUiStyleModern"[^>]*href="css\/style\.css"/);
  assert.match(INDEX_SRC, /id="cxUiHomeModern"[^>]*href="css\/home-modern\.css"/);
  assert.match(INDEX_SRC, /id="cxUiStyleClassic"[^>]*href="css\/classic\.css"[^>]*media="not all"/);
  assert.match(INDEX_SRC, /cx_ui_style/);
  assert.match(INDEX_SRC, /CX_IS_CLASSIC_UI/);
  assert.match(INDEX_SRC, /data-ui-style/);
  // 首页经典分支：旧卡片结构 + 旧年份行
  assert.match(INDEX_SRC, /year-season/);
  assert.match(INDEX_SRC, /training-header/);
  assert.match(INDEX_SRC, /Conference Information Collections/);
  // home-modern.css 承接原内联的新版首页样式
  assert.match(HOME_MODERN_CSS, /\.home-title-row\{/);
  assert.match(HOME_MODERN_CSS, /\.training-subject\{/);
  // classic.css：旧规则带前缀，且包含改版后新增功能（负担页签）样式补丁
  assert.match(CLASSIC_CSS, /html\[data-ui-style="classic"\] \.container\{/);
  assert.match(CLASSIC_CSS, /html\[data-ui-style="classic"\][^{]*\.theme-toggle-btn\{/);
  assert.match(CLASSIC_CSS, /\.burden-page \.burden-notice\{/);
  assert.match(CLASSIC_CSS, /\.motto-paragraph \.motto-pair\{/);
  assert.match(CLASSIC_CSS, /html\.cx-float-bars-visible \.cx-reading-progress\{opacity:0\}/);
  // 设置面板与模块入口
  assert.match(THEME_SRC, /界面风格/);
  assert.match(THEME_SRC, /data-ui-style-opt="classic"/);
  assert.match(THEME_SRC, /window\.setUiStyle/);
  assert.match(RENDERER_SRC, /function isClassicUi\(\)/);
  assert.match(NAV_STACK_SRC, /function syncContentClassic/);
});

test('首页：新版仅在页头保留书本，系列显示总题和篇数，经典版仍显示年份和编号', async () => {
  const trainings = [
    { year: '2026', season: '06 感恩节特会', subtitle: '雅歌中所描绘的得胜生活', chapter_count: 6, path: '2026-06' },
    { year: '2025', season: '03', title: '导入资料', chapter_count: 2, path: 'local-2025-03', is_local: true },
  ];
  for (const classic of [false, true]) {
    const { window: win } = new JSDOM(INDEX_SRC, { url: 'https://example.test/', runScripts: 'outside-only' });
    try {
      const doc = win.document;
      const routes = [];
      win.CX_IS_CLASSIC_UI = () => classic;
      win.CXRouter = { navigate: path => routes.push(path) };
      win.fetch = async () => ({ ok: true, json: async () => ({ trainings }) });
      // 按首页的执行顺序先注册 PWA 环境检测，再启动列表渲染。
      win.eval(Array.from(doc.scripts).find(s => s.textContent.includes('function initPwaInstall(')).textContent);
      win.eval(Array.from(doc.scripts).find(s => s.textContent.includes('function renderTrainings(')).textContent);
      await new Promise(resolve => setImmediate(resolve));

      assert.ok(doc.querySelector('#mainLogo svg'));
      const row = doc.querySelector('button[data-training="2026-06"]');
      assert.equal(row.querySelector('.title').textContent, '感恩节特会');
      if (classic) {
        assert.equal(row.querySelector('.year-season').textContent, '2026-06');
      } else {
        assert.equal(doc.querySelector('.training-card svg, .training-month'), null);
        assert.doesNotMatch(row.textContent, /06/);
        assert.equal(row.querySelector('.training-subject').textContent, trainings[0].subtitle);
        assert.equal(row.querySelector('.training-count').textContent, '6 篇');
        const local = doc.querySelector('[data-training="local-2025-03"]');
        assert.match(local.textContent, /^导入资料本地导入/);
        assert.equal(local.querySelector('.training-subject'), null);
      }
      row.querySelector('.title').click();
      assert.deepEqual(routes, ['2026-06']);
    } finally { win.close(); }
  }
});

test('两种界面共用的首页和帮助不再提供继续阅读，保留自动进度入口', () => {
  const dom = new JSDOM(INDEX_SRC);
  try {
    const home = dom.window.document.getElementById('homeView');
    assert.equal(home.querySelectorAll('#cxAutoProgressCard').length, 1);
    assert.equal(home.querySelector('#homeResume'), null);
    assert.doesNotMatch(home.textContent, /继续阅读/);
    assert.doesNotMatch(THEME_SRC, /首页「继续阅读」/);
  } finally { dom.window.close(); }
});

async function boot(ui) {
  const html = '<!doctype html><html' + (ui === 'classic' ? ' data-ui-style="classic"' : '') + '><body>' +
      '<button id="backToTop"></button>' +
      '<div id="app"></div>' +
      '<div id="homeView" style="display:none"></div>' +
    '</body></html>';
  const dom = new JSDOM(html, { url: 'https://example.test/#/2026-04/1/cv', runScripts: 'outside-only' });
  const win = dom.window;
  let y = 0;
  Object.defineProperty(win, 'scrollY', { configurable: true, get: function () { return y; } });
  win.scrollTo = function () {};
  win.requestAnimationFrame = function (fn) { return win.setTimeout(function () { fn(Date.now()); }, 0); };
  win.Element.prototype.getBoundingClientRect = function () {
    if (this.classList && this.classList.contains('page-navigation') &&
        !(this.closest && this.closest('.cx-float-nav'))) {
      return { top: NAV_TOP - y, bottom: NAV_TOP + NAV_HEIGHT - y, left: 0, right: 0, width: 0, height: NAV_HEIGHT };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  };
  win.matchMedia = function (q) {
    var coarse = /pointer:\s*coarse/.test(q);
    return { matches: coarse, media: q, addListener: function () {}, removeListener: function () {},
      addEventListener: function () {}, removeEventListener: function () {} };
  };
  win.CX = {};
  win.CX_ROOT = './';
  win.CXSpeech = { init: function () {} };
  win.CXSearch = { open: function () {} };
  win.CXRouter = { navigate: function () {} };
  win.toggleThemePanel = function () {};
  win.fetch = function () {
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(TRAINING); } });
  };
  // 与 index.html 的 head 早期脚本等价的判定函数
  win.CX_IS_CLASSIC_UI = function () {
    return win.document.documentElement.getAttribute('data-ui-style') === 'classic';
  };
  win.eval(ICONS_SRC);
  win.eval(RENDERER_SRC);
  win.eval(NAV_STACK_SRC);

  win.CXRenderer.renderChapterView('2026-04', 1, 'cv');
  for (let i = 0; i < 200; i++) {
    if (win.document.querySelector('#app .page-navigation')) break;
    await sleep(10);
  }
  assert.ok(win.document.querySelector('#app .page-navigation'), '章节视图已渲染');

  return {
    win: win,
    doc: win.document,
    setScroll: function (v) { y = v; },
    close: function () { win.close(); }
  };
}

test('经典版：章节页无 kicker，浮动导航为旧版标题行 + 设置按钮 + 克隆 tab 栏', async () => {
  const t = await boot('classic');
  try {
    const doc = t.doc;
    assert.equal(doc.querySelectorAll('#app .header--chapter').length, 1);
    assert.equal(doc.querySelectorAll('#app .header-kicker').length, 0, '经典版章节页无刊头 kicker');

    // 滚动出 tab 栏后点击正文空白唤出浮动栏
    t.setScroll(1000);
    const blank = doc.querySelector('#app .outline-page') || doc.querySelector('#app .content');
    assert.ok(blank);
    blank.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(30);

    const el = doc.querySelector('.cx-float-nav');
    assert.ok(el, '浮动栏已创建');
    assert.equal(el.classList.contains('show'), true, '浮动栏已显示');
    assert.equal(doc.querySelectorAll('.cx-float-nav-head').length, 1, '旧版标题行存在');
    assert.equal(doc.querySelectorAll('.cx-float-nav-row').length, 0, '无新版单行容器');
    assert.equal(doc.querySelectorAll('.cx-float-nav-back').length, 0, '无新版返回图标按钮');
    const title = doc.querySelector('.cx-float-nav-title');
    assert.ok(title && title.textContent.trim(), '标题行有章节标题');
    const settings = el.querySelector('.cx-float-nav-settings');
    assert.ok(settings, '设置按钮已移到标题行');
    assert.ok(settings.innerHTML.includes('M12 1v6'), '设置按钮使用旧版星芒图标');
    assert.equal(settings.innerHTML.includes('M12.22 2h-.44'), false, '不使用新版齿轮图标');
    assert.ok(el.querySelector('.page-navigation'), '克隆的 tab 栏存在');
  } finally { t.close(); }
});

test('经典版：目录页页头恢复 logo-mark + 副标题，无 issue / headline-row', async () => {
  const t = await boot('classic');
  try {
    t.win.CXRenderer.renderBatchIndex('2026-04');
    for (let i = 0; i < 200; i++) {
      if (t.doc.querySelector('#app .index-page')) break;
      await sleep(10);
    }
    assert.ok(t.doc.querySelector('#app .index-page'), '目录页已渲染');
    assert.equal(t.doc.querySelectorAll('#app .header .logo-mark').length, 1, '旧版 h1 logo-mark');
    const sub = t.doc.querySelector('#app .header .subtitle');
    assert.ok(sub && sub.textContent.indexOf('-') !== -1, '旧版年份-季节副标题');
    assert.equal(t.doc.querySelectorAll('#app .header-kicker').length, 0, '无 kicker');
    assert.equal(t.doc.querySelectorAll('#app .headline-row').length, 0, '无 headline-row');
    assert.equal(t.doc.querySelectorAll('#app .page-issue').length, 0, '无篇数角标');
  } finally { t.close(); }
});

test('新版（默认）：目录页页头仍为 kicker + headline-row + 篇数角标', async () => {
  const t = await boot('modern');
  try {
    t.win.CXRenderer.renderBatchIndex('2026-04');
    for (let i = 0; i < 200; i++) {
      if (t.doc.querySelector('#app .index-page')) break;
      await sleep(10);
    }
    assert.ok(t.doc.querySelector('#app .index-page'), '目录页已渲染');
    assert.equal(t.doc.querySelectorAll('#app .header-kicker').length, 1, '新版有 kicker');
    assert.equal(t.doc.querySelectorAll('#app .headline-row').length, 1, '新版有 headline-row');
    assert.equal(t.doc.querySelectorAll('#app .header .logo-mark').length, 0, '新版 h1 无 logo-mark');
  } finally { t.close(); }
});
