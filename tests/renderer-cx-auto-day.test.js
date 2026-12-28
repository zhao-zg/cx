'use strict';
/* 晨读（cx）初始显示天优先级回归测试（jsdom）
 *
 * 现场反馈：启用自动进度后，周六退出再打开又回到周五（上次朗读保存的旧天）。
 * 原因：自动定位只写入一次性的 cx_bm_day，被首次渲染消费后，
 * renderCx 只能退回 cx_speech.day（上次朗读的天）。
 * 修复：auto-progress 按当日缓存目标天（cx_ap_target），renderCx 优先级为
 * 书签跳转天 > 自动进度今日目标天 > 上次朗读的天 > 当前星期。
 * 上次朗读记录排在自动目标之后：其它篇目/未启用自动进度时保留“继续上次听到的天”的位置记忆，
 * 但不会再压过今日自动目标；切到记录那天页时 speech.js 也按 day 匹配恢复进度。
 *
 * 运行：node --test tests/renderer-cx-auto-day.test.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

function bootRenderer() {
  const dom = new JSDOM('<!doctype html><html><body><div id="homeView"></div><div id="app"></div></body></html>', {
    url: 'https://example.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  win.localStorage.clear();
  win.scrollTo = function () {};
  win.matchMedia = function () { return { matches: false }; };
  win.CX = {};
  win.CXSpeech = { init: function () {} };
  win.fetch = function (url) {
    const m = String(url).match(/(\d{4}-\d{2})\/training\.json/);
    if (!m) return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')) });
    const raw = fs.readFileSync(path.join(ROOT, 'output', m[1], 'training.json'), 'utf8');
    return Promise.resolve({ ok: true, json: () => Promise.resolve(JSON.parse(raw)) });
  };
  win.eval(fs.readFileSync(path.join(ROOT, 'src/static/js/ref-detector.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(ROOT, 'src/static/js/renderer.js'), 'utf8'));
  return dom;
}

async function renderCxDay(win, batch, chapter) {
  win.CXRenderer.renderChapterView(batch, chapter, 'cx');
  await new Promise(function (resolve) { setTimeout(resolve, 600); });
  const active = win.document.querySelector('.day-link.active');
  return {
    dayIndex: active ? parseInt(active.getAttribute('data-day'), 10) : -1,
    dayLabel: active ? active.textContent : '',
    indicator: (win.document.getElementById('pageIndicator') || {}).textContent || '',
  };
}

test('自动进度今日目标天优先于上次朗读的旧天（周六重开不回退周五）', async () => {
  const dom = bootRenderer();
  const win = dom.window;
  try {
    // 上次朗读停在周五（index=4）；今天周六自动目标 index=5
    win.localStorage.setItem('cx_speech:2026-05/1/cx', JSON.stringify({ pct: 0.5, day: 4, ts: 1 }));
    win.CXAutoProgress = {
      getTodayDayIndex: function (bp, ch) { return (bp === '2026-05' && ch === 1) ? 5 : -1; },
    };
    const day = await renderCxDay(win, '2026-05', 1);
    assert.equal(day.dayIndex, 5);
    assert.equal(day.dayLabel, '周六');
    assert.equal(day.indicator, '6 / 6');
  } finally {
    win.close();
  }
});

test('未命中自动目标时回退上次朗读的天（位置记忆），不按当前星期覆盖', async () => {
  const dom = bootRenderer();
  const win = dom.window;
  try {
    win.localStorage.setItem('cx_speech:2026-05/1/cx', JSON.stringify({ pct: 0.5, day: 4, ts: 1 }));
    win.CXAutoProgress = { getTodayDayIndex: function () { return -1; } };
    const day = await renderCxDay(win, '2026-05', 1);
    assert.equal(day.dayIndex, 4);
    assert.equal(day.dayLabel, '周五');
  } finally {
    win.close();
  }
});

test('书签、自动目标、朗读记录都没有时按当前星期打开', async () => {
  const dom = bootRenderer();
  const win = dom.window;
  try {
    const d = new Date().getDay();
    const wd = d === 0 ? 6 : d - 1;
    const expected = wd >= 6 ? 0 : wd; // 周日无对应晨读天时回退第一天
    win.CXAutoProgress = { getTodayDayIndex: function () { return -1; } };
    const day = await renderCxDay(win, '2026-05', 1);
    assert.equal(day.dayIndex, expected);
  } finally {
    win.close();
  }
});

test('书签跳转天（cx_bm_day）仍优先于自动目标天，且读后即删', async () => {
  const dom = bootRenderer();
  const win = dom.window;
  try {
    win.localStorage.setItem('cx_speech:2026-05/1/cx', JSON.stringify({ pct: 0.5, day: 4, ts: 1 }));
    win.localStorage.setItem('cx_bm_day:2026-05/1/cx', '2');
    win.CXAutoProgress = { getTodayDayIndex: function () { return 5; } };
    const day = await renderCxDay(win, '2026-05', 1);
    assert.equal(day.dayIndex, 2);
    assert.equal(day.dayLabel, '周三');
    assert.equal(win.localStorage.getItem('cx_bm_day:2026-05/1/cx'), null);
  } finally {
    win.close();
  }
});

test('翻页切到某天时通知朗读模块匹配该天的朗读记录（restoreProgress）', async () => {
  const dom = bootRenderer();
  const win = dom.window;
  try {
    const calls = [];
    win.CXSpeech = {
      init: function () {},
      cancel: function () {},
      restoreProgress: function () {
        const active = win.document.querySelector('.day-page.is-active');
        calls.push(active ? active.getAttribute('data-page') : null);
      },
      isSpeaking: function () { return false; },
    };
    win.CXAutoProgress = { getTodayDayIndex: function () { return 0; } };
    await renderCxDay(win, '2026-05', 1);
    assert.ok(calls.length >= 1, '初始 showPage 应触发一次朗读记录匹配');
    assert.equal(calls[calls.length - 1], '0');

    const links = win.document.querySelectorAll('.day-link');
    links[3].click();
    await new Promise(function (resolve) { setTimeout(resolve, 120); });
    assert.equal(calls[calls.length - 1], '3');
  } finally {
    win.close();
  }
});

test('自动进度目标天超出本篇天数时回退第一天', async () => {
  const dom = bootRenderer();
  const win = dom.window;
  try {
    win.CXAutoProgress = { getTodayDayIndex: function () { return 99; } };
    const day = await renderCxDay(win, '2026-05', 1);
    assert.equal(day.dayIndex, 0);
    assert.equal(day.dayLabel, '周一');
  } finally {
    win.close();
  }
});