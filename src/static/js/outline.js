/**
 * 纲目展开/收起功能
 * 共享于纲目页面和晨读页面
 */

(function () {
    // 听抄也有 .subsections，但只有纲目带父级深度。
    var groupSelector = '.subsections[data-parent-level]';

    // 双语编号指向同一组子节点。批量切换也只需遍历一次所有编号。
    function syncToggles(changedId) {
        document.querySelectorAll('.outline-lvl-toggle[data-toggle-for]').forEach(function(toggle) {
            var id = toggle.getAttribute('data-toggle-for');
            if (changedId && changedId !== id) return;
            var group = document.getElementById(id);
            if (!group || !group.matches(groupSelector)) return;
            var expanded = group.style.display !== 'none';
            toggle.classList.toggle('expanded', expanded);
            toggle.setAttribute('aria-expanded', String(expanded));
        });
    }

    window.toggleSection = function(id) {
        var group = document.getElementById(id);
        if (!group || !group.matches(groupSelector)) return;
        var hidden = group.style.display === 'none' || group.style.display === '';
        group.style.display = hidden ? 'block' : 'none';
        syncToggles(id);
    };

    window.expandToLevel = function(maxLevel) {
        // 旧模板的三个按钮依次为大纲、大中纲、全部，最后一个用 4 代表全部。
        var buttons = document.querySelectorAll('.level-btn');
        if (maxLevel === 4 && document.querySelector('.level-btn:not([data-max-level])[onclick="expandToLevel(4)"]')) {
            maxLevel = undefined;
        }
        var selected = maxLevel === undefined ? 'all' : String(maxLevel);
        buttons.forEach(function(btn, index) {
            var level = btn.getAttribute('data-max-level') || ['1', '2', 'all'][index];
            var active = level === selected;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-pressed', String(active));
        });
        document.querySelectorAll(groupSelector).forEach(function(group) {
            var parentLevel = parseInt(group.getAttribute('data-parent-level'), 10) || 1;
            var show = maxLevel === undefined || parentLevel < maxLevel;
            group.style.display = show ? 'block' : 'none';
        });
        syncToggles();
    };
})();
