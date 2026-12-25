/* components/task-center.js — D8 任务中心：跨页任务角标 + 抽屉（轻量 summary 轮询 /api/system/tasks/center） */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};

    function initTaskCenter() {
        const btn = document.getElementById('btnTaskCenter');
        const drawer = document.getElementById('taskCenterDrawer');
        const badge = document.getElementById('taskCenterBadge');
        const body = document.getElementById('taskCenterBody');
        const closeBtn = document.getElementById('btnTaskCenterClose');
        if (!btn || !drawer || !body) return;

        const t = Core.i18n.t;
        const escapeHtml = Core.dom.escapeHtml;
        let inFlight = false;
        let stopped = false;

        const setOpen = (open, viaKeyboard) => {
            drawer.classList.toggle('sv-hidden', !open);
            btn.setAttribute('aria-expanded', open ? 'true' : 'false');
            if (open) {
                refresh();
                if (closeBtn && viaKeyboard) closeBtn.focus();
            } else if (viaKeyboard) {
                btn.focus();
            }
        };
        btn.addEventListener('click', () => setOpen(drawer.classList.contains('sv-hidden'), false));
        if (closeBtn) closeBtn.addEventListener('click', () => setOpen(false, false));
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !drawer.classList.contains('sv-hidden') && !document.querySelector('.sv-modal-overlay.show')) {
                setOpen(false, true);
            }
        });
        document.addEventListener('click', (e) => {
            if (!drawer.classList.contains('sv-hidden') && !drawer.contains(e.target) && !btn.contains(e.target)) {
                setOpen(false, false);
            }
        });

        async function refresh() {
            if (inFlight || stopped) return;
            inFlight = true;
            try {
                const res = await Core.api.get('/api/system/tasks/center?summary=1', { timeoutMs: 15000 });
                if (stopped) return;
                const data = (res && res.data) || res || {};
                const active = data.active || [];
                const count = Number(data.active_count) || active.length;
                if (badge) {
                    badge.textContent = String(count);
                    badge.classList.toggle('sv-hidden', count <= 0);
                }
                if (drawer.classList.contains('sv-hidden')) return;
                if (!active.length) {
                    body.innerHTML = `<p class="sv-task-empty">${escapeHtml(t('history.no_records'))}</p>`;
                    return;
                }
                body.innerHTML = active.map((item) => {
                    const pct = Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)));
                    const label = item.current_file || item.task_id;
                    const countMeta = item.total ? ` · ${item.completed || 0}/${item.total}` : '';
                    return `<div class="sv-task-item" data-task-id="${escapeHtml(item.task_id)}" data-pct="${pct}">
                        <div class="sv-task-item-head"><span>${escapeHtml(label)}</span><span>${pct}%</span></div>
                        <div class="sv-task-item-meta">${escapeHtml(item.type || '')} · ${escapeHtml(item.status || '')}${escapeHtml(countMeta)}</div>
                        <div class="sv-task-item-bar"><span></span></div>
                    </div>`;
                }).join('');
                body.querySelectorAll('.sv-task-item').forEach((el) => {
                    const bar = el.querySelector('.sv-task-item-bar > span');
                    if (bar) bar.style.width = (el.dataset.pct || '0') + '%';
                });
            } catch (e) { /* 任务中心不可用不干扰主流程 */ } finally {
                inFlight = false;
            }
        }

        refresh();
        const timer = setInterval(() => { if (!document.hidden) refresh(); }, 4000);
        const stop = () => { stopped = true; clearInterval(timer); };
        window.addEventListener('pagehide', stop, { once: true });
        window.addEventListener('beforeunload', stop, { once: true });
    }

    Components.taskCenter = { initTaskCenter };
})();
