'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../src/static/js/search.js'), 'utf8');

function boot(t) {
  const { window: win } = new JSDOM('<button id="open">搜索</button>', {
    url: 'https://example.test/', runScripts: 'outside-only'
  });
  t.after(() => win.close());
  const doc = win.document;
  const opener = doc.getElementById('open');
  const stack = [];
  const calls = [];
  win.CX = {
    backStack: {
      push(fn) { stack.push(fn); },
      pop() { stack.pop(); calls.push('pop'); },
      discard() { stack.pop(); calls.push('discard'); }
    },
    lockOverlayScroll() { return () => calls.push('unlock'); },
    trapTab(event, modal) { calls.push([event.key, modal.id]); }
  };
  win.CXRouter = { navigateReplace(url) { calls.push(url); } };
  win.eval(source);
  const search = win.CXSearch;
  search._trainingVersions = { sample: '1' };
  search._allTrainingPaths = ['sample'];
  search._searchCache.sample = Array.from({ length: 6 }, (_, i) => ({
    training: '示例', chapter: 1, chapter_title: '篇题', url: 'sample/1/cx',
    type: 'sc', type_label: '经文', pi: i, day_index: 2, txt: '经文指纹', text: '雅歌' + i
  }));
  function key(key, options) {
    doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, key, ...options
    }));
  }
  opener.focus();
  return { win, doc, opener, calls, search, key, stack };
}

test('搜索：Tab 委托、分类多选状态、输入法与 Esc 焦点恢复', t => {
  const { doc, opener, calls, search, key } = boot(t);
  search.open();
  search.open();
  assert.equal(doc.activeElement, doc.querySelector('[role="dialog"][aria-modal="true"] input'));
  assert.equal(doc.querySelector('#cx-search-count').getAttribute('role'), 'status');
  key('Tab');
  const pressed = () => Array.from(doc.querySelectorAll('[aria-pressed="true"]'), e => e.dataset.type);
  assert.deepEqual(pressed(), ['']);
  doc.querySelector('[data-type="h"]').click();
  doc.querySelector('[data-type="sc"]').click();
  assert.deepEqual(pressed(), ['h', 'sc']);
  doc.querySelector('[data-type=""]').click();
  assert.deepEqual(pressed(), ['']);
  key('Escape', { isComposing: true });
  assert.equal(doc.activeElement.id, 'cx-search-input');
  doc.activeElement.blur(); // 点击非交互提示文字后，焦点落在 body。
  key('Escape');
  assert.equal(doc.activeElement, opener);
  assert.deepEqual(calls, [['Tab', 'cx-search-modal'], 'unlock', 'pop']);
});

test('搜索：浏览器后退不再弹出下层；遮罩关闭只消费一次', t => {
  const { doc, opener, calls, search, stack } = boot(t);
  const lower = () => {};
  stack.push(lower);
  search.open();
  stack.pop()(); // 模拟 backStack 在 popstate 中先出栈，再回调。
  assert.deepEqual(stack, [lower]);
  assert.deepEqual(calls, ['unlock']);
  assert.equal(doc.activeElement, opener);
  search.open();
  doc.addEventListener('click', () => calls.push('leak'));
  doc.querySelector('.cx-search-overlay').click();
  assert.deepEqual(stack, [lower]);
  assert.deepEqual(calls, ['unlock', 'unlock', 'pop']);
});

test('搜索：结果用原生按钮，追加后聚焦首条新结果，跳转同时释放滚动锁并保存定位信息', async t => {
  const { win, doc, calls, key, search, stack } = boot(t);
  search.open();
  doc.activeElement.value = '雅歌';
  key('Enter');
  await new Promise(resolve => setImmediate(resolve));
  const items = () => doc.querySelectorAll('button.cx-search-item');
  assert.equal(items().length, 5);
  assert.equal(items()[0].tabIndex, 0);
  const more = doc.querySelector('.cx-search-more--btn');
  more.focus();
  more.click();
  assert.equal(doc.activeElement, items()[5]);
  doc.activeElement.click();
  assert.deepEqual(calls, ['unlock', 'discard', 'sample/1/cx']);
  assert.equal(stack.length, 0);
  assert.deepEqual(JSON.parse(win.sessionStorage.cx_search_target), {
    url: 'sample/1/cx', pi: 5, day_index: 2, txt: '经文指纹', query: '雅歌'
  });
});

test('搜索：清空输入后不再接受过期搜索结果', async t => {
  const { search, doc } = boot(t);
  search.open();
  let finish;
  search._loadUntilEnoughResults = () => new Promise(resolve => { finish = resolve; });
  search._doSearch('雅歌');
  await new Promise(resolve => setImmediate(resolve));
  search._doSearch('');
  finish({ entries: search._searchCache.sample, newOffset: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(doc.querySelector('.cx-search-item'), null);
});
