// 朗读元素收集回归测试：纲目/晨读视图必须按 DOM 顺序包含节点正文段落
// （renderOutlineSection 把节点 content 渲染为 .outline-node-content > .outline-content-text，
//   曾因 buildGetElements 只取 .outline-item 导致这些段落整段不被朗读）
// 运行：node --test tests/speech-outline-elements.test.js

const path = require('path');
const { JSDOM } = require('jsdom');

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
global.window = dom.window;
global.document = dom.window.document;
global.localStorage = dom.window.localStorage;
global.sessionStorage = dom.window.sessionStorage;
global.window.CXSearch = {};
global.window.CXSpeech = {};

require(path.resolve(__dirname, '..', 'src', 'static', 'js', 'renderer.js'));
const R = global.window.CXRenderer;

const { test } = require('node:test');
const assert = require('node:assert');

function collect(viewType) {
  return R.buildGetElements(viewType)().map(function (seg) {
    return seg.el.textContent.trim();
  });
}

test('cv 纲目：标题与节点正文段落按文档顺序全部进入朗读队列', () => {
  global.document.body.innerHTML =
    '<div class="chapter-title">第1篇 标题</div>' +
    '<div class="scripture">读经：弗一3</div>' +
    '<div class="outline-content"><div class="section">' +
      '<div class="outline-item">标题一</div>' +
      '<div class="outline-node-content">' +
        '<div class="outline-content-text">ａ 段落一</div>' +
        '<div class="outline-content-text">ｂ 段落二</div>' +
      '</div>' +
      '<div class="subsections"><div class="section">' +
        '<div class="outline-item">标题二</div>' +
        '<div class="outline-node-content"><div class="outline-content-text">ｃ 段落三</div></div>' +
      '</div></div>' +
    '</div></div>';

  assert.deepStrictEqual(collect('cv'), [
    '第1篇 标题', '读经：弗一3', '标题一', 'ａ 段落一', 'ｂ 段落二', '标题二', 'ｃ 段落三',
  ]);
});

test('cx 晨读：纲目节点段落与喂养经文交错顺序正确，正文段落不遗漏', () => {
  global.document.body.innerHTML =
    '<div class="chapter-title">第1篇</div>' +
    '<div class="scripture">读经：弗一3</div>' +
    '<div class="day-page is-active">' +
      '<div class="outline-section">' +
        '<div class="outline-item">纲目标题</div>' +
        '<div class="outline-node-content"><div class="outline-content-text">纲目段落</div></div>' +
      '</div>' +
      '<div class="feeding-section">' +
        '<h4>晨兴喂养</h4>' +
        '<div class="feeding-scripture">喂养经文一</div>' +
        '<div class="scripture-block-static" data-refs="弗1:3">喂养经文二</div>' +
        '<div class="feeding-scripture">喂养经文三</div>' +
        '<p class="content-text">喂养段落</p>' +
      '</div>' +
      '<div class="reading-section"><p class="content-text">选读段落</p></div>' +
    '</div>';

  assert.deepStrictEqual(collect('cx'), [
    '第1篇', '读经：弗一3', '纲目标题', '纲目段落',
    '喂养经文一', '喂养经文二', '喂养经文三', '喂养段落', '选读段落',
  ]);
});