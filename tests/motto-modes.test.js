// 标语页三态显示（中文 / 英中对照 / 纯英文）
// 数据现状：training-enchs.json / training.json 的 mottos 可能为「中文+英文」拼接（2026-03/04/06），
// 或中文、英文交替分条（2026-01）。渲染层需按当前阅读语言拆分显示。
//
// 环境要点同 bilingual-render.test.js：IIFE 加载前 stub window/document/
// localStorage/sessionStorage/fetch；CXSearch 预置 {}。

const fs = require('fs');
const path = require('path');

const OUT = path.resolve(__dirname, '..', 'output');
const clone = (s) => JSON.parse(s);

function readOut(batch, name) {
  const p = path.join(OUT, batch, name);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8');
}

// ── DOM stub ─────────────────────────────────────────────────────────────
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
const themeBtn = { parentElement: null, appendChild() {} };
themeBtn.parentElement = bodyEl;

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
};
global.window.localStorage = lsStub;
global.window.sessionStorage = ssStub;

const fetchLog = [];
global.fetch = function (url) {
  const u = String(url);
  fetchLog.push(u);
  const m = /(?:^\.\/|\/)([^/]+)\/(training(?:-enchs)?\.json)(?:\?|$)/.exec(u);
  if (m) {
    const raw = readOut(m[1], m[2]);
    if (raw) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(clone(raw)) });
    }
  }
  return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')) });
};

require('../src/static/js/bilingual.js');
require('../src/static/js/renderer.js');
const CXB = global.window.CXBilingual;
const R = () => global.window.CXRenderer;

async function flush(n) {
  n = n || 20;
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

async function renderMottoOnce(batch, mode) {
  if (mode === 'cn') lsStub.removeItem('cx_lang_mode');
  else lsStub.setItem('cx_lang_mode', mode);
  appEl.innerHTML = '';
  R().renderMotto(batch);
  await flush(30);
  return appEl.innerHTML;
}

function countOf(html, needle) {
  let n = 0, i = 0;
  while ((i = html.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
  return n;
}

const { test } = require('node:test');
const assert = require('node:assert');

// ══ splitMotto 纯函数 ═══════════════════════════════════════════════════

test('splitMotto：句号后接英文（2026-06 第 1 条）', () => {
  const r = CXB.splitMotto('雅歌是一幅奇妙的图画，作祂的彰显。Song of Songs is a marvelous portrait.');
  assert.strictEqual(r.cn, '雅歌是一幅奇妙的图画，作祂的彰显。');
  assert.strictEqual(r.en, 'Song of Songs is a marvelous portrait.');
});

test('splitMotto：中文末尾无标点直接接英文', () => {
  const r = CXB.splitMotto('无依无靠地信靠祂的人God does not want those who are strong.');
  assert.strictEqual(r.cn, '无依无靠地信靠祂的人');
  assert.strictEqual(r.en, 'God does not want those who are strong.');
});

test('splitMotto：英文开头引号归入英文', () => {
  const r = CXB.splitMotto('求你快来！”—倪柝声"When He comes faith will be turned to facts."—Watchman Nee');
  assert.strictEqual(r.cn, '求你快来！”—倪柝声');
  assert.strictEqual(r.en, '"When He comes faith will be turned to facts."—Watchman Nee');
});

test('splitMotto：纯中文 / 纯英文 / 空串', () => {
  assert.deepStrictEqual(CXB.splitMotto('挪亚相信神，与神同行。'), { cn: '挪亚相信神，与神同行。', en: '' });
  assert.deepStrictEqual(CXB.splitMotto('Noah believed in God.'), { cn: '', en: 'Noah believed in God.' });
  assert.deepStrictEqual(CXB.splitMotto(''), { cn: '', en: '' });
  assert.deepStrictEqual(CXB.splitMotto(null), { cn: '', en: '' });
});

test('splitMotto：中文中夹有英文但后面仍有中文时不误切', () => {
  const t = '主耶稣说（参 John 1:14），道成了肉身，住在我们中间。';
  assert.deepStrictEqual(CXB.splitMotto(t), { cn: t, en: '' });
});

// ══ 2026-06（mottos 为 中文+英文 拼接）══════════════════════════════════

const C6 = '雅歌是一幅奇妙生动的图画';
const E6 = 'Song of Songs is a marvelous and vivid portrait';
const C6_LAST = '所以主耶稣啊，求你快来！”—倪柝声';
const E6_LAST = '"When He comes faith will be turned to facts';

test('2026-06 中文模式：仅显示中文、无英文、无 pair、4 条', async () => {
  const html = await renderMottoOnce('2026-06', 'cn');
  assert.ok(html.includes(C6), '中文锚点');
  assert.ok(html.includes(C6_LAST), '末条中文锚点');
  assert.ok(!html.includes(E6), '不应出现英文');
  assert.ok(!html.includes(E6_LAST), '末条不应出现英文');
  assert.equal(countOf(html, 'pair-bilingual'), 0, '中文模式不出现 pair');
  assert.equal(countOf(html, 'class="motto-line"'), 4, '4 条中文标语');
  assert.ok(!fetchLog.some((u) => u.includes('2026-06/training-enchs.json')), '中文模式无需请求 enchs');
});

test('2026-06 英中对照：中英文成对出现（en 在 cn 前），4 对', async () => {
  const html = await renderMottoOnce('2026-06', 'enchs');
  assert.ok(html.includes(C6), '中文仍在');
  assert.ok(html.includes(E6), '英文出现');
  assert.ok(html.includes(C6_LAST) && html.includes(E6_LAST), '末条中英文都在');
  assert.equal(countOf(html, 'class="motto-pair pair-bilingual"'), 4, '4 个 pair');
  const parts = html.split('<div class="motto-pair pair-bilingual">');
  for (let pi = 1; pi < parts.length; pi++) {
    const seg = parts[pi];
    const enAt = seg.indexOf('class="pair-en motto-line"');
    const cnAt = seg.indexOf('class="pair-cn motto-line"');
    assert.ok(enAt !== -1 && cnAt !== -1, 'pair 内应含 en/cn 段');
    assert.ok(enAt < cnAt, 'en 应在 cn 之前');
  }
});

test('2026-06 纯英文：仅显示英文、无中文、无 pair、4 条', async () => {
  const html = await renderMottoOnce('2026-06', 'en');
  assert.ok(html.includes(E6), '英文锚点');
  assert.ok(html.includes(E6_LAST), '末条英文锚点');
  assert.ok(!html.includes(C6), '不应出现中文');
  assert.ok(!html.includes(C6_LAST), '末条不应出现中文');
  assert.equal(countOf(html, 'pair-bilingual'), 0, '纯英文模式不出现 pair');
  assert.equal(countOf(html, 'class="motto-line"'), 4, '4 条英文标语');
});

// ══ 2026-01（training 为中文/英文交替分条，enchs 为 4 条拼接）═════════════

test('2026-01 中文模式：跳过纯英文条目，仅 4 条中文', async () => {
  const html = await renderMottoOnce('2026-01', 'cn');
  assert.ok(html.includes('约伯记启示圣经六十六卷书'), '中文锚点');
  assert.ok(!html.includes('Job reveals that the Bible'), '不应出现英文条目');
  assert.equal(countOf(html, 'class="motto-line"'), 4, '仅 4 条中文');
});

test('2026-01 英中对照：4 对中英文', async () => {
  const html = await renderMottoOnce('2026-01', 'enchs');
  assert.ok(html.includes('约伯记启示圣经六十六卷书') && html.includes('Job reveals that the Bible'));
  assert.equal(countOf(html, 'class="motto-pair pair-bilingual"'), 4, '4 对');
});

test('2026-01 纯英文：4 条英文且无中文', async () => {
  const html = await renderMottoOnce('2026-01', 'en');
  assert.ok(html.includes('Job reveals that the Bible'), '英文锚点');
  assert.ok(!html.includes('约伯记启示圣经六十六卷书'), '不应出现中文');
  assert.equal(countOf(html, 'class="motto-line"'), 4, '4 条英文');
});

// ══ 旧批次（无 enchs、纯中文）═══════════════════════════════════════════

test('2014-10 纯英文模式无 enchs：静默回退中文', async () => {
  const html = await renderMottoOnce('2014-10', 'en');
  assert.ok(html.includes('出埃及记结晶读经'), '中文兜底');
  assert.equal(countOf(html, 'pair-bilingual'), 0, '无英文数据不出现 pair');
});

test('2014-10 中文模式：输出中文标语', async () => {
  const html = await renderMottoOnce('2014-10', 'cn');
  assert.ok(html.includes('出埃及记结晶读经'));
});

// ══ 语言切换即时重渲染（theme-toggle.setLangMode 覆盖标语页）════════════

test('setLangMode：标语路径（两段）也会触发 navigateReplace 重渲染', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'static', 'js', 'theme-toggle.js'), 'utf8');
  assert.ok(/parts\.length === 2 && \(parts\[1\] === 'motto' \|\| parts\[1\] === 'motto_song'\)/.test(src),
    'setLangMode 应识别 motto/motto_song 两段路径');
  assert.ok(/parts\.length >= 3 \|\| isMottoView/.test(src), '重渲染条件包含标语页');
});