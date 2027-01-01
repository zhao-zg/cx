'use strict';
/* speech.js 朗读进度恢复 API（restoreProgress）回归测试
 *
 * 晨读翻页切到某一天时，若该天有自己的朗读记录（cx_speech 记录里的 day 与活动天一致），
 * 应恢复进度条与高亮；活动天与记录 day 不一致时不应用，保持从 0 开始。
 *
 * 运行：node --test tests/speech-restore-progress.test.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const STORAGE_KEY = 'cx_speech:t/c/cx';

function bootSpeech() {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="bottomControlBar">
      <button id="playPauseBtn"><span id="playIcon"></span><span id="pauseIcon"></span></button>
      <button id="loopBtn"></button>
      <select id="rateSelect"><option value="0.5">0.5</option></select>
      <span id="speechTime"></span>
      <input id="progressBar" type="range" min="0" max="100" value="0">
    </div>
    <div class="pages-container" data-total-pages="2">
      <div class="day-page is-active" data-page="0">
        <div class="chapter-title">标题零</div><div>正文零</div>
      </div>
      <div class="day-page" data-page="1">
        <div class="chapter-title">标题一</div><div>正文一</div>
      </div>
    </div>
  </body></html>`, { url: 'https://example.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window;
  win.scrollTo = function () {};
  win.matchMedia = function () { return { matches: false }; };
  win.CX = {};
  win.CX_ICON = function () { return ''; };
  win.speechSynthesis = { cancel() {}, speak() {}, getVoices() { return []; }, pause() {}, resume() {}, addEventListener() {} };
  win.SpeechSynthesisUtterance = function (t) { this.text = t; };
  win.eval(fs.readFileSync(path.join(ROOT, 'src/static/js/ref-detector.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'src/static/js/shared/tts/tts-core.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'src/static/js/speech.js'), 'utf8'));
  return dom;
}

function initSpeech(win) {
  const getElements = function () {
    const active = win.document.querySelector('.day-page.is-active');
    if (!active) return [];
    return Array.prototype.slice.call(active.querySelectorAll('.chapter-title, div'))
      .filter(function (el) { return el.className !== 'day-page'; })
      .map(function (el) { return { el: el }; });
  };
  win.CXSpeech.init({ getElements: getElements, lang: 'zh-CN', storageKey: STORAGE_KEY });
}

function switchDay(win, toDay) {
  const pages = win.document.querySelectorAll('.day-page');
  pages.forEach(function (p, i) { p.classList.toggle('is-active', i === toDay); });
}

function wait(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

test('restoreProgress：只在活动天与记录 day 一致时恢复进度', async () => {
  const dom = bootSpeech();
  const win = dom.window;
  try {
    win.localStorage.setItem(STORAGE_KEY, JSON.stringify({ pct: 50, day: 1, ts: 1 }));
    initSpeech(win);
    await wait(250);
    const bar = win.document.getElementById('progressBar');
    // 初始活动天是 0，记录是天 1 → 不应应用
    assert.equal(bar.value, '0');

    // 切到天 1 并调用恢复：命中记录 → 恢复 50%
    switchDay(win, 1);
    win.CXSpeech.restoreProgress();
    assert.equal(bar.value, '50');
    assert.match(win.document.getElementById('speechTime').textContent, /00:02 \/ 00:0/);

    // 取消后切回天 0：记录天不匹配 → 保持 0
    win.CXSpeech.cancel();
    switchDay(win, 0);
    win.CXSpeech.restoreProgress();
    assert.equal(bar.value, '0');
  } finally {
    win.close();
  }
});

test('restoreProgress：没有朗读记录 / pct 越界时不应用', async () => {
  const dom = bootSpeech();
  const win = dom.window;
  try {
    initSpeech(win);
    await wait(250);
    const bar = win.document.getElementById('progressBar');
    win.CXSpeech.restoreProgress();
    assert.equal(bar.value, '0');

    // pct=100（读完已应清理）不恢复
    win.localStorage.setItem(STORAGE_KEY, JSON.stringify({ pct: 100, day: 1, ts: 1 }));
    switchDay(win, 1);
    win.CXSpeech.restoreProgress();
    assert.equal(bar.value, '0');
  } finally {
    win.close();
  }
});
