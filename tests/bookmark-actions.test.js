'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const script = name => fs.readFileSync(path.join(__dirname, '../src/static/js', name + '.js'), 'utf8');
const original = { id: 'abc', path: '2026-06/1/cx', title: '周四读到这里', dayIndex: 3,
  batchPath: '2026-06', chapterNum: 1, viewType: 'cx', scrollY: 1150, timestamp: 100 };
const tick = () => new Promise(resolve => setImmediate(resolve));

// 使用项目自带的 localForage，模拟弹框工厂和导航，不需要 output 或网络。
async function boot(t, rows = [], route = '') {
  const { window: win } = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/#/' + route, runScripts: 'outside-only'
  });
  t.after(() => win.close());
  const doc = win.document;
  const find = selector => doc.querySelector(selector);
  const calls = [];
  win.__cxCurrentPath = route;
  win.CXRouter = { navigateReplace: value => calls.push(value) };
  win.CX = {
    backStack: { discard: () => calls.push('discard') },
    openDialog({ id, html, onClose }) {
      if (doc.getElementById(id)) return null;
      const mask = doc.createElement('div');
      mask.id = id;
      mask.innerHTML = html;
      doc.body.appendChild(mask);
      return { mask, close() { mask.remove(); if (onClose) onClose(); } };
    }
  };
  win.confirm = () => true;
  win.eval(script('vendor/localforage.min'));
  win.eval(script('icons'));
  win.eval(script('bookmark'));
  const store = win.localforage.createInstance({ name: 'cx', storeName: 'bookmarks' });
  await store.setItem('cx_bookmarks', rows);
  const api = win.CXBookmark;
  const read = async () => JSON.parse(JSON.stringify(await store.getItem('cx_bookmarks')));
  const show = async () => { api.showList(); await tick(); };
  const key = (selector, value) => find(selector).dispatchEvent(new win.KeyboardEvent('keydown', {
    key: value, bubbles: true, cancelable: true
  }));
  return { win, api, read, find, show, calls, key };
}

test('撤销更新：还原原位置、标题、时间及顺序，不回滚其间对其他天的修改', async t => {
  const other = { ...original, dayIndex: 4, id: 'def', timestamp: 200 };
  const { api, find, read } = await boot(t, [other, original]);
  await api.add({ ...original, scrollY: 2000, title: '新版' });
  assert.equal((await read())[0].scrollY, 2000);
  await api.setTitle(other.id, '周五');
  find('.cx-bm-toast-undo').click();
  await tick();
  assert.deepEqual(await read(), [{ ...other, title: '周五' }, original]);
});

test('撤销不能覆盖随后对同条书签的重命名', async t => {
  const { api, find, read } = await boot(t, [original]);
  await api.add({ ...original, scrollY: 2000 });
  await api.setTitle(original.id, '另一个窗口改名');
  find('.cx-bm-toast-undo').click();
  await tick();
  assert.equal((await read())[0].title, '另一个窗口改名');
});

test('撤销新增只移除新增项，达到上限时恢复被挤出的旧书签', async t => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...original, id: `b${i}`, chapterNum: i + 1,
    path: `2026-06/${i + 1}/cx`, timestamp: 100 - i }));
  const { api, find, read } = await boot(t, rows);
  await api.add({ ...original, dayIndex: 4 });
  assert.equal((await read()).length, 100);
  find('.cx-bm-toast-undo').click();
  await tick();
  assert.deepEqual(await read(), rows);
});

test('首页空列表提示入口；迟到书签可以清空，清空后恢复首页提示', async t => {
  const { win, find, show, read } = await boot(t);
  await show();
  const hint = find('.cx-bm-empty-hint').textContent;
  assert.match(hint, /设置.*我的书签/);
  assert.doesNotMatch(hint, /下方/);
  assert.equal(find('[data-action="add"]'), null);
  win.dispatchEvent(new win.CustomEvent('cx-bookmarks-late', { detail: [original] }));
  assert.equal(find('.cx-bm-item-title').textContent, original.title);
  assert.notEqual(find('[data-action="clear"]').style.display, 'none');
  find('[data-action="clear"]').click();
  await tick();
  assert.equal(find('.cx-bm-empty-hint').textContent, hint);
  assert.equal(find('[data-action="clear"]').style.display, 'none');
  assert.deepEqual(await read(), []);
});

