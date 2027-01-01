'use strict';
/* 自动进度回归测试（jsdom）
 *
 * 语义：
 * - 配置保存“起始周（周一）+ 训练 + 篇目”
 * - 每过一个自然周向后切换一篇
 * - 当前训练读完后进入下一篇训练（按训练路径旧→新）的第一篇
 * - 没有下一篇训练时停留在最后一篇
 *
 * 运行：node --test tests/auto-progress.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SRC = path.join(__dirname, '..', 'src', 'static', 'js', 'auto-progress.js');
const ANCHOR = '2026-12-07';
const DAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六'];

function chapters() {
  const args = arguments;
  return Array.prototype.map.call(args, function (title, index) {
    return {
      number: index + 1,
      title: title,
      morning_revivals: index === 0 ? [{ day: 1, outline: '晨兴' }] : []
    };
  });
}

function boot(trainings, options) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://example.test/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  const opts = options || {};

  win.CX = {};
  win.CXRenderer = {
    loadTraining: function (batchPath) {
      if (opts.failPaths && opts.failPaths[batchPath]) {
        return Promise.reject(new Error('不可用'));
      }
      if (trainings[batchPath]) return Promise.resolve(trainings[batchPath]);
      return Promise.reject(new Error('未知训练 ' + batchPath));
    }
  };
  win.__cxHomeTrainings = opts.homeList || Object.keys(trainings).map(function (p) {
    return { path: p, title: trainings[p].title };
  });
  win.localStorage.clear();
  win.eval(fs.readFileSync(SRC, 'utf8'));
  return { win, api: win.CXAutoProgress, dom };
}

function date(y, m, d) {
  return new Date(y, m - 1, d);
}

function documentReady(win) {
  return new Promise(function (resolve) {
    if (win.document.readyState !== 'loading') {
      resolve();
      return;
    }
    win.document.addEventListener('DOMContentLoaded', function () { resolve(); }, { once: true });
  });
}

function weekChapters(title) {
  const args = arguments;
  return Array.prototype.map.call(args, function (name, index) {
    return {
      number: index + 1,
      title: name,
      morning_revivals: DAY_LABELS.map(function (label) {
        return { day: label, outline: label + '晨兴' };
      })
    };
  });
}

test('周一为一周起点，跨周一才增加一周', () => {
  const t = boot({});
  try {
    const api = t.api;
    assert.equal(api.weekKeyOf(date(2026, 12, 18)), '2026-12-14');
    assert.equal(api.weekKeyOf(date(2026, 12, 20)), '2026-12-14');
    assert.equal(api.weekKeyOf(date(2026, 12, 21)), '2026-12-21');
    assert.equal(api._internals.weeksBetween(ANCHOR, date(2026, 12, 13)), 0);
    assert.equal(api._internals.weeksBetween(ANCHOR, date(2026, 12, 14)), 1);
    assert.equal(api._internals.weeksBetween(ANCHOR, date(2026, 12, 20)), 1);
    assert.equal(api._internals.weeksBetween(ANCHOR, date(2026, 12, 21)), 2);
    assert.equal(api._internals.weeksBetween('bad-date', date(2026, 12, 21)), 0);
  } finally {
    t.dom.window.close();
  }
});

test('同一训练内每周切换下一篇', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: chapters('第一篇', '第二篇', '第三篇') }
  };
  const t = boot(trainings);
  try {
    const cfg = { enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR };
    let res = await t.api.resolveTarget(cfg, date(2026, 12, 7));
    assert.equal(res.path, '2026-01');
    assert.equal(res.chapterNumber, 1);
    assert.equal(res.chapterTitle, '第一篇');
    assert.equal(res.view, 'cx');

    res = await t.api.resolveTarget(cfg, date(2026, 12, 14));
    assert.equal(res.chapterNumber, 2);
    assert.equal(res.view, 'cv');

    res = await t.api.resolveTarget(cfg, date(2026, 12, 21));
    assert.equal(res.chapterNumber, 3);

    res = await t.api.resolveTarget(cfg, date(2026, 12, 28));
    assert.equal(res.chapterNumber, 3);
  } finally {
    t.dom.window.close();
  }
});

test('当前训练读完进入下一篇训练第一篇，读完全部后停在最后一篇', async () => {
  // 传入顺序故意打乱，验证解析时按训练路径旧→新排列
  const trainings = {
    '2026-03': { title: '夏季训练', chapters: chapters('夏一', '夏二') },
    '2026-01': { title: '春季训练', chapters: chapters('春一', '春二') },
    '2026-02': { title: '国殇节', chapters: chapters('殇一') }
  };
  const t = boot(trainings, {
    homeList: [
      { path: '2026-03', title: '夏季训练' },
      { path: '2026-01', title: '春季训练' },
      { path: '2026-02', title: '国殇节' }
    ]
  });
  try {
    const cfg = { enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR };
    const expectations = [
      [date(2026, 12, 7), '2026-01', 1],
      [date(2026, 12, 14), '2026-01', 2],
      [date(2026, 12, 21), '2026-02', 1],
      [date(2026, 12, 28), '2026-03', 1],
      [date(2027, 1, 4), '2026-03', 2],
      [date(2027, 1, 11), '2026-03', 2],
      [date(2027, 2, 1), '2026-03', 2]
    ];
    for (const item of expectations) {
      const res = await t.api.resolveTarget(cfg, item[0]);
      assert.equal(res.path, item[1], item[0].toISOString());
      assert.equal(res.chapterNumber, item[2], item[0].toISOString());
    }
  } finally {
    t.dom.window.close();
  }
});

test('下一篇训练无法读取时停在当前训练最后一篇', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: chapters('春一', '春二') },
    '2026-02': { title: '未下载训练', chapters: chapters('殇一') }
  };
  const t = boot(trainings, { failPaths: { '2026-02': true } });
  try {
    const cfg = { enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR };
    const res = await t.api.resolveTarget(cfg, date(2026, 12, 21));
    assert.equal(res.path, '2026-01');
    assert.equal(res.chapterNumber, 2);
  } finally {
    t.dom.window.close();
  }
});

test('从训练中间篇目开始，读完后续篇目后进入下一篇训练第一篇', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: chapters('一', '二', '三', '四') },
    '2026-02': { title: '国殇节', chapters: chapters('殇一', '殇二') },
    '2026-03': { title: '夏季训练', chapters: chapters('夏一', '夏二') }
  };
  const t = boot(trainings);
  try {
    const cfg = { enabled: true, path: '2026-01', chapter: 3, anchorWeek: ANCHOR };
    const expectations = [
      [date(2026, 12, 7), '2026-01', 3],
      [date(2026, 12, 14), '2026-01', 4],
      [date(2026, 12, 21), '2026-02', 1],
      [date(2026, 12, 28), '2026-02', 2],
      [date(2027, 1, 4), '2026-03', 1]
    ];
    for (const item of expectations) {
      const res = await t.api.resolveTarget(cfg, item[0]);
      assert.equal(res.path, item[1], item[0].toISOString());
      assert.equal(res.chapterNumber, item[2], item[0].toISOString());
    }
  } finally {
    t.dom.window.close();
  }
});

test('配置保存、读取和清除（起始周规范到周一）', () => {
  const t = boot({});
  try {
    const saved = t.api.saveConfig({
      enabled: true,
      path: '2026-01',
      chapter: 2,
      anchorWeek: '2026-12-16'
    });
    assert.equal(saved.anchorWeek, '2026-12-14');
    assert.equal(saved.path, '2026-01');
    assert.equal(saved.chapter, 2);
    assert.ok(saved.updatedAt > 0);

    const raw = JSON.parse(t.win.localStorage.getItem(t.api.STORAGE_KEY));
    assert.equal(raw.anchorWeek, '2026-12-14');
    const loaded = t.api.getConfig();
    assert.equal(loaded.path, '2026-01');
    assert.equal(loaded.chapter, 2);

    t.api.clearConfig();
    assert.equal(t.api.getConfig(), null);
    assert.equal(t.win.localStorage.getItem(t.api.STORAGE_KEY), null);
  } finally {
    t.dom.window.close();
  }
});

test('无效或缺少篇目的配置会被拒绝', async () => {
  const trainings = {
    '2026-01': { title: '空训练', chapters: [] }
  };
  const t = boot(trainings);
  try {
    await assert.rejects(
      t.api.resolveTarget({ enabled: true, path: '2026-01', chapter: 1, anchorWeek: 'bad' }),
      /尚未设置/
    );
    await assert.rejects(
      t.api.resolveTarget({ enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR }),
      /暂无篇目/
    );
  } finally {
    t.dom.window.close();
  }
});

test('默认关闭：未配置或缺 enabled 时不会启动自动进度', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: chapters('第一篇', '第二篇') }
  };
  const t = boot(trainings);
  try {
    assert.equal(t.api.getConfig(), null);
    const cfg = t.api.saveConfig({
      path: '2026-01',
      chapter: 1,
      anchorWeek: ANCHOR
    });
    assert.equal(cfg.enabled, false);
    assert.equal(t.api.getConfig().enabled, false);
    await assert.rejects(t.api.resolveTarget(cfg), /已关闭/);
    await assert.rejects(t.api.resolveTarget({
      enabled: false,
      path: '2026-01',
      chapter: 1,
      anchorWeek: ANCHOR
    }), /已关闭/);
  } finally {
    t.dom.window.close();
  }
});

test('设置弹框默认关闭，关闭保存后重开仍为关闭并保留选择', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: chapters('第一篇', '第二篇') }
  };
  const t = boot(trainings);
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  try {
    let lastDialog = null;
    t.win.CX.openDialog = function (opts) {
      const mask = t.win.document.createElement('div');
      mask.className = 'cx-dialog-mask';
      mask.id = opts.id;
      t.win.document.body.appendChild(mask);
      lastDialog = { mask, opts };
      return {
        mask,
        close: function () {
          mask.remove();
          if (typeof opts.onClose === 'function') opts.onClose();
        }
      };
    };

    t.api.showSettingsDialog();
    await tick();
    let toggle = t.win.document.getElementById('cxAutoProgressEnable');
    let trainSel = t.win.document.getElementById('cxAutoProgressTraining');
    let chapterSel = t.win.document.getElementById('cxAutoProgressChapter');
    assert.equal(toggle.checked, false);
    assert.equal(trainSel.value, '2026-01');
    assert.equal(chapterSel.value, '1');

    t.win.document.querySelector('[data-action="confirm"]').click();
    let cfg = t.api.getConfig();
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.path, '2026-01');
    assert.equal(cfg.chapter, 1);
    assert.equal(lastDialog.mask.isConnected, false);

    t.api.showSettingsDialog();
    await tick();
    toggle = t.win.document.getElementById('cxAutoProgressEnable');
    trainSel = t.win.document.getElementById('cxAutoProgressTraining');
    chapterSel = t.win.document.getElementById('cxAutoProgressChapter');
    assert.equal(toggle.checked, false);
    assert.equal(trainSel.value, '2026-01');
    assert.equal(chapterSel.value, '1');

    toggle.checked = true;
    t.win.document.querySelector('[data-action="confirm"]').click();
    cfg = t.api.getConfig();
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.anchorWeek, t.api.weekKeyOf(new Date()));
  } finally {
    t.dom.window.close();
  }
});

test('首页、设置面板和构建脚本已接入 auto-progress.js', () => {
  const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'static', 'index.html'), 'utf8');
  const theme = fs.readFileSync(path.join(__dirname, '..', 'src', 'static', 'js', 'theme-toggle.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'static', 'js', 'renderer.js'), 'utf8');
  const mainPy = fs.readFileSync(path.join(__dirname, '..', 'main.py'), 'utf8');
  const generatorPy = fs.readFileSync(path.join(__dirname, '..', 'src', 'generator.py'), 'utf8');

  assert.match(index, /id="cxAutoProgressCard"/);
  assert.match(index, /<script src="js\/auto-progress\.js"><\/script>/);
  assert.ok(index.includes("'./js/auto-progress.js'"));
  assert.match(index, /window\.__cxHomeTrainings=/);
  assert.ok(index.includes('CXAutoProgress.onTrainingsReady'));
  assert.match(theme, /id="autoProgressBtn"/);
  assert.ok(theme.includes('CXAutoProgress.initSettingsUI'));
  assert.ok(renderer.includes('loadTraining: loadTraining'));
  assert.ok(renderer.includes('getTodayDayIndex'));
  assert.ok(mainPy.includes("'auto-progress.js'"));
  assert.ok(generatorPy.includes("'auto-progress.js'"));
});

test('解析结果带今天周几：周一至周六定位晨兴当天，主日进入纲目', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: weekChapters('晨兴篇') }
  };
  const t = boot(trainings);
  try {
    const cfg = { enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR };
    const weekdays = [
      [date(2026, 12, 7), 0, '周一', 'cx'],
      [date(2026, 12, 8), 1, '周二', 'cx'],
      [date(2026, 12, 9), 2, '周三', 'cx'],
      [date(2026, 12, 10), 3, '周四', 'cx'],
      [date(2026, 12, 11), 4, '周五', 'cx'],
      [date(2026, 12, 12), 5, '周六', 'cx'],
      [date(2026, 12, 13), -1, '周日', 'cv']
    ];
    for (const item of weekdays) {
      const res = await t.api.resolveTarget(cfg, item[0]);
      assert.equal(res.dayIndex, item[1], item[0].toISOString());
      assert.equal(res.dayLabel, item[2], item[0].toISOString());
      assert.equal(res.view, item[3], item[0].toISOString());
      assert.equal(res.chapterNumber, 1, item[0].toISOString());
    }
  } finally {
    t.dom.window.close();
  }
});

test('每天首次打开自动定位到对应篇的当天周几，同一天不重复跳转', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: weekChapters('晨兴篇') }
  };
  const t = boot(trainings);
  const navs = [];
  try {
    await documentReady(t.win);
    t.win.CXRouter = {
      navigate: function (hash) { navs.push(hash); },
      currentPath: function () { return ''; }
    };
    t.api.saveConfig({ enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR });
    t.win.localStorage.removeItem(t.api.OPEN_DATE_KEY);

    const wed = date(2026, 12, 9);
    assert.equal(await t.api.maybeAutoOpenToday(wed), true);
    assert.deepEqual(navs, ['2026-01/1/cx']);
    assert.equal(t.win.localStorage.getItem('cx_bm_day:2026-01/1/cx'), '2');
    assert.equal(t.win.localStorage.getItem(t.api.OPEN_DATE_KEY), '2026-12-09');

    assert.equal(await t.api.maybeAutoOpenToday(wed), false);
    assert.deepEqual(navs, ['2026-01/1/cx']);

    const thu = date(2026, 12, 10);
    assert.equal(await t.api.maybeAutoOpenToday(thu), true);
    assert.deepEqual(navs, ['2026-01/1/cx', '2026-01/1/cx']);
    assert.equal(t.win.localStorage.getItem('cx_bm_day:2026-01/1/cx'), '3');
    assert.equal(t.win.localStorage.getItem(t.api.OPEN_DATE_KEY), '2026-12-10');

    const sun = date(2026, 12, 13);
    assert.equal(await t.api.maybeAutoOpenToday(sun), true);
    assert.deepEqual(navs, ['2026-01/1/cx', '2026-01/1/cx', '2026-01/1/cv']);
    assert.equal(t.win.localStorage.getItem('cx_bm_day:2026-01/1/cx'), null);
    assert.equal(t.win.localStorage.getItem(t.api.OPEN_DATE_KEY), '2026-12-13');
  } finally {
    t.dom.window.close();
  }
});

test('未启用时记录今天已打开；首页列表未就绪时等待就绪后再自动定位', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: weekChapters('晨兴篇') }
  };
  const t = boot(trainings);
  const navs = [];
  try {
    await documentReady(t.win);
    t.win.CXRouter = {
      navigate: function (hash) { navs.push(hash); },
      currentPath: function () { return ''; }
    };
    t.api.saveConfig({ enabled: false, path: '2026-01', chapter: 1, anchorWeek: ANCHOR });
    t.win.localStorage.removeItem(t.api.OPEN_DATE_KEY);
    assert.equal(await t.api.maybeAutoOpenToday(date(2026, 12, 9)), false);
    assert.equal(t.win.localStorage.getItem(t.api.OPEN_DATE_KEY), '2026-12-09');
    assert.deepEqual(navs, []);

    t.api.saveConfig({ enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR });
    t.win.localStorage.removeItem(t.api.OPEN_DATE_KEY);
    delete t.win.__cxHomeTrainings;
    delete t.win.__cxTrainings;
    assert.equal(await t.api.maybeAutoOpenToday(date(2026, 12, 9)), false);
    assert.equal(t.win.localStorage.getItem(t.api.OPEN_DATE_KEY), null);
    assert.deepEqual(navs, []);

    t.win.__cxHomeTrainings = [{ path: '2026-01', title: '春季训练' }];
    assert.equal(await t.api.maybeAutoOpenToday(date(2026, 12, 9)), true);
    assert.deepEqual(navs, ['2026-01/1/cx']);
  } finally {
    t.dom.window.close();
  }
});

test('启用自动进度后当天不会因为保存设置突然跳转', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: weekChapters('晨兴篇') }
  };
  const t = boot(trainings);
  const navs = [];
  try {
    await documentReady(t.win);
    t.win.CXRouter = {
      navigate: function (hash) { navs.push(hash); },
      currentPath: function () { return ''; }
    };
    t.api.saveConfig({ enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR });
    assert.equal(await t.api.maybeAutoOpenToday(new Date()), false);
    assert.deepEqual(navs, []);
  } finally {
    t.dom.window.close();
  }
});

test('当日自动目标缓存：同日重开/重渲染仍可取回今日天索引，不回退旧朗读天', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: weekChapters('晨兴篇') }
  };
  const t = boot(trainings);
  const navs = [];
  try {
    await documentReady(t.win);
    t.win.CXRouter = {
      navigate: function (hash) { navs.push(hash); },
      currentPath: function () { return ''; }
    };
    t.api.saveConfig({ enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR });
    t.win.localStorage.removeItem(t.api.OPEN_DATE_KEY);

    const wed = date(2026, 12, 9);
    assert.equal(await t.api.maybeAutoOpenToday(wed), true);
    assert.equal(t.win.localStorage.getItem(t.api.OPEN_DATE_KEY), '2026-12-09');

    // 一次性 cx_bm_day 已被首次渲染消费；当日目标缓存仍应返回今天的天索引
    t.win.localStorage.removeItem('cx_bm_day:2026-01/1/cx');
    t.win.localStorage.setItem('cx_speech:2026-01/1/cx', JSON.stringify({ pct: 0.5, day: 1, ts: 1 }));
    assert.equal(t.api.getTodayDayIndex('2026-01', 1, wed), 2);
    // 其他篇、其他训练、其他日期不命中
    assert.equal(t.api.getTodayDayIndex('2026-01', 2, wed), -1);
    assert.equal(t.api.getTodayDayIndex('2026-02', 1, wed), -1);
    assert.equal(t.api.getTodayDayIndex('2026-01', 1, date(2026, 12, 10)), -1);

    // 同一交易日再次触发（已记录打开）：不重复跳转，目标缓存保持有效
    assert.equal(await t.api.maybeAutoOpenToday(wed), false);
    assert.equal(t.api.getTodayDayIndex('2026-01', 1, wed), 2);
    assert.equal(navs.length, 1);
  } finally {
    t.dom.window.close();
  }
});

test('当日自动目标缓存：升级当天缺缓存时补写目标，当前停在目标页时原地重渲染', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: weekChapters('晨兴篇') }
  };
  const t = boot(trainings);
  const navs = [];
  try {
    await documentReady(t.win);
    t.win.CXRouter = {
      navigate: function (hash) { navs.push('nav:' + hash); },
      navigateReplace: function (hash) { navs.push('replace:' + hash); },
      currentPath: function () { return '2026-01/1/cx'; }
    };
    const wed = date(2026, 12, 9);
    t.api.saveConfig({ enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR });
    t.win.localStorage.setItem(t.api.OPEN_DATE_KEY, '2026-12-09');
    t.win.localStorage.removeItem(t.api.TARGET_KEY);
    assert.equal(t.api.getTodayDayIndex('2026-01', 1, wed), -1);

    assert.equal(await t.api.maybeAutoOpenToday(wed), false);
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    assert.equal(t.api.getTodayDayIndex('2026-01', 1, wed), 2);
    assert.deepEqual(navs, ['replace:2026-01/1/cx']);
  } finally {
    t.dom.window.close();
  }
});

test('当日自动目标缓存：原样重存保留，修改配置或关闭自动进度后失效', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: weekChapters('晨兴篇') }
  };
  const t = boot(trainings);
  try {
    await documentReady(t.win);
    t.win.CXRouter = {
      navigate: function () {},
      currentPath: function () { return ''; }
    };
    t.api.saveConfig({ enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR });
    t.win.localStorage.removeItem(t.api.OPEN_DATE_KEY);
    const wed = date(2026, 12, 9);
    assert.equal(await t.api.maybeAutoOpenToday(wed), true);
    assert.equal(t.api.getTodayDayIndex('2026-01', 1, wed), 2);

    // 参数未变的原样重存：保留当日目标缓存
    t.api.saveConfig({ enabled: true, path: '2026-01', chapter: 1, anchorWeek: ANCHOR });
    assert.equal(t.api.getTodayDayIndex('2026-01', 1, wed), 2);

    // 修改篇目后旧目标作废
    t.api.saveConfig({ enabled: true, path: '2026-01', chapter: 2, anchorWeek: ANCHOR });
    assert.equal(t.api.getTodayDayIndex('2026-01', 1, wed), -1);

    // 关闭自动进度后不再命中（即使手动写入旧缓存）
    t.api.saveConfig({ enabled: false, path: '2026-01', chapter: 1, anchorWeek: ANCHOR });
    t.win.localStorage.setItem(t.api.TARGET_KEY, JSON.stringify({
      date: '2026-12-09', path: '2026-01', chapterNumber: 1, dayIndex: 2, view: 'cx'
    }));
    assert.equal(t.api.getTodayDayIndex('2026-01', 1, wed), -1);
  } finally {
    t.dom.window.close();
  }
});

test('现代首页只显示今日计划，改篇时更新篇题，关闭计划后不占位', async () => {
  const t = boot({
    '2026-05': { year: '2026', season: '05 秋季训练', chapters: weekChapters('标题 <img>', '另一篇') }
  });
  const { win, api } = t;
  try {
    await documentReady(win);
    win.CX_IS_CLASSIC_UI = () => false;
    win.document.body.innerHTML = '<div id="cxAutoProgressCard"></div>';
    const card = win.document.getElementById('cxAutoProgressCard');
    const navs = [];
    win.CXRouter = { navigate: hash => navs.push(hash) };
    const config = { enabled: true, path: '2026-05', chapter: 1, anchorWeek: api.weekKeyOf(new Date()) };
    api.saveConfig(config);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(card.querySelectorAll('button').length, 1);
    assert.equal(card.querySelector('.reading-title').textContent, '标题 <img>');
    assert.equal(card.querySelector('img'), null);
    assert.match(card.querySelector('.reading-detail').textContent, /^2026 秋季训练 · 第1篇 · 周/);
    const today = card.querySelector('button[data-cx-ap-action="open"]');
    today.click();
    assert.deepEqual(navs, ['2026-05/1/' + (new Date().getDay() ? 'cx' : 'cv')]);
    api.saveConfig({ ...config, chapter: 2 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(card.querySelector('.reading-title').textContent, '另一篇');
    assert.match(card.querySelector('.reading-detail').textContent, /第2篇/);
    api.clearConfig();
    assert.equal(card.style.display, 'none');
    assert.equal(card.childElementCount, 0);
  } finally { t.dom.window.close(); }
});

test('首页卡片显示今天周几，点击进入当天晨兴或主日纲目', async () => {
  const trainings = {
    '2026-01': { title: '春季训练', chapters: weekChapters('晨兴篇') }
  };
  const t = boot(trainings);
  const navs = [];
  try {
    await documentReady(t.win);
    t.win.CX_IS_CLASSIC_UI = () => true;
    t.win.CXRouter = {
      navigate: function (hash) { navs.push(hash); },
      currentPath: function () { return ''; }
    };
    const card = t.win.document.createElement('div');
    card.id = 'cxAutoProgressCard';
    t.win.document.body.appendChild(card);
    t.api.saveConfig({
      enabled: true,
      path: '2026-01',
      chapter: 1,
      anchorWeek: t.api.weekKeyOf(new Date())
    });
    t.api.refreshHomeCard();
    await new Promise(function (resolve) { setTimeout(resolve, 0); });

    const today = new Date();
    const weekday = today.getDay() === 0 ? 6 : today.getDay() - 1;
    const labels = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
    assert.ok(card.textContent.includes(labels[weekday]));
    assert.ok(card.querySelector('[data-cx-ap-action="settings"]'));
    card.querySelector('[data-cx-ap-action="open"]').click();
    if (weekday === 6) {
      assert.deepEqual(navs, ['2026-01/1/cv']);
      assert.equal(t.win.localStorage.getItem('cx_bm_day:2026-01/1/cx'), null);
    } else {
      assert.deepEqual(navs, ['2026-01/1/cx']);
      assert.equal(t.win.localStorage.getItem('cx_bm_day:2026-01/1/cx'), String(weekday));
    }
  } finally {
    t.dom.window.close();
  }
});
