'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const script = file => fs.readFileSync(path.join(__dirname, '../src/static/js', file), 'utf8');
const key = 'cx_speech:2026-04/1/cx';

function boot(t, content, classic = false) {
  const dom = new JSDOM(`<!doctype html><html data-ui-style="${classic ? 'classic' : 'modern'}"><body>
    <div id="${classic ? 'speechControls' : 'bottomControlBar'}">
      <button id="playPauseBtn"><span class="play-icon"></span><span class="pause-icon"></span></button>
      <button id="loopBtn"></button><select id="rateSelect"><option>1</option><option>1.5</option></select>
      <span id="speechTime"></span><input type="range" id="progressBar" min="0" max="100" step="0.1" value="0">
    </div><main>${content}</main></body></html>`, {
    url: 'https://example.test/', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  t.after(() => { w.CXSpeech?.destroy(); w.close(); });
  const spoken = [];
  w.speechSynthesis = { getVoices: () => [], speak: u => spoken.push(u), cancel() {}, pause() {}, resume() {} };
  w.SpeechSynthesisUtterance = function (text) { this.text = text; };
  w.eval(script('shared/tts/tts-core.js'));
  const byId = id => w.document.getElementById(id);
  const init = opts => w.CXSpeech.init({
    storageKey: key,
    getElements: () => Array.from(w.document.querySelectorAll('main [data-read]'), el => ({ el })),
    ...opts
  });
  return { w, byId, init, spoken, load: () => w.eval(script('speech.js')) };
}

// 仅替换播放器，保留真实文稿构建和坐标查询；主动推送“显示位置领先已确认位置”的原生回调。
function nativePlayer(w) {
  const calls = [];
  const sessions = [];
  w.SharedTTS = {
    ...w.SharedTTS,
    whenReady(fn) { fn({ supported: true, useNativeTTS: true }); return () => {}; },
    create(handlers) {
      let state = 'idle', progress, request;
      const change = (s, reason) => { state = s; handlers.onState(s, reason); };
      const player = {
        getState: () => state, getProgress: () => progress,
        prepare(r) { calls.push(['prepare', r]); },
        play(r) { request = r; calls.push(['play', r]); change('playing'); },
        pause() { calls.push(['pause']); change('paused'); },
        resume() { calls.push(['resume']); change('playing'); },
        seek(p) { calls.push(['seek', p]); },
        setRate(r) { calls.push(['rate', r]); },
        setLoop(v) { calls.push(['loop', v]); },
        stop() { calls.push(['stop']); change('idle', 'stopped'); },
        destroy() { calls.push(['destroy']); },
        report(done, confirmed) {
          const total = request.document.text.length;
          progress = { done, confirmed, total, percent: done * 100 / total, posMs: done * 1000, totalMs: total * 1000,
            segmentIndex: w.SharedTTS.segmentAt(request.document, done), engine: 'native' };
          handlers.onProgress(progress);
        },
        finish() { change('idle', 'finished'); }
      };
      sessions.push(player);
      return player;
    }
  };
  return { calls, sessions };
}

test('两次 init 后控件只绑定一次；拖动预览、暂停变速、循环、取消和续读共用同一份稿件', t => {
  const { w, byId, init, load } = boot(t, '<p data-read>甲乙丙丁戊</p><p data-read>己庚辛壬</p>');
  const { sessions, calls } = nativePlayer(w);
  load();
  init({ preSynthesize: false });
  assert.deepEqual(calls, []);
  init();
  const button = byId('playPauseBtn'), bar = byId('progressBar');
  assert.deepEqual(calls.map(c => c[0]), ['destroy', 'prepare']);
  assert.equal(w.CXSpeech.getDiagnostics, w.SharedTTS.getDiagnostics);
  bar.value = '60';
  bar.dispatchEvent(new w.Event('input'));
  bar.dispatchEvent(new w.Event('change'));
  button.click();
  assert.equal(calls[2][1].document, calls[1][1].document);
  assert.equal(calls[2][1].percent, 60);
  assert.equal(button.title, '暂停');
  assert.equal(button.getAttribute('aria-label'), '暂停');
  assert.equal(button.querySelector('.play-icon').style.display, 'none');
  const player = sessions[1];
  player.report(8, 6);
  assert.equal(w.document.querySelector('.cx-tts-active').textContent, '己庚辛壬');
  assert.equal(bar.value, '80');
  button.click();
  assert.equal(button.title, '继续');
  assert.equal(w.CXSpeech.isSpeaking(), true);
  assert.equal(JSON.parse(w.localStorage.getItem(key)).confirmed, 6);
  assert.equal(JSON.parse(w.localStorage.getItem(key)).pct, 60);
  bar.getBoundingClientRect = () => ({ width: 116, left: 0 });
  bar.dispatchEvent(new w.MouseEvent('mousedown', { clientX: 38 }));
  player.report(9, 6);
  assert.equal(bar.value, '30');
  w.document.dispatchEvent(new w.MouseEvent('mouseup'));
  byId('rateSelect').value = '1.5';
  byId('rateSelect').dispatchEvent(new w.Event('change'));
  byId('loopBtn').click();
  assert.equal(byId('loopBtn').getAttribute('aria-pressed'), 'true');
  assert.equal(w.CXSpeech.getState(), 'paused');
  button.click();
  w.CXSpeech.cancel();
  w.CXSpeech.cancel();
  assert.deepEqual(calls.slice(3), [['pause'], ['seek', 30], ['rate', 1.5], ['loop', true], ['resume'], ['stop']]);
  assert.equal(w.document.querySelector('.cx-tts-active'), null);
  init();
  assert.equal(bar.value, '60');
  button.click();
  const req = calls.at(-1)[1];
  assert.equal(req.startChar, 6);
  assert.equal(req.rate, 1.5);
  assert.equal(req.loop, true);
  sessions.at(-1).finish();
  assert.equal(w.localStorage.getItem(key), null);
  assert.equal(button.title, '播放');
  assert.equal(w.CXSpeech.isSpeaking(), false);
});

test('晨读翻页不复用其他天的稿件，旧记录按 pct 恢复，导航销毁旧监听', t => {
  const { w, byId, init, load } = boot(t, '<div class="pages-container"><div class="day-page" data-page="0">第一天</div>' +
    '<div class="day-page" data-page="1">第二天</div></div>');
  const { calls, sessions } = nativePlayer(w);
  load();
  w.localStorage.setItem(key, JSON.stringify({ pct: 40, day: 1 }));
  init({ getElements: () => [{ el: w.document.querySelector('.is-active') }] });
  assert.equal(calls.length, 0);
  const pages = w.document.querySelectorAll('.day-page');
  pages[1].classList.add('is-active');
  w.CXSpeech.restoreProgress();
  const button = byId('playPauseBtn');
  button.click();
  assert.equal(calls.at(-1)[1].document.text, '第二天');
  assert.equal(calls.at(-1)[1].percent, 40);
  sessions[0].report(2, 1);
  w.CXSpeech.cancel();
  pages[1].classList.remove('is-active');
  pages[0].classList.add('is-active');
  w.CXSpeech.restoreProgress();
  assert.equal(byId('progressBar').value, '0');
  button.click();
  assert.equal(calls.at(-1)[1].document.text, '第一天');
  w.dispatchEvent(new w.Event('hashchange'));
  button.click();
  assert.deepEqual(calls.slice(-2), [['stop'], ['destroy']]);
  assert.equal(JSON.parse(w.localStorage.getItem(key)).day, 1);
});

test('经典控件经真实 Web 播放入口朗读英文，引用展开和纲目筛选不破坏原节点', t => {
  const { w, byId, init, spoken, load } = boot(t,
    '<div class="outline-item"><span data-read>One—<span class="scripture-ref" data-refs="徒1:1">Acts 1:1</span></span></div>' +
    '<p data-read>Read <span class="scripture-ref" data-refs="弗4:20-24">Eph. 4:20-24</span><button>Hide</button></p>', true);
  load();
  const main = w.document.querySelector('main'), html = main.innerHTML;
  const ref = main.querySelector('.scripture-ref');
  init({ lang: 'en-US' });
  const dump = w.CXSpeech._internals.debugDump('restore');
  assert.equal(dump.fullText, 'One. Read Ephesians 4:20 to 24');
  assert.deepEqual(dump, w.CXSpeech._internals.debugDump('build'));
  for (const seg of dump.segMap) assert.equal(dump.fullText.slice(seg.start, seg.end), seg.speakText);
  byId('playPauseBtn').click();
  assert.equal(w.CXSpeech.getState(), 'playing');
  assert.equal(spoken[0].lang, 'en-US');
  assert.match(spoken[0].text, /^One/);
  byId('playPauseBtn').click();
  assert.equal(w.CXSpeech.getState(), 'paused');
  w.CXSpeech.cancel();
  assert.equal(main.innerHTML, html);
  assert.equal(main.querySelector('.scripture-ref'), ref);
});

test('中文静态经文只读一次，清除脚注、控件及括号，保留高亮锚点', t => {
  const { w, init, load } = boot(t, '<div class="scripture-block-static" data-read data-refs="加2:20">加二20　我已经<sup>3</sup>与基督</div>' +
    '<p data-read>正文（不读）<button>展开</button><span class="scripture-ref">脚注</span></p>');
  const { calls } = nativePlayer(w);
  load();
  init();
  const doc = calls[0][1].document;
  assert.equal(doc.text, '加拉太书二章二十节 我已经与基督。正文');
  assert.equal(doc.segments[0].anchor, w.document.querySelector('.scripture-block-static'));
  assert.equal(doc.segments[1].end, doc.text.length);
});

test('真实 Web 内核：媒体暂停、暂停拖动、变速、恢复、迟到回调和自然结束', t => {
  const { w, init, byId, spoken, load } = boot(t, '<p data-read>甲乙丙丁戊己庚辛壬癸</p>');
  const media = {};
  Object.defineProperty(w.navigator, 'mediaSession', { value: {
    setActionHandler(action, fn) { media[action] = fn; }
  } });
  load();
  init();
  byId('playPauseBtn').click();
  spoken[0].onboundary({ charIndex: 2 });
  media.pause();
  assert.equal(JSON.parse(w.localStorage.getItem(key)).confirmed, 2);
  const bar = byId('progressBar');
  bar.value = '60';
  bar.dispatchEvent(new w.Event('input'));
  bar.dispatchEvent(new w.Event('change'));
  byId('rateSelect').value = '1.5';
  byId('rateSelect').dispatchEvent(new w.Event('change'));
  assert.equal(w.CXSpeech.getState(), 'paused');
  assert.equal(spoken.length, 1);
  assert.equal(JSON.parse(w.localStorage.getItem(key)).confirmed, 6);
  byId('playPauseBtn').click();
  spoken[0].onend();
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1].text, '庚辛壬癸');
  assert.equal(spoken[1].rate, 1.5);
  spoken[1].onstart();
  spoken[1].onend();
  assert.equal(w.CXSpeech.getState(), 'idle');
  assert.equal(w.localStorage.getItem(key), null);
  assert.equal(media.stop, null);
});

test('切页后旧就绪回调不得绑定控件，Web 报错不丢已确认断点', t => {
  const { w, init, byId, spoken, load } = boot(t, '<p data-read>甲乙丙丁</p>');
  const ready = [];
  let cancelled = 0;
  w.SharedTTS.whenReady = fn => { ready.push(fn); return () => cancelled++; };
  load();
  init();
  init();
  assert.equal(cancelled, 1);
  ready[0](w.SharedTTS.detect());
  byId('playPauseBtn').click();
  assert.equal(spoken.length, 0);
  ready[1](w.SharedTTS.detect());
  byId('playPauseBtn').click();
  spoken[0].onboundary({ charIndex: 1 });
  spoken[0].onboundary({ charIndex: 2 });
  spoken[0].onerror({ error: 'language-unavailable' });
  assert.match(byId('speechTime').textContent, /zh-CN/);
  assert.equal(JSON.parse(w.localStorage.getItem(key)).confirmed, 2);
  assert.equal(w.document.querySelector('.cx-tts-active'), null);
});

test('replaceState 在新页加载前释放旧播放；返回首页后迟到的章节不能重新绑定', async t => {
  const { w, init, load, byId } = boot(t, '<p data-read>甲乙丙丁</p>');
  const { calls, sessions } = nativePlayer(w);
  w.scrollTo = () => {};
  w.matchMedia = () => ({ matches: false });
  w.document.body.insertAdjacentHTML('beforeend', '<div id="homeView"></div><div id="app"></div>');
  let ready;
  w.CXLocalImport = { getTraining: () => new Promise(resolve => { ready = resolve; }) };
  w.eval(script('renderer.js'));
  w.eval(script('router.js'));
  load(); init({ preSynthesize: false });
  byId('playPauseBtn').click();
  sessions[0].report(3, 2);
  w.CXRouter.navigateReplace('local-1/1/cv');
  assert.deepEqual(calls.map(c => c[0]), ['play', 'stop', 'destroy']);
  assert.equal(JSON.parse(w.localStorage.getItem(key)).confirmed, 2);
  w.CXRouter.navigateReplace('');
  ready({ title: '旧回调', chapters: [{ number: 1, title: '旧章标题', outline_sections: [] }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sessions.length, 1);
  assert.equal(byId('app').style.display, 'none');
  assert.doesNotMatch(byId('app').textContent, /旧章标题/);
});
