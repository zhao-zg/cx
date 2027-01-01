'use strict';
/* 经文弹窗语言回归测试（jsdom）
 *
 * 背景 bug：英中对照（enchs）模式下，英文纲目里的经节引用点击后仍弹中文经文。
 * 修复语义：引用自带语言（wrapEnRefs 输出 data-lang="en"，或位于 .pair-en 内）
 * 时弹英文经文与英文标签；中文引用仍弹中文；纯英文模式（en）一律英文。
 *
 * 运行：node --test tests/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const JS_DIR = path.join(__dirname, '..', 'src', 'static', 'js');
const CN_VERSE = '耶稣从那里往前走，看见一个人名叫马太，坐在税关上，就对他说，你跟从我来。他就起来跟从了耶稣。';
const EN_VERSE = 'And as Jesus passed on from there, He saw a man sitting at the tax office, called Matthew, and He said to him, Follow Me. And he rose and followed Him.';

/* 启动一个独立 jsdom 窗口，注入两个真实前端脚本（bilingual + scripture-popup） */
function boot() {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'https://example.test/2026-04/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  /* 关闭空闲预加载：测试只验证点击路径，避免定时器干扰 */
  win.requestIdleCallback = function () {};
  win.CX = {
    lockOverlayScroll: function () {},
    backStack: { push: function () {}, pop: function () {}, remove: function () {}, clear: function () {} },
  };
  win.CX_ROOT = './';
  win.CX_TRAINING_PATH = null;
  win.CX_BIBLE_TEXT_READY = 1;
  win.CX_BIBLE_TEXT_DATA = { '太9:9': CN_VERSE };
  win.CX_SCRIPTURES_DATA = { '太9:9': CN_VERSE };
  win.fetch = function (url) {
    const u = String(url);
    let data = null;
    if (/bible-text-en\.json$/.test(u)) data = { '太9:9': EN_VERSE };
    else if (/bible-books-en\.json$/.test(u)) data = { '太': 'Matt' };
    else if (/bible-text\.json$/.test(u)) data = { '太9:9': CN_VERSE };
    return Promise.resolve({ ok: !!data, status: data ? 200 : 404, json: () => Promise.resolve(data) });
  };
  win.eval(fs.readFileSync(path.join(JS_DIR, 'bilingual.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(JS_DIR, 'scripture-popup.js'), 'utf8'));
  return { dom, win, doc: win.document };
}

function waitFor(predicate, timeout) {
  timeout = timeout || 3000;
  return new Promise(function (resolve, reject) {
    const t0 = Date.now();
    (function tick() {
      if (predicate()) return resolve();
      if (Date.now() - t0 > timeout) return reject(new Error('等待弹窗渲染超时'));
      setTimeout(tick, 10);
    })();
  });
}

async function clickAndWait(win, el) {
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
  const body = win.document.getElementById('scripture-popup-body');
  await waitFor(function () {
    return body && /scripture-popup-verse/.test(body.innerHTML);
  });
  return body;
}

/* 在页面里放一个可点击引用，返回该引用元素 */
function mountRef(doc, html) {
  const host = doc.createElement('div');
  host.innerHTML = html;
  doc.getElementById('app').appendChild(host);
  return host.querySelector('.scripture-ref');
}

test('wrapEnRefs 输出的引用带 data-lang="en"', () => {
  const { win } = boot();
  const html = win.CXBilingual.wrapEnRefs('Matt. 9:9', '');
  assert.match(html, /class="scripture-ref"/);
  assert.match(html, /data-refs="太9:9"/);
  assert.match(html, /data-lang="en"/);
});

test('英中对照：点击英文纲目引用弹英文经文 + 英文标签', async () => {
  const { win, doc } = boot();
  win.CXBilingual.setLangMode('enchs');
  const enHtml = win.CXBilingual.wrapEnRefs('Matt. 9:9', '');
  assert.match(enHtml, /data-lang="en"/);
  const ref = mountRef(doc, '<div class="pair-bilingual"><div class="pair-en">' + enHtml +
    '</div><div class="pair-cn">太9:9</div></div>');
  assert.equal(ref.getAttribute('data-refs'), '太9:9');

  const body = await clickAndWait(win, ref);
  assert.match(body.textContent, /And as Jesus passed on from there/);
  assert.match(body.textContent, /Matt 9:9/);
  assert.doesNotMatch(body.textContent, /耶稣从那里往前走/);
});

test('英中对照：点击中文引用仍弹中文经文 + 中文标签', async () => {
  const { win, doc } = boot();
  win.CXBilingual.setLangMode('enchs');
  const ref = mountRef(doc, '<div class="pair-bilingual"><div class="pair-cn">' +
    '<span class="scripture-ref" data-refs="太9:9">太9:9</span></div></div>');

  const body = await clickAndWait(win, ref);
  assert.match(body.textContent, /耶稣从那里往前走/);
  assert.match(body.textContent, /太9:9/);
  assert.doesNotMatch(body.textContent, /And as Jesus passed on from there/);
});

test('英中对照：无 data-lang 但位于 .pair-en 内的引用也弹英文', async () => {
  const { win, doc } = boot();
  win.CXBilingual.setLangMode('enchs');
  const ref = mountRef(doc, '<div class="pair-bilingual"><div class="pair-en">' +
    '<span class="scripture-ref" data-refs="太9:9">Matt. 9:9</span></div></div>');

  const body = await clickAndWait(win, ref);
  assert.match(body.textContent, /And as Jesus passed on from there/);
  assert.doesNotMatch(body.textContent, /耶稣从那里往前走/);
});

test('纯英文模式：点击引用一律弹英文（即便引用无 data-lang）', async () => {
  const { win, doc } = boot();
  win.CXBilingual.setLangMode('en');
  const ref = mountRef(doc, '<span class="scripture-ref" data-refs="太9:9">太9:9</span>');

  const body = await clickAndWait(win, ref);
  assert.match(body.textContent, /And as Jesus passed on from there/);
  assert.doesNotMatch(body.textContent, /耶稣从那里往前走/);
});

test('中文模式：英文引用（data-lang）仍按中文渲染，不触发英文加载', async () => {
  const { win, doc } = boot();
  win.CXBilingual.setLangMode('cn');
  const ref = mountRef(doc, '<span class="scripture-ref" data-refs="太9:9" data-lang="en">Matt. 9:9</span>');

  const body = await clickAndWait(win, ref);
  assert.match(body.textContent, /耶稣从那里往前走/);
  assert.match(body.textContent, /太9:9/);
  assert.equal(win.CX_BIBLE_TEXT_EN, undefined);
});

test('键盘打开经文保留引用语言，关闭弹窗时焦点回到原句', async t => {
  const { win, doc } = boot();
  t.after(() => win.close());
  win.innerWidth = 390;
  win.CXBilingual.setLangMode('enchs');
  const ref = mountRef(doc, win.CXBilingual.wrapEnRefs('Matt. 9:9', ''));
  win.CXScripturePopup.init();
  assert.equal(ref.tabIndex, 0);
  assert.equal(ref.getAttribute('role'), 'button');
  const press = key => doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true,
  }));
  ref.focus();
  for (const key of ['Enter', ' ']) {
    assert.equal(press(key), false);
    await waitFor(() => doc.querySelector('.scripture-popup-verse'));
    const mask = doc.querySelector('.scripture-popup-overlay');
    assert.match(mask.textContent, /And as Jesus passed on from there/);
    assert.equal(mask.hasAttribute('inert'), false);
    assert.equal(doc.activeElement, mask.querySelector('.scripture-popup-close'));
    assert.equal(press('Tab'), false);
    press('Escape');
    assert.ok(mask.hasAttribute('inert'));
    assert.equal(doc.activeElement, ref);
  }
});

test('真实数据：英文纲目中的经文引用弹英文经文（不再是中文）', async () => {
  const { win, doc } = boot();
  win.CXBilingual.setLangMode('enchs');

  const DATA = path.join(__dirname, '..', 'src', 'static', 'data');
  const readJSON = (f) => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
  const enText = readJSON('bible-text-en.json');
  const cnText = readJSON('bible-text.json');
  const booksEn = readJSON('bible-books-en.json');
  win.fetch = function (url) {
    const u = String(url);
    let data = null;
    if (/bible-text-en\.json$/.test(u)) data = enText;
    else if (/bible-books-en\.json$/.test(u)) data = booksEn;
    else if (/bible-text\.json$/.test(u)) data = cnText;
    return Promise.resolve({ ok: !!data, status: data ? 200 : 404, json: () => Promise.resolve(data) });
  };

  /* 从真实英中对照数据里挑一个可命中英文经文的英文纲目引用 */
  const enchs = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'output', '2026-04', 'training-enchs.json'), 'utf8'));
  const chapter = (enchs.chapters || [])[0];
  assert.ok(chapter, '真实双语数据应包含章节');
  const titles = [];
  (function walk(list) {
    (list || []).forEach(function (sec) {
      if (sec && sec.title) titles.push(sec.title);
      walk(sec && sec.children);
    });
  })(chapter.outline_sections_en);

  let picked = null;
  for (const title of titles) {
    const html = win.CXBilingual.wrapEnRefs(title, chapter.scripture || '');
    if (!/data-lang="en"/.test(html)) continue;
    doc.getElementById('app').innerHTML = '<div class="pair-bilingual"><div class="pair-en">' + html +
      '</div><div class="pair-cn">' + title + '</div></div>';
    for (const el of doc.querySelectorAll('#app .pair-en .scripture-ref')) {
      const key = el.getAttribute('data-refs').split(',')[0].replace(/[上中下]$/, '');
      if (enText[key]) { picked = { el, key }; break; }
    }
    if (picked) break;
  }
  assert.ok(picked, '英文纲目中应能解析出可命中的经文引用');

  const body = await clickAndWait(win, picked.el);
  assert.doesNotMatch(body.textContent, /[\u4e00-\u9fa5]/, '弹窗不应再出现中文经节');
  assert.ok(body.textContent.indexOf(enText[picked.key].slice(0, 40)) >= 0, '应显示对应英文经文');
});