test('列表转添加共用一个返回记录，取消不写入；确认保存当前天和位置', async t => {
  const { win, find, show, key, read } = await boot(t, [], original.path);
  win.document.body.innerHTML = '<a class="day-link"></a><a class="day-link active"></a>';
  win.scrollY = 655;
  await show();
  const mask = find('#cx-bookmark-list');
  find('[data-action="add"]').click();
  assert.equal(find('#cx-bm-title-add'), mask);
  assert.equal(mask.getAttribute('aria-label'), '添加书签');
  find('[data-action="cancel"]').click();
  assert.deepEqual(await read(), []);
  await show();
  find('[data-action="add"]').click();
  find('.cx-bm-title-input').value = '我的位置';
  key('.cx-bm-title-input', 'Enter');
  await tick();
  const [row] = await read();
  assert.equal(row.dayIndex, 1);
  assert.equal(row.scrollY, 655);
  assert.equal(row.title, '我的位置');
  assert.equal(find('#cx-bm-title-add'), null);
});

test('重命名后按钮名称随标题更新；删除最后一条显示阅读页提示', async t => {
  const { win, find, show, key, read, calls } = await boot(t, [original], original.path);
  await show();
  const title = '读到这里 "<&>"';
  assert.match(find('.cx-bm-item-title-btn').getAttribute('aria-label'), /重命名.*周四读到这里/);
  find('.cx-bm-item-title-btn svg').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  find('.cx-bm-title-input').value = title;
  key('.cx-bm-title-input', 'Enter');
  await tick();
  assert.equal((await read())[0].title, title);
  assert.equal(find('.cx-bm-item-title').textContent, title);
  for (const selector of ['.cx-bm-item-title-btn', '.cx-bm-item-del']) {
    assert.ok(find(selector).getAttribute('aria-label').includes(title));
  }
  assert.match(find('.cx-bm-item-del').getAttribute('aria-label'), /删除书签/);
  find('.cx-bm-item-del').click();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.deepEqual(await read(), []);
  assert.deepEqual(calls, []);
  assert.match(find('.cx-bm-empty-hint').textContent, /添加当前页/);
  assert.ok(find('[data-action="add"]'));
});

test('中文输入法选词时不提交；空白重命名保留原标题和焦点', async t => {
  const { win, find, show, key, read } = await boot(t, [original]);
  await show();
  const edit = find('.cx-bm-item-title-btn');
  edit.click();
  const input = find('.cx-bm-title-input');
  input.value = '选词中';
  input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
  assert.ok(input.isConnected);
  input.value = '   ';
  key('.cx-bm-title-input', 'Enter');
  await tick();
  assert.equal(win.document.activeElement, edit);
  assert.deepEqual(await read(), [original]);
  assert.equal(find('.cx-bm-item-title').textContent, original.title);
});

for (const value of ['Enter', ' ']) {
  test(`书签主区域可聚焦，${value === ' ' ? '空格' : value} 恢复日期和位置并导航一次`, async t => {
    const { show, find, win, key, calls } = await boot(t, [original]);
    win.CXRenderer = { prepareBookmark: bm => calls.push(['prepare', bm.path, bm.dayIndex, bm.scrollY]) };
    await show();
    const main = find('.cx-bm-item-main');
    assert.equal(main.tabIndex, 0);
    assert.equal(main.getAttribute('role'), 'button');
    assert.equal(win.document.activeElement, main);
    assert.equal(key('.cx-bm-item-main', value), false);
    assert.deepEqual(calls, ['discard', ['prepare', original.path, original.dayIndex, original.scrollY], original.path]);
    assert.equal(win.localStorage.getItem('cx_bm_day:' + original.path), '3');
    assert.equal(win.localStorage.getItem('cx_scroll:' + original.path), '1150');
    assert.equal(find('#cx-bookmark-list'), null);
  });
}

test('普通页面点击跳转不触发晨读恢复', async t => {
  const outline = { ...original, viewType: 'cv', path: '2026-06/1/cv', dayIndex: -1 };
  const { show, find, win, calls } = await boot(t, [outline]);
  win.CXRenderer = { prepareBookmark: () => calls.push('prepare') };
  await show();
  find('.cx-bm-item-title').click();
  assert.deepEqual(calls, ['discard', outline.path]);
  assert.equal(win.localStorage.getItem('cx_bm_day:' + outline.path), null);
  assert.equal(win.localStorage.getItem('cx_scroll:' + outline.path), '1150');
});
