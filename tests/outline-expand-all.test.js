'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

function tree(levels, title) {
  return levels.reduceRight((children, level) => [{ level, title, children }], []);
}

async function renderOutline(t) {
  // 只执行本地脚本和固定测试数据生成的内联点击处理器。
  const { window } = new JSDOM('<div id="app"></div>', {
    url: 'https://example.test/', runScripts: 'dangerously', pretendToBeVisual: true,
  });
  t.after(() => window.close());
  window.scrollTo = () => {};
  window.CXSearch = {};
  window.localStorage.setItem('cx_lang_mode', 'enchs');
  const chapter = {
    number: 1, title: '测试篇',
    outline_sections: tree(['壹', '一', '1', 'a', '㈠', '⑴'], '中文'),
    outline_sections_en: tree(['I', 'A', '1', 'a', '(1)', '(a)'], 'English'),
  };
  window.fetch = async () => ({ ok: true, json: async () => ({ chapters: [chapter] }) });
  for (const file of ['bilingual.js', 'outline.js', 'renderer.js']) {
    window.eval(fs.readFileSync(path.join(__dirname, '../src/static/js', file), 'utf8'));
  }
  window.CXRenderer.renderChapterView('test', 1, 'cv');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(window.document.querySelector('.section[data-level="6"]'));
  return window;
}

function checkGroup(group, expanded) {
  assert.equal(group.style.display, expanded ? 'block' : 'none', group.id);
  const toggles = group.ownerDocument.querySelectorAll(`.outline-lvl-toggle[data-toggle-for="${group.id}"]`);
  assert.equal(toggles.length, 2);
  for (const toggle of toggles) {
    assert.equal(toggle.classList.contains('expanded'), expanded);
    assert.equal(toggle.getAttribute('aria-expanded'), String(expanded));
  }
}

test('独立编号不改变中英文划线、复制与朗读依赖的文本和全角空格', async t => {
  const { document } = await renderOutline(t);
  for (const [lang, levels, title] of [
    ['cn', ['壹', '一', '1', 'a', '㈠', '⑴'], '中文'],
    ['en', ['I', 'A', '1', 'a', '(1)', '(a)'], 'English'],
  ]) {
    const lines = [...document.querySelectorAll(`.outline-item .pair-${lang}`)];
    assert.deepEqual(lines.map(el => el.textContent), levels.map(level => level + '\u3000' + title));
    assert.deepEqual(lines.map(el => el.querySelector('.outline-number').textContent), levels);
  }
});

test('大纲、大中纲和全部逐级切换，全部恢复五、六级及双语标记', async t => {
  const { document } = await renderOutline(t);
  const buttons = [...document.querySelectorAll('.level-btn')];
  const groups = [...document.querySelectorAll('.subsections[data-parent-level]')];
  const messageGroup = document.createElement('div');
  messageGroup.className = 'subsections';
  document.body.append(messageGroup);
  assert.equal(groups.length, 5);
  for (const [index, depth] of [[0, 1], [1, 2], [2, 6]]) {
    buttons[index].click();
    assert.equal(messageGroup.style.display, '');
    for (const group of groups) checkGroup(group, Number(group.dataset.parentLevel) < depth);
    buttons.forEach((btn, i) => {
      assert.equal(btn.classList.contains('active'), i === index);
      assert.equal(btn.getAttribute('aria-pressed'), String(i === index));
    });
  }
});

test('中英文编号点击或键盘切换时同步两个标记，不影响其他控件或子级状态', async t => {
  const { document, KeyboardEvent } = await renderOutline(t);
  const [parent, child] = document.querySelectorAll('.subsections');
  const cn = document.querySelector('.pair-cn .outline-lvl-toggle');
  const en = document.querySelector('.pair-en .outline-lvl-toggle');
  checkGroup(parent, true);
  const other = document.createElement('span');
  other.dataset.toggleFor = parent.id;
  document.body.prepend(other);
  parent.querySelector('.pair-en .outline-lvl-toggle').click();
  cn.click();
  checkGroup(parent, false);
  en.click();
  checkGroup(parent, true);
  en.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  checkGroup(parent, false);
  cn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  checkGroup(parent, true);
  checkGroup(child, false);
  assert.equal(other.className, '');
  assert.equal(other.hasAttribute('aria-expanded'), false);
});

test('无全局 event 时可指定四级或不限级；旧版全部按钮仍可展开到底', async t => {
  const win = await renderOutline(t);
  delete win.event;
  const groups = win.document.querySelectorAll('.subsections');
  win.expandToLevel(4);
  checkGroup(groups[2], true);
  checkGroup(groups[3], false);
  win.expandToLevel();
  checkGroup(groups[4], true);

  const buttons = win.document.querySelectorAll('.level-btn');
  buttons.forEach(btn => btn.removeAttribute('data-max-level'));
  buttons[2].setAttribute('onclick', 'expandToLevel(4)');
  buttons[0].click();
  checkGroup(groups[0], false);
  buttons[2].click();
  for (const group of groups) checkGroup(group, true);
});
