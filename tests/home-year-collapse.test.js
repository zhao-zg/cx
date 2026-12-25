'use strict';
/* 首页年份分组折叠回归测试（jsdom）
 *
 * 运行：node --test tests/home-year-collapse.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const MODULE = path.join(__dirname, '..', 'src', 'static', 'js', 'home-year-groups.js');

function plain(v) {
  return JSON.parse(JSON.stringify(v));
}

function boot() {
  const dom = new JSDOM('<!doctype html><html><body><div id="trainingsGrid"></div></body></html>', {
    url: 'https://example.test/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  win.eval(fs.readFileSync(MODULE, 'utf8'));
  return { win, api: win.CXHomeYearGroups, dom };
}

function sampleList() {
  return [
    { path: '2026-01', year: 2026, title: '春季训练' },
    { path: '2026-02', year: 2026, title: '夏季训练' },
    { path: '2025-01', year: 2025, title: '春季训练' },
    { path: '2024-01', year: 2024, title: '春季训练' },
    { path: '2023-01', year: '2023', title: '春季训练' },
    { path: 'local-01', year: null, title: '本地导入' },
  ];
}

function buildGrid(api, list, toggles, doc) {
  const grouped = api.groupByYear(list);
  const expanded = api.resolveExpanded(grouped, toggles || {});
  const html = api.renderGroupsHtml(grouped, expanded, function (t) {
    return '<div class="training-card" data-path="' + t.path + '">' + t.title + '</div>';
  }, { chevron: '<svg class="cx-icon"></svg>' });
  const grid = doc.getElementById('trainingsGrid');
  grid.innerHTML = html;
  api.bindGrid(grid);
  return { grouped, expanded, grid };
}

test('按年份倒序分组，无年份训练单独归集', () => {
  const t = boot();
  try {
    const grouped = t.api.groupByYear(sampleList());
    assert.deepEqual(plain(grouped.years), ['2026', '2025', '2024', '2023']);
    assert.equal(grouped.noYear.length, 1);
    assert.equal(grouped.noYear[0].path, 'local-01');
    assert.equal(grouped.map['2026'].length, 2);
    assert.equal(grouped.map['2023'].length, 1);
  } finally {
    t.dom.window.close();
  }
});

test('默认仅展开最近两个年份，手动切换优先且可记住', () => {
  const t = boot();
  try {
    const grouped = t.api.groupByYear(sampleList());
    const defaults = t.api.resolveExpanded(grouped, {});
    assert.deepEqual(plain(defaults), {
      '2026': true,
      '2025': true,
      '2024': false,
      '2023': false,
    });

    const custom = t.api.resolveExpanded(grouped, { '2026': false, '2023': true, '2025': true });
    assert.deepEqual(plain(custom), {
      '2026': false,
      '2025': true,
      '2024': false,
      '2023': true,
    });

    // 只有 1～2 个年份时保持全部展开
    const twoYears = t.api.groupByYear([{ year: 2025 }, { year: 2024 }]);
    assert.deepEqual(plain(t.api.resolveExpanded(twoYears, {})), { '2025': true, '2024': true });
  } finally {
    t.dom.window.close();
  }
});

test('渲染结构：收起年份带按钮与 hidden，无年份卡片始终显示', () => {
  const t = boot();
  try {
    const { grid } = buildGrid(t.api, sampleList(), {}, t.win.document);
    const groups = grid.querySelectorAll('.cx-year-group');
    assert.equal(groups.length, 5); // 4 个年份 + 无年份组

    const openBtn = grid.querySelector('[data-year-toggle="2026"]');
    assert.equal(openBtn.tagName, 'BUTTON');
    assert.equal(openBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(openBtn.parentNode.classList.contains('is-collapsed'), false);
    const openBody = grid.querySelector('#' + openBtn.getAttribute('aria-controls'));
    assert.equal(openBody.hidden, false);
    assert.equal(openBody.querySelectorAll('.training-card').length, 2);
    assert.ok(openBtn.querySelector('.cx-year-chevron svg'));

    const closedBtn = grid.querySelector('[data-year-toggle="2024"]');
    assert.equal(closedBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(closedBtn.parentNode.classList.contains('is-collapsed'), true);
    const closedBody = grid.querySelector('#' + closedBtn.getAttribute('aria-controls'));
    assert.equal(closedBody.hidden, true);
    assert.equal(closedBody.querySelectorAll('.training-card').length, 1);
    assert.match(closedBtn.textContent, /1 个系列/);
    assert.match(grid.querySelector('[data-year-toggle="2026"]').textContent, /2 个系列/);

    // 无年份卡片不折叠
    const noYearCard = grid.querySelector('.training-card[data-path="local-01"]');
    assert.ok(noYearCard);
    assert.equal(noYearCard.closest('[data-year-toggle]'), null);
    assert.equal(grid.querySelectorAll('[data-year-toggle]').length, 4);
  } finally {
    t.dom.window.close();
  }
});

test('点击年份标题切换展开/收起并写入 localStorage', () => {
  const t = boot();
  const win = t.win;
  try {
    const { grid } = buildGrid(t.api, sampleList(), {}, win.document);
    const btn = grid.querySelector('[data-year-toggle="2024"]');
    const body = grid.querySelector('#' + btn.getAttribute('aria-controls'));

    btn.click();
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    assert.equal(btn.parentNode.classList.contains('is-collapsed'), false);
    assert.equal(body.hidden, false);
    assert.deepEqual(JSON.parse(win.localStorage.getItem(t.api.STORAGE_KEY)), { '2024': true });

    btn.click();
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    assert.equal(btn.parentNode.classList.contains('is-collapsed'), true);
    assert.equal(body.hidden, true);
    assert.deepEqual(JSON.parse(win.localStorage.getItem(t.api.STORAGE_KEY)), { '2024': false });

    // 点击卡片区域不应切换
    const card = grid.querySelector('.training-card[data-path="2026-01"]');
    card.click();
    assert.equal(grid.querySelector('[data-year-toggle="2026"]').getAttribute('aria-expanded'), 'true');

    // 重新渲染时保留用户选择
    const grouped = t.api.groupByYear(sampleList());
    const expanded = t.api.resolveExpanded(grouped, t.api.readToggles());
    assert.equal(expanded['2024'], false);
  } finally {
    t.dom.window.close();
  }
});

test('localStorage 内容异常时安全回退默认收起状态', () => {
  const t = boot();
  try {
    t.win.localStorage.setItem(t.api.STORAGE_KEY, '{broken');
    assert.deepEqual(plain(t.api.readToggles()), {});
    t.win.localStorage.setItem(t.api.STORAGE_KEY, '["2024"]');
    assert.deepEqual(plain(t.api.readToggles()), {});
  } finally {
    t.dom.window.close();
  }
});

test('页面构建产物已注册 home-year-groups.js 并接入首页', () => {
  const root = path.join(__dirname, '..');
  const index = fs.readFileSync(path.join(root, 'src', 'static', 'index.html'), 'utf8');
  const mainPy = fs.readFileSync(path.join(root, 'main.py'), 'utf8');
  const generatorPy = fs.readFileSync(path.join(root, 'src', 'generator.py'), 'utf8');

  assert.ok(index.includes('<script src="js/home-year-groups.js"></script>'));
  assert.ok(index.includes("'./js/home-year-groups.js'"));
  assert.ok(index.includes('window.CXHomeYearGroups'));
  assert.ok(index.includes('CXHomeYearGroups.bindGrid'));
  assert.ok(index.includes('renderGroupsHtml'));
  assert.ok(mainPy.includes('home-year-groups.js'));
  assert.ok(generatorPy.includes('home-year-groups.js'));
});