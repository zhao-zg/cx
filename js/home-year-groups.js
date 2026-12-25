/* 主页年份分组：分组、折叠状态与渲染（无依赖）
 *
 * 规则：
 * - 有效年份按数值倒序，默认仅展开最近两个年份，其余年份收起；
 * - 用户手动切换后写入 localStorage（cx_home_year_toggles），后续渲染优先使用；
 * - 无年份的训练不折叠，始终展示在列表末尾。
 */
(function (win) {
    'use strict';

    var STORAGE_KEY = 'cx_home_year_toggles';

    function readToggles() {
        try {
            var raw = win.localStorage.getItem(STORAGE_KEY);
            if (!raw) return {};
            var parsed = JSON.parse(raw);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch (e) {
            return {};
        }
    }

    function writeToggles(map) {
        try {
            win.localStorage.setItem(STORAGE_KEY, JSON.stringify(map || {}));
        } catch (e) {}
    }

    function escText(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    function escAttr(s) {
        return escText(s).replace(/"/g, '&quot;');
    }

    function yearNumber(y) {
        var n = parseInt(y, 10);
        return isNaN(n) ? null : n;
    }

    function groupByYear(list) {
        var years = [];
        var map = {};
        var noYear = [];
        (list || []).forEach(function (t) {
            var yr = String((t && t.year) || '');
            if (!yr) {
                noYear.push(t);
                return;
            }
            if (!Object.prototype.hasOwnProperty.call(map, yr)) {
                map[yr] = [];
                years.push(yr);
            }
            map[yr].push(t);
        });
        years.sort(function (a, b) {
            var na = yearNumber(a);
            var nb = yearNumber(b);
            if (na !== null && nb !== null && na !== nb) return nb - na;
            if (na !== null && nb === null) return -1;
            if (na === null && nb !== null) return 1;
            return String(b).localeCompare(String(a));
        });
        return { years: years, map: map, noYear: noYear };
    }

    function resolveExpanded(grouped, toggles) {
        toggles = toggles || {};
        var years = (grouped && grouped.years) || [];
        var defaults = {};
        var out = {};
        var i;
        for (i = 0; i < years.length && i < 2; i++) defaults[years[i]] = true;
        years.forEach(function (yr) {
            out[yr] = Object.prototype.hasOwnProperty.call(toggles, yr)
                ? !!toggles[yr]
                : !!defaults[yr];
        });
        return out;
    }

    function renderGroupsHtml(grouped, expanded, buildCard, opts) {
        opts = opts || {};
        var html = '';
        var chevron = opts.chevron || '';
        (grouped.years || []).forEach(function (yr, index) {
            var cards = (grouped.map && grouped.map[yr]) || [];
            var open = !!(expanded && expanded[yr]);
            var bodyId = 'cxYearBody_' + index;
            html +=
                '<div class="cx-year-group' + (open ? '' : ' is-collapsed') + '" data-year="' + escAttr(yr) + '">' +
                    '<button type="button" class="cx-year-header-row" data-year-toggle="' + escAttr(yr) + '"' +
                        ' aria-expanded="' + (open ? 'true' : 'false') + '" aria-controls="' + bodyId + '">' +
                        '<span class="year">' + escText(yr) + '</span>' +
                        '<span class="year-meta">' + cards.length + ' 个系列</span>' +
                        '<span class="cx-year-chevron" aria-hidden="true">' + chevron + '</span>' +
                    '</button>' +
                    '<div class="cx-year-cards" id="' + bodyId + '"' + (open ? '' : ' hidden') + '>' +
                        cards.map(function (t) { return buildCard(t); }).join('') +
                    '</div>' +
                '</div>';
        });
        if (grouped.noYear && grouped.noYear.length) {
            html +=
                '<div class="cx-year-group">' +
                    '<div class="cx-year-cards">' +
                        grouped.noYear.map(function (t) { return buildCard(t); }).join('') +
                    '</div>' +
                '</div>';
        }
        return html;
    }

    function toggleButton(btn) {
        if (!btn || !btn.getAttribute) return false;
        var yr = btn.getAttribute('data-year-toggle');
        if (yr === null) return false;
        var next = btn.getAttribute('aria-expanded') !== 'true';
        var toggles = readToggles();
        toggles[yr] = next;
        writeToggles(toggles);
        btn.setAttribute('aria-expanded', next ? 'true' : 'false');
        var group = btn.parentNode;
        if (group && group.classList) {
            if (next) group.classList.remove('is-collapsed');
            else group.classList.add('is-collapsed');
        }
        var body = null;
        var bodyId = btn.getAttribute('aria-controls');
        var doc = btn.ownerDocument || win.document;
        if (bodyId && doc) body = doc.getElementById(bodyId);
        if (!body && group && group.querySelector) body = group.querySelector('.cx-year-cards');
        if (body) body.hidden = !next;
        return next;
    }

    function bindGrid(grid) {
        if (!grid || grid.__cxYearToggleBound) return;
        grid.__cxYearToggleBound = true;
        grid.addEventListener('click', function (e) {
            var node = e.target;
            while (node && node !== grid) {
                if (node.getAttribute && node.hasAttribute && node.hasAttribute('data-year-toggle')) {
                    toggleButton(node);
                    return;
                }
                node = node.parentNode;
            }
        });
    }

    win.CXHomeYearGroups = {
        STORAGE_KEY: STORAGE_KEY,
        readToggles: readToggles,
        writeToggles: writeToggles,
        groupByYear: groupByYear,
        resolveExpanded: resolveExpanded,
        renderGroupsHtml: renderGroupsHtml,
        toggleButton: toggleButton,
        bindGrid: bindGrid
    };
})(window);