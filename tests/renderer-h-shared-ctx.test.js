// 听抄（h 视图）同级大点经文上下文回归测试
//
// 2026-05 第 4 篇：肆/伍大点标题原文省略书卷（「—16～18节，…」），
// 必须继承前面壹/贰/叁大点建立的创 22 章上下文，不能退回听抄正文末尾的创 2 章。
// 根因：renderH 曾把 msgCtxBox.val 字符串传给每个一级大点，toCtxBox 因此
// 每次新建独立上下文；修复后传共享 msgCtxBox，与 cv/ts 视图一致。
//
// 运行：node --test tests/renderer-h-shared-ctx.test.js

const fs = require('fs');
const path = require('path');

const BATCHES = ['2026-02', '2026-03', '2026-04', '2026-05', '2026-06'];
const TRAINING_BY_BATCH = {};
for (const batch of BATCHES) {
  const file = path.resolve(__dirname, '..', 'output', batch, 'training.json');
  TRAINING_BY_BATCH[batch] = fs.readFileSync(file, 'utf8');
}
const clone = (s) => JSON.parse(s);

function fakeEl() {
  return {
    _html: '',
    style: {},
    dataset: {},
    textContent: '',
    appendChild() {},
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    classList: { add() {}, remove() {}, contains() { return false; } },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}
Object.defineProperty(fakeEl.prototype, 'innerHTML', {
  get() { return this._html; },
  set(v) { this._html = String(v); },
});

const appEl = fakeEl();
const bodyEl = { appendChild() {}, querySelector() { return null; } };
const themeBtn = { parentElement: bodyEl, appendChild() {} };

global.document = {
  title: '',
  body: bodyEl,
  getElementById(id) {
    if (id === 'app') return appEl;
    if (id === 'homeView') return fakeEl();
    if (id === 'bottomControlBar' || id === 'playPauseBtn') return fakeEl();
    return null;
  },
  querySelector(sel) {
    if (sel === '.theme-toggle-btn') return themeBtn;
    return null;
  },
  querySelectorAll() { return []; },
  addEventListener() {},
  removeEventListener() {},
};

function makeStorage() {
  return {
    _s: {},
    getItem(k) { return Object.prototype.hasOwnProperty.call(this._s, k) ? this._s[k] : null; },
    setItem(k, v) { this._s[k] = String(v); },
    removeItem(k) { delete this._s[k]; },
  };
}
const lsStub = makeStorage();
const ssStub = makeStorage();
global.localStorage = lsStub;
global.sessionStorage = ssStub;

global.window = {
  CX_ROOT: './',
  location: { origin: '', href: 'test://x' },
  scrollY: 0,
  scrollTo() {},
  requestAnimationFrame(fn) { return setTimeout(fn, 0); },
  addEventListener() {},
  removeEventListener() {},
  CXSearch: {},
  CXSpeech: { init() {} },
};
global.window.localStorage = lsStub;
global.window.sessionStorage = ssStub;

global.fetch = function (url) {
  const u = String(url);
  const m = u.match(/(\d{4}-\d{2})\/training\.json/);
  if (m && TRAINING_BY_BATCH[m[1]]) {
    const raw = TRAINING_BY_BATCH[m[1]];
    return Promise.resolve({ ok: true, json: () => Promise.resolve(clone(raw)) });
  }
  return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')) });
};

require('../src/static/js/ref-detector.js');
require('../src/static/js/renderer.js');
const R = () => global.window.CXRenderer;

const { test } = require('node:test');
const assert = require('node:assert/strict');

async function flush(n) {
  n = n || 10;
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

async function renderOnce(viewType, batch, chapter) {
  batch = batch || '2026-05';
  chapter = chapter || 4;
  appEl.innerHTML = '';
  R().renderChapterView(batch, chapter, viewType);
  await flush();
  return appEl.innerHTML;
}

/** 取指定标题后面破折号引用 span 的 data-refs。 */
function dashRefsForTitle(html, titlePrefix) {
  const idx = html.indexOf(titlePrefix);
  assert.ok(idx >= 0, '应找到标题：' + titlePrefix);
  const tail = html.slice(idx, idx + 500);
  const m = tail.match(/<span class="scripture-ref" data-refs="([^"]+)">—/);
  assert.ok(m, '标题后应有破折号经文引用：' + titlePrefix);
  return m[1];
}

/** 取标题容器内全部 scripture-ref 的 data-refs（按出现顺序）。 */
function titleRefs(html, titlePrefix) {
  const idx = html.indexOf(titlePrefix);
  assert.ok(idx >= 0, '应找到标题：' + titlePrefix);
  const tail = html.slice(idx);
  const end = tail.indexOf('</div>');
  assert.ok(end > 0, '标题容器应闭合：' + titlePrefix);
  const titleHtml = tail.slice(0, end);
  const out = [];
  const re = /<span class="scripture-ref[^"]*"[^>]*data-refs="([^"]*)"/g;
  let m;
  while ((m = re.exec(titleHtml)) !== null) out.push(m[1]);
  return out;
}

const TITLE_FOUR = '以撒被献上之后，又在复活里归还，以完成神的定旨';
const TITLE_FIVE = '以撒被亚伯拉罕献给神，就繁增成为新耶路撒冷';
const GEN22 = '创22:16,创22:17,创22:18';

test('听抄：第四大点省略书卷的 16～18节 续接创 22 章', async () => {
  const html = await renderOnce('h');
  const refs = dashRefsForTitle(html, TITLE_FOUR);
  assert.ok(refs.startsWith(GEN22 + ','), '实际 refs：' + refs);
  assert.equal(refs, '创22:16,创22:17,创22:18,来11:17,来11:18,来11:19,罗4:17');
});

test('听抄：第五大点同类省略书卷引用也续接创 22 章', async () => {
  const html = await renderOnce('h');
  const refs = dashRefsForTitle(html, TITLE_FIVE);
  assert.equal(refs, '创22:16,创22:17,创22:18,罗8:29,启21:2,启21:7');
});

test('听抄与详情：两处标题的识别结果一致', async () => {
  const h = await renderOnce('h');
  const ts = await renderOnce('ts');
  for (const title of [TITLE_FOUR, TITLE_FIVE]) {
    assert.equal(dashRefsForTitle(h, title), dashRefsForTitle(ts, title), title);
  }
});

test('纲目基准：第四、第五大点均为创 22:16～18', async () => {
  const cv = await renderOnce('cv');
  assert.ok(dashRefsForTitle(cv, TITLE_FOUR).startsWith(GEN22 + ','));
  assert.ok(dashRefsForTitle(cv, TITLE_FIVE).startsWith(GEN22 + ','));
});

test('防回归：不把前文“约拿”的书卷上下文带入后续马太福音标题', async () => {
  const html = await renderOnce('h', '2026-04', 8);
  assert.deepEqual(
    titleRefs(html, '神的经纶不是外面的事，乃是基督进入我们里面作食物的事'),
    ['太15:26,太15:34,太15:36']
  );
  assert.deepEqual(
    titleRefs(html, '基督在人性里为人子，作属天的王'),
    ['太28:18']
  );
});

// 全库 252 批次、2792 篇扫描后，收窄修法只改变以下 16 处标题；
// 每处均与同篇纲目上下文、标题语义及 bible-text.json 收录经节核对。
const CALIBRATED_TITLE_CASES = [
  {
    batch: '2026-02', chapter: 2, title: '和好的职事把我们带回归神到一个地步',
    refs: ['林后5:21'],
  },
  {
    batch: '2026-02', chapter: 3, title: '我们需要在实行上认识身体',
    refs: ['林前12:20,林前12:27,林前15:58'],
  },
  {
    batch: '2026-02', chapter: 3, title: '地方召会乃是基督的身体在某一地方的显出',
    refs: ['林前1:2,林前10:32上,林前12:12,林前12:13,林前12:20,林前12:27'],
  },
  {
    batch: '2026-02', chapter: 4, title: '在婚娶之日，基督要迎娶那些多年与神的仇敌争战的人',
    refs: ['启19:7,启19:8,启19:9,启19:11,启19:12,启19:13,启19:14,启19:15,启19:16'],
  },
  {
    batch: '2026-02', chapter: 4, title: '当基督来与敌基督和他的军兵争战时',
    refs: ['启14:14,启19:7,启19:8,启19:9'],
  },
  {
    batch: '2026-02', chapter: 4, title: '构成基督新妇的得胜者，要与神的一切仇敌争战',
    refs: ['启2:7,启2:11,启2:17,启2:26,启3:5,启3:12,启3:21'],
  },
  {
    batch: '2026-03', chapter: 2, title: '唯有借着神成为人，使人成为神，才能产生基督的身体',
    refs: ['罗8:3,罗1:3,罗1:4,罗8:14,罗12:4,罗12:5'],
  },
  {
    batch: '2026-03', chapter: 4, title: '神人有神圣的权利，有分于神的种类',
    refs: ['约3:3,约3:5,约3:6,约18:36'],
  },
  {
    batch: '2026-04', chapter: 8, title: '基督是未漂过的布，为着作成新衣服',
    refs: ['太9:16,路5:36'],
  },
  {
    batch: '2026-04', chapter: 12, title: '作基督新妇的召会必须是击败神仇敌的战士',
    refs: ['弗5:25,弗5:26,弗5:27,弗6:10,弗6:11,弗6:12,弗6:13,弗6:14,弗6:15,弗6:16,弗6:17,弗6:18,启19:7,启19:8,启19:9,启19:11,启19:12,启19:13,启19:14,启19:15,启19:16'],
  },
  {
    batch: '2026-05', chapter: 4, title: TITLE_FOUR,
    refs: ['创22:16,创22:17,创22:18,来11:17,来11:18,来11:19,罗4:17'],
  },
  {
    batch: '2026-05', chapter: 4, title: TITLE_FIVE,
    refs: ['创22:16,创22:17,创22:18,罗8:29,启21:2,启21:7'],
  },
  {
    batch: '2026-05', chapter: 5, title: '以撒承受神给他父亲关于美地和独一后裔的应许',
    refs: ['创26:3,创26:4,创26:5,加3:14,加3:16'],
  },
  {
    batch: '2026-05', chapter: 7, title: '雅各的一生乃是代表神的对付',
    refs: ['创31:38,创31:39,创31:40,创31:41'],
  },
  {
    batch: '2026-06', chapter: 2, title: '为着基督的身体，我们必须天天死',
    refs: ['林前15:31,林前15:36,路9:23,腓3:10,何6:1,何6:2,何6:3'],
  },
  {
    batch: '2026-06', chapter: 4, title: '基督的佳偶借着在基督的升天里生活',
    refs: ['歌4:12-5:1,歌6:2', '歌4:4上'],
  },
];

for (const [index, c] of CALIBRATED_TITLE_CASES.entries()) {
  test(`纲目校准听抄 ${index + 1}/16：${c.batch} 第${c.chapter}篇 ${c.title.slice(0, 20)}`, async () => {
    const html = await renderOnce('h', c.batch, c.chapter);
    assert.deepEqual(titleRefs(html, c.title), c.refs);
  });
}