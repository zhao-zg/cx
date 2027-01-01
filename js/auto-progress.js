/*!
 * auto-progress.js — 按周自动推进的训练阅读进度
 *
 * 配置存 localStorage: cx_auto_progress
 *   { enabled, path, chapter, anchorWeek: 'YYYY-MM-DD' (周一), updatedAt }
 *   未配置或 enabled 非 true 时默认关闭，不会启动自动进度。
 *
 * 规则：
 * - anchorWeek 那一周读指定的「训练 + 篇目」；
 * - 之后每过一个自然周（周一 00:00 起算）向后切换一篇；
 * - 当前训练篇目读完后，进入下一篇训练（按训练路径时间正序）的第一篇；
 * - 没有下一篇训练时停留在最后一篇。
 * - 每天首次打开 App，自动进入当前篇对应当天周几的内容：
 *   周一~周六进入晨兴当天，主日进入纲目。
 *
 * 暴露 window.CXAutoProgress
 */
(function (win) {
  'use strict';

  var STORAGE_KEY = 'cx_auto_progress';
  var OPEN_DATE_KEY = 'cx_auto_progress_opened';
  // 当日自动定位结果缓存：{ date:'YYYY-MM-DD', path, chapterNumber, dayIndex, view }
  // 一次性 cx_bm_day 被首次渲染消费后，同日重新打开/重渲染仍能据此回到当天，
  // 不会退回上次朗读保存的旧一天（cx_speech.day）。
  var TARGET_KEY = 'cx_ap_target';
  var WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  var DAY_MS = 86400000;
  var homeTarget = null;
  var homeSeq = 0;
  var summarySeq = 0;
  var listeningReady = false;
  var firstOpenPending = null;
  var targetRefreshPending = null;

  function getStorage() {
    try { return win.localStorage || null; } catch (e) { return null; }
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatDate(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function validDate(value) {
    return Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())
      ? value
      : new Date();
  }

  // 周一=0 ... 周日=6
  function weekdayIndex(date) {
    var d = validDate(date).getDay();
    return d === 0 ? 6 : d - 1;
  }

  function getOpenedDate() {
    var st = getStorage();
    if (!st) return '';
    try { return st.getItem(OPEN_DATE_KEY) || ''; } catch (e) { return ''; }
  }

  function setOpenedDate(dayKey) {
    var st = getStorage();
    if (!st) return;
    try { st.setItem(OPEN_DATE_KEY, dayKey); } catch (e) {}
  }

  // 一周从周一 00:00 开始（本地时区）
  function startOfWeek(date) {
    var src = Object.prototype.toString.call(date) === '[object Date]' && !isNaN(date.getTime()) ? date : new Date();
    var d = new Date(src.getFullYear(), src.getMonth(), src.getDate());
    var offset = (d.getDay() + 6) % 7; // 周一=0，周日=6
    d.setDate(d.getDate() - offset);
    return d;
  }

  function weekKeyOf(date) {
    return formatDate(startOfWeek(date));
  }

  function parseWeekKey(key) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
    if (!m) return null;
    var y = parseInt(m[1], 10);
    var mo = parseInt(m[2], 10);
    var da = parseInt(m[3], 10);
    var d = new Date(y, mo - 1, da);
    if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da) return null;
    return d;
  }

  function dayNumber(d) {
    return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
  }

  function weeksBetween(anchorKey, nowDate) {
    var anchor = parseWeekKey(anchorKey);
    if (!anchor) return 0;
    var current = startOfWeek(nowDate || new Date());
    var anchorMonday = startOfWeek(anchor);
    var weeks = Math.round((dayNumber(current) - dayNumber(anchorMonday)) / 7);
    return weeks > 0 ? weeks : 0;
  }

  function normalizeConfig(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var path = String(raw.path || '').trim();
    var chapter = parseInt(raw.chapter, 10);
    if (!path || isNaN(chapter)) return null;
    var anchor = parseWeekKey(raw.anchorWeek);
    if (!anchor) return null;
    return {
      enabled: raw.enabled === true,
      path: path,
      chapter: chapter,
      anchorWeek: formatDate(startOfWeek(anchor)),
      updatedAt: raw.updatedAt || 0
    };
  }

  function readConfig() {
    var st = getStorage();
    if (!st) return null;
    try {
      var raw = st.getItem(STORAGE_KEY);
      if (!raw) return null;
      return normalizeConfig(JSON.parse(raw));
    } catch (e) {
      return null;
    }
  }

  function saveConfig(cfg) {
    var st = getStorage();
    if (!st) return null;
    var normalized = normalizeConfig(cfg);
    if (!normalized) return null;
    var prev = readConfig();
    var changed = !prev
      || prev.enabled !== normalized.enabled
      || prev.path !== normalized.path
      || prev.chapter !== normalized.chapter
      || prev.anchorWeek !== normalized.anchorWeek;
    normalized.updatedAt = Date.now();
    try {
      st.setItem(STORAGE_KEY, JSON.stringify(normalized));
      // 仅当开关/训练/篇目/起始周发生变化时作废旧目标缓存；
      // 原样重存（如仅打开设置后直接保存）保留当日已解析的目标。
      if (changed) st.removeItem(TARGET_KEY);
    } catch (e) {}
    if (normalized.enabled) setOpenedDate(formatDate(new Date()));
    refreshSettingsSummary();
    refreshHomeCard();
    return normalized;
  }

  function clearConfig() {
    var st = getStorage();
    if (st) {
      try {
        st.removeItem(STORAGE_KEY);
        st.removeItem(TARGET_KEY);
      } catch (e) {}
    }
    refreshSettingsSummary();
    refreshHomeCard();
  }

  // 读取当日（默认今天）的自动定位结果缓存。
  function readTodayTarget(dayKey) {
    var st = getStorage();
    if (!st) return null;
    var today = dayKey || formatDate(new Date());
    try {
      var raw = st.getItem(TARGET_KEY);
      if (!raw) return null;
      var t = JSON.parse(raw);
      if (!t || typeof t !== 'object' || t.date !== today) return null;
      return t;
    } catch (e) {
      return null;
    }
  }

  // 记录当日自动定位结果（当日重开/重渲染时 renderCx 据此回到当天）。
  function saveTodayTarget(result, dayKey) {
    var st = getStorage();
    if (!st) return;
    try {
      if (!result || !result.path || !result.view) {
        st.removeItem(TARGET_KEY);
        return;
      }
      st.setItem(TARGET_KEY, JSON.stringify({
        date: dayKey || formatDate(new Date()),
        path: String(result.path),
        chapterNumber: Number(result.chapterNumber),
        dayIndex: typeof result.dayIndex === 'number' ? result.dayIndex : -1,
        view: String(result.view)
      }));
    } catch (e) {}
  }

  // 供 renderCx 同步取回「今日自动定位的天索引」。
  // 需同时满足：自动进度启用、训练/篇目与今日目标一致、目标视图为晨读、目标天有效。
  // 不满足时返回 -1，调用方继续走「上次朗读的天 > 当前星期」。
  function getTodayDayIndex(batchPath, chapterNumber, nowDate) {
    var cfg = readConfig();
    if (!cfg || !cfg.enabled || !cfg.path) return -1;
    if (String(batchPath || '') !== cfg.path) return -1;
    var target = readTodayTarget(nowDate ? formatDate(validDate(nowDate)) : null);
    if (!target) return -1;
    if (String(target.path) !== String(batchPath)) return -1;
    if (Number(target.chapterNumber) !== Number(chapterNumber)) return -1;
    if (target.view !== 'cx') return -1;
    return (typeof target.dayIndex === 'number' && target.dayIndex >= 0) ? target.dayIndex : -1;
  }

  function compareEntriesAsc(a, b) {
    var pa = String((a && a.path) || '').replace(/^local-/, '');
    var pb = String((b && b.path) || '').replace(/^local-/, '');
    if (pa === pb) return 0;
    return pa < pb ? -1 : 1;
  }

  function compareEntriesDesc(a, b) {
    return -compareEntriesAsc(a, b);
  }

  // 设置弹框/进度解析使用的训练列表。
  // 优先使用首页刷新后实际可用的列表（包含已缓存合辑/本地导入）；
  // 首页列表还没产生时退回 trainings.json 的基础列表（排除未下载的合辑）。
  function getTrainingList() {
    var source;
    var usingHomeList = Object.prototype.toString.call(win.__cxHomeTrainings) === '[object Array]';
    if (usingHomeList) {
      source = win.__cxHomeTrainings;
    } else if (Object.prototype.toString.call(win.__cxTrainings) === '[object Array]') {
      source = win.__cxTrainings;
    } else {
      source = [];
    }

    var deleted = {};
    var st = getStorage();
    if (st) {
      try { deleted = JSON.parse(st.getItem('cx_deleted_trainings') || '{}') || {}; } catch (e) { deleted = {}; }
    }

    var seen = {};
    var out = [];
    for (var i = 0; i < source.length; i++) {
      var t = source[i];
      if (!t || !t.path || seen[t.path] || deleted[t.path]) continue;
      if (!usingHomeList && t.is_collection) continue;
      seen[t.path] = true;
      out.push(t);
    }
    return out;
  }

  function loadTraining(path) {
    if (win.CXRenderer && typeof win.CXRenderer.loadTraining === 'function') {
      return Promise.resolve(win.CXRenderer.loadTraining(path));
    }
    return Promise.reject(new Error('训练加载器未就绪'));
  }

  function findChapterIndex(chapters, chapterNumber) {
    for (var i = 0; i < chapters.length; i++) {
      if (Number(chapters[i].number) === Number(chapterNumber)) return i;
    }
    return -1;
  }

  function findDayIndex(chapter, weekday) {
    var revivals = (chapter && chapter.morning_revivals) || [];
    if (!revivals.length || weekday >= 6) return -1;
    var label = WEEKDAY_LABELS[weekday];
    for (var i = 0; i < revivals.length; i++) {
      var raw = String((revivals[i] && revivals[i].day) == null ? '' : revivals[i].day).trim();
      var text = raw.indexOf('•') >= 0 ? raw.split('•').pop().trim() : raw;
      if (text === label) return i;
      if (/^\d+$/.test(text) && parseInt(text, 10) === weekday + 1) return i;
    }
    // 老数据/不完整数据没有匹配的星期标记时，按顺序取对应天。
    return weekday < revivals.length ? weekday : -1;
  }

  function dayProfile(chapter, nowDate) {
    var weekday = weekdayIndex(nowDate);
    var dayIndex = findDayIndex(chapter, weekday);
    var hasDay = dayIndex >= 0;
    return {
      weekday: weekday,
      dayLabel: WEEKDAY_LABELS[weekday],
      dayIndex: dayIndex,
      view: hasDay ? 'cx' : 'cv'
    };
  }

  function targetHash(result) {
    return result.path + '/' + result.chapterNumber + '/' + result.view;
  }

  function prepareTargetForOpen(result) {
    var st = getStorage();
    if (!st) return;
    var key = 'cx_bm_day:' + result.path + '/' + result.chapterNumber + '/cx';
    try {
      if (result.view === 'cx' && result.dayIndex >= 0) {
        st.setItem(key, String(result.dayIndex));
      } else {
        st.removeItem(key);
      }
    } catch (e) {}
  }

  function buildResult(training, chapters, index, path, steps, nowDate) {
    var chapter = chapters[index];
    var day = dayProfile(chapter, nowDate);
    return {
      path: path,
      training: training,
      chapter: chapter,
      chapterIndex: index,
      chapterNumber: chapter.number,
      chapterTitle: chapter.title || '',
      trainingTitle: training.title || training.season || path,
      trainingYear: training.year || '',
      trainingSeason: training.season || '',
      weeksElapsed: steps,
      weekday: day.weekday,
      dayLabel: day.dayLabel,
      dayIndex: day.dayIndex,
      view: day.view
    };
  }

  // 解析某周（默认今天）应对应的训练和篇目。
  // 返回 Promise<result>；result.path/chapter/view 可直接用于路由跳转。
  function resolveTarget(config, nowDate) {
    var cfg = normalizeConfig(config);
    if (!cfg) return Promise.reject(new Error('自动进度尚未设置'));
    if (!cfg.enabled) return Promise.reject(new Error('自动进度已关闭'));
    var currentDate = validDate(nowDate);

    var list = getTrainingList().slice();
    var hasStart = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].path === cfg.path) { hasStart = true; break; }
    }
    if (!hasStart) list.push({ path: cfg.path });
    list.sort(compareEntriesAsc);

    var startIndex = 0;
    for (var j = 0; j < list.length; j++) {
      if (list[j].path === cfg.path) { startIndex = j; break; }
    }

    var steps = weeksBetween(cfg.anchorWeek, currentDate);

    return loadTraining(cfg.path).then(function (training) {
      var chapters = (training && training.chapters) || [];
      if (!chapters.length) throw new Error('所选训练暂无篇目');

      var chapterIndex = findChapterIndex(chapters, cfg.chapter);
      if (chapterIndex < 0) chapterIndex = 0;

      var remainingInCurrent = chapters.length - 1 - chapterIndex;
      if (steps <= remainingInCurrent) {
        return buildResult(training, chapters, chapterIndex + steps, cfg.path, steps, currentDate);
      }

      // 当前训练剩余篇目不够本周步数：先把最后结果放在当前训练最后一篇，
      // 再逐篇向后跨训练。下一篇训练无法读取（未下载/离线）时停在这里。
      var last = buildResult(training, chapters, chapters.length - 1, cfg.path, steps, currentDate);
      var remaining = steps - (chapters.length - chapterIndex);
      var nextIndex = startIndex + 1;

      function advance() {
        if (nextIndex >= list.length) return Promise.resolve(last);
        var entry = list[nextIndex++];
        var nextPath = entry.path;
        return loadTraining(nextPath).then(function (nextTraining) {
          var nextChapters = (nextTraining && nextTraining.chapters) || [];
          if (!nextChapters.length) return advance();
          if (remaining < nextChapters.length) {
            return buildResult(nextTraining, nextChapters, remaining, nextPath, steps, currentDate);
          }
          remaining -= nextChapters.length;
          last = buildResult(nextTraining, nextChapters, nextChapters.length - 1, nextPath, steps, currentDate);
          return advance();
        }, function () {
          return last;
        });
      }

      return advance();
    });
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function trainingLabel(training, path) {
    var year = training && training.year ? String(training.year) + ' ' : '';
    var title = training ? (training.title || training.season || '') : '';
    return (year + (title || path)).trim();
  }

  function bindHomeCardEvents(el) {
    if (!el || el.__cxAutoProgressBound) return;
    el.__cxAutoProgressBound = true;

    el.addEventListener('click', function (e) {
      var target = e.target && e.target.closest ? e.target.closest('[data-cx-ap-action]') : null;
      if (!target) return;
      var action = target.getAttribute('data-cx-ap-action');
      if (action === 'settings') {
        e.preventDefault();
        e.stopPropagation();
        showSettingsDialog();
        return;
      }
      if (action === 'open') {
        e.preventDefault();
        openHomeTarget();
      }
    });

    el.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var target = e.target && e.target.closest ? e.target.closest('[data-cx-ap-action="open"]') : null;
      if (!target || target.tagName === 'BUTTON') return; // 原生按钮自带键盘激活
      e.preventDefault();
      openHomeTarget();
    });
  }

  function openResult(result, dayKey) {
    if (!result || !result.chapter || !result.view) return false;
    if (!win.CXRouter || typeof win.CXRouter.navigate !== 'function') return false;
    prepareTargetForOpen(result);
    // 除一次性的 cx_bm_day 外，同日目标也写入持久缓存，供当日重开/重渲染定位。
    saveTodayTarget(result, dayKey);
    win.CXRouter.navigate(targetHash(result));
    return true;
  }

  function openHomeTarget() {
    openResult(homeTarget);
  }

  // 当天已记录首次打开时，仍确保「今日自动目标」缓存可用（升级当天/同日重开等场景），
  // 只刷新缓存，不触发跳转。
  function refreshTodayTargetIfNeeded(cfg, currentDate, today) {
    var existing = readTodayTarget(today);
    if (existing && String(existing.path) === cfg.path) return Promise.resolve(existing);
    if (Object.prototype.toString.call(win.__cxHomeTrainings) !== '[object Array]') {
      return Promise.resolve(null);
    }
    if (targetRefreshPending && targetRefreshPending.date === today) {
      return targetRefreshPending.promise;
    }
    var promise = resolveTarget(cfg, currentDate).then(function (result) {
      if (targetRefreshPending && targetRefreshPending.date === today) targetRefreshPending = null;
      var latest = readConfig();
      if (!latest || !latest.enabled || latest.path !== result.path) return null;
      saveTodayTarget(result, today);
      // 缓存缺失且当前正停在目标页（如升级当天）时原地重渲染，让当天内容立即生效
      try {
        if (win.CXRouter && typeof win.CXRouter.currentPath === 'function' &&
            win.CXRouter.currentPath() === targetHash(result)) {
          if (typeof win.CXRouter.navigateReplace === 'function') {
            win.CXRouter.navigateReplace(targetHash(result));
          } else if (typeof win.CXRouter.navigate === 'function') {
            win.CXRouter.navigate(targetHash(result));
          }
        }
      } catch (e) {}
      return result;
    }, function () {
      if (targetRefreshPending && targetRefreshPending.date === today) targetRefreshPending = null;
      return null;
    });
    targetRefreshPending = { date: today, promise: promise };
    return promise;
  }

  // 每天首次打开 App 时，自动进入当前篇对应当天周几的内容。
  // 首页训练列表还没发布时先不处理，等 onTrainingsReady 再触发；
  // 避免跨训练推进时因列表不完整定位错篇目。
  function maybeAutoOpenToday(nowDate) {
    if (!win.document) return Promise.resolve(false);
    var currentDate = validDate(nowDate);
    var today = formatDate(currentDate);
    if (getOpenedDate() === today) {
      var openedCfg = readConfig();
      if (openedCfg && openedCfg.enabled && openedCfg.path) {
        refreshTodayTargetIfNeeded(openedCfg, currentDate, today);
      }
      return Promise.resolve(false);
    }

    var cfg = readConfig();
    if (!cfg || !cfg.enabled || !cfg.path) {
      // 未启用也记录今天已打开过，当天后面再启用不会突然跳转。
      setOpenedDate(today);
      return Promise.resolve(false);
    }
    if (Object.prototype.toString.call(win.__cxHomeTrainings) !== '[object Array]') {
      return Promise.resolve(false);
    }
    if (!win.CXRouter || typeof win.CXRouter.navigate !== 'function') {
      return Promise.resolve(false);
    }
    if (firstOpenPending && firstOpenPending.date === today) {
      return firstOpenPending.promise;
    }

    var promise = resolveTarget(cfg, currentDate).then(function (result) {
      if (firstOpenPending && firstOpenPending.date === today) firstOpenPending = null;
      if (getOpenedDate() === today) return false;
      var latest = readConfig();
      if (!latest || !latest.enabled) {
        setOpenedDate(today);
        return false;
      }
      if (!openResult(result, today)) return false;
      setOpenedDate(today);
      return true;
    }, function () {
      // 防止离线或资源缺失时反复自动重试；用户当天仍可从首页卡片手动进入。
      if (firstOpenPending && firstOpenPending.date === today) firstOpenPending = null;
      setOpenedDate(today);
      return false;
    });
    firstOpenPending = { date: today, promise: promise };
    return promise;
  }

  function onTrainingsReady() {
    return maybeAutoOpenToday();
  }

  function renderHomeError(el) {
    el.className = 'cx-auto-progress-card is-error';
    el.style.display = '';
    el.innerHTML =
      '<div class="cx-weekly-progress">' +
        '<div class="cx-weekly-progress-main" role="status">' +
          '<div class="cx-weekly-progress-top"><span class="cx-weekly-progress-badge">自动进度</span></div>' +
          '<div class="cx-weekly-progress-title">所选训练暂时无法读取</div>' +
          '<div class="cx-weekly-progress-hint">请检查网络或下载对应资源后重试</div>' +
        '</div>' +
            '<button type="button" class="cx-weekly-progress-settings" data-cx-ap-action="settings" aria-label="自动进度设置" title="自动进度设置">' + (window.CX_ICON ? window.CX_ICON('settings') : '') + '</button>' +
      '</div>';
  }

  function refreshHomeCard() {
    var d = win.document;
    if (!d) return;
    var el = d.getElementById('cxAutoProgressCard');
    if (!el) return;
    bindHomeCardEvents(el);

    var cfg = readConfig();
    var seq = ++homeSeq;
    if (!cfg || !cfg.enabled || !cfg.path) {
      homeTarget = null;
      el.className = 'cx-auto-progress-card';
      el.style.display = 'none';
      el.innerHTML = '';
      return;
    }

    homeTarget = null;
    resolveTarget(cfg).then(function (result) {
      if (seq !== homeSeq) return;
      var current = d.getElementById('cxAutoProgressCard');
      if (!current) return;
      homeTarget = result;
      var label = trainingLabel(result.training, result.path);
      var chapterLabel = '第' + escapeHtml(result.chapterNumber) + '篇';
      current.className = 'cx-auto-progress-card';
      current.style.display = '';
      // 新版「自动进度」设置在快捷栏中，今日入口只负责打开计划篇目。
      if (win.CX_IS_CLASSIC_UI && !win.CX_IS_CLASSIC_UI()) {
        var season = String(result.training.season || '').replace(/^\d{1,2}(?:\s+|$)/, '');
        if (season) label = [result.training.year, season].filter(Boolean).join(' ');
        current.innerHTML =
          '<button type="button" class="cx-weekly-progress-main reading-link" data-cx-ap-action="open">' +
            '<span class="reading-label">' + (result.view === 'cx' ? '今日晨读' : '今日纲目') + '</span>' +
            '<span class="reading-detail">' + escapeHtml(label) + ' · ' + chapterLabel + ' · ' + escapeHtml(result.dayLabel) + '</span>' +
            (result.chapterTitle ? '<span class="reading-title">' + escapeHtml(result.chapterTitle) + '</span>' : '') +
            (win.CX_ICON ? win.CX_ICON('arrow-right') : '') +
          '</button>';
        return;
      }
      var chapterTitle = result.chapterTitle ? ' · ' + escapeHtml(result.chapterTitle) : '';
      var dayBadge = '<span class="cx-weekly-progress-day">' + escapeHtml(result.dayLabel) + '</span>';
      var dayHint = result.dayIndex >= 0
        ? '今日' + result.dayLabel + '晨兴'
        : '今日' + result.dayLabel + '纲目';
      current.innerHTML =
        '<div class="cx-weekly-progress">' +
          '<div class="cx-weekly-progress-main" role="button" tabindex="0" data-cx-ap-action="open" aria-label="打开今日阅读">' +
            '<div class="cx-weekly-progress-top">' +
              '<span class="cx-weekly-progress-badge">自动进度 · 本周</span>' +
              dayBadge +
              '<span class="cx-weekly-progress-training">' + escapeHtml(label) + '</span>' +
            '</div>' +
            '<div class="cx-weekly-progress-title">' + chapterLabel + chapterTitle + '</div>' +
            '<div class="cx-weekly-progress-hint">' + escapeHtml(dayHint) + ' · 每周一自动切换下一篇' + (window.CX_ICON ? window.CX_ICON('arrow-right') : ' →') + '</div>' +
          '</div>' +
            '<button type="button" class="cx-weekly-progress-settings" data-cx-ap-action="settings" aria-label="自动进度设置" title="自动进度设置">' + (window.CX_ICON ? window.CX_ICON('settings') : '') + '</button>' +
        '</div>';
    }, function () {
      if (seq !== homeSeq) return;
      var current = d.getElementById('cxAutoProgressCard');
      if (!current) return;
      homeTarget = null;
      renderHomeError(current);
    });
  }

  function refreshSettingsSummary() {
    var d = win.document;
    if (!d) return;
    var el = d.getElementById('autoProgressSummary');
    if (!el) return;
    var seq = ++summarySeq;
    var cfg = readConfig();
    if (!cfg) {
      el.textContent = '未设置';
      return;
    }
    if (!cfg.enabled) {
      el.textContent = '已关闭';
      return;
    }
    el.textContent = '正在读取当前进度...';
    resolveTarget(cfg).then(function (result) {
      if (seq !== summarySeq) return;
      el.textContent = result.path + ' · 第' + result.chapterNumber + '篇 · ' + result.dayLabel;
    }, function () {
      if (seq !== summarySeq) return;
      el.textContent = '所选训练暂时不可用';
    });
  }

  function initSettingsUI() {
    var d = win.document;
    if (!d) return;
    var btn = d.getElementById('autoProgressBtn');
    if (btn && !btn.__cxAutoProgressBound) {
      btn.__cxAutoProgressBound = true;
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        showSettingsDialog();
      });
    }
    refreshSettingsSummary();
  }

  function showSettingsDialog() {
    var d = win.document;
    if (!d) return;
    var e = win.CX && win.CX.openDialog;
    if (typeof e !== 'function') return;
    var closed = false;
    var dlg = win.CX.openDialog({
      id: 'cxAutoProgressDialogMask',
      label: '自动进度',
      html: '',
      onClose: function () { closed = true; }
    });
    if (!dlg) return;
    var mask = dlg.mask;
    var requestToken = 0;
    var userTouched = false;
    var cfg = readConfig();
    var list = getTrainingList();
    list.sort(compareEntriesDesc);
    if (cfg && cfg.path && !list.some(function (t) { return t.path === cfg.path; })) {
      list.unshift({ path: cfg.path, title: cfg.path });
    }

    var initialPath = cfg && cfg.path ? cfg.path : (list.length ? list[0].path : '');
    var initialChapter = cfg ? cfg.chapter : null;
    var enabled = !!(cfg && cfg.enabled === true);

    var options = list.length ? list.map(function (t) {
      return '<option value="' + escapeHtml(t.path) + '">' + escapeHtml(t.path + ' · ' + (t.title || t.season || '')) + '</option>';
    }).join('') : '<option value="">暂无可用训练</option>';

    mask.innerHTML =
      '<div class="cx-dialog cx-auto-progress-dialog">' +
        '<div class="cx-dialog-title">自动进度</div>' +
        '<div class="cx-dialog-desc">选好本周篇目后，每周一自动前进一篇。周一至周六读晨兴，主日读纲目。读完后自动进入下一组训练。</div>' +
        '<div class="cx-ap-form">' +
          '<div class="pref-row cx-ap-enable">' +
            '<div class="pref-label-wrap">' +
              '<span class="pref-title">启用自动进度</span>' +
              '<span class="pref-desc">关闭后首页不再显示本周进度</span>' +
            '</div>' +
            '<label class="pref-toggle">' +
              '<input type="checkbox" id="cxAutoProgressEnable" aria-label="启用自动进度"' + (enabled ? ' checked' : '') + '>' +
              '<span class="pref-toggle-slider"></span>' +
            '</label>' +
          '</div>' +
          '<label class="cx-ap-label" for="cxAutoProgressTraining">训练</label>' +
          '<select id="cxAutoProgressTraining" class="cx-ap-select">' + options + '</select>' +
          '<label class="cx-ap-label" for="cxAutoProgressChapter">本周篇目</label>' +
          '<select id="cxAutoProgressChapter" class="cx-ap-select" disabled><option value="">加载中...</option></select>' +
          '<div class="cx-ap-status" id="cxAutoProgressStatus" role="status"></div>' +
        '</div>' +
        '<div class="cx-dialog-actions">' +
          '<button type="button" class="cx-dialog-cancel" data-action="cancel">取消</button>' +
          '<button type="button" class="cx-dialog-confirm" data-action="confirm">保存</button>' +
        '</div>' +
      '</div>';

    var enableToggle = mask.querySelector('#cxAutoProgressEnable');
    var trainSel = mask.querySelector('#cxAutoProgressTraining');
    var chapterSel = mask.querySelector('#cxAutoProgressChapter');
    var statusEl = mask.querySelector('#cxAutoProgressStatus');

    function setStatus(text, isError) {
      if (!statusEl) return;
      statusEl.textContent = text || '';
      statusEl.className = 'cx-ap-status' + (isError ? ' error' : '');
    }

    function setTrainValue(path) {
      if (!path || !trainSel) return;
      var exists = false;
      for (var i = 0; i < trainSel.options.length; i++) {
        if (trainSel.options[i].value === path) { exists = true; break; }
      }
      if (!exists) {
        var opt = d.createElement('option');
        opt.value = path;
        opt.textContent = path;
        trainSel.appendChild(opt);
      }
      trainSel.value = path;
    }

    function loadChapters(path, preferredChapter) {
      var token = ++requestToken;
      setStatus('');
      if (!path) {
        chapterSel.innerHTML = '<option value="">暂无可用训练</option>';
        chapterSel.disabled = true;
        return;
      }
      chapterSel.disabled = true;
      chapterSel.innerHTML = '<option value="">加载中...</option>';
      loadTraining(path).then(function (training) {
        if (closed || token !== requestToken) return;
        var chapters = (training && training.chapters) || [];
        if (!chapters.length) {
          chapterSel.innerHTML = '<option value="">暂无篇目</option>';
          chapterSel.disabled = true;
          setStatus('该训练暂无篇目，请重新选择', true);
          return;
        }
        var chapterOptions = chapters.map(function (ch) {
          return '<option value="' + escapeHtml(ch.number) + '">第' + escapeHtml(ch.number) + '篇 · ' + escapeHtml(ch.title || '') + '</option>';
        }).join('');
        chapterSel.innerHTML = chapterOptions;
        chapterSel.disabled = false;
        var preferred = preferredChapter == null ? null : parseInt(preferredChapter, 10);
        var hasPreferred = preferred != null && !isNaN(preferred) && chapters.some(function (ch) { return Number(ch.number) === preferred; });
        chapterSel.value = hasPreferred ? String(preferred) : String(chapters[0].number);
      }, function () {
        if (closed || token !== requestToken) return;
        chapterSel.innerHTML = '<option value="">读取失败</option>';
        chapterSel.disabled = true;
        setStatus('训练读取失败，请检查网络或资源是否已下载', true);
      });
    }

    function applySelection(path, chapter) {
      setTrainValue(path);
      loadChapters(path, chapter);
    }

    trainSel.addEventListener('change', function () {
      userTouched = true;
      loadChapters(trainSel.value, null);
    });

    if (cfg && cfg.enabled) {
      setStatus('正在读取本周进度...');
      resolveTarget(cfg).then(function (result) {
        if (closed || userTouched) return;
        applySelection(result.path, result.chapterNumber);
        setStatus('今日' + result.dayLabel + ' · 每周一自动切换下一篇');
      }, function () {
        if (closed || userTouched) return;
        applySelection(initialPath, initialChapter);
      });
    } else {
      applySelection(initialPath, initialChapter);
    }

    mask.addEventListener('click', function (ev) {
      var target = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
      if (!target) return;
      var action = target.getAttribute('data-action');
      if (action === 'cancel') {
        dlg.close();
        return;
      }
      if (action === 'confirm') {
        var path = trainSel.value;
        var chapter = parseInt(chapterSel.value, 10);
        if (!enableToggle.checked) {
          // 关闭时保留已选训练和篇目，方便下次打开设置后继续调整；
          // 只有配置明确设为 enabled: true 才会启动自动进度。
          if (path && !isNaN(chapter)) {
            saveConfig({
              enabled: false,
              path: path,
              chapter: chapter,
              anchorWeek: cfg && cfg.anchorWeek ? cfg.anchorWeek : weekKeyOf(new Date())
            });
          } else {
            clearConfig();
          }
          dlg.close();
          return;
        }
        if (!path || isNaN(chapter)) {
          setStatus('请选择训练和篇目', true);
          return;
        }
        saveConfig({
          enabled: true,
          path: path,
          chapter: chapter,
          anchorWeek: weekKeyOf(new Date())
        });
        dlg.close();
      }
    });
  }

  function init() {
    if (!win.document) return;
    initSettingsUI();
    refreshHomeCard();
    maybeAutoOpenToday();
    if (!listeningReady) {
      listeningReady = true;
      try {
        win.document.addEventListener('visibilitychange', function () {
          if (!win.document.hidden) {
            refreshHomeCard();
            maybeAutoOpenToday();
          }
        });
      } catch (e) {}
      try {
        win.addEventListener('focus', function () {
          refreshHomeCard();
          maybeAutoOpenToday();
        });
      } catch (e) {}
    }
  }

  if (win.document) {
    if (win.document.readyState === 'loading') {
      win.document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }

  win.CXAutoProgress = {
    STORAGE_KEY: STORAGE_KEY,
    OPEN_DATE_KEY: OPEN_DATE_KEY,
    TARGET_KEY: TARGET_KEY,
    getConfig: readConfig,
    saveConfig: saveConfig,
    clearConfig: clearConfig,
    resolveTarget: resolveTarget,
    weekKeyOf: weekKeyOf,
    getTrainingList: getTrainingList,
    getTodayDayIndex: getTodayDayIndex,
    maybeAutoOpenToday: maybeAutoOpenToday,
    onTrainingsReady: onTrainingsReady,
    refreshHomeCard: refreshHomeCard,
    refreshSettingsSummary: refreshSettingsSummary,
    initSettingsUI: initSettingsUI,
    showSettingsDialog: showSettingsDialog,
    _internals: {
      startOfWeek: startOfWeek,
      weekKeyOf: weekKeyOf,
      parseWeekKey: parseWeekKey,
      weeksBetween: weeksBetween,
      weekdayIndex: weekdayIndex,
      findDayIndex: findDayIndex,
      dayProfile: dayProfile,
      targetHash: targetHash
    }
  };
}(window));
