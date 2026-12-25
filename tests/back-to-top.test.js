'use strict';
/* 回到顶部按钮状态机回归测试（jsdom）
 *
 * 语义：
 * - 门槛：正文页 .page-navigation tab 栏滚出视口后才可能显示（与浮动边栏同判据）
 * - 方向：仅上滑出现、下滑立即收起；同向累计过滤 ±1px 抖动，且支持每帧 1px 的极慢拖动
 * - 空闲：停手后按 CX.FLOAT_BARS_HIDE_DELAY（与浮动边栏共用，7000ms）自动收起
 * - 互斥：nav-stack 唤出浮动边栏时给 html 加 cx-float-bars-visible，收起时移除
 *
 * 运行：node --test tests/back-to-top.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const RENDERER_SRC = fs.readFileSync(path.join(ROOT, 'src/static/js/renderer.js'), 'utf8');
const NAV_STACK_SRC = fs.readFileSync(path.join(ROOT, 'src/static/js/nav-stack.js'), 'utf8');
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
      '<button class="theme-toggle-btn"></button>' +
      '<div id="app"></div>' +
      '<div id="homeView" style="display:none"></div>' +
    '</body></html>',
    { url: 'https://example.test/#/2026-04/1/cv', runScripts: 'outside-only' }
  );
  const win = dom.window;
  let y = 0;

  Object.defineProperty(win, 'scrollY', { configurable: true, get: function () { return y; } });

  const calls = { scrollTo: [] };
  win.scrollTo = function (a) {
    // 仅记录调用参数；具体滚动位置由测试显式驱动，便于模拟平滑滚动中途状态
    calls.scrollTo.push(a);
  };

  win.requestAnimationFrame = function (fn) {
    return win.setTimeout(function () { fn(Date.now()); }, 0);
  };

  // jsdom 无布局：让原页面 .page-navigation 的 bottom 随滚动位置变化（原页 tab 栏在顶部）
  win.Element.prototype.getBoundingClientRect = function () {
    if (this.classList && this.classList.contains('page-navigation') &&
        !(this.closest && this.closest('.cx-float-nav'))) {
      return { top: NAV_TOP - y, bottom: NAV_TOP + NAV_HEIGHT - y, left: 0, right: 0, width: 0, height: NAV_HEIGHT };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  };

  win.CX = {};
  win.CX_ROOT = './';
  win.CX_ICON = function () { return ''; };
  win.CXSearch = {}; // 避免 renderer 的 patchSearch 轮询定时器
  win.CXSpeech = { init: function () {} };
  win.fetch = function () {
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(TRAINING); } });
  };

  win.eval(RENDERER_SRC);
  win.eval(NAV_STACK_SRC);

  win.CXRenderer.renderChapterView('2026-04', 1, 'cv');
  for (let i = 0; i < 200; i++) {
    if (win.document.querySelector('#app .page-navigation')) break;
    await sleep(10);
  }
  assert.ok(win.document.querySelector('#app .page-navigation'), '章节视图已渲染');

  const btn = win.document.getElementById('backToTop');

  function isShown() {
    return btn.classList.contains('visible');
  }

  async function scrollTo(nextY) {
    y = nextY;
    win.dispatchEvent(new win.Event('scroll'));
    await sleep(20); // 等 rAF 句柄执行
  }

  return {
    win: win,
    dom: dom,
    btn: btn,
    calls: calls,
    isShown: isShown,
    scrollTo: scrollTo,
    close: function () { win.close(); }
  };
}

test('回到顶部按钮：初始隐藏，门槛为 tab 栏滚出视口', async () => {
  const t = await boot();
  try {
    assert.equal(t.win.CX.FLOAT_BARS_HIDE_DELAY, 7000, '空闲收起时长由 nav-stack 暴露，值为 7000');
    assert.equal(t.isShown(), false, '初始不显示');

    // 门槛内上滑：nav 仍可见，不应显示
    await t.scrollTo(120);
    await t.scrollTo(100);
    assert.equal(t.isShown(), false, 'tab 栏仍在视口内时上滑不显示');

    // 越过门槛后上滑：出现
    await t.scrollTo(1000);
    await t.scrollTo(950);
    assert.equal(t.isShown(), true, '越过门槛上滑后出现');
  } finally { t.close(); }
});

test('回到顶部按钮：下滑立即收起，再次上滑才出现（截图/阅读不遮挡）', async () => {
  const t = await boot();
  try {
    await t.scrollTo(1200);
    assert.equal(t.isShown(), false, '直接下滑跳转不显示');

    await t.scrollTo(1000);
    assert.equal(t.isShown(), true, '上滑出现');

    await t.scrollTo(1100);
    assert.equal(t.isShown(), false, '下滑立即收起');
  } finally { t.close(); }
});

test('回到顶部按钮：同向累计支持极慢拖动（每帧 1px），并过滤 ±1px 抖动', async () => {
  const t = await boot();
  try {
    // 门槛内 ±1px 抖动：不应触发显示
    await t.scrollTo(1);
    await t.scrollTo(0);
    await t.scrollTo(1);
    await t.scrollTo(0);
    assert.equal(t.isShown(), false, '门槛内抖动不显示');

    // 每帧只移动 1px 的慢速上滑：累计 3px 后出现
    await t.scrollTo(600);
    await t.scrollTo(599);
    await t.scrollTo(598);
    assert.equal(t.isShown(), false, '累计未超过 2px 暂不显示（抖动死区）');
    await t.scrollTo(597);
    assert.equal(t.isShown(), true, '极慢上滑累计超过 2px 后出现');

    // 极慢下滑同样累计后收起
    await t.scrollTo(598);
    assert.equal(t.isShown(), true, '反向 1px 先清零重计');
    await t.scrollTo(599);
    await t.scrollTo(600);
    assert.equal(t.isShown(), false, '极慢下滑累计超过 2px 后收起');
  } finally { t.close(); }
});

test('回到顶部按钮：点击回顶后平滑滚动途中不重新弹出', async () => {
  const t = await boot();
  try {
    await t.scrollTo(1000);
    await t.scrollTo(900);
    assert.equal(t.isShown(), true, '上滑后可见');

    t.btn.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(t.isShown(), false, '点击后立即收起');
    assert.equal(t.calls.scrollTo.length, 1, '调用了 scrollTo');
    const arg = t.calls.scrollTo[0];
    assert.equal(arg.top, 0, '目标为顶部');
    assert.equal(arg.behavior, 'smooth', '平滑滚动');

    // 模拟平滑滚动中途（returning 标志尚未到期）继续上滑：不应弹出
    await t.scrollTo(800);
    assert.equal(t.isShown(), false, '回顶途中不弹出');

    // 模拟到达顶部 → 越过门槛分支重置 returning；之后再次上滑可恢复显示
    await t.scrollTo(0);
    await t.scrollTo(1000);
    await t.scrollTo(900);
    assert.equal(t.isShown(), true, '回顶完成后再次上滑可恢复显示');
  } finally { t.close(); }
});

test('回到顶部按钮：停手后按共享空闲时长自动收起', async () => {
  const t = await boot();
  try {
    t.win.CX.FLOAT_BARS_HIDE_DELAY = 50; // 缩短等待，验证读取共享常量
    await t.scrollTo(1200);
    await t.scrollTo(1100);
    assert.equal(t.isShown(), true, '上滑出现');
    await sleep(90);
    assert.equal(t.isShown(), false, '停手超过空闲时长自动收起');
  } finally { t.close(); }
});

test('回到顶部按钮与浮动边栏互斥：浮动边栏显示期间 html 带让位类，收起后移除', async () => {
  const t = await boot();
  try {
    await t.scrollTo(1000);
    await t.scrollTo(900);
    assert.equal(t.isShown(), true, '回顶按钮已显示');

    const doc = t.win.document;
    const outline = doc.querySelector('#app .outline-page');
    assert.ok(outline, '存在正文空白容器');

    // 点击空白处 → nav-stack 唤出浮动边栏
    outline.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(20);
    assert.equal(doc.documentElement.classList.contains('cx-float-bars-visible'), true, '浮动边栏显示时添加让位类');
    assert.equal(t.win.document.querySelector('.cx-float-nav').classList.contains('show'), true, '浮动栏已显示');

    // 点击外部 → hide() 移除让位类
    outline.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await sleep(20);
    assert.equal(doc.documentElement.classList.contains('cx-float-bars-visible'), false, '浮动边栏收起后移除让位类');
    assert.equal(t.win.document.querySelector('.cx-float-nav').classList.contains('show'), false, '浮动栏已收起');
  } finally { t.close(); }
});