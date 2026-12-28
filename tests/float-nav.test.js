'use strict';
/* 浮动顶栏（cx-float-nav）重构回归测试（jsdom + CSS 静态断言）
 *
 * 语义（方案 A）：
 * - 单行 48px：返回图标 | 可横滑视图 tab | 搜索 / 设置（固定右侧）；不再有标题行
 * - 搜索按钮不再依赖被克隆清掉的 id，改用 .cx-float-nav-search 类
 * - 点当前激活 tab 只收起浮层（不再同 hash navigate → scrollTo(0,0) 回顶）
 * - 返回按钮走 CXRouter.navigate(batchPath)；设置按钮沿用主题面板入口
 * - 桌面精确指针（pointer: fine 且非 coarse）不响应“点空白唤出”
 *
 * 运行：node --test tests/float-nav.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const RENDERER_SRC = fs.readFileSync(path.join(ROOT, 'src/static/js/renderer.js'), 'utf8');
const NAV_STACK_SRC = fs.readFileSync(path.join(ROOT, 'src/static/js/nav-stack.js'), 'utf8');
const ICONS_SRC = fs.readFileSync(path.join(ROOT, 'src/static/js/icons.js'), 'utf8');
const CSS_SRC = fs.readFileSync(path.join(ROOT, 'src/static/css/style.css'), 'utf8');
const TRAINING = JSON.parse(fs.readFileSync(path.join(ROOT, 'output/2026-04/training.json'), 'utf8'));

const NAV_TOP = 200;
const NAV_HEIGHT = 40;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function boot() {
  const dom = new JSDOM(
    '<!doctype html><html><body>' +
      '<button id="backToTop"></button>' +
      '<div id="app"></div>' +
      '<div id="homeView" style="display:none"></div>' +
    '</body></html>',
    { url: 'https://example.test/#/2026-04/1/cv', runScripts: 'outside-only' }
  );
  const win = dom.window;
  let y = 0;

  Object.defineProperty(win, 'scrollY', { configurable: true, get: function () { return y; } });
  win.scrollTo = function () {};
  win.requestAnimationFrame = function (fn) { return win.setTimeout(function () { fn(Date.now()); }, 0); };

  // jsdom 无布局：让原页面 .page-navigation 的 bottom 随滚动位置变化（跳过浮动栏里的克隆）
  win.Element.prototype.getBoundingClientRect = function () {
    if (this.classList && this.classList.contains('page-navigation') &&
        !(this.closest && this.closest('.cx-float-nav'))) {
      return { top: NAV_TOP - y, bottom: NAV_TOP + NAV_HEIGHT - y, left: 0, right: 0, width: 0, height: NAV_HEIGHT };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  };

  const calls = { navigate: [], search: 0, theme: 0 };

  win.CX = {};
  win.CX_ROOT = './';
  win.CXSpeech = { init: function () {} };
  win.CXSearch = { open: function () { calls.search++; } };
  win.CXRouter = { navigate: function (p) { calls.navigate.push(p); } };
  win.toggleThemePanel = function () { calls.theme++; };
  win.fetch = function () {
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(TRAINING); } });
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

  const doc = win.document;

  async function showFloat() {
    y = 1000; // 原 tab 栏滚出视口
    const blank = doc.querySelector('#app .outline-page') || doc.querySelector('#app .content');
    assert.ok(blank, '存在正文空白容器');
    blank.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(20);
    return doc.querySelector('.cx-float-nav');
  }

  return {
    win: win,
    dom: dom,
    doc: doc,
    calls: calls,
    showFloat: showFloat,
    setMatchMedia: function (mode) {
      win.matchMedia = function (q) {
        var fine = /pointer:\s*fine/.test(q);
        var coarse = /pointer:\s*coarse/.test(q);
        return {
          matches: mode === 'fine' ? fine : (mode === 'coarse' ? coarse : false),
          media: q,
          addListener: function () {},
          removeListener: function () {},
          addEventListener: function () {},
          removeEventListener: function () {}
        };
      };
    },
    close: function () { win.close(); }
  };
}

test('浮动顶栏：单行结构（返回 | 可横滑 tab | 搜索 | 设置），无标题行', async () => {
  const t = await boot();
  try {
    const el = await t.showFloat();
    assert.ok(el, '浮动栏已创建');
    assert.equal(el.classList.contains('show'), true, '浮动栏已显示');
    assert.equal(el.getAttribute('role'), 'navigation', 'role=navigation');
    assert.match(el.getAttribute('aria-label'), /章节导航/, 'aria-label 为章节导航');

    // 旧的标题行已删除
    assert.equal(t.doc.querySelector('.cx-float-nav-head'), null, '标题行已移除');
    assert.equal(t.doc.querySelector('.cx-float-nav-title'), null, '标题元素已移除');

    // 行内顺序：返回图标 | 分隔线 | page-navigation | 搜索 | 设置
    const row = el.querySelector('.cx-float-nav-row');
    assert.ok(row, '存在单行容器');
    const kids = Array.from(row.children);
    assert.equal(kids.length, 5, 'row 有 5 个子项');
    assert.equal(kids[0].className, 'cx-float-nav-back', '第 1 项为返回按钮');
    assert.equal(kids[1].className, 'cx-float-nav-sep', '第 2 项为分隔线');
    assert.ok(kids[2].classList.contains('page-navigation'), '第 3 项为视图 tab 行');
    assert.ok(kids[3].classList.contains('cx-float-nav-search'), '第 4 项为搜索按钮');
    assert.ok(kids[4].classList.contains('cx-float-nav-settings'), '第 5 项为设置按钮');

    // 克隆的 tab 行：不含“返回”与搜索，不含任何 id
    const nav = kids[2];
    const labels = Array.from(nav.querySelectorAll('.nav-link')).map(function (a) { return a.textContent.trim(); });
    assert.ok(labels.length > 0, '仍有视图 tab');
    assert.equal(labels.includes('返回'), false, '返回已从 tab 行移出');
    assert.equal(nav.querySelector('.cx-float-nav-search'), null, '搜索不在滚动 tab 行内');
    assert.equal(nav.querySelectorAll('[id]').length, 0, '克隆内无重复 id');
    assert.equal(nav.querySelector('#cx-search-btn'), null, '克隆内无 cx-search-btn id');

    // 搜索 / 设置 / 返回的图标与语义
    const searchBtn = kids[3];
    assert.equal(searchBtn.tagName, 'BUTTON', '搜索为 button');
    assert.equal(searchBtn.classList.contains('nav-link'), false, '搜索已去掉 nav-link，样式由 .cx-float-nav-search 承载');
    assert.ok(searchBtn.querySelector('svg'), '搜索按钮含 SVG 图标');

    const settingsBtn = kids[4];
    // jsdom 会把空元素序列化为成对标签，用图标特征的 path 片段比对（真实图标集 vs 旧星芒）
    assert.ok(settingsBtn.innerHTML.includes('M12.22 2h-.44'), '设置按钮复用全站 settings 齿轮图标');
    assert.ok(settingsBtn.innerHTML.includes('cx-icon'), '设置按钮图标带 cx-icon 类');
    assert.equal(settingsBtn.innerHTML.includes('M12 1v6'), false, '不再使用旧的星芒图标');

    const backBtn = kids[0];
    assert.ok(backBtn.innerHTML.includes('m12 19-7-7 7-7'), '返回按钮使用 arrow-left 图标');
    assert.equal(backBtn.getAttribute('title'), '返回目录', '返回按钮可读标题');
    assert.equal(settingsBtn.getAttribute('aria-label'), '设置', '设置按钮 aria-label');

    // 当前激活 tab：aria-current + 点击处理器已替换（DOM0）
    const active = nav.querySelector('.nav-link.active');
    assert.ok(active, '存在激活 tab');
    assert.equal(active.getAttribute('aria-current'), 'page', '激活 tab 带 aria-current=page');
    assert.equal(typeof active.onclick, 'function', '激活 tab 的 onclick 已替换');

    // 原页面导航未被改动
    const origNav = t.doc.querySelector('#app .page-navigation');
    assert.ok(origNav, '原页面 tab 栏仍在');
    assert.equal(origNav.querySelectorAll('.nav-link')[0].textContent.trim(), '返回', '原页面“返回”保留');
    assert.ok(t.doc.querySelector('#app #cx-search-btn'), '原页面搜索按钮保留 id');
  } finally { t.close(); }
});

test('浮动顶栏：返回按钮 → 收起并跳回批次目录', async () => {
  const t = await boot();
  try {
    const el = await t.showFloat();
    const back = el.querySelector('.cx-float-nav-back');
    back.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(20);
    assert.deepEqual(t.calls.navigate, ['2026-04'], '调用 CXRouter.navigate(batchPath)');
    assert.equal(el.classList.contains('show'), false, '点击返回后收起');
    assert.equal(t.doc.documentElement.classList.contains('cx-float-bars-visible'), false, '让位类同步移除');
  } finally { t.close(); }
});

test('浮动顶栏：搜索 / 设置按钮 → 收起并打开对应面板', async () => {
  const t = await boot();
  try {
    const el = await t.showFloat();
    el.querySelector('.cx-float-nav-search').dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(20);
    assert.equal(t.calls.search, 1, '搜索按钮打开全文搜索');
    assert.equal(el.classList.contains('show'), false, '点击搜索后收起');

    const el2 = await t.showFloat();
    el2.querySelector('.cx-float-nav-settings').dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(20);
    assert.equal(t.calls.theme, 1, '设置按钮打开主题面板');
    assert.equal(el2.classList.contains('show'), false, '点击设置后收起');
  } finally { t.close(); }
});

test('浮动顶栏：点当前激活 tab 只收起浮层，不再跳回页首', async () => {
  const t = await boot();
  try {
    const el = await t.showFloat();
    const active = el.querySelector('.page-navigation .nav-link.active');
    assert.ok(active, '存在激活 tab');
    const ev = new t.win.MouseEvent('click', { bubbles: true, cancelable: true });
    active.dispatchEvent(ev);
    await sleep(20);
    assert.equal(ev.defaultPrevented, true, '激活 tab 点击被 preventDefault');
    assert.deepEqual(t.calls.navigate, [], '不触发任何 navigate（不会同 hash re-dispatch → scrollTo(0,0)）');
    assert.equal(el.classList.contains('show'), false, '浮层收起');
  } finally { t.close(); }
});

test('浮动顶栏：点普通 tab / 行内间隙 → 收起', async () => {
  const t = await boot();
  try {
    const el = await t.showFloat();
    const tab = Array.from(el.querySelectorAll('.page-navigation .nav-link')).find(function (a) {
      return !a.classList.contains('active');
    });
    assert.ok(tab, '存在非激活 tab');
    tab.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(20);
    assert.equal(el.classList.contains('show'), false, '点普通 tab 后收起');

    const el2 = await t.showFloat();
    const row = el2.querySelector('.cx-float-nav-row');
    row.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(20);
    assert.equal(el2.classList.contains('show'), false, '点行内间隙后收起');
  } finally { t.close(); }
});

test('浮动顶栏：纯桌面精确指针不触发，触屏（coarse）恢复', async () => {
  const t = await boot();
  try {
    // 桌面鼠标：pointer fine 命中、coarse 不命中 → 不唤出
    t.setMatchMedia('fine');
    const blank = t.doc.querySelector('#app .outline-page') || t.doc.querySelector('#app .content');
    blank.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(20);
    assert.equal(t.doc.querySelector('.cx-float-nav'), null, '桌面端点空白不创建浮动栏');

    // 触屏：coarse 命中 → 唤出
    t.setMatchMedia('coarse');
    const el = await t.showFloat();
    assert.ok(el && el.classList.contains('show'), '触屏端点空白可唤出');
  } finally { t.close(); }
});

test('浮动顶栏 CSS：单行 48px、tab 恢复横滑、无旧 id/标题/outline:none 残留', () => {
  const start = CSS_SRC.indexOf('/* ── 二十五、浮动导航栏');
  const end = CSS_SRC.indexOf('.image-viewer-overlay.show');
  assert.ok(start > 0 && end > start, '能定位浮动导航栏样式块');
  const block = CSS_SRC.slice(start, end);
  const ruleText = block.replace(/\/\*[\s\S]*?\*\//g, ''); // 去掉注释，只查真实样式规则

  assert.equal(ruleText.includes('.cx-float-nav-title'), false, '旧标题样式已移除');
  assert.equal(ruleText.includes('.cx-float-nav-head'), false, '旧标题行样式已移除');
  assert.equal(ruleText.includes('#cx-search-btn'), false, '浮动栏样式不再依赖被清掉的 id');
  assert.ok(ruleText.includes('.cx-float-nav-search'), '搜索按钮样式由类名承载');
  assert.ok(ruleText.includes('.cx-float-nav-back'), '返回图标按钮样式存在');
  assert.ok(ruleText.includes('.cx-float-nav-sep'), '分隔线样式存在');
  assert.ok(ruleText.includes('.cx-float-nav-row'), '单行容器样式存在');
  assert.ok(/\.cx-float-nav-row\{[^}]*height:48px/.test(block), '单行高度 48px');

  // tab 行恢复横滑 + 两端渐隐
  const navRule = (block.match(/\.cx-float-nav \.page-navigation\{[^}]*\}/) || [''])[0];
  assert.ok(navRule.includes('overflow-x:auto'), 'tab 行恢复 overflow-x:auto');
  assert.equal(navRule.includes('overflow:visible'), false, '不再允许溢出显示');
  assert.ok(navRule.includes('mask-image'), 'tab 行两端渐隐遮罩');

  // 焦点可见恢复；整体无 outline:none
  assert.equal(/outline\s*:\s*none/.test(block), false, '不再全局去掉焦点轮廓');
  assert.ok(block.includes(':focus-visible'), '恢复 :focus-visible 轮廓');

  // 浮层下缘渐隐 + 进度条让位
  assert.ok(block.includes('.cx-float-nav::after'), '浮层下缘渐隐遮罩存在');
  assert.ok(CSS_SRC.includes('html.cx-float-bars-visible .cx-reading-progress{opacity:0}'), '浮层显示时进度条淡出');
});