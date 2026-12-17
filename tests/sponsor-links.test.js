'use strict';
/* 顾念微工快捷链接回归测试（jsdom）
 *
 * 背景：sponsor_links 中同文字的多个镜像地址会在弹框里显示成多条。
 * 修复语义：同文字链接合并为一条、随机选一条地址展示；点击时仍并发探测择优，
 * 全部不可达时随机回退同组镜像。
 *
 * 运行：node --test tests/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SRC = path.join(__dirname, '..', 'src', 'static', 'js', 'sponsor-core.js');
const URLS = [
  'https://apk.one.test/',
  'https://apk.two.test/',
  'https://apk.three.test/',
  'https://apk.four.test/',
];

function boot(links) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://example.test/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  win.CX = {};
  win.CX_SERVERS = { sponsorLinks: links };
  win.eval(fs.readFileSync(SRC, 'utf8'));
  const sponsor = win.CXSponsor.createSponsor({
    servers: function () { return win.CX_SERVERS; },
    activeKey: 'test_active_ms',
  });
  return { win, sponsor, dom };
}

function sameTextLinks() {
  return URLS.map(function (url) { return { text: '软件维护合辑', url: url }; });
}

test('同文字的多条镜像只展示一条并随机选一条地址', () => {
  const t = boot(sameTextLinks());
  try {
    const random = t.win.Math.random;
    t.win.Math.random = function () { return 0.6; };
    const list = t.sponsor.links();
    assert.equal(list.length, 1);
    assert.equal(list[0].text, '软件维护合辑');
    assert.equal(list[0].url, URLS[2]);

    const html = t.sponsor.linksHtml();
    assert.equal((html.match(/class="cx-sponsor-link"/g) || []).length, 1);
    assert.ok(html.includes('href="https://apk.three.test/"'));
    t.win.Math.random = random;
  } finally {
    t.dom.window.close();
  }
});

test('不同文字的链接各自保留一条（分组渲染）', () => {
  const links = sameTextLinks().concat([
    { text: '备用入口', url: 'https://other.test/' },
  ]);
  const t = boot(links);
  try {
    const list = t.sponsor.links();
    assert.deepEqual(
      Array.from(list.map(function (l) { return l.text; })),
      ['软件维护合辑', '备用入口']
    );
    const html = t.sponsor.linksHtml();
    assert.equal((html.match(/class="cx-sponsor-link"/g) || []).length, 2);
    assert.ok(html.includes('🔗 备用入口'));
  } finally {
    t.dom.window.close();
  }
});

test('点击单个入口时并发探测所有镜像并打开可达地址', async () => {
  const t = boot(sameTextLinks());
  try {
    const probed = [];
    t.win.CX.raceFastest = function (urls) {
      probed.push.apply(probed, urls);
      return Promise.resolve({ url: 'https://apk.two.test/' });
    };
    const opened = [];
    t.win.open = function (url) { opened.push(url); };

    t.sponsor.openLink(0);
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    assert.deepEqual(probed.slice().sort(), URLS.slice().sort());
    assert.deepEqual(opened, ['https://apk.two.test/']);
  } finally {
    t.dom.window.close();
  }
});

test('所有镜像不可达时随机兜底打开其中一条', async () => {
  const t = boot(sameTextLinks());
  try {
    t.win.CX.raceFastest = function () {
      return Promise.reject(new Error('all unreachable'));
    };
    const random = t.win.Math.random;
    t.win.Math.random = function () { return 0.1; };
    const opened = [];
    t.win.open = function (url) { opened.push(url); };

    t.sponsor.openLink(0);
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    assert.deepEqual(opened, [URLS[0]]);
    t.win.Math.random = random;
  } finally {
    t.dom.window.close();
  }
});

test('只有一个地址时直接打开，不发起探测', () => {
  const t = boot([{ text: '唯一入口', url: 'https://only.test/' }]);
  try {
    let raced = false;
    t.win.CX.raceFastest = function () { raced = true; return Promise.resolve('x'); };
    const opened = [];
    t.win.open = function (url) { opened.push(url); };

    t.sponsor.openLink(0);
    assert.equal(raced, false);
    assert.deepEqual(opened, ['https://only.test/']);
  } finally {
    t.dom.window.close();
  }
});
