/*!
 * search.js — 特会信息合集全文搜索
 * 索引懒加载 + 全屏 Modal UI + 段落级定位
 */
(function (win) {
  'use strict';

  // ── 工具 ─────────────────────────────────────────────────────────────────

  function esc(s) {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function escRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // 宽松子序列匹配：needle 字符按序全部出现在 hay 中即命中（允许中间插入额外字符）。
  // 用于搜索定位的 txt 指纹校验：DOM 渲染后经文块会被插入 sup 上标等元素，
  // textContent 与索引端的纯净 JSON 文本不一致，普通 indexOf 必然失败；
  // 子序列匹配可跳过插入字符。仅作 60 字长指纹的校验，误报概率可忽略。
  function looseContains(hay, needle) {
    if (!hay || !needle) return false;
    if (hay.indexOf(needle) !== -1) return true;
    var i = 0;
    for (var j = 0; j < hay.length && i < needle.length; j++) {
      if (hay.charAt(j) === needle.charAt(i)) i++;
    }
    return i === needle.length;
  }

  // ── 核心对象 ──────────────────────────────────────────────────────────────

  var CXSearch = {
    _modal: null,
    _input: null,
    _resultsEl: null,
    _countEl: null,
    _debounceTimer: null,
    _opener: null,
    _requestId: 0,
    _inBackStack: false,
    _lockCleanup: null,
    // 分类多选过滤：空数组 = 不过滤（全部）；仅存 'h'/'cv'/'cx'/'zs'/'sc'
    _typeFilter: [],

    // ── 搜索缓存与状态 ────────────────────────────────────────────────────────

    // 内存缓存：path → entries[]
    _searchCache: {},
    // 各训练版本号（来自 trainings.json）：path → version string
    _trainingVersions: {},
    // trainings.json 中所有训练路径（首次加载后缓存，供重建队列用）
    _allTrainingPaths: [],
    // 当前搜索队列（当前训练优先）
    _searchQueue: [],
    // 下一批起始偏移
    _queueOffset: 0,
    // 当前搜索词（供「查看更多训练」复用）
    _currentQuery: '',
    // 每批加载的训练数量
    SEARCH_BATCH_SIZE: 5,
    // 搜索索引条目结构版本（结构变更时递增，旧 localforage 缓存自动失效重建）
    SEARCH_FMT_VER: 3,

    // ── 从 training.json 数据提取搜索 entries（纯JS，不写文件）────────────

    _buildSearchEntries: function (path, data) {
      var entries = [];
      var trainingTitle = data.title || '';
      var yearStr = data.year ? String(data.year) : '';
      var seasonStr = data.season || '';
      var seasonLabel = yearStr + (seasonStr ? ('-' + seasonStr) : '');

      function flattenSections(sections, buf) {
        if (!sections) return;
        for (var i = 0; i < sections.length; i++) {
          var sec = sections[i];
          var t = ((sec.level || '') + ' ' + (sec.title || '')).trim();
          if (t) buf.push(t);
          var cont = sec.content || [];
          for (var j = 0; j < cont.length; j++) {
            if (cont[j]) buf.push(cont[j]);
          }
          flattenSections(sec.children, buf);
        }
      }

      var chapters = data.chapters || [];
      for (var cidx = 0; cidx < chapters.length; cidx++) {
        var chapter = chapters[cidx];
        var num = chapter.number || (cidx + 1);
        var chTitle = '第' + num + '篇 ' + (chapter.title || '');

        // h: 听抄（message_content + detail_sections，与 renderMessageSection DFS 顺序一致）
        var mc = chapter.message_content || [];
        var hpi = 0;
        for (var mci = 0; mci < mc.length; mci++, hpi++) {
          var para = mc[mci] || '';
          if (para.length >= 10) {
            entries.push({ url: path + '/' + num + '/h',
              training: trainingTitle, season_label: seasonLabel,
              chapter: num, type: 'h', type_label: '听抄',
              chapter_title: chTitle, pi: hpi,
              selector: 'content-text', text: para });
          }
        }
        // detail_sections 的 content 段落（renderMessageSection 深度优先顺序）
        var hpiRef = { val: hpi };
        (function flattenDetailH(secs) {
          if (!secs) return;
          for (var dsi = 0; dsi < secs.length; dsi++) {
            var dsec = secs[dsi];
            var dcont = dsec.content || [];
            for (var dci = 0; dci < dcont.length; dci++) {
              var dpara = dcont[dci] || '';
              if (dpara.length >= 10) {
                entries.push({ url: path + '/' + num + '/h',
                  training: trainingTitle, season_label: seasonLabel,
                  chapter: num, type: 'h', type_label: '听抄',
                  chapter_title: chTitle, pi: hpiRef.val,
                  selector: 'content-text', text: dpara });
              }
              hpiRef.val++;
            }
            flattenDetailH(dsec.children);
          }
        })(chapter.detail_sections);

        // cv: 纲目
        var cvBuf = [];
        flattenSections(chapter.outline_sections, cvBuf);
        for (var pi2 = 0; pi2 < cvBuf.length; pi2++) {
          if (cvBuf[pi2].length >= 10) {
            entries.push({ url: path + '/' + num + '/cv',
              training: trainingTitle, season_label: seasonLabel,
              chapter: num, type: 'cv', type_label: '纲目',
              chapter_title: chTitle, pi: pi2,
              selector: 'outline-item', text: cvBuf[pi2] });
          }
        }

        // cx: 晨读
        var revivals = chapter.morning_revivals || [];
        for (var dayIdx = 0; dayIdx < revivals.length; dayIdx++) {
          var revival = revivals[dayIdx];
          var mf = revival.morning_feeding || [];
          for (var mfi = 0; mfi < mf.length; mfi++) {
            var mfp = mf[mfi] || '';
            if (mfp.length >= 10) {
              entries.push({ url: path + '/' + num + '/cx',
                training: trainingTitle, season_label: seasonLabel,
                chapter: num, type: 'cx', type_label: '晨兴喂养',
                chapter_title: chTitle, pi: mfi, day_index: dayIdx,
                selector: 'content-text', text: mfp, txt: mfp.slice(0, 60) });
            }
          }
          var mfLen = mf.length;
          var mr = revival.message_reading || [];
          for (var mri = 0; mri < mr.length; mri++) {
            var mrp = mr[mri] || '';
            if (mrp.length >= 10) {
              entries.push({ url: path + '/' + num + '/cx',
                training: trainingTitle, season_label: seasonLabel,
                chapter: num, type: 'cx', type_label: '信息选读',
                chapter_title: chTitle, pi: mfLen + mri, day_index: dayIdx,
                selector: 'content-text', text: mrp, txt: mrp.slice(0, 60) });
            }
          }
          // sc: 经文（晨兴喂养经文块，feeding_scriptures 逐块索引；此前正文索引完全遗漏该块）
          // pi 按同类 class 在天内独立计数，与渲染层一致：有 feeding_refs[fi] →
          // scripture-block-static，否则 feeding-scripture；双语模式下 en/cn 两块同类交错，
          // 定位依赖 day_index 限定 + txt 文本指纹兜底（见 handleSearchTargetSPA）
          var scList = revival.feeding_scriptures || [];
          var scRefs = revival.feeding_refs || [];
          var scStaticPi = 0;
          var scPlainPi = 0;
          for (var sci = 0; sci < scList.length; sci++) {
            var scText = (scList[sci] || '').trim();
            if (scText.length >= 10) {
              var scHasRef = !!scRefs[sci];
              var scPi = scHasRef ? scStaticPi++ : scPlainPi++;
              entries.push({ url: path + '/' + num + '/cx',
                training: trainingTitle, season_label: seasonLabel,
                chapter: num, type: 'sc', type_label: '经文',
                chapter_title: chTitle, pi: scPi, day_index: dayIdx,
                selector: scHasRef ? 'scripture-block-static' : 'feeding-scripture',
                text: scText, txt: scText.slice(0, 60) });
            }
          }
        }

        // zs: 职事摘录（按 \n\n 拆段，与 renderZs 逻辑保持一致）
        // 短标题行（< 30 字且无换行）渲染为 ministry-subtitle，不计入 content-text 的 pi
        var zsExcerpt = chapter.ministry_excerpt || '';
        if (zsExcerpt.length >= 10) {
          var zsParagraphs = zsExcerpt.split(/\n\s*\n/);
          var zsContentPI = 0;
          for (var zspi = 0; zspi < zsParagraphs.length; zspi++) {
            var zsPara = zsParagraphs[zspi].trim();
            if (!zsPara) continue;
            var zsIsSubtitle = zsPara.length < 30 && zsPara.indexOf('\n') < 0;
            if (!zsIsSubtitle) {
              if (zsPara.length >= 10) {
                entries.push({ url: path + '/' + num + '/zs',
                  training: trainingTitle, season_label: seasonLabel,
                  chapter: num, type: 'zs', type_label: '职事摘录',
                  chapter_title: chTitle, pi: zsContentPI,
                  selector: 'content-text', text: zsPara });
              }
              zsContentPI++;
            }
          }
        }
      }
      return entries;
    },

    // ── 缓存训练搜索数据（renderer.js 加载 training.json 后异步调用）────────

    _cacheTraining: function (path, data) {
      var entries = this._buildSearchEntries(path, data);
      this._searchCache[path] = entries;
      if (!win.localforage) return;
      var version = this._trainingVersions[path] || (data && data.version) || '';
      win.localforage.setItem('cx_search_' + path, { version: version, fmt: this.SEARCH_FMT_VER, entries: entries });
    },

    // ── 驱逐训练的搜索缓存（删除训练时调用）────────────────
    evictTraining: function (path) {
      if (!path) return;
      delete this._searchCache[path];
      this._searchQueue = Object.keys(this._searchCache);
      if (win.localforage) { try { win.localforage.removeItem('cx_search_' + path); } catch (e) {} }
    },

    // ── 确保 trainings.json 已加载（建立版本表）──────────────────────────

    _ensureTrainings: function () {
      var self = this;
      if (Object.keys(this._trainingVersions).length > 0) {
        // 版本表已加载，仅重建搜索队列（反映最新缓存状态，如新下载的资源包）
        return self._rebuildSearchQueue();
      }
      var root = (win.CX_ROOT !== undefined ? win.CX_ROOT : './');
      return fetch(root + 'trainings.json?_t=' + Date.now())
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (data) {
          var trainings = data.trainings || [];
          trainings.forEach(function (t) {
            self._trainingVersions[t.path] = t.version || '';
          });
          self._allTrainingPaths = trainings.map(function (t) { return t.path; });
          return self._rebuildSearchQueue();
        })
        .catch(function () {
          if (!self._searchQueue.length) {
            self._searchQueue = Object.keys(self._searchCache);
          }
        });
    },

    // ── 重建搜索队列（每次打开搜索弹框时调用，确保新下载的训练可被搜索到）─────

    _rebuildSearchQueue: function () {
      var self = this;
      var paths = (self._allTrainingPaths || []).slice();
      // 合并本地导入训练路径（始终可用，不依赖 SW 缓存）
      var localPathsPromise = (win.CXLocalImport && win.CXLocalImport.listImports)
        ? win.CXLocalImport.listImports().then(function (items) {
            return (items || []).map(function (it) { return it.path; });
          }).catch(function () { return []; })
        : Promise.resolve([]);
      return localPathsPromise.then(function (localPaths) {
        paths = localPaths.concat(paths);
        var ctx = self._currentContext();
        if (ctx && ctx.trainingPath) {
          var curPath = ctx.trainingPath;
          paths = [curPath].concat(paths.filter(function (p) { return p !== curPath; }));
        }
        // 只保留已缓存的训练（有 cx-{path} 缓存键、cx-main 缓存、或已有本地搜索索引）
        return self._filterCachedPaths(paths);
      }).then(function (filtered) {
        self._searchQueue = filtered;
      }).catch(function () {
        if (!self._searchQueue.length) {
          self._searchQueue = Object.keys(self._searchCache);
        }
      });
    },

    // 过滤出有 SW 缓存（cx-{path} 或 cx-main）或本地搜索索引的训练路径
    _filterCachedPaths: function (paths) {
      var self = this;
      // Capacitor APK：文件全部打包在本地，直接放行所有路径
      var isCap = win.Capacitor !== undefined
        || win.location.protocol === 'capacitor:'
        || win.location.hostname === 'localhost';
      if (isCap) return Promise.resolve(paths);

      if (!('caches' in win)) {
        // 无 SW 且非 Capacitor：保留本地导入和已有内存搜索索引的训练
        return Promise.resolve(paths.filter(function (p) {
          return p.indexOf('local-') === 0 || !!self._searchCache[p];
        }));
      }
      return Promise.all([caches.keys(), caches.open('cx-main')]).then(function (results) {
        var keys = results[0];
        var mainCache = results[1];
        var cxSet = {};
        keys.forEach(function (k) { cxSet[k] = true; });
        // 收集 cx-main 中已有的训练路径（资源包下载的训练存在于此）
        return mainCache.keys().then(function (reqs) {
          var mainPaths = {};
          reqs.forEach(function (req) {
            var m = new URL(req.url).pathname.match(/\/([0-9]{4}-[0-9]{2})\/training\.json$/);
            if (m) mainPaths[m[1]] = true;
          });
          return paths.filter(function (p) {
            // 本地导入训练始终可用（存储在 localforage），直接放行
            if (p.indexOf('local-') === 0) return true;
            return cxSet['cx-' + p] || mainPaths[p] || !!self._searchCache[p];
          });
        });
      }).catch(function () { return paths; });
    },


    // ── 持续加载批次直到有 targetGroups 个训练产生结果，或队列耗尽 ───────────
    // 返回 Promise<{entries, newOffset}>

    _loadUntilEnoughResults: function (startOffset, targetGroups, query) {
      var self = this;
      var allEntries = [];
      function step(off) {
        if (off >= self._searchQueue.length) return Promise.resolve(off);
        return self._loadBatch(off).then(function () {
          var paths = self._searchQueue.slice(off, off + self.SEARCH_BATCH_SIZE);
          var newOff = Math.min(off + self.SEARCH_BATCH_SIZE, self._searchQueue.length);
          paths.forEach(function (p) {
            if (self._searchCache[p]) allEntries = allEntries.concat(self._searchCache[p]);
          });
          var result = self.search(query, allEntries);
          if (result.groups.length >= targetGroups || newOff >= self._searchQueue.length) {
            return Promise.resolve(newOff);
          }
          return step(newOff);
        });
      }
      return step(startOffset).then(function (newOff) {
        return { entries: allEntries, newOffset: newOff };
      });
    },

    // ── 加载一批训练的搜索数据（localforage 命中 → fetch → Capacitor Cache Storage 兜底）──

    _loadBatch: function (offset) {
      var self = this;
      var root = (win.CX_ROOT !== undefined ? win.CX_ROOT : './');
      var isNative = !!(win.Capacitor && win.Capacitor.isNativePlatform && win.Capacitor.isNativePlatform());
      var paths = this._searchQueue.slice(offset, offset + this.SEARCH_BATCH_SIZE);
      var promises = paths.map(function (path) {
        if (self._searchCache[path]) return Promise.resolve();
        var expectedVer = self._trainingVersions[path] || '';
        var fromForage = win.localforage
          ? win.localforage.getItem('cx_search_' + path)
          : Promise.resolve(null);
        return fromForage.then(function (cached) {
          if (cached && cached.version === expectedVer && cached.fmt === self.SEARCH_FMT_VER && cached.entries) {
            self._searchCache[path] = cached.entries;
            return;
          }
          // _searchQueue 已过滤为已缓存训练，fetch 将由 SW 从缓存返回，不走网络
          return fetch(root + path + '/training.json')
            .then(function (r) {
              if (!r.ok) throw new Error('HTTP ' + r.status);
              return r.json();
            })
            .catch(function (fetchErr) {
              // Capacitor 原生 App 无 SW，历史合辑训练（资源包下载到 cx-main）需从 Cache Storage 兜底读取
              if (isNative && 'caches' in win) {
                var cacheUrl = (win.location.origin || '') + '/' + path + '/training.json';
                return caches.match(cacheUrl).then(function (r1) {
                  return r1 || caches.match(root + path + '/training.json');
                }).then(function (cachedResp) {
                  if (cachedResp && cachedResp.ok) return cachedResp.json();
                  throw fetchErr;
                });
              }
              throw fetchErr;
            })
            .then(function (data) {
              var entries = self._buildSearchEntries(path, data);
              self._searchCache[path] = entries;
              if (win.localforage) {
                var ver = self._trainingVersions[path] || data.version || '';
                win.localforage.setItem('cx_search_' + path, { version: ver, fmt: self.SEARCH_FMT_VER, entries: entries });
              }
            })
            .catch(function () {});
        }).catch(function () {});
      });
      return Promise.all(promises);
    },

    // ── 搜索逻辑（多关键词 AND 子串匹配）────────────────────────────────

    // 每个训练最多显示条数
    MAX_PER_TRAINING: 5,

    // 每次点击「显示更多」追加的条数
    LOAD_MORE_BATCH: 8,

    // 从当前 URL 解析 { trainingPath, chapter }，章节页才有意义
    _currentContext: function () {
      var path = win.location.pathname;
      // 章节页：/2025-04/1_h.htm
      var m = path.match(/\/([^/]+)\/(\d+)_[a-z]+\.htm$/i);
      if (m) return { trainingPath: m[1], chapter: parseInt(m[2], 10) };
      // 目录/标语页：/2025-04/index.html  /2025-04/motto.htm  /2025-04/
      var m2 = path.match(/\/(\d{4}-\d{2}[^/]*)\/[^/]*$/);
      if (m2) return { trainingPath: m2[1], chapter: null };
      return null;
    },

    search: function (query, entries) {
      if (!entries || !entries.length || !query.trim()) return { groups: [], totalVisible: 0, totalAll: 0 };

      var terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
      var ctx = this._currentContext();   // { trainingPath, chapter } | null

      // 按训练分组收集所有匹配
      var groupMap = {};   // season_label -> { all: [], trainingPath: '' }
      var groupOrder = []; // 保持训练出现顺序
      var totalAll = 0;

      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        // 分类多选过滤：_typeFilter 为空数组 = 不过滤（全部）；非空 = 仅保留所选类型
        var tf = this._typeFilter;
        if (tf && tf.length && tf.indexOf(e.type) === -1) continue;
        var hay = e.chapter_title + e.text;
        var ok = true;
        for (var j = 0; j < terms.length; j++) {
          if (hay.indexOf(terms[j]) === -1) { ok = false; break; }
        }
        if (!ok) continue;
        totalAll++;
        var gKey = e.season_label || e.training;
        if (!groupMap[gKey]) {
          // 从 entry.url（如 "2025-04/1_h.htm"）提取 trainingPath
          var tp = (e.url || '').split('/')[0] || '';
          groupMap[gKey] = { all: [], trainingPath: tp };
          groupOrder.push(gKey);
        }
        groupMap[gKey].all.push(e);
      }

      // ── 对 groupOrder 重排：本训练优先，其他保持原顺序 ──────────────
      if (ctx) {
        var curTP = ctx.trainingPath;
        groupOrder.sort(function (a, b) {
          var aIsCur = groupMap[a].trainingPath === curTP ? 0 : 1;
          var bIsCur = groupMap[b].trainingPath === curTP ? 0 : 1;
          if (aIsCur !== bIsCur) return aIsCur - bIsCur;
          return 0; // 相同优先级保持原顺序（Array.sort 在现代引擎稳定）
        });
      }

      // ── 每组截断；当前训练组内本篇条目优先 ──────────────────────────
      var maxN = this.MAX_PER_TRAINING;
      var groups = [];
      var totalVisible = 0;

      for (var k = 0; k < groupOrder.length; k++) {
        var t = groupOrder[k];
        var gdata = groupMap[t];
        var all = gdata.all;
        var isCurTraining = ctx && gdata.trainingPath === ctx.trainingPath;

        var visible, hiddenEntries, hiddenCount;
        if (isCurTraining) {
          // 本训练：本篇条目先排，其余后排，各自内部顺序不变
          var curChap = [], otherChap = [];
          for (var n = 0; n < all.length; n++) {
            if (all[n].chapter === ctx.chapter) curChap.push(all[n]);
            else otherChap.push(all[n]);
          }
          var combined = curChap.concat(otherChap);
          visible = combined.slice(0, maxN);
          hiddenEntries = combined.slice(maxN);
          hiddenCount = hiddenEntries.length;
        } else {
          visible = all.slice(0, maxN);
          hiddenEntries = all.slice(maxN);
          hiddenCount = hiddenEntries.length;
        }

        totalVisible += visible.length;
        groups.push({
          training:       t,
          entries:        visible,
          _hiddenEntries: hiddenEntries,
          hiddenCount:    hiddenCount,
          isCurrent:      !!isCurTraining
        });
      }

      return { groups: groups, totalVisible: totalVisible, totalAll: totalAll };
    },

    extractSnippet: function (text, terms) {
      if (!text) return '';
      var lc = text.toLowerCase();
      var idx = -1;
      for (var i = 0; i < terms.length; i++) {
        idx = lc.indexOf(terms[i]);
        if (idx !== -1) break;
      }
      if (idx === -1) idx = 0;

      var s = Math.max(0, idx - 40);
      var e = Math.min(text.length, idx + 100);
      var snippet = (s > 0 ? '…' : '') + esc(text.slice(s, e)) + (e < text.length ? '…' : '');

      // 高亮所有关键词
      terms.forEach(function (t) {
        var re = new RegExp('(' + escRe(esc(t)) + ')', 'gi');
        snippet = snippet.replace(re, '<mark>$1</mark>');
      });
      return snippet;
    },

    // ── 跳转到搜索结果（sessionStorage 桥接）────────────────────────────

    navigateTo: function (entry, query) {
      try {
        sessionStorage.setItem('cx_search_target', JSON.stringify({
          url:       entry.url,
          pi:        entry.pi,
          selector:  entry.selector,
          day_index: entry.day_index,   // cx 条目：天索引（0 基），h/cv/zs 条目无此字段（undefined 自动省略）
          txt:       entry.txt,         // sc 条目：经文文本指纹（前 60 字），h/cv/zs 条目无此字段
          query:     query
        }));
      } catch (e) { /* storage 不可用时忽略 */ }

      if (win.CXRouter) {
        // SPA 模式：用 discard() 丢弃搜索的 pushState 占位（不调 history.back() 不增 _skip），
        // 再用 navigateReplace 把该 history 条目原地替换为目标章节（不新增历史条目）。
        // 这样 backStack._stack 干净、_skip 为 0，弹框 history.back() 可正常消费。
        this.close('navigate');
        win.CXRouter.navigateReplace(entry.url);
      } else {
        var root = (win.CX_ROOT !== undefined ? win.CX_ROOT : './');
        win.location.href = root + entry.url;
      }
    },

    // ── 目标页加载后高亮定位 ──────────────────────────────────────────────

    handleSearchTarget: function () {
      var raw;
      try {
        raw = sessionStorage.getItem('cx_search_target');
        if (!raw) return;
        sessionStorage.removeItem('cx_search_target');
      } catch (e) { return; }

      var target;
      try { target = JSON.parse(raw); } catch (e) { return; }

      // 验证文件名与当前页面匹配
      var targetFile = (target.url || '').split('/').pop();
      var currentPath = win.location.pathname;
      if (!targetFile || !currentPath.endsWith(targetFile)) return;

      function doHighlight() {
        var els = document.querySelectorAll('.' + target.selector);
        var el = els[target.pi];
        if (!el) return;

        // 显示隐藏的祖先节点；晨读（_cx.htm）用 translateX 横滑，需点击对应 day-link
        var dayPage = null;
        var node = el.parentElement;
        while (node && node !== document.body) {
          if (node.classList && node.classList.contains('day-page')) { dayPage = node; break; }
          if (node.style.display === 'none') node.style.display = '';
          node = node.parentElement;
        }

        var doScroll = function () {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        };

        if (dayPage) {
          var dayIndex = parseInt(dayPage.getAttribute('data-page'), 10);
          var dayLinks = document.querySelectorAll('.day-link');
          if (!isNaN(dayIndex) && dayLinks[dayIndex]) {
            dayLinks[dayIndex].click();
          }
          // 等 .3s 切页动画完成，再将匹配段落滚到距视口顶部 80px 处；
          // 使用绝对文档坐标（scrollY + rect.top）保证不受上一个 scrollTo 动画影响。
          setTimeout(function () {
            var rect = el.getBoundingClientRect();
            var scrollY = window.pageYOffset || document.documentElement.scrollTop;
            var targetY = Math.max(0, scrollY + rect.top - 80);
            window.scrollTo({ top: targetY, behavior: 'smooth' });
          }, 350);
        } else {
          doScroll();
        }

        // 在段落内用 <mark> 高亮关键词，2 秒后移除
        var terms = (target.query || '').trim().split(/\s+/).filter(Boolean);
        if (!terms.length) return;

        // 构建匹配正则（转义特殊字符，多词 OR）
        var reStr = terms.map(function (t) {
          return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }).join('|');
        var re = new RegExp('(' + reStr + ')', 'gi');

        // ── 元素级高亮：无论文字是否匹配，始终标注目标元素 ──────────
        // 应对搜索词跨文本节点边界（如进入 scripture-ref span）导致 wrapText 无法匹配的情况。
        el.classList.add('cx-search-target');

        // 仅对文本节点操作，避免破坏子元素（scripture-ref 等）
        var marks = [];
        (function wrapText(node) {
          if (node.nodeType === 3) {           // TEXT_NODE
            var val = node.nodeValue;
            if (!re.test(val)) return;
            re.lastIndex = 0;
            var frag = document.createDocumentFragment();
            var last = 0, m;
            while ((m = re.exec(val)) !== null) {
              if (m.index > last) frag.appendChild(document.createTextNode(val.slice(last, m.index)));
              var mark = document.createElement('mark');
              mark.className = 'cx-search-hl';
              mark.textContent = m[1];
              frag.appendChild(mark);
              marks.push(mark);
              last = m.index + m[1].length;
            }
            if (last < val.length) frag.appendChild(document.createTextNode(val.slice(last)));
            node.parentNode.replaceChild(frag, node);
          } else if (node.nodeType === 1 && node.tagName !== 'MARK') {
            // 遍历子节点（用快照避免边遍历边修改）
            Array.prototype.slice.call(node.childNodes).forEach(wrapText);
          }
        })(el);

        // 5 秒后淡出移除（晨读页需要时间滚动到匹配位置，延长高亮时间）
        setTimeout(function () {
          el.classList.remove('cx-search-target');
          marks.forEach(function (mark) {
            mark.style.transition = 'background-color 0.5s';
            mark.style.backgroundColor = 'transparent';
          });
          setTimeout(function () {
            marks.forEach(function (mark) {
              if (mark.parentNode) {
                mark.parentNode.replaceChild(document.createTextNode(mark.textContent), mark);
              }
            });
          }, 600);
        }, 5000);
      }

      if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(doHighlight, 400);
      } else {
        document.addEventListener('DOMContentLoaded', function () {
          setTimeout(doHighlight, 400);
        });
      }
    },

    // ── SPA 版高亮定位（renderer.js 在 renderChapterView 完成后调用）─────
    // 与 handleSearchTarget 逻辑相同，但用 router 当前路径验证，而非 pathname。
    handleSearchTargetSPA: function () {
      var raw;
      try {
        raw = sessionStorage.getItem('cx_search_target');
        if (!raw) return;
        sessionStorage.removeItem('cx_search_target');
      } catch (e) { return; }

      var target;
      try { target = JSON.parse(raw); } catch (e) { return; }

      // 用 router 当前路径验证目标是否匹配（SPA hash 路由，pathname 不变）
      var currentPath = win.CXRouter ? win.CXRouter.currentPath() : win.location.hash.replace(/^#\/?/, '');
      if (!target.url || target.url !== currentPath) return;

      // cx 视图：用 day_index 限定查询范围到具体 day-page，避免全局 pi 错位。
      // 双语模式下 en/cn 同类块交错，JSON 计数与 DOM 索引可能错位，故找到 el
      // 后仍须 txt 指纹校验（宽松子序列匹配，跳过 sup 上标等插入字符），
      // 不符则在 day-page 内按文本匹配兜底。
      var el = null;
      var wantTxt = (target.txt || '').trim();
      var scopedDayPage = null;
      if (typeof target.day_index === 'number') {
        scopedDayPage = document.querySelector('.day-page[data-page="' + target.day_index + '"]');
        if (scopedDayPage) {
          var scopeBlocks = scopedDayPage.querySelectorAll('.' + target.selector);
          var cand = scopeBlocks[target.pi];
          if (cand && (!wantTxt || looseContains(cand.textContent || '', wantTxt))) {
            el = cand;
          } else if (wantTxt) {
            for (var bi = 0; bi < scopeBlocks.length; bi++) {
              if (looseContains(scopeBlocks[bi].textContent || '', wantTxt)) {
                el = scopeBlocks[bi];
                break;
              }
            }
          }
        }
      } else {
        el = document.querySelectorAll('.' + target.selector)[target.pi];
      }
      if (!el) {
        // 至少切到目标天（点对应 day-link），不直接放弃
        if (scopedDayPage) {
          var fallbackIdx = parseInt(scopedDayPage.getAttribute('data-page'), 10);
          var fallbackLinks = document.querySelectorAll('.day-link');
          if (!isNaN(fallbackIdx) && fallbackLinks[fallbackIdx]) fallbackLinks[fallbackIdx].click();
        }
        return;
      }

      // 显示隐藏祖先；晨读横滑 day-page 需点击对应 day-link
      var dayPage = null;
      var node = el.parentElement;
      while (node && node !== document.body) {
        if (node.classList && node.classList.contains('day-page')) { dayPage = node; break; }
        if (node.style.display === 'none') node.style.display = '';
        node = node.parentElement;
      }

      if (dayPage) {
        var dayIndex = parseInt(dayPage.getAttribute('data-page'), 10);
        var dayLinks = document.querySelectorAll('.day-link');
        if (!isNaN(dayIndex) && dayLinks[dayIndex]) {
          dayLinks[dayIndex].click();
        }
        setTimeout(function () {
          var rect = el.getBoundingClientRect();
          var scrollY = window.pageYOffset || document.documentElement.scrollTop;
          var targetY = Math.max(0, scrollY + rect.top - 80);
          window.scrollTo({ top: targetY, behavior: 'smooth' });
        }, 350);
      } else {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }

      // 关键词 <mark> 高亮，5 秒后淡出移除
      var terms = (target.query || '').trim().split(/\s+/).filter(Boolean);
      if (!terms.length) return;

      var reStr = terms.map(function (t) {
        return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('|');
      var re = new RegExp('(' + reStr + ')', 'gi');

      el.classList.add('cx-search-target');
      var marks = [];
      (function wrapText(nd) {
        if (nd.nodeType === 3) {
          var val = nd.nodeValue;
          if (!re.test(val)) return;
          re.lastIndex = 0;
          var frag = document.createDocumentFragment();
          var last = 0, m;
          while ((m = re.exec(val)) !== null) {
            if (m.index > last) frag.appendChild(document.createTextNode(val.slice(last, m.index)));
            var mark = document.createElement('mark');
            mark.className = 'cx-search-hl';
            mark.textContent = m[1];
            frag.appendChild(mark);
            marks.push(mark);
            last = m.index + m[1].length;
          }
          if (last < val.length) frag.appendChild(document.createTextNode(val.slice(last)));
          nd.parentNode.replaceChild(frag, nd);
        } else if (nd.nodeType === 1 && nd.tagName !== 'MARK') {
          Array.prototype.slice.call(nd.childNodes).forEach(wrapText);
        }
      })(el);

      setTimeout(function () {
        el.classList.remove('cx-search-target');
        marks.forEach(function (mark) {
          mark.style.transition = 'background-color 0.5s';
          mark.style.backgroundColor = 'transparent';
        });
        setTimeout(function () {
          marks.forEach(function (mark) {
            if (mark.parentNode) {
              mark.parentNode.replaceChild(document.createTextNode(mark.textContent), mark);
            }
          });
        }, 600);
      }, 5000);
    },

    // ── Modal 开/关 ───────────────────────────────────────────────────────

    open: function () {
      if (!this._modal) this._buildUI();
      if (this._modal.classList.contains('active')) return;
      this._opener = document.activeElement;
      this._modal.classList.add('active');
      var self = this;
      // 防触摸滚动穿透到下层页面
      if (win.CX && win.CX.lockOverlayScroll && !this._lockCleanup) {
        this._lockCleanup = win.CX.lockOverlayScroll(this._modal, function () { self.close(); });
      }
      if (win.CX && win.CX.backStack) {
        // popstate 已取出当前回调，不能再 pop 下层弹框。
        win.CX.backStack.push(function () { self.close('back'); });
        this._inBackStack = true;
      }
      this._fitViewport();
      (win.visualViewport || win).addEventListener('resize', this._fitViewport);
      if (win.visualViewport) win.visualViewport.addEventListener('scroll', this._fitViewport);
      this._input.focus({ preventScroll: true });
      this._doSearch(this._input.value);
      if (!this._input.value.trim()) this._ensureTrainings();
    },

    close: function (reason) {
      if (!this._modal || !this._modal.classList.contains('active')) return;
      clearTimeout(this._debounceTimer);
      this._requestId++;
      this._modal.classList.remove('active');
      (win.visualViewport || win).removeEventListener('resize', this._fitViewport);
      if (win.visualViewport) win.visualViewport.removeEventListener('scroll', this._fitViewport);
      // 释放触摸滚动锁
      if (this._lockCleanup) { this._lockCleanup(); this._lockCleanup = null; }
      if (this._inBackStack && win.CX && win.CX.backStack) {
        if (reason === 'navigate') win.CX.backStack.discard();
        else if (reason !== 'back') win.CX.backStack.pop();
      }
      this._inBackStack = false;
      var opener = this._opener;
      this._opener = null;
      if (reason !== 'navigate' && opener && opener.isConnected) opener.focus({ preventScroll: true });
    },

    // ── 执行搜索 ─────────────────────────────────────────────────────────

    _doSearch: function (query) {
      var self = this;
      var requestId = ++this._requestId;
      var q = query.trim();
      // 防抖期间若已 Tab 到旧结果，列表刷新前先把焦点送回输入框。
      if (this._resultsEl.contains(document.activeElement)) this._input.focus();
      this._resultsEl.innerHTML = '';
      if (!q) {
        this._countEl.textContent = '分类可多选，多个关键词用空格分隔';
        return;
      }
      this._currentQuery = q;
      this._queueOffset = 0;
      this._countEl.textContent = '搜索中…';
      this._ensureTrainings().then(function () {
        if (requestId !== self._requestId) return;
        return self._loadUntilEnoughResults(0, self.SEARCH_BATCH_SIZE, q);
      }).then(function (loaded) {
        if (requestId !== self._requestId) return;
        self._queueOffset = loaded.newOffset;
        var terms = q.toLowerCase().split(/\s+/).filter(Boolean);
        var result = self.search(q, loaded.entries);
        if (loaded.entries.length === 0) {
          self._countEl.textContent = '请先访问训练页面以建立搜索索引';
        } else if (result.totalAll === 0) {
          self._countEl.textContent = '未找到相关内容';
        } else if (result.totalAll > result.totalVisible) {
          self._countEl.textContent = '共 ' + result.totalAll + ' 条结果，每个训练显示前 ' + self.MAX_PER_TRAINING + ' 条';
        } else {
          self._countEl.textContent = '共 ' + result.totalAll + ' 条结果';
        }
        self._renderResults(result.groups, terms, q);
        var remaining = self._searchQueue.length - self._queueOffset;
        if (remaining > 0) {
          self._resultsEl.appendChild(self._buildLoadMoreTrainingsBtn(remaining));
        }
      }).catch(function () {
        if (requestId !== self._requestId) return;
        self._countEl.textContent = '搜索加载失败，请重试';
      });
    },

    // 构建单条结果 DOM
    _buildItem: function (entry, terms, query) {
      var TYPE_ICON = { h: 'headphones', cx: 'sunrise', cv: 'list', zs: 'file-text', sc: 'book' };
      var self = this;
      // 原生按钮同时支持 Tab、Enter、空格和触屏，不再额外模拟键盘点击。
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'cx-search-item';
      var icon = window.CX_ICON ? window.CX_ICON(TYPE_ICON[entry.type] || 'file-text') : '';
      item.innerHTML =
        '<span class="cx-search-item-meta">' + icon + '<span>第' + entry.chapter + '篇 &middot; ' + esc(entry.type_label) + '</span></span>' +
        '<span class="cx-search-item-title">' + esc(entry.chapter_title) + '</span>' +
        '<span class="cx-search-item-snippet">' + self.extractSnippet(entry.text, terms) + '</span>';
      item.addEventListener('click', function () { self.navigateTo(entry, query); });
      return item;
    },

    // ── 追加结果分组到指定容器（供 _renderResults 和 _appendMoreTrainings 复用）

    _appendGroupsToEl: function (groups, terms, query, el) {
      var self = this;
      var frag = document.createDocumentFragment();
      groups.forEach(function (group) {
        var grp = document.createElement('h2');
        grp.className = 'cx-search-group' + (group.isCurrent ? ' cx-search-group--current' : '');
        grp.innerHTML = esc(group.training) + (group.isCurrent ? '<span class="cx-search-current">当前训练</span>' : '');
        frag.appendChild(grp);
        group.entries.forEach(function (entry) {
          frag.appendChild(self._buildItem(entry, terms, query));
        });
        if (group.hiddenCount > 0) {
          frag.appendChild(self._buildMoreBtn(group, terms, query));
        }
      });
      el.appendChild(frag);
    },

    // ── 渲染结果列表 ─────────────────────────────────────────────────────

    _renderResults: function (groups, terms, query) {
      this._resultsEl.innerHTML = '';
      this._appendGroupsToEl(groups, terms, query, this._resultsEl);
    },

    // 构建「显示更多」按钮，点击后追加下一批并更新自身
    _buildMoreBtn: function (group, terms, query) {
      var self = this;
      // group.allEntries 存储完整列表，group.shownCount 追踪已渲染数量
      if (!group.allEntries) {
        group.allEntries = group.entries.concat(group._hiddenEntries || []);
        group.shownCount = group.entries.length;
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cx-search-more cx-search-more--btn';
      var remaining = group.allEntries.length - group.shownCount;
      btn.textContent = '显示更多（还有 ' + remaining + ' 条）';

      btn.addEventListener('click', function () {
        var batchSize = self.LOAD_MORE_BATCH;
        var start = group.shownCount;
        var end = Math.min(start + batchSize, group.allEntries.length);
        var frag = document.createDocumentFragment();
        for (var i = start; i < end; i++) {
          frag.appendChild(self._buildItem(group.allEntries[i], terms, query));
        }
        group.shownCount = end;
        var newRemaining = group.allEntries.length - group.shownCount;
        var firstNew = frag.firstChild;
        btn.parentNode.insertBefore(frag, btn);
        if (document.activeElement === btn && firstNew) firstNew.focus();
        if (newRemaining > 0) {
          btn.textContent = '显示更多（还有 ' + newRemaining + ' 条）';
        } else {
          btn.parentNode.removeChild(btn);
        }
      });

      return btn;
    },

    // ── 加载更多训练并追加结果 ─────────────────────────────────────────────

    _appendMoreTrainings: function (btn) {
      var self = this;
      // 加载期间保留键盘焦点，完成时只在用户未离开按钮时移交。
      if (btn.getAttribute('aria-disabled') === 'true') return;
      btn.setAttribute('aria-disabled', 'true');
      btn.textContent = '加载中…';
      var requestId = this._requestId;
      var q = this._currentQuery;
      var off = this._queueOffset;
      var totalGroups = 0;
      var terms = q.toLowerCase().split(/\s+/).filter(Boolean);
      var MIN_GROUPS = 5;

      function nextBatch() {
        if (off >= self._searchQueue.length || totalGroups >= MIN_GROUPS) {
          // 队列耗尽或已收集足够分组
          self._queueOffset = off;
          if (document.activeElement === btn) {
            var heading = btn.nextElementSibling;
            var next = (heading && heading.nextElementSibling) || btn.previousElementSibling || self._input;
            next.focus();
          }
          if (btn.parentNode) btn.parentNode.removeChild(btn);
          if (totalGroups === 0) {
            var tip = document.createElement('div');
            tip.className = 'cx-search-more';
            tip.setAttribute('role', 'status');
            tip.textContent = '其余训练无匹配结果';
            self._resultsEl.appendChild(tip);
            setTimeout(function () { if (tip.parentNode) tip.parentNode.removeChild(tip); }, 2500);
          } else {
            var remaining = self._searchQueue.length - self._queueOffset;
            if (remaining > 0) {
              self._resultsEl.appendChild(self._buildLoadMoreTrainingsBtn(remaining));
            }
          }
          return;
        }
        self._loadBatch(off).then(function () {
          if (requestId !== self._requestId) return;
          var paths = self._searchQueue.slice(off, off + self.SEARCH_BATCH_SIZE);
          var batchEntries = [];
          paths.forEach(function (p) {
            if (self._searchCache[p]) batchEntries = batchEntries.concat(self._searchCache[p]);
          });
          off = Math.min(off + self.SEARCH_BATCH_SIZE, self._searchQueue.length);
          var result = self.search(q, batchEntries);
          if (result.groups.length > 0) {
            totalGroups += result.groups.length;
            self._appendGroupsToEl(result.groups, terms, q, self._resultsEl);
          }
          nextBatch();
        });
      }

      nextBatch();
    },

    // ── 构建「查看更多训练」按钮 ──────────────────────────────────────────

    _buildLoadMoreTrainingsBtn: function (remaining) {
      var self = this;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cx-search-more cx-search-more--btn';
      btn.textContent = '查看更多训练（还有 ' + remaining + ' 个）';
      btn.addEventListener('click', function () {
        self._appendMoreTrainings(btn);
      });
      return btn;
    },

    _buildUI: function () {
      // 面板内的间距用作用域选择器，避免经典版 html[data-ui-style] * 的 reset 覆盖。
      var style = document.createElement('style');
      style.textContent = [
        '#cx-search-modal{--search-top:52px;--search-gap:12px;display:none;position:fixed;inset:0 0 auto;z-index:2000;height:100vh;height:100dvh;flex-direction:column;align-items:center;padding:var(--search-top) var(--search-gap);padding:max(var(--search-top),env(safe-area-inset-top,0px)) max(var(--search-gap),env(safe-area-inset-right,0px)) max(var(--search-gap),env(safe-area-inset-bottom,0px)) max(var(--search-gap),env(safe-area-inset-left,0px));overscroll-behavior:contain}',
        '#cx-search-modal.active{display:flex}',
        '.cx-search-overlay{position:fixed;inset:0;background:var(--overlay-strong,rgba(0,0,0,.45));z-index:0}',
        '.cx-search-panel{position:relative;z-index:1;background:var(--surface,#fff);display:flex;flex-direction:column;width:100%;max-width:640px;max-height:100%;border:1px solid var(--border);border-radius:16px;box-shadow:var(--panel-shadow);overflow-y:auto;animation:cxSrSlide .2s ease;overscroll-behavior:contain}',
        '@keyframes cxSrSlide{from{opacity:0;transform:translateY(-10px)}to{opacity:1;transform:translateY(0)}}',
        '#cx-search-modal .cx-search-header{display:flex;flex:none;align-items:center;gap:6px;padding:10px 8px 0 12px}',
        '#cx-search-input{flex:1;min-width:0;height:44px;font:inherit;font-size:16px;background:var(--surface-alt,#f5f5f5);color:var(--text,inherit);border:1px solid var(--border,#ddd);border-radius:10px;padding:7px 12px;outline:none;-webkit-appearance:none;transition:border-color .18s ease,box-shadow .18s ease}',
        '#cx-search-input:focus{border-color:var(--brand,#4a90d9);box-shadow:0 0 0 2px var(--interactive-soft-border)}',
        '#cx-search-modal button:focus-visible{outline:2px solid var(--brand);outline-offset:-3px}',
        '.cx-search-close{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:44px;height:44px;background:transparent;border:none;border-radius:8px;color:var(--text-soft,#555);cursor:pointer;padding:0;line-height:1}',
        '.cx-search-close:hover{background:var(--interactive-soft-bg);color:var(--text)}',
        '.cx-search-close .cx-icon{width:20px;height:20px}',
        '#cx-search-count{flex:none;padding:7px 12px 9px;font-size:13px;line-height:1.5;color:var(--text-soft,#555)}',
        '#cx-search-results{overflow-y:auto;flex:1 1 auto;min-height:0;scroll-padding-top:42px;overscroll-behavior:contain}',
        '#cx-search-modal .cx-search-group{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:8px;margin:0;padding:8px 14px;font-size:13px;font-weight:600;color:var(--text-soft);overflow-wrap:anywhere;background:var(--surface-alt,#f9f9f9);border-block:1px solid var(--border,#e0e0e0)}',
        '#cx-search-modal .cx-search-group--current{color:var(--heading,#222)}',
        '#cx-search-modal .cx-search-current{flex:none;margin-left:auto;padding:1px 7px;border-radius:999px;background:var(--interactive-soft-bg,#eef4ff);color:var(--text-soft);font-size:12px}',
        '#cx-search-modal .cx-search-item{display:block;width:100%;font:inherit;text-align:left;white-space:normal;overflow-wrap:anywhere;background:transparent;padding:11px 14px;border:none;border-bottom:1px solid var(--border,#f0f0f0);cursor:pointer;transition:background .12s}',
        '#cx-search-modal .cx-search-item:hover,#cx-search-modal .cx-search-item:active,#cx-search-modal .cx-search-more--btn:hover{background:var(--interactive-soft-bg)}',
        '#cx-search-modal .cx-search-item-meta{display:flex;align-items:center;gap:5px;font-size:13px;color:var(--text-soft,#555);margin-bottom:3px}',
        '.cx-search-item-meta .cx-icon{width:15px;height:15px;flex:none;color:var(--brand)}',
        '#cx-search-modal .cx-search-item-title{display:block;font-size:15px;font-weight:600;color:var(--heading,inherit);margin-bottom:4px}',
        '.cx-search-item-snippet{display:block;font-size:14px;color:var(--text,#555);line-height:1.6}',
        '#cx-search-modal .cx-search-item-snippet mark{background:var(--selection-bg,var(--interactive-soft-bg));font-weight:600;color:var(--heading);border-radius:3px;padding:0 2px}',
        '#cx-search-modal .cx-search-more{padding:8px 13px;font-size:14px;color:var(--text-soft,#555);background:var(--surface-alt,#f9f9f9);text-align:center}',
        '#cx-search-modal .cx-search-more--btn{width:100%;min-height:44px;cursor:pointer;border:none;color:var(--brand);font-weight:600}',
        // 跳转高亮关键词
        'mark.cx-search-hl{background:var(--interactive-soft-bg);color:var(--heading);border-radius:3px;padding:0 2px}',
        // 分类多选 chips
        '#cx-search-types{flex:none;display:grid;grid-template-columns:repeat(4,1fr) 1.5fr 1fr;gap:6px;padding:10px 12px 0}',
        '#cx-search-types .cx-search-chip{min-width:0;min-height:40px;font:inherit;font-size:14px;line-height:1.35;padding:4px;border-radius:8px;border:1px solid var(--border-strong,#ccc);background:transparent;color:var(--text-soft,#555);cursor:pointer}',
        '#cx-search-types .cx-search-chip:hover{border-color:var(--interactive-soft-border);color:var(--text)}',
        '#cx-search-types .cx-search-chip:active{background:var(--interactive-soft-bg)}',
        '#cx-search-types .cx-search-chip.active{background:var(--interactive-soft-hover);border-color:var(--brand);color:var(--heading);font-weight:600;box-shadow:inset 0 0 0 1px var(--brand)}',
        '#cx-search-types .cx-search-chip:focus-visible{outline-color:var(--heading);outline-offset:-5px}',
        '@media(max-width:560px){#cx-search-modal{--search-top:16px;--search-gap:8px}.cx-search-panel{border-radius:14px}}',
        '@media(max-width:420px){#cx-search-types{grid-template-columns:repeat(3,minmax(0,1fr))}}',
        '@media(max-height:480px){#cx-search-modal{--search-top:6px;--search-gap:6px}#cx-search-modal .cx-search-header,#cx-search-types{padding-top:6px}#cx-search-count{padding-block:4px}#cx-search-modal .cx-search-group{position:static;padding-block:4px}#cx-search-results{scroll-padding-top:0}}',
        '@media(prefers-reduced-motion:reduce){.cx-search-panel{animation:none}#cx-search-input,#cx-search-modal .cx-search-item{transition:none}}',
        // 极矮横屏或软键盘使可视高度不足时，改成面板整体滚动，避免结果区被压扁。
        '#cx-search-modal.compact{--search-top:4px;--search-gap:4px}',
        '#cx-search-modal.compact #cx-search-results{flex:none;overflow:visible}',
        '#cx-search-modal.compact .cx-search-group{position:static}',
      ].join('\n');
      document.head.appendChild(style);

      // 构建 DOM
      var modal = document.createElement('div');
      modal.id = 'cx-search-modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-label', '搜索特会信息');
      modal.innerHTML =
        '<div class="cx-search-overlay" aria-hidden="true"></div>' +
        '<div class="cx-search-panel">' +
          '<div class="cx-search-header">' +
            '<input id="cx-search-input" type="text" aria-label="搜索关键词" aria-controls="cx-search-results" enterkeyhint="search" placeholder="搜索特会信息…" autocomplete="off" autocorrect="off" spellcheck="false">' +
            '<button type="button" class="cx-search-close" aria-label="关闭搜索" title="关闭搜索">' + (window.CX_ICON ? window.CX_ICON('x') : '关闭') + '</button>' +
          '</div>' +
          '<div class="cx-search-types" id="cx-search-types" role="group" aria-label="搜索分类，可多选"></div>' +
          '<div id="cx-search-count" role="status" aria-atomic="true"></div>' +
          '<div id="cx-search-results" role="region" aria-label="搜索结果"></div>' +
        '</div>';
      document.body.appendChild(modal);

      this._modal    = modal;
      this._input    = modal.querySelector('#cx-search-input');
      this._resultsEl = modal.querySelector('#cx-search-results');
      this._countEl  = modal.querySelector('#cx-search-count');
      this._typesEl  = modal.querySelector('#cx-search-types');

      // 事件绑定
      var self = this;
      var panel = modal.querySelector('.cx-search-panel');
      // 部分 WebView 弹出键盘只改变视觉视口，布局视口与 dvh 均不变。放大时不干预平移。
      this._fitViewport = function () {
        var vp = win.visualViewport;
        var fit = vp && vp.scale === 1;
        modal.style.height = fit ? vp.height + 'px' : '';
        modal.style.top = fit ? vp.offsetTop + 'px' : '';
        modal.classList.toggle('compact', (fit ? vp.height : win.innerHeight) < 300);
      };

      // 分类多选 chips：渲染 + 点击切换
      var TYPE_DEFS = [
        { key: 'h',  label: '听抄' },
        { key: 'cv', label: '纲目' },
        { key: 'cx', label: '晨兴' },
        { key: 'zs', label: '职事摘录' },
        { key: 'sc', label: '经文' }
      ];
      function renderTypeChips() {
        if (!self._typesEl) return;
        var html = '<button type="button" class="cx-search-chip" data-type="">全部</button>';
        for (var i = 0; i < TYPE_DEFS.length; i++) {
          html += '<button type="button" class="cx-search-chip" data-type="' + TYPE_DEFS[i].key + '">' + TYPE_DEFS[i].label + '</button>';
        }
        self._typesEl.innerHTML = html;
        updateChipStates();
      }
      function updateChipStates() {
        var chips = self._typesEl.querySelectorAll('.cx-search-chip');
        var tf = self._typeFilter || [];
        for (var i = 0; i < chips.length; i++) {
          var k = chips[i].getAttribute('data-type');
          var on = k === '' ? tf.length === 0 : tf.indexOf(k) !== -1;
          chips[i].classList.toggle('active', on);
          chips[i].setAttribute('aria-pressed', String(on));
        }
      }
      this._typesEl.addEventListener('click', function (ev) {
        var chip = ev.target.closest ? ev.target.closest('.cx-search-chip') : null;
        if (!chip || !self._typesEl.contains(chip)) return;
        var k = chip.getAttribute('data-type') || '';
        if (k === '') {
          // 全部：清空过滤
          self._typeFilter = [];
        } else {
          var idx = self._typeFilter.indexOf(k);
          if (idx === -1) self._typeFilter.push(k); else self._typeFilter.splice(idx, 1);
        }
        try { localStorage.setItem('cx_search_types', JSON.stringify(self._typeFilter)); } catch (e2) { /* 忽略 */ }
        updateChipStates();
        // 输入框有关键词时重新搜索
        if (self._input && self._input.value) _triggerSearch();
      });
      // 恢复上次的分类选择
      try {
        var saved = localStorage.getItem('cx_search_types');
        if (saved) {
          var arr = JSON.parse(saved);
          var VALID = ['h', 'cv', 'cx', 'zs', 'sc'];
          if (arr && arr.length && typeof arr.length === 'number') {
            var validArr = [];
            for (var vi = 0; vi < arr.length; vi++) {
              if (VALID.indexOf(arr[vi]) !== -1 && validArr.indexOf(arr[vi]) === -1) validArr.push(arr[vi]);
            }
            self._typeFilter = validArr;
          }
        }
      } catch (e3) { /* 损坏数据：忽略 */ }
      renderTypeChips();

      modal.querySelector('.cx-search-overlay').addEventListener('click', function (e) {
        e._cxConsumed = true;
        e.stopPropagation();
        self.close();
      });
      modal.querySelector('.cx-search-close').addEventListener('click', function () {
        self.close();
      });

      function _triggerSearch(event) {
        clearTimeout(self._debounceTimer);
        if (event && event.isComposing) return;
        self._debounceTimer = setTimeout(function () {
          self._doSearch(self._input.value);
        }, 300);
      }

      // input: 标准输入事件
      this._input.addEventListener('input', _triggerSearch);

      // compositionend: 中文/日文 IME 确认输入后立即搜索，无需等 debounce
      this._input.addEventListener('compositionend', function () {
        clearTimeout(self._debounceTimer);
        self._doSearch(self._input.value);
      });

      // 点击标题或提示文字后浏览器会把焦点交给 body，仍应支持 Esc 和 Tab。
      document.addEventListener('keydown', function (e) {
        if (!modal.classList.contains('active') || e.isComposing || e.defaultPrevented) return;
        if (e.target !== document && e.target !== document.body && !modal.contains(e.target)) return;
        if (e.key === 'Tab') {
          if (win.CX && win.CX.trapTab) win.CX.trapTab(e, modal);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) self.close();
        } else if (e.target === self._input && e.key === 'Enter') {
          e.preventDefault();
          clearTimeout(self._debounceTimer);
          self._doSearch(self._input.value);
        }
      });

      // 极矮视口由面板整体滚动；普通视口由结果区滚动。
      modal.addEventListener('wheel', function (e) {
        if (e.ctrlKey) return;
        var scroller = modal.classList.contains('compact') ? panel : self._resultsEl;
        if (!scroller.contains(e.target)) { e.preventDefault(); return; }
        var atTop = scroller.scrollTop <= 0;
        var atBot = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
        if ((atTop && e.deltaY < 0) || (atBot && e.deltaY > 0)) e.preventDefault();
      }, { passive: false });
    },

    // ── 初始化入口 ───────────────────────────────────────────────────────

    init: function () {
      var self = this;

      // 处理跳转导航目标（从搜索结果页跳转后高亮段落）
      this.handleSearchTarget();

      // 绑定页内搜索按钮（#cx-search-btn）
      function bindBtn() {
        var btn = document.getElementById('cx-search-btn');
        if (btn) {
          btn.addEventListener('click', function (e) {
            e.preventDefault();
            self.open();
          });
        }
      }

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindBtn);
      } else {
        bindBtn();
      }
    }
  };

  win.CXSearch = CXSearch;
  CXSearch.init();

}(window));
