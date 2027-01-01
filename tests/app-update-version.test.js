'use strict';
/**
 * app-update.js「当前版本」取值测试
 *
 * 背景：版本号 X.Y.Z 中 X.Y 是安装包基线、Z 是热更号。0.8.6 = 安装包 0.8.0 + 第 6 次热更。
 * 包更弹窗若只取 APK versionName（0.8.0），0.8.6 的用户会看到「当前版本 0.8.0」，
 * 误以为包更到 0.9.0 之前版本先退回去了。getCurrentVersion 应优先返回运行中的热更版本。
 */

const test = require('node:test');
const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const MODULE_PATH = join(__dirname, '..', 'src', 'static', 'js', 'app-update.js');

// 极简 DOM 桩：app-update.js 只在函数内部用 DOM，加载期最多读 readyState
function stubNode() {
  return new Proxy(function () {}, {
    get: (t, k) => (k === 'readyState' ? 'complete' : stubNode()),
    apply: () => stubNode(),
    set: () => true
  });
}

function loadAppUpdate() {
  const code = readFileSync(MODULE_PATH, 'utf8');
  const noop = function () {};
  const win = {
    navigator: { standalone: false, userAgent: 'node-test' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    matchMedia: () => ({ matches: false }),
    addEventListener: noop,
    removeEventListener: noop
  };
  const ls = win.localStorage;
  const stub = stubNode();
  // app-update.js 是 IIFE，只挂 window.AppUpdate
  new Function(
    'window', 'document', 'localStorage', 'console', 'navigator', 'sessionStorage',
    'location', 'setTimeout', 'setInterval', 'fetch', 'XMLHttpRequest',
    code
  )(win, stub, ls, { log: noop, warn: noop, error: noop }, stub, stub, stub, setTimeout, setInterval, stub, stub);
  return win;
}

function makeCapacitor(version) {
  return { Plugins: { App: { getInfo: async () => ({ version: version, id: 'com.example.app' }) } } };
}

test('当前版本：有热更时取运行中的热更版本（0.8.6），而不是安装包版本（0.8.0）', async () => {
  const win = loadAppUpdate();
  win.CXHotUpdate = { getState: async () => ({ baseVersion: '0.8.0', baseLine: '0.8', activeVersion: '0.8.6' }) };
  win.Capacitor = makeCapacitor('0.8.0');
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '0.8.6');
});

test('当前版本：原生接口缺失、报错或返回空值时仍优先显示热更，缓存故障不影响读取', async () => {
  const win = loadAppUpdate();
  win.localStorage.getItem = () => '0.8.0';
  win.CXHotUpdate = { getState: async () => ({ activeVersion: '0.8.6' }) };
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '0.8.6');
  win.Capacitor = makeCapacitor('');
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '0.8.6');
  win.Capacitor.Plugins.App.getInfo = async () => { throw Error('offline'); };
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '0.8.6');
  win.CXHotUpdate.getState = async () => { throw Error('unavailable'); };
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '0.8.0');
  win.localStorage.getItem = win.localStorage.setItem = () => { throw Error('blocked'); };
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '未知');
  win.Capacitor = makeCapacitor('0.9.0');
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '0.9.0');
});

test('当前版本：无热更、热更版本为开发版标签、或没有热更引擎时退回安装包版本', async () => {
  const win = loadAppUpdate();
  win.Capacitor = makeCapacitor('0.8.0');

  win.CXHotUpdate = { getState: async () => ({ baseVersion: '0.8.0', activeVersion: '' }) };
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '0.8.0');

  win.CXHotUpdate = { getState: async () => ({ activeVersion: '0.9.1045-dev.3.abc12345' }) };
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '0.8.0', '开发版标签不参与正式版包更的版本比较');

  delete win.CXHotUpdate;
  assert.strictEqual(await win.AppUpdate.getCurrentVersion(), '0.8.0', '无热更引擎时退回安装包版本');
});
