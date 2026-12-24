/* SeedVR2 页面脚本 system_status（E3：由 templates/system_status.html 内联脚本原样外置，支持 ?v= immutable 缓存） */
document.addEventListener('DOMContentLoaded', () => {
    // E1：i18n 取词统一走 core/i18n（SeedVR2.t）
    const tr = (key) => SeedVR2.t(key);
    async function loadStatus() {
        try {
            const health = await SeedVR2.api.get('/api/system/health');

            // 系统信息
            if (health.system) {
                document.getElementById('platform').textContent = health.system.platform || '--';
                document.getElementById('pythonVer').textContent = health.system.python_version || '--';
                document.getElementById('cpuCount').textContent = health.system.cpu_count || '--';
                // 数值格式化：GB 保留一位小数（避免原始浮点，如 9.921432 泄漏）
                document.getElementById('memTotal').textContent = `${Number(health.system.memory_total_gb).toFixed(1)} GB`;
                document.getElementById('memAvail').textContent = `${Number(health.system.memory_available_gb).toFixed(1)} GB`;

                const memPct = Number(health.system.memory_utilization_pct) || 0;
                // 百分比保留一位小数（修复现状原始浮点泄漏，如 68.74214114028064%）
                const memPctText = `${memPct.toFixed(1)}%`;
                document.getElementById('memPct').textContent = memPctText;

                // 圆形进度
                const circumference = 2 * Math.PI * 42; // 263.89
                const memOffset = circumference - (memPct / 100) * circumference;
                const memFill = document.getElementById('memRingFill');
                if (memFill) memFill.style.strokeDashoffset = memOffset;
                const memRingValue = document.getElementById('memRingValue');
                if (memRingValue) memRingValue.textContent = memPctText;

                // 根据内存使用率改变颜色
                if (memPct > 85) {
                    if (memFill) memFill.style.stroke = 'var(--sv-danger)';
                } else if (memPct > 70) {
                    if (memFill) memFill.style.stroke = 'var(--sv-warning)';
                }
            }

            // 运行时间
            if (health.uptime_seconds !== undefined) {
                document.getElementById('uptime').textContent = SeedVR2.formatUptime(health.uptime_seconds);
            }

            // GPU 信息
            if (health.gpu) {
                document.getElementById('gpuName').textContent = health.gpu.device_name || '--';
                document.getElementById('gpuBackendBadge').textContent = health.gpu.backend?.toUpperCase() || '--';

                // 硬件支持提示
                const noticeEl = document.getElementById('gpuSupportNotice');
                const noticeText = document.getElementById('gpuSupportText');
                if (noticeEl && noticeText) {
                    if (health.gpu.is_gpu_available) {
                        noticeEl.className = 'sv-alert sv-alert-success sv-mb-3';
                        noticeText.textContent = tr('system.nvidia_ready');
                    } else {
                        noticeEl.className = 'sv-alert sv-alert-danger sv-mb-3';
                        noticeText.textContent = tr('system.cpu_mode_tip');
                    }
                }

                if (health.gpu.is_gpu_available) {
                    try {
                        const gpuInfo = await SeedVR2.api.get('/api/system/gpu');
                        const totalGb = (gpuInfo.vram_total_mb / 1024).toFixed(1);
                        const availGb = (gpuInfo.vram_available_mb / 1024).toFixed(1);
                        const usedPct = gpuInfo.utilization_pct || 0;

                        document.getElementById('gpuVramTotal').textContent = `${totalGb} GB`;
                        document.getElementById('gpuVramAvail').textContent = `${availGb} GB`;
                        document.getElementById('gpuVramPct').textContent = `${usedPct.toFixed(1)}%`;

                        // 圆形进度
                        const circumference = 2 * Math.PI * 42; // 263.89
                        const vramOffset = circumference - (usedPct / 100) * circumference;
                        const vramFill = document.getElementById('gpuVramRingFill');
                        if (vramFill) vramFill.style.strokeDashoffset = vramOffset;
                        const vramRingValue = document.getElementById('gpuVramRingValue');
                        if (vramRingValue) vramRingValue.textContent = `${usedPct.toFixed(0)}%`;

                        document.getElementById('gpuUtil').textContent = `${usedPct.toFixed(1)}%`;
                        document.getElementById('gpuUtilBar').style.width = `${usedPct}%`;
                        document.getElementById('gpuCudaVer').textContent = gpuInfo.cuda_version || '--';
                        document.getElementById('gpuDriverVer').textContent = gpuInfo.driver_version || '--';

                        // 显存使用率颜色
                        if (usedPct > 90) {
                            if (vramFill) vramFill.style.stroke = 'var(--sv-danger)';
                        } else if (usedPct > 75) {
                            if (vramFill) vramFill.style.stroke = 'var(--sv-warning)';
                        }
                    } catch (e) {
                        document.getElementById('gpuVramTotal').textContent = 'N/A';
                    }
                } else {
                    // 降级模式：无 NVIDIA GPU，显示占位信息
                    document.getElementById('gpuVramTotal').textContent = '--';
                    document.getElementById('gpuVramAvail').textContent = '--';
                    document.getElementById('gpuVramPct').textContent = '--';
                    document.getElementById('gpuUtil').textContent = '--';
                    document.getElementById('gpuCudaVer').textContent = '--';
                    document.getElementById('gpuDriverVer').textContent = '--';
                    const gpuVramRing = document.getElementById('gpuVramRing');
                    if (gpuVramRing) SvVisibility.hide(gpuVramRing);
                    const gpuUtilBar = document.querySelector('.sv-gauge-bar');
                    if (gpuUtilBar) SvVisibility.hide(gpuUtilBar);
                }
            }

            // 模型信息
            if (health.model) {
                const loaded = health.model.model_loaded;
                document.getElementById('modelLoaded').innerHTML = loaded
                    ? `<span class="sv-text-success">${tr('system.loaded')}</span>`
                    : `<span class="sv-text-muted">${tr('system.not_loaded')}</span>`;
                document.getElementById('currentModel').textContent = health.model.current_model_size
                    ? `SeedVR2-${health.model.current_model_size.toUpperCase()}`
                    : '--';
                document.getElementById('modelStatusBadge').textContent = loaded ? tr('system.loaded') : tr('system.not_loaded');
                document.getElementById('modelStatusBadge').className = loaded
                    ? 'sv-badge sv-badge-completed' : 'sv-badge sv-badge-secondary';

                // 获取详细模型信息
                try {
                    const modelStatus = await SeedVR2.api.get('/api/system/model/status');
                    document.getElementById('availableModels').textContent =
                        modelStatus.available_models ? modelStatus.available_models.map(m => m.toUpperCase()).join(', ') : '--';
                } catch (e) {
                    document.getElementById('availableModels').textContent = '--';
                }
            }
        } catch (err) {
            console.error('Failed to load system status:', err);
            document.getElementById('serviceStatus').innerHTML =
                `<span class="sv-status-dot error"></span> ${tr('system.connection_failed')}`;
        }
    }

    document.getElementById('btnRefreshStatus').addEventListener('click', loadStatus);

    // VRAM 估算 & 参数推荐
    document.getElementById('btnVramEstimate')?.addEventListener('click', async () => {
        const model = document.getElementById('vramModelSelect').value;
        const width = parseInt(document.getElementById('vramWidth').value) || 1920;
        const height = parseInt(document.getElementById('vramHeight').value) || 1080;
        const frames = parseInt(document.getElementById('vramFrames').value) || 1;
        const resultsDiv = document.getElementById('vramEstimateResults');
        const btn = document.getElementById('btnVramEstimate');

        try {
            btn.disabled = true;
            btn.innerHTML = '<i class="bi bi-hourglass-split"></i> ' + tr('system.vram_estimating');

            const url = `/api/system/gpu/recommend-params?model_name=${encodeURIComponent(model)}&width=${width}&height=${height}&num_frames=${frames}`;
            const resp = await SeedVR2.api.get(url);

            if (resp.success && resp.data) {
                const d = resp.data;
                document.getElementById('vramRecPrecision').textContent = d.precision.toUpperCase();
                document.getElementById('vramRecBlockswap').textContent = d.enable_blockswap ? `开启 (${d.blocks_to_swap} 块)` : '关闭';
                document.getElementById('vramRecEstimated').textContent = `${d.estimated_vram_gb} GB`;
                document.getElementById('vramRecAvailable').textContent = `${d.available_vram_gb} GB`;
                document.getElementById('vramRecTileSize').textContent = `${d.tile_size}px (overlap: ${d.vram_tile_overlap}px)`;

                const riskEl = document.getElementById('vramRecRisk');
                riskEl.textContent = d.risk;
                riskEl.className = 'sv-badge ' + (d.risk === 'low' ? 'sv-badge-completed' : d.risk === 'medium' ? 'sv-badge-warning' : 'sv-badge-error');

                document.getElementById('vramEstimateBadge').textContent = `${d.estimated_vram_gb} GB`;

                const warnDiv = document.getElementById('vramRecWarning');
                const warnText = document.getElementById('vramRecWarningText');
                if (d.warning) {
                    SvVisibility.show(warnDiv);
                    warnText.textContent = d.warning;
                } else {
                    SvVisibility.hide(warnDiv);
                }

                SvVisibility.show(resultsDiv);
            }
        } catch (err) {
            console.error('VRAM estimate failed:', err);
        } finally {
            btn.disabled = false;
            btn.innerHTML = '<i class="bi bi-calculator"></i> 估算 & 推荐';
        }
    });

    // 初始加载
    loadStatus();

    // 自动刷新时旋转图标
    const refreshIcon = document.getElementById('refreshIcon');
    if (refreshIcon) {
        refreshIcon.style.animation = 'spin 1s linear infinite';
    }

    // 自动刷新（每 10 秒）
    const _statusInterval = setInterval(loadStatus, 10000);
    window.addEventListener('beforeunload', () => clearInterval(_statusInterval));
});
