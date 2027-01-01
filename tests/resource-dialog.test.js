'use strict';
// node --test tests/resource-dialog.test.js
// 仅在 jsdom 内使用内存清单和替身缓存，不访问真实文件导入、网络或用户存储。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../src/static/js/resource-pack.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(t) {
  const { window: win } = new JSDOM('', { url: 'https://example.test/', runScripts: 'outside-only' });
  t.after(() => win.close());
  const doc = win.document;
  win.CX = {
    openDialog({ id, html, onClose }) {
      const mask = doc.createElement('div');
      mask.id = id;
      mask.innerHTML = html;
      doc.body.appendChild(mask);
      return { mask, close() { mask.remove(); onClose(); } };
    },
  };
  win.confirm = () => false;
  win.fetch = async () => ({ ok: true, json: async () => ({ packs: [] }) });
  win.caches = {
    keys: async () => ['cx-2026-01', 'cx-2026-02'],
    open: async name => ({
      keys: async () => name === 'cx-main' ? [] : [{ url: win.location.origin + '/' + name.slice(3) + '/training.json' }],
      match: async () => ({ json: async () => ({ title: '测试训练', chapters: [] }) }),
    }),
  };
  win.CXLocalImport = { listImports: async () => [{ path: 'local-2025-01', title: '测试导入' }] };
  win.eval(source);
  return { win, el: id => doc.getElementById(id), api: win.CXResourcePack };
}

test('同页保留勾选，跨页清空；复用已加载的列表时恢复工具栏与正确计数', async t => {
  const { api, el } = setup(t);
  api.showCachedDialog();
  await flush();
  const all = el('cxCmSelectAll');
  const del = el('cxCmDeleteSel');
  const bar = el('cxCmSelBar');
  const first = el('cxTabDefault').querySelector('input');
  first.click();
  el('cxTabBtnDefault').click();
  assert.equal(all.indeterminate, true);
  assert.equal(del.textContent, '删除选中(1)');
  el('cxTabBtnImport').click();
  await flush();
  assert.equal(first.checked, false);
  assert.equal(all.indeterminate, false);
  assert.equal(del.disabled, true);
  all.click();
  assert.equal(el('cxTabImport').querySelector('input').checked, true);
  el('cxTabBtnHistory').click();
  assert.equal(bar.style.display, 'none');
  assert.equal(del.disabled, true);
  el('cxTabBtnDefault').click();
  assert.equal(bar.style.display, 'flex');
  assert.equal(del.textContent, '删除选中(0)');
  all.click();
  assert.equal(del.textContent, '删除选中(2)');
  assert.equal(del.disabled, false);
  el('cxTabBtnImport').click();
  assert.equal(bar.style.display, 'flex');
  assert.equal(all.checked, false);
  assert.equal(el('cxTabImport').querySelector('input').checked, false);
});

test('后台加载完成不覆盖当前页选择，空列表不显示批量操作', async t => {
  const { win, api, el } = setup(t);
  let resolveImports;
  win.CXLocalImport.listImports = () => new Promise(resolve => { resolveImports = resolve; });
  api.showCachedDialog(null, 'import');
  el('cxTabBtnDefault').click();
  await flush();
  el('cxCmSelectAll').click();
  resolveImports([]);
  await flush();
  assert.equal(el('cxCmDeleteSel').textContent, '删除选中(2)');
  el('cxTabBtnImport').click();
  assert.equal(el('cxCmSelBar').style.display, 'none');
  assert.equal(el('cxCmDeleteSel').disabled, true);
});

test('批量操作异步完成只刷新来源页签，不重置新页签的选择', async t => {
  const { win, api, el } = setup(t);
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const calls = [];
  win.CXLocalImport.deleteImport = key => { calls.push(key); return pending; };
  win.confirm = () => true;
  api.showCachedDialog(null, 'import');
  await flush();
  el('cxCmSelectAll').click();
  el('cxCmDeleteSel').click();
  assert.equal(el('cxCmDeleteSel').disabled, true);
  assert.equal(el('cxTabImport').querySelector('input').disabled, true);
  el('cxTabBtnDefault').click();
  await flush();
  el('cxCmSelectAll').click();
  assert.deepEqual(calls, ['local-2025-01']);
  win.CXLocalImport.listImports = async () => [];
  finish();
  await flush();
  assert.equal(el('cxCmDeleteSel').textContent, '删除选中(2)');
  el('cxTabBtnImport').click();
  await flush();
  assert.equal(el('cxTabImport').querySelector('input'), null);
  assert.equal(el('cxCmSelBar').style.display, 'none');
});

test('已安装行切换为可重新安装后，工具栏排除该行并在没有选项时隐藏', async t => {
  const { win, api, el } = setup(t);
  win.caches.has = async () => false; // 模拟缓存已移除，无任何实际删除方法
  win.confirm = () => true;
  api.showCachedDialog();
  await flush();
  el('cxCmSelectAll').click();
  el('cxTabDefault').querySelector('.cx-cm-del-one').click();
  await flush();
  assert.ok(el('cxTabDefault').querySelector('.cx-restore-initial'));
  assert.equal(el('cxCmDeleteSel').textContent, '删除选中(1)');
  assert.equal(el('cxCmSelectAll').checked, true);
  el('cxTabDefault').querySelector('.cx-cm-del-one').click();
  await flush();
  assert.equal(el('cxCmSelBar').style.display, 'none');
  assert.equal(el('cxCmDeleteSel').disabled, true);
});

test('历史入口使用同一弹框，仅列表滚动，关闭和多选栏位于列表外', async t => {
  const { api, el } = setup(t);
  api.showPacksDialog();
  await flush();
  const dialog = el('cxCacheMgrMask').querySelector('.cx-dialog');
  assert.equal(el('cxTabBtnHistory').getAttribute('aria-pressed'), 'true');
  assert.equal(dialog.style.flexDirection, 'column');
  assert.equal(dialog.style.overflow, 'hidden');
  for (const id of ['cxTabDefault', 'cxTabHistory', 'cxTabImport']) {
    const pane = el(id);
    assert.equal(pane.style.overflowY, 'auto');
    assert.equal(pane.style.minHeight, '0');
    assert.equal(pane.contains(el('cxCmCloseBtn')), false);
    assert.equal(pane.contains(el('cxCmSelBar')), false);
  }
  el('cxCmCloseBtn').click();
  assert.equal(el('cxCacheMgrMask'), null);
});
