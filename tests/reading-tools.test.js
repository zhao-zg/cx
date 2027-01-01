'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const script = name => fs.readFileSync(path.join(__dirname, '../src/static/js', name + '.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function boot(t) {
  const { window: win } = new JSDOM('<!doctype html><body><div id="app"><div class="content"><p>读到这里，记下一句话。</p></div></div></body>', {
    runScripts: 'outside-only', url: 'https://localhost/#/2026-05/1/h'
  });
  t.after(() => win.close());
  const doc = win.document;
  const find = selector => doc.querySelector(selector);
  win.HTMLCanvasElement.prototype.getContext = () => null;
  win.CX = { sponsor: { evaluate() {} } };
  for (const file of ['vendor/localforage.min', 'icons', 'theme-toggle', 'highlight', 'image-utils']) win.eval(script(file));
  if (doc.readyState === 'loading') await new Promise(resolve => doc.addEventListener('DOMContentLoaded', resolve));
  await tick();
  const api = win.CXHighlight;
  const store = win.localforage.createInstance({ name: 'cx', storeName: 'highlights' });
  const saved = () => store.getItem(api.getPageKey());
  const key = (el, key) => el.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  function newNote() {
    const text = find('.content p').firstChild;
    const range = doc.createRange();
    range.setStart(text, 1); range.setEnd(text, 4);
    api._pendingRange = range;
    find('#hl-sel-note').click();
  }
  async function saveNote(value) {
    const input = find('#hl-note-textarea');
    input.value = value;
    input.dispatchEvent(new win.Event('input'));
    find('#hl-note-save').click();
    await tick();
  }
  return { win, doc, find, api, saved, key, newNote, saveNote };
}

test('选区异步重载后仍可保存笔记：按钮不占文本坐标，反复重绘不重复插入', async t => {
  const { doc, find, api, saved, newNote, saveNote } = await boot(t);
  const original = find('.content').textContent;
  newNote();
  assert.equal(find('.hl-note-quote').textContent, '到这里');
  assert.equal(doc.activeElement, find('#hl-note-textarea'));
  assert.ok(find('#hl-note-save').disabled);
  await tick(); // 模拟编辑期间 DOM 因新选区重新从持久化对象恢复
  await saveNote('读到 <b>这里</b>');
  const [row] = await saved();
  assert.deepEqual([row.start, row.end, row.note], [1, 4, '读到 <b>这里</b>']);
  api.redoHighlights(); await tick();
  assert.equal(doc.querySelectorAll('button.cx-note-icon').length, 1);
  assert.equal(find('.content').textContent, original);
  const note = find('.cx-note-icon');
  assert.equal(note.getAttribute('aria-label'), '查看笔记');
  assert.ok(note.querySelector('svg[aria-hidden="true"] path'), '笔记使用真实图形，不能退化成占位圆圈');
  note.click();
  assert.equal(find('#hl-ann-note-text').textContent, row.note);
  assert.equal(find('#hl-ann-note-text b'), null);
  assert.equal(doc.activeElement, find('#hl-ann-edit-note'));
});

test('取消新增不留空记录，编辑清空不能绕过删除确认', async t => {
  const { find, saved, newNote, saveNote } = await boot(t);
  newNote(); await tick();
  find('#hl-note-cancel').click(); await tick();
  assert.equal((await saved()).length, 0);
  newNote(); await tick(); await saveNote('留下这条');
  find('.cx-note-icon').click(); find('#hl-ann-edit-note').click();
  await saveNote('  ');
  assert.ok(find('#hl-note-save').disabled);
  find('#hl-note-cancel').click();
  assert.equal((await saved())[0].note, '留下这条');
});

test('清除标记不动笔记；取消删除无损，确认删除只移除笔记', async t => {
  const { find, saved, newNote, saveNote } = await boot(t);
  newNote(); await tick(); await saveNote('默想');
  async function color() {
    find('.cx-note-icon').click(); find('#hl-ann-modify-mark').click();
    find('#hl-annotation-menu [data-color="blue"]').click(); await tick();
  }
  await color();
  find('.cx-note-icon').click(); find('#hl-ann-del-mark').click(); await tick();
  assert.equal((await saved())[0].note, '默想');
  assert.equal(find('.cx-hl-bg'), null);
  await color();
  for (const action of ['cancel', 'confirm']) {
    find('.cx-note-icon').click(); find('#hl-ann-del-note').click();
    assert.equal((await saved())[0].note, '默想');
    find(`#hl-note-delete [data-action=${action}]`).click(); await tick();
    assert.equal((await saved())[0].note, action === 'cancel' ? '默想' : '');
    assert.ok(find('.cx-hl-bg'));
  }
  assert.equal(find('.cx-note-icon'), null);
});

test('嵌套图片查看器支持键盘和关闭按钮，恢复下层焦点、滚动锁和返回栈', async t => {
  const { win, doc, find, key } = await boot(t);
  const dlg = win.CX.openDialog({ id: 'parent', html: '<img tabindex="0" aria-controls="imageViewer">', label: '下层' });
  const img = find('#parent img');
  img.onclick = () => win.openImageViewer('first.png');
  doc.body.style.overflow = 'hidden';
  img.focus(); key(img, 'Enter');
  assert.equal(doc.activeElement, find('#viewerClose'));
  win.openImageViewer('second.png', ['first.png', 'second.png'], 0);
  assert.equal(win.CX.backStack.size(), 2);
  assert.equal(doc.querySelectorAll('#viewerScroll img').length, 2);
  dlg.close(); // 被盖住的弹窗不能把顶层的返回记录弹掉
  assert.ok(find('#parent'));
  find('#viewerClose svg').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.equal(doc.activeElement, img);
  assert.equal(doc.body.style.overflow, 'hidden');
  assert.equal(win.CX.backStack.size(), 1);
  assert.equal(find('#imageViewer.show'), null);
});

test('清理面板在操作前明确提示影响范围，切换和取消不会清除数据', async t => {
  const { win, find } = await boot(t);
  let called = false;
  win.CX.showClearDialog(() => { called = true; });
  assert.match(find('[data-val=regular]').textContent, /本地导入/);
  find('[data-val=notes] .cx-dialog-opt-title').click();
  assert.equal(find('[data-val=regular]').getAttribute('aria-pressed'), 'false');
  assert.equal(find('[data-val=notes]').getAttribute('aria-pressed'), 'true');
  assert.equal(find('#cxClearDialogMask [data-action=confirm]').textContent, '清除划线和笔记');
  find('#cxClearDialogMask [data-action=cancel]').click();
  assert.equal(called, false);
});

test('诊断返回保留反馈草稿，关闭后的异步字体结果不重开弹窗', async t => {
  const { win, doc, find } = await boot(t);
  win.eval(script('shared/tts/tts-core'));
  let finish;
  win.Capacitor = {
    isNativePlatform: () => true,
    Plugins: { SystemFont: { getDiagnostics: () => new Promise(resolve => { finish = resolve; }) } }
  };
  find('#feedbackBtn').click();
  const input = find('#cxFeedbackText');
  input.value = '已写好的反馈';
  input.dispatchEvent(new win.Event('input'));
  for (const type of ['Tts', 'Font']) {
    const entry = find(`#cxFeedback${type}DiagBtn`);
    entry.focus(); entry.click();
    assert.equal(win.CX.backStack.size(), 2);
    assert.ok(find(`#cx${type}DiagCopy`).disabled);
    find(`#cx${type}DiagClose`).click();
    assert.equal(win.CX.backStack.size(), 1);
    assert.equal(doc.activeElement, entry);
    assert.equal(find('#cxFeedbackText').value, '已写好的反馈');
    assert.equal(find('#cxFeedbackCount').textContent, '6/500');
  }
  finish({ fonts: [] }); await tick();
  assert.equal(find('#cxFontDiagMask'), null);
  assert.equal(win.CX.backStack.size(), 1);
});
