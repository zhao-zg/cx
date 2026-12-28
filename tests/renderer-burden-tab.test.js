'use strict';
/* 晨读（cx）页面的「负担」页签（独立视图 burden）回归测试（jsdom）
 *
 * 需求：
 * 1. 「负担」放在晨读所在的那一栏（顶部视图导航：纲目 / 听抄 / 晨读 / 负担 / 诗歌 / 职事）
 * 2. 负担内容保留原 Notion 内容的重点标记（加粗 / 下划线 / 字体颜色）
 * 3. 页签内标识「仅供参考」
 *
 * 运行：node --test tests/renderer-burden-tab.test.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const DAYS = ['周一', '周二', '周三', '周四', '周五', '周六'];
const BURDEN_BLOCKS = [
  {
    type: 'heading', level: 1, text: '一、荣耀的神——显现',
    runs: [
      { text: '一、荣耀的神', marks: ['b', 'color:red'] },
      { text: '——显现', marks: ['b', 'color:blue'] },
    ],
  },
  {
    type: 'paragraph', text: '神借着一再显现（徒七2）',
    runs: [
      { text: '神借着', marks: [] },
      { text: '一再显现', marks: ['u', 'color:teal'] },
      { text: '（徒七2）', marks: ['b'] },
    ],
  },
  { type: 'paragraph', text: '第二段正文。' },
  { type: 'paragraph', text: '背景重点', runs: [{ text: '背景重点', marks: ['bg:orange'] }] },
];

function makeTraining(burdenBlocks) {
  const revivals = [];
  for (let i = 0; i < 6; i++) {
    revivals.push({
      day: DAYS[i],
      outline: [],
      feeding_scriptures: [],
      morning_feeding: ['晨兴喂养段落' + (i + 1)],
      message_reading: [],
    });
  }
  const chapter = {
    number: 1,
    title: '测试篇',
    hymn_number: '',
    hymn_image: '',
    hymn_lyrics: [],
    hymn_images: [],
    scripture: '',
    outline_sections: [],
    detail_sections: [],
    has_listen_block: false,
    message_content: [],
    ministry_excerpt: '',
    morning_revivals: revivals,
  };
  if (burdenBlocks) {
    chapter.burden = {
      page_id: 'p-1',
      page_url: 'https://mygoodland.notion.site/p1',
      blocks: burdenBlocks,
    };
  }
  return {
    path: 'test-batch',
    title: '测试特会',
    subtitle: '',
    year: '2026',
    season: '05 测试',
    mottos: [],
    chapters: [chapter],
  };
}

function bootRenderer(training) {
  const dom = new JSDOM('<!doctype html><html><body><div id="homeView"></div><div id="app"></div></body></html>', {
    url: 'https://example.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  win.localStorage.clear();
  win.scrollTo = function () {};
  win.matchMedia = function () { return { matches: false }; };
  win.CX = {};
  win.CXSpeech = { init: function () {} };
  win.CXRouter = {
    navigateReplace: function () { win.__redirectedTo = Array.prototype.slice.call(arguments); },
    navigate: function () {},
  };
  win.fetch = function (url) {
    if (String(url).indexOf('test-batch/training.json') >= 0) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(JSON.parse(JSON.stringify(training))) });
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')) });
  };
  win.eval(fs.readFileSync(path.join(ROOT, 'src/static/js/ref-detector.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'src/static/js/renderer.js'), 'utf8'));
  return dom;
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function renderView(win, viewType) {
  win.CXRenderer.renderChapterView('test-batch', 1, viewType);
  await sleep(300);
}

function navLinks(win) {
  return Array.from(win.document.querySelectorAll('.page-navigation .nav-link'));
}

test('晨读页签不变：天页签仍只有周一至周六，不再混入负担页', async () => {
  const dom = bootRenderer(makeTraining(BURDEN_BLOCKS));
  const win = dom.window;
  try {
    await renderView(win, 'cx');
    const links = Array.from(win.document.querySelectorAll('.day-navigation .day-link'));
    assert.equal(links.length, 6);
    assert.deepEqual(links.map(function (l) { return l.textContent; }), DAYS);
    assert.equal(win.document.querySelectorAll('.day-page').length, 6);
    assert.equal(win.document.querySelector('.pages-container').getAttribute('data-total-pages'), '6');
    assert.ok(!win.document.querySelector('.burden-tab'));
    assert.ok(!win.document.querySelector('.burden-page'));
  } finally {
    win.close();
  }
});

test('「负担」页签与晨读同栏（顶部导航），并显示抓取内容与「仅供参考」', async () => {
  const dom = bootRenderer(makeTraining(BURDEN_BLOCKS));
  const win = dom.window;
  try {
    await renderView(win, 'burden');
    // 顶部视图导航包含 晨读 + 负担，且负担与晨读相邻并在其右侧
    const labels = navLinks(win).map(function (a) { return a.textContent; });
    const cxIdx = labels.indexOf('晨读');
    const burdenIdx = labels.indexOf('负担');
    assert.ok(cxIdx >= 0, '有晨读数据时导航应包含 晨读');
    assert.equal(burdenIdx, cxIdx + 1, '负担页签应放在晨读同一栏的右侧');
    const burdenLink = navLinks(win)[burdenIdx];
    assert.ok(burdenLink.classList.contains('active'), '负担视图下页签高亮');
    assert.ok(burdenLink.getAttribute('onclick').indexOf('/1/burden') >= 0);

    // 页签内标识「仅供参考」
    const page = win.document.querySelector('.burden-page');
    assert.ok(page, '应渲染 burden 视图');
    assert.ok(win.document.querySelector('.burden-content'));
    assert.ok(page.querySelector('.burden-notice').textContent.indexOf('仅供参考') >= 0);
    assert.equal(win.document.title, '第1篇 - 负担');

    // 标题 / 正文
    const headings = page.querySelectorAll('.burden-heading');
    assert.equal(headings.length, 1);
    assert.ok(headings[0].classList.contains('burden-heading-lv1'));
    assert.ok(headings[0].textContent.indexOf('一、荣耀的神——显现') >= 0);
    const paras = page.querySelectorAll('p.content-text:not(.burden-heading)');
    assert.equal(paras.length, 3);
    assert.ok(paras[0].textContent.indexOf('神借着一再显现') >= 0);
    assert.equal(paras[1].textContent, '第二段正文。');
    assert.equal(paras[2].textContent, '背景重点');
  } finally {
    win.close();
  }
});

test('保留原内容的重点标记（加粗 / 下划线 / 字体颜色）', async () => {
  const dom = bootRenderer(makeTraining(BURDEN_BLOCKS));
  const win = dom.window;
  try {
    await renderView(win, 'burden');
    const page = win.document.querySelector('.burden-page');

    const red = page.querySelector('.bm-b.bm-color-red');
    assert.ok(red, '红色字体+加粗片段应保留');
    assert.equal(red.textContent, '一、荣耀的神');
    const blue = page.querySelector('.bm-b.bm-color-blue');
    assert.ok(blue, '蓝色字体+加粗片段应保留');
    assert.equal(blue.textContent, '——显现');

    const teal = page.querySelector('.bm-u.bm-color-teal');
    assert.ok(teal, '青绿字体+下划线重点应保留');
    assert.equal(teal.textContent, '一再显现');
    assert.ok(teal.classList.contains('bm-b') === false, '无加粗标记的片段不应误加 bm-b');
    assert.ok(!page.querySelector('.bm-hl-red, .bm-hl-blue, .bm-hl-teal'), '不应再渲染背景高亮');

    // 少量背景色标记仍按背景呈现（与字体颜色区分）
    const bg = page.querySelector('.bm-bg-orange');
    assert.ok(bg, '背景色片段应保留');
    assert.equal(bg.textContent, '背景重点');
    assert.ok(!bg.classList.contains('bm-b'));

    // 未带格式的普通正文不套 span
    const plain = page.querySelectorAll('p.content-text:not(.burden-heading)')[1];
    assert.equal(plain.innerHTML, '第二段正文。');
  } finally {
    win.close();
  }
});

test('TTS 元素收集包含负担页正文与标题，不读「仅供参考」提示', async () => {
  const dom = bootRenderer(makeTraining(BURDEN_BLOCKS));
  const win = dom.window;
  try {
    await renderView(win, 'burden');
    const segs = win.CXRenderer.buildGetElements('burden', {})();
    const texts = segs.map(function (s) { return s.el.textContent; });
    assert.ok(texts.some(function (t) { return t.indexOf('一、荣耀的神') >= 0; }), '应读取标题');
    assert.ok(texts.some(function (t) { return t.indexOf('第二段正文') >= 0; }), '应读取正文');
    assert.ok(!texts.some(function (t) { return t.indexOf('仅供参考') >= 0; }), '提示语不参与朗读');
  } finally {
    win.close();
  }
});

test('无负担内容时不出现负担页签；直接访问 burden 显示暂无内容', async () => {
  const dom = bootRenderer(makeTraining(null));
  const win = dom.window;
  try {
    await renderView(win, 'cv');
    const labels = navLinks(win).map(function (a) { return a.textContent; });
    assert.ok(labels.indexOf('负担') < 0, '无 burden 时导航不出现负担页签');

    await renderView(win, 'burden');
    assert.ok(win.document.querySelector('.burden-page'));
    const labels2 = navLinks(win).map(function (a) { return a.textContent; });
    assert.ok(labels2.indexOf('负担') < 0);
    assert.ok(win.document.querySelector('.burden-page').textContent.indexOf('暂无负担应用内容') >= 0);
    assert.ok(!win.document.querySelector('.burden-notice'));
  } finally {
    win.close();
  }
});