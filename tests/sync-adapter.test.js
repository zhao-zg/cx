'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const script = file => source('src/static/js/' + file + '.js');
const plain = value => JSON.parse(JSON.stringify(value));
const records = entries => Object.assign(Object.create(null), entries);
const auto = { enabled: true, path: '2026-04', chapter: 1, anchorWeek: '2026-12-07', updatedAt: 10 };
const speech = { pct: 46.1234, day: 0, ts: 20 };
const book = { id: 'bm1', path: '2026-04/1/cx', scrollY: 15, title: '周一', batchPath: '2026-04',
  chapterNum: 1, viewType: 'cx', dayIndex: 0, timestamp: 30 };
const note = { id: '123', start: 2, end: 4, text: '晨兴', color: null, note: '笔记', underline: true,
  prefix: '前', suffix: '后', scope: 'content', timestamp: 40 };
const page = '/2026-04/1_cx.htm';
const paired = '/2026-04/1_cv.htm';
const speechKey = 'cx_speech:2026-04/1/cx';
const viewKey = 'cx_chapter_view:2026-04/1';
const scrollKey = 'cx_scroll:2026-04/1/cv';
const bookKey = 'bookmark:2026-04/1/cx:0';
const noteKey = 'highlight:' + page + ':123';

// 使用项目自带的 localForage 和 jsdom 的 localStorage 驱动，不依赖构建产物。
function boot(t) {
  const { window: win } = new JSDOM('<!doctype html><div class="container"><div class="header"></div></div><div id="app"></div>',
    { url: 'https://example.test/#/2026-04/1/cx', runScripts: 'outside-only' });
  t.after(() => win.close());
  win.eval(script('vendor/localforage.min'));
  win.eval(script('sync-adapter'));
  const store = storeName => win.localforage.createInstance({ name: 'cx', storeName,
    driver: [win.localforage.INDEXEDDB, win.localforage.LOCALSTORAGE] });
  return { win, ls: win.localStorage, api: win.CX.syncConfig, marks: store('bookmarks'), notes: store('highlights') };
}

test('只同步实际阅读数据；配对页同名划线和晨读同章不同天的书签均为独立记录', async t => {
  const { api, win, ls, marks, notes } = boot(t);
  ls.setItem('cx_auto_progress', JSON.stringify(auto));
  ls.setItem(speechKey, JSON.stringify(speech));
  ls.setItem(scrollKey, '10.25');
  ls.setItem(viewKey, 'cx');
  ls.setItem('cx_scroll:motto_song:local-2026-01', '123');
  for (const key of ['cx_last_page', 'cx_ui_style', 'cx_dev_mode', 'cx_crash_log', 'cx_ap_target',
    'cx_bm_day:2026-04/1/cx', 'cx_scroll:home', 'cx_scroll:../password', 'cx_speech:token', 'cx_dav_password']) {
    ls.setItem(key, '不得发送');
  }
  await win.localforage.setItem('cx_search_2026-04', '不得发送');
  await marks.setItem('cx_bookmarks', [book, { ...book, id: 'bm2', dayIndex: 1 }]);
  await notes.setItem(page, [note]);
  await notes.setItem(paired, [note]);
  await notes.setItem('cache', '不得发送');
  const data = await api.read();
  assert.equal(api.appId, 'cx');
  assert.equal(Object.getPrototypeOf(data), null);
  assert.deepEqual(plain(data), {
    cx_auto_progress: auto, [speechKey]: speech, [scrollKey]: '10.25', [viewKey]: 'cx',
    'cx_scroll:motto_song:local-2026-01': '123',
    [bookKey]: book, 'bookmark:2026-04/1/cx:1': { ...book, id: 'bm2', dayIndex: 1 },
    [noteKey]: note, ['highlight:' + paired + ':123']: note
  });
  assert.deepEqual(['cx_auto_progress', speechKey, bookKey, noteKey, scrollKey].map(k => api.timestamp(k, data[k])),
    [10, 20, 30, 40, 0]);
});

test('共享 TTS 字符断点可往返同步，仍接受旧百分比断点，拒绝残缺或越界数据', async t => {
  const a = boot(t), b = boot(t);
  for (const lang of ['zh-CN', 'en-US']) {
    const value = { confirmed: 6, total: 10, lang, pct: 60, day: null, ts: 20 };
    a.ls.setItem(speechKey, JSON.stringify(value));
    await b.api.write(await a.api.read(), await b.api.read());
    assert.deepEqual(JSON.parse(b.ls.getItem(speechKey)), value);
    for (const invalid of [{ confirmed: -1 }, { confirmed: 10 }, { total: 0 }, { lang: 'invalid' }, { extra: 1 }]) {
      assert.equal(a.api.valid(speechKey, { ...value, ...invalid }), false);
    }
  }
  assert.equal(a.api.valid(speechKey, { ...speech, confirmed: 1 }), false);
  assert.equal(a.api.valid(speechKey, speech), true);
});

test('只回写变更组，按条增删，保留同期新增的其他条目；反向写回可回滚', async t => {
  const { api, win, ls, marks, notes } = boot(t);
  const third = { ...note, id: '3' };
  await marks.setItem('cx_bookmarks', [book]);
  await notes.setItem(page, [note]);
  await notes.setItem(paired, [note]);
  ls.setItem(speechKey, JSON.stringify(speech));
  ls.setItem('cx_ap_target', '旧的当天定位');
  const before = await api.read();
  const writes = [];
  for (const method of ['setItem', 'removeItem']) {
    const original = win.Storage.prototype[method];
    win.Storage.prototype[method] = function (k, ...args) { writes.push(k); return original.call(this, k, ...args); };
  }
  await api.write({ ...before, [speechKey]: { ts: 20, day: 0, pct: 46.1234 } }, before);
  assert.deepEqual(writes, []);
  await notes.setItem(page, [note, third]);
  const next = records({ ...before, cx_auto_progress: auto, [bookKey]: { ...book, id: 'other', title: '更新' },
    'bookmark:2026-04/1/cx:2': { ...book, dayIndex: 2, timestamp: 80 },
    ['highlight:' + page + ':2']: { ...note, id: '2', note: '新增' } });
  delete next[noteKey];
  delete next[speechKey];
  await api.write(next, before);
  assert.deepEqual(plain(await marks.getItem('cx_bookmarks')).map(bm => bm.id), ['bm1', 'other']);
  assert.deepEqual(plain(await notes.getItem(page)), [third, { ...note, id: '2', note: '新增' }]);
  assert.equal(writes.some(k => k.includes(paired)), false);
  assert.equal(ls.getItem(speechKey), null);
  assert.equal(ls.getItem('cx_ap_target'), null);
  assert.deepEqual(JSON.parse(ls.getItem('cx_auto_progress')), auto);
  await api.write(before, next);
  assert.deepEqual(plain(await api.read()), { ...plain(before), ['highlight:' + page + ':3']: third });
  await api.write(records({}), await api.read());
  assert.equal(await marks.getItem('cx_bookmarks'), null);
  assert.equal(await notes.getItem(page), null);
});

test('拒绝未授权键、异常值、额外字段与伪造的删除请求，写入前校验整个结果', async t => {
  const { api, ls } = boot(t);
  for (const [key, value] of [
    ['__proto__', {}], ['cx_dev_mode', '1'], ['cx_last_page', 'https://example.test/'], ['cx_ap_target', auto],
    [viewKey, 'unknown'], [scrollKey, 'Infinity'], [speechKey, { ...speech, pct: 101 }],
    [speechKey, { ...speech, password: 'secret' }], ['cx_auto_progress', { ...auto, anchorWeek: '2026-02-30' }],
    [bookKey, { ...book, id: 'bad"' }], [bookKey, { ...book, path: '../' }], [bookKey, { ...book, dayIndex: 1 }],
    [noteKey, { ...note, color: 'style' }], [noteKey, { ...note, note: {} }], [noteKey, { ...note, end: 2 }],
    [noteKey, { ...note, extra: 'secret' }], ['highlight:/secret:123', note], ['highlight:__proto__:123', note]
  ]) assert.equal(api.valid(key, value), false, key);
  const legacy = { id: '1', start: 0, end: 2, text: '早期', color: 'note', timestamp: 1 };
  assert.equal(api.valid('highlight:/local-20261201123000/5_burden.htm:1', legacy), true);
  ls.setItem('cx_dev_mode', '1');
  await assert.rejects(api.write({ [scrollKey]: '30', cx_dev_mode: '0' }, {}), /格式/);
  await assert.rejects(api.write({}, { cx_dev_mode: '1' }), /格式/);
  assert.equal(ls.getItem('cx_dev_mode'), '1');
  assert.equal(ls.getItem(scrollKey), null);
  const list = records({});
  for (let i = 1; i <= 101; i++) {
    const route = `2026-04/${i}/cx`;
    list[`bookmark:${route}:0`] = { ...book, path: route, chapterNum: i, id: 'b' + i };
  }
  assert.throws(() => api.validateAll(list), /100/);
  assert.throws(() => api.validateAll({ [bookKey]: book, 'bookmark:2026-04/1/cx:1': { ...book, dayIndex: 1 } }), /重复/);
});

test('迁移未完成、不可读、格式损坏或存储空间不足时报告错误，不能退化为空库', async t => {
  const { api, win, ls, marks } = boot(t);
  ls.setItem('cx_highlights', '{}');
  await assert.rejects(api.read(), /迁移/);
  ls.removeItem('cx_highlights');
  ls.setItem(speechKey, '{');
  await assert.rejects(api.read(), { name: 'SyntaxError' });
  ls.removeItem(speechKey);
  await marks.setItem('cx_bookmarks', { invalid: true });
  await assert.rejects(api.read(), /格式/);
  await marks.setItem('cx_bookmarks', [null]);
  await assert.rejects(api.read(), /格式/);
  await marks.removeItem('cx_bookmarks');
  win.Storage.prototype.setItem = () => { throw new Error('quota'); };
  await assert.rejects(api.write({ [noteKey]: note }, {}), /quota/);
  await assert.rejects(api.write({ [viewKey]: 'cx' }, {}), /quota/);
  const original = win.Storage.prototype.getItem;
  win.Storage.prototype.getItem = function (key) {
    if (key.includes('cx_bookmarks')) throw new Error('read error');
    return original.call(this, key);
  };
  await assert.rejects(api.read(), /read error/);
});

test('两端通过共享局域网数据包与 WebDAV 传输，逐条合并、传递删除并隔离私有配置', async t => {
  const a = boot(t), b = boot(t);
  let remote = null;
  for (const { win } of [a, b]) {
    Object.assign(win, { TextEncoder, TextDecoder });
    for (const module of ['index', 'records', 'dav']) win.eval(script('shared/sync/' + module));
    win.fetch = async (url, { method, headers, body }) => {
      assert.equal(url, 'https://example.test/dav/stmn-cx-v1.json');
      if (method === 'GET') return { status: remote ? 200 : 404, headers: { get: () => '"1"' }, text: () => remote };
      assert.equal(method, 'PUT');
      if (remote) assert.equal(headers['If-Match'], '"1"');
      else assert.equal(headers['If-None-Match'], '*');
      remote = body;
      return { status: 201, headers: { get: () => null } };
    };
  }
  const left = a.win.CX.sync, right = b.win.CX.sync;
  await a.marks.setItem('cx_bookmarks', [book]);
  a.ls.setItem('stmn_sync_cx_server', '私有配置');
  await b.notes.setItem(page, [note]);
  await right.SyncCore.importFromZip(await left.SyncCore.generateZipBytes());
  assert.deepEqual(plain(await b.api.read()), { [bookKey]: book, [noteKey]: note });
  assert.equal(b.ls.getItem('stmn_sync_cx_server'), null);
  const config = { url: 'https://example.test/dav/', username: '我', password: '私有密码' };
  await right.syncDav(config);
  assert.equal((await left.syncDav(config)).changed, true);
  assert.deepEqual(plain(await a.notes.getItem(page)), [note]);
  await a.marks.removeItem('cx_bookmarks');
  a.ls.setItem(scrollKey, '105');
  assert.equal((await left.syncDav(config)).pushed, true);
  assert.doesNotMatch(remote, /私有|stmn_sync_cx/);
  await right.syncDav(config);
  assert.deepEqual(plain(await b.api.read()), { [scrollKey]: '105', [noteKey]: note });
});

test('常规重置清理本机同步基线与地址，单独清理划线不重置同步', async t => {
  const { win, ls, marks } = boot(t);
  win.CX.sponsor = { evaluate() {} };
  win.HTMLCanvasElement.prototype.getContext = () => null;
  win.eval(script('icons'));
  win.eval(script('theme-toggle'));
  if (win.document.readyState === 'loading') await new Promise(r => win.document.addEventListener('DOMContentLoaded', r));
  const store = win.localforage.createInstance({ name: 'stmn_sync_cx', storeName: 'records' });
  await store.setItem('baseline', '本机同步基线');
  ls.setItem('stmn_sync_cx_initialized', '1');
  ls.setItem('stmn_sync_cx_server', '私有配置');
  await marks.setItem('cx_bookmarks', [book]);
  for (const option of ['notes', 'regular']) {
    const selected = new Promise(resolve => win.CX.showClearDialog(resolve));
    const mask = win.document.querySelector('#cxClearDialogMask');
    mask.querySelector(`[data-val=${option}]`).click();
    mask.querySelector('[data-action=confirm]').click();
    assert.equal(await selected, option);
    const keep = option === 'notes';
    assert.equal(await store.getItem('baseline'), keep ? '本机同步基线' : null);
    assert.equal(ls.getItem('stmn_sync_cx_initialized'), keep ? '1' : null);
    assert.equal(ls.getItem('stmn_sync_cx_server'), keep ? '私有配置' : null);
    assert.deepEqual(plain(await marks.getItem('cx_bookmarks')), [book]);
  }
});

test('刷新和切后台不会用旧视口覆盖同步位置；下一次滚动后恢复保存', async t => {
  const { api, win, ls } = boot(t);
  win.CXSearch = {};
  win.fetch = async () => ({ ok: true, json: async () => ({ title: '晨兴', chapters: [] }) });
  win.eval(script('renderer'));
  await win.CXRenderer.loadTraining('2026-04');
  win.CXRenderer.renderBatchIndex('2026-04');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(win.document.querySelector('#app .index-page'));
  const key = 'cx_scroll:idx:2026-04';
  win.scrollY = 32;
  win.dispatchEvent(new win.Event('scroll'));
  await api.write({ [key]: '720' }, {});
  for (const event of ['beforeunload', 'pagehide']) win.dispatchEvent(new win.Event(event));
  assert.equal(ls.getItem(key), '720');
  win.scrollY = 55;
  win.dispatchEvent(new win.Event('scroll'));
  win.dispatchEvent(new win.Event('pagehide'));
  assert.equal(ls.getItem(key), '55');
});

for (const ui of ['modern', 'classic']) {
  test(ui + ' 界面：设置 → 内容与数据 → 数据与同步，关闭面板后打开共享入口', { timeout: 3000 }, async t => {
    const { win, ls } = boot(t);
    ls.setItem('cx_ui_style', ui);
    win.document.documentElement.setAttribute('data-ui-style', ui);
    win.CX.sponsor = { evaluate() {} };
    win.HTMLCanvasElement.prototype.getContext = () => null;
    win.eval(script('icons'));
    win.eval(script('theme-toggle'));
    if (win.document.readyState === 'loading') await new Promise(r => win.document.addEventListener('DOMContentLoaded', r));
    const button = win.document.querySelector('#settingsActionsSection .content-actions #dataSyncBtn');
    assert.equal(button.textContent.trim(), '数据与同步');
    const shown = new Promise(resolve => { win.CX.sync = { show: resolve }; });
    win.document.querySelector('.theme-toggle-btn').click();
    assert.equal(win.CX.backStack.size(), 1);
    let cancelled = false;
    win.CXSpeech = { getState: () => 'paused', cancel: () => { cancelled = true; } };
    win.confirm = () => false;
    button.click();
    assert.equal(cancelled, false);
    assert.equal(win.CX.backStack.size(), 1);
    win.confirm = () => true;
    button.click();
    await shown;
    assert.equal(cancelled, true);
    assert.equal(win.CX.backStack.size(), 0);
    assert.ok(!win.document.querySelector('#themePanel').classList.contains('show'));
  });
}

test('仅两个 defer 入口，依赖纳入离线资源及两个构建复制列表', () => {
  const html = source('src/static/index.html');
  const scripts = [...html.matchAll(/<script\b[^>]*src="([^"]+)"[^>]*>/g)];
  const names = scripts.map(m => m[1]);
  const entries = scripts.filter(m => m[1].startsWith('js/shared/sync/') || m[1] === 'js/sync-adapter.js');
  assert.deepEqual(entries.map(m => m[1]), ['js/sync-adapter.js', 'js/shared/sync/index.js']);
  assert.ok(entries.every(m => m[0].includes('defer')));
  for (const file of ['vendor/localforage.min.js', 'js/theme-toggle.js']) {
    assert.ok(names.includes(file) && names.indexOf(file) < names.indexOf('js/sync-adapter.js'));
  }
  const core = html.match(/window\.__cxCoreUrls\s*=\s*\[([\s\S]*?)\]/)[1];
  assert.ok(core.includes('./js/sync-adapter.js'));
  for (const file of ['index.js', 'records.js', 'dav.js', 'lan-sync-panel.js', 'lan-sync-webrtc.js',
    'lan-sync-webrtc-ui.js', 'qrcode.min.js', 'lz-string.min.js', 'jsqr.min.js', 'css-lan-sync.css', 'sync.css']) {
    assert.ok(core.includes('./js/shared/sync/' + file), file);
  }
  for (const file of ['main.py', 'src/generator.py']) {
    assert.match(source(file), /shared_js_files\s*=\s*\[[^\]]*'sync-adapter\.js'/);
  }
});
