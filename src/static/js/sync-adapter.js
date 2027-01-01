// 晨兴同步只读写阅读数据。训练正文、本机设置、完整网址和缓存均不出设备。
(function (win) {
  'use strict';

  win.CX = win.CX || {};
  const BOOKMARKS = 'cx_bookmarks';
  const AUTO = 'cx_auto_progress';
  const BATCH = '(?:\\d{4}-\\d{2}|local-(?:\\d{4}-\\d{2,3}|\\d{14}))';
  const VIEW = '(?:cv|cx|h|ts|sg|zs|burden)';
  const CHAPTER = BATCH + '/[1-9]\\d{0,3}';
  const ROUTE = CHAPTER + '/' + VIEW;
  const batch = new RegExp('^' + BATCH + '$');
  const view = new RegExp('^' + VIEW + '$');
  const chapterKey = new RegExp('^cx_chapter_view:' + CHAPTER + '$');
  const speechKey = new RegExp('^cx_speech:' + ROUTE + '$');
  const scrollKey = new RegExp('^cx_scroll:(?:' + ROUTE + '|(?:idx|motto|motto_song):' + BATCH + ')$');
  // highlight.js 的 getPageKey：章节用旧版静态页路径，首页/目录用 pathname。
  const page = new RegExp('^/(?:index\\.html|' + CHAPTER + '_' + VIEW + '\\.htm)?$');
  const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const text = (value, max) => typeof value === 'string' && value.length <= max;
  const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
  const time = n => integer(n, 0, 8640000000000000);
  const identifier = id => typeof id === 'string' && /^[a-zA-Z0-9][\w-]{0,63}$/.test(id) && !(id in Object.prototype);

  function shape(value, required, optional = []) {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
      required.every(k => own(value, k)) &&
      Object.keys(value).every(k => required.includes(k) || optional.includes(k));
  }

  function validWeek(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const date = new Date(s + 'T00:00:00Z');
    return date.getUTCDay() === 1 && date.toISOString().slice(0, 10) === s;
  }

  function isProgress(key) {
    return key === AUTO || chapterKey.test(key) || speechKey.test(key) || scrollKey.test(key);
  }

  // 同一篇同一天在不同设备添加的书签有不同随机 id，按 bookmark.js 的去重规则合并。
  // 同一划线则可能分别保存在纲目和晨读两页，必须保留页面维度。
  function rowKey(group, item) {
    return group === BOOKMARKS ? 'bookmark:' + item.path + ':' + item.dayIndex
      : 'highlight:' + group + ':' + item.id;
  }

  function groupOf(key) {
    if (key.startsWith('bookmark:')) return BOOKMARKS;
    if (key.startsWith('highlight:')) return key.slice('highlight:'.length, key.lastIndexOf(':'));
    return null;
  }

  function valid(key, v) {
    if (typeof key !== 'string') return false;
    if (key === AUTO) {
      return shape(v, ['enabled', 'path', 'chapter', 'anchorWeek', 'updatedAt']) &&
        typeof v.enabled === 'boolean' && typeof v.path === 'string' && batch.test(v.path) &&
        integer(v.chapter, 1, 9999) && validWeek(v.anchorWeek) && time(v.updatedAt);
    }
    if (chapterKey.test(key)) return typeof v === 'string' && view.test(v);
    if (scrollKey.test(key)) return typeof v === 'string' && /^-?\d{1,8}(?:\.\d{1,20})?$/.test(v);
    if (speechKey.test(key)) {
      // 旧版只有百分比；共享 TTS 还会同时保存字符位置、原文长度和语言。
      const legacy = ['pct', 'day', 'ts'];
      const precise = shape(v, [...legacy, 'confirmed', 'total', 'lang']) &&
        integer(v.total, 1, Number.MAX_SAFE_INTEGER) && integer(v.confirmed, 0, v.total - 1) &&
        ['zh-CN', 'en-US'].includes(v.lang);
      return (precise || shape(v, legacy)) && Number.isFinite(v.pct) && v.pct >= 0 && v.pct <= 100 &&
        (v.day === null || integer(v.day, 0, 30)) && time(v.ts);
    }
    const group = groupOf(key);
    if (group === BOOKMARKS) {
      return shape(v, ['id', 'path', 'scrollY', 'title', 'batchPath', 'chapterNum', 'viewType', 'dayIndex', 'timestamp']) &&
        identifier(v.id) && time(v.timestamp) && text(v.title, 4096) &&
        Number.isFinite(v.scrollY) && Math.abs(v.scrollY) < 1e8 && integer(v.dayIndex, -1, 30) &&
        typeof v.batchPath === 'string' && batch.test(v.batchPath) && integer(v.chapterNum, 1, 9999) &&
        typeof v.viewType === 'string' && view.test(v.viewType) &&
        v.path === v.batchPath + '/' + v.chapterNum + '/' + v.viewType && key === rowKey(group, v);
    }
    return page.test(group) && shape(v, ['id', 'start', 'end', 'text', 'color', 'timestamp'],
      ['scope', 'prefix', 'suffix', 'note', 'underline']) && identifier(v.id) && key === rowKey(group, v) &&
      integer(v.start, 0, 1e8) && integer(v.end, v.start + 1, 1e8) && time(v.timestamp) &&
      text(v.text, 1e6) && v.text.length > 0 && [null, 'note', 'yellow', 'green', 'blue', 'pink'].includes(v.color) &&
      (!own(v, 'scope') || ['header', 'content'].includes(v.scope)) &&
      (!own(v, 'prefix') || text(v.prefix, 1024)) && (!own(v, 'suffix') || text(v.suffix, 1024)) &&
      (!own(v, 'underline') || typeof v.underline === 'boolean') && (!own(v, 'note') || text(v.note, 1e6));
  }

  function validateAll(records) {
    const ids = new Set();
    for (const key of Object.keys(records)) {
      const value = records[key];
      if (!valid(key, value)) throw new Error('晨兴同步记录格式不正确');
      if (groupOf(key) !== BOOKMARKS) continue;
      if (ids.has(value.id)) throw new Error('书签编号重复，请先检查书签');
      ids.add(value.id);
    }
    // 不能静默截断合并结果，否则书签模块下次新增时会把超限部分删除。
    if (ids.size > 100) throw new Error('合并后书签超过 100 条，请先精简书签再同步');
  }

  let stores;
  function getStores() {
    if (stores) return stores;
    const lf = win.localforage;
    if (!lf) throw new Error('本地存储组件未加载，请刷新后再试');
    const open = storeName => lf.createInstance({
      name: 'cx', storeName, driver: [lf.INDEXEDDB, lf.LOCALSTORAGE]
    });
    stores = { bookmarks: open('bookmarks'), highlights: open('highlights') };
    return stores;
  }

  function addRows(records, group, rows) {
    if (!Array.isArray(rows)) throw new Error('本地书签或划线数据格式不正确');
    for (const item of rows) {
      if (!item || typeof item !== 'object') throw new Error('本地书签或划线数据格式不正确');
      const key = rowKey(group, item);
      if (!valid(key, item) || own(records, key)) throw new Error('本地书签或划线格式不正确或重复，请先检查');
      records[key] = item;
    }
  }

  async function read() {
    const records = Object.create(null);
    const ls = win.localStorage;
    const { bookmarks, highlights } = getStores();
    // 旧版划线由 highlight.js 负责迁移；迁移未完成时不能把空库当成用户删除。
    if (ls.getItem('cx_hl_migrated') !== '2' && (ls.getItem('cx_highlights') || ls.getItem('cx_highlights_bak'))) {
      throw new Error('划线笔记尚未迁移完成，请稍后再同步');
    }
    const list = await bookmarks.getItem(BOOKMARKS);
    if (list !== null) addRows(records, BOOKMARKS, list);
    const pages = new Map();
    await highlights.iterate((rows, key) => { if (page.test(key)) pages.set(key, rows); });
    for (const [key, rows] of pages) addRows(records, key, rows);
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i);
      if (!isProgress(key)) continue;
      const raw = ls.getItem(key);
      records[key] = key === AUTO || speechKey.test(key) ? JSON.parse(raw) : raw;
    }
    validateAll(records);
    return records;
  }

  // 记录是字符串或仅含标量的对象，不依赖 JSON 字段顺序判断变更。
  function same(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => own(b, k) && a[k] === b[k]);
  }

  async function writeGroup(group, keys, next) {
    const { bookmarks, highlights } = getStores();
    const store = group === BOOKMARKS ? bookmarks : highlights;
    // 仅重读有变化的组，按条打补丁，保留同步期间新增的其他条目。
    const current = Object.create(null);
    const list = await store.getItem(group);
    if (list !== null) addRows(current, group, list);
    for (const key of keys) {
      if (own(next, key)) current[key] = next[key];
      else delete current[key];
    }
    const rows = Object.values(current);
    if (group === BOOKMARKS) {
      validateAll(current);
      rows.sort((a, b) => b.timestamp - a.timestamp);
    }
    if (rows.length) await store.setItem(group, rows);
    else await store.removeItem(group);
  }

  async function write(next, previous) {
    // 删除也必须来自白名单，且全部校验后才能进行第一次写入。
    validateAll(next);
    validateAll(previous);
    const groups = new Map();
    const progress = [];
    for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
      if (same(previous[key], next[key])) continue;
      const group = groupOf(key);
      if (!group) { progress.push(key); continue; }
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(key);
    }
    for (const [group, keys] of groups) await writeGroup(group, keys, next);
    const ls = win.localStorage;
    for (const key of progress) {
      if (!own(next, key)) ls.removeItem(key);
      else ls.setItem(key, typeof next[key] === 'string' ? next[key] : JSON.stringify(next[key]));
      if (key === AUTO) ls.removeItem('cx_ap_target'); // 和 auto-progress.js 一致，重新计算当天目标。
      if (scrollKey.test(key) && win.CXRenderer && win.CXRenderer.preserveSyncedScroll) {
        win.CXRenderer.preserveSyncedScroll(key);
      }
    }
  }

  win.CX.syncConfig = {
    appId: 'cx', label: '晨兴',
    description: '同步阅读和朗读进度、自动进度、书签、划线与笔记，不含训练资源。',
    read, valid, validateAll, write,
    timestamp: (key, v) => v.updatedAt || v.ts || v.timestamp || 0
  };
})(window);
