/* SeedVR2 页面脚本 index（E3：由 templates/index.html 内联脚本原样外置，支持 ?v= immutable 缓存） */
document.addEventListener('DOMContentLoaded', async () => {
    const I = window.__I18N__ || {};
    // E1：i18n 取词统一走 core/i18n（SeedVR2.t）；I 保留给下方动态状态键直接查表
    const tr = (key) => SeedVR2.t(key);
    const heroStatusText = document.getElementById('heroStatusText');
    const heroModelStatus = document.getElementById('heroModelStatus');

    try {
        const health = await SeedVR2.api.get('/api/system/health');

        // Hero 状态
        const heroDot = document.getElementById('heroStatusDot');
        if (heroDot) {
            heroDot.className = health.gpu?.is_gpu_available ? 'sv-hero-status-dot online' : 'sv-hero-status-dot offline';
        }
        heroStatusText.textContent = health.gpu?.device_name || '--';

        // 模型状态
        const modelStatus = health.model || {};
        if (modelStatus.model_loaded) {
            const size = String(modelStatus.current_model_size || '--');
            heroModelStatus.textContent = '';
            const span = document.createElement('span');
            span.className = 'sv-text-success';
            span.textContent = 'SeedVR2-' + size.toUpperCase();
            heroModelStatus.appendChild(span);
        } else {
            heroModelStatus.textContent = tr('system.not_loaded');
        }
    } catch (err) {
        console.error('Failed to load hero status:', err);
        const heroDot = document.getElementById('heroStatusDot');
        if (heroDot) heroDot.className = 'sv-hero-status-dot error';
        heroStatusText.textContent = tr('system.connection_failed');
    }

    // ===== 最近任务（取最新 5 条历史记录） =====
    try {
        const data = await SeedVR2.api.get('/api/system/history?page=1&page_size=5');
        const records = data.records || [];
        const list = document.getElementById('recentList');
        const empty = document.getElementById('recentEmpty');

        if (records.length === 0) {
            if (empty) SvVisibility.show(empty);
        } else {
            if (empty) SvVisibility.hide(empty);
            const rows = records.map(r => {
                const name = SeedVR2.displayFileName(r);
                const statusKey = 'status.' + r.status;
                const statusText = I[statusKey] || r.status || '--';
                const badgeClass = 'sv-badge-' + (r.status || 'pending');
                const typeIcon = r.task_type === 'image' ? 'bi-image' : 'bi-camera-reels';
                const time = r.created_at ? SeedVR2.formatTimestamp(r.created_at) : '';
                return '<a class="sv-recent-item" href="/history">'
                    + '<i class="bi ' + typeIcon + ' recent-type-icon"></i>'
                    + '<span class="recent-name">' + SeedVR2.escapeHtml(name) + '</span>'
                    + '<span class="sv-badge ' + badgeClass + '">' + SeedVR2.escapeHtml(statusText) + '</span>'
                    + '<span class="recent-meta">' + SeedVR2.escapeHtml(time) + '</span>'
                    + '<i class="bi bi-arrow-right recent-arrow"></i>'
                    + '</a>';
            }).join('');
            list.insertAdjacentHTML('afterbegin', rows);
        }
    } catch (err) {
        // 用 warn 而非 error：页面跳转打断 in-flight fetch（TypeError: Failed to fetch）
        // 属正常瞬态，不应污染 console（E2E 的 console-error 断言会因此误报）
        console.warn('Failed to load recent tasks:', err);
        const empty = document.getElementById('recentEmpty');
        if (empty) SvVisibility.show(empty);
    }
});
