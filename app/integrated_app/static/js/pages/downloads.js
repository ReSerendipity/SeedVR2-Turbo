/* SeedVR2 页面脚本 downloads（E3：由 templates/downloads.html 内联脚本原样外置，支持 ?v= immutable 缓存） */
(function () {
    'use strict';
    // E1：i18n 统一走 core/i18n（缺键告警/单源）；保留 dataFallback 形参兼容既有调用点
    var t = function (key, dataFallback) {
        var value = window.SeedVR2Core.i18n.t(key);
        return value === key && typeof dataFallback === 'string' && dataFallback ? dataFallback : value;
    };
    var POLL_MS = 1000;
    var pollTimer = null;
    var busy = false;

    // E1：统一走 core/api（CSRF 头 + 403 补发 token 自愈 + 错误解析），本页不再自带 fetch 封装。
    // 兼容既有调用点：非 2xx/网络错误折叠成 { success:false, error:{ message } } 供页面展示。
    function api(path, options) {
        var opts = options || {};
        var method = (opts.method || 'GET').toUpperCase();
        var body;
        if (opts.body) {
            try { body = JSON.parse(opts.body); } catch (e) { body = {}; }
        }
        var p = method === 'POST'
            ? window.SeedVR2Core.api.post(path, body || {})
            : (method === 'GET'
                ? window.SeedVR2Core.api.get(path)
                : Promise.resolve({ success: false, error: { message: 'Unsupported method: ' + method } }));
        return p.catch(function (err) {
            return { success: false, error: { message: err && err.message ? err.message : String(err) } };
        });
    }

    // E1：字节格式化统一到 core/format（原 humanSize 迁出）
    function humanSize(bytes) {
        return window.SeedVR2Core.format.formatBytesCompact(bytes);
    }

    function setText(id, text) {
        var el = document.getElementById(id);
        if (el) el.textContent = text;
    }

    function show(id, visible) {
        var el = document.getElementById(id);
        if (!el) return;
        if (visible) el.classList.remove('dl-hidden');
        else el.classList.add('dl-hidden');
    }

    var state = { status: null, tasks: [] };

    function showError(message) {
        var el = document.getElementById('dlPageError');
        if (!el) return;
        el.textContent = message || '';
        el.classList.toggle('dl-hidden', !message);
    }

    function modelRow(id) {
        var rows = document.querySelectorAll('#dlModelList .dl-model-item');
        for (var i = 0; i < rows.length; i++) {
            if (rows[i].getAttribute('data-model-id') === id) return rows[i];
        }
        return null;
    }

    function renderStatus() {
        var data = state.status;
        if (!data) return;
        // i18n 键必须静态可扫描（test_i18n_completeness 会抓模板里的字面量键），
        // 键名不能在运行时拼接——扫描器会把动态拼出的半截键当缺失键报错。
        var modeKey = data.mode === 'bootstrap' ? 'downloads.mode_bootstrap' : 'downloads.mode_full';
        var modeLabel = t(modeKey, data.mode);
        setText('dlMode', modeLabel);
        var modeEl = document.getElementById('dlMode');
        if (modeEl) modeEl.classList.toggle('is-ready', !!data.ready);
        setText('dlReadyText', data.ready ? t('downloads.ready') : t('downloads.not_ready'));

        // 清单缺失时给出可操作指引，而不是只弹后端原文（Issue #211 hikari668 ④）。
        var warn = document.getElementById('dlCatalogWarning');
        if (warn) {
            warn.textContent = data.catalog_present === false ? t('downloads.catalog_missing') : '';
            warn.classList.toggle('dl-hidden', data.catalog_present !== false);
        }

        var rt = data.runtime || {};
        setText('dlRuntimeStatus', rt.installed ? t('downloads.installed') : t('downloads.not_installed'));
        setText('dlRuntimeSize', humanSize(rt.size_bytes));
        setText('dlRuntimePython', rt.python_version || '—');
        setText('dlRuntimeTorch', rt.torch_version || '—');
        setText('dlRuntimeCuda', rt.cuda || '—');
        setText('dlRuntimePath', rt.path || '—');
        show('dlUninstallRuntime', !!rt.installed);
        show('dlInstallRuntime', !rt.installed);

        var list = document.getElementById('dlModelList');
        if (!list) return;
        list.innerHTML = '';
        (data.models || []).forEach(function (model) {
            var li = document.createElement('li');
            li.className = 'dl-model-item';
            li.setAttribute('data-model-id', model.id);
            var meta = document.createElement('div');
            meta.className = 'dl-model-meta';
            var name = document.createElement('span');
            name.className = 'dl-model-name';
            // 安全：display_name 来自服务端目录，用 textContent 写入（不再 innerHTML 拼接）
            var dot = document.createElement('span');
            dot.className = 'dl-dot ' + (model.present ? 'on' : 'off');
            name.appendChild(dot);
            name.appendChild(document.createTextNode(model.display_name || ''));
            var sub = document.createElement('span');
            sub.className = 'dl-model-sub';
            sub.textContent = model.id + ' · ' + (model.present ? humanSize(model.size_bytes) : t('downloads.not_installed'));
            meta.appendChild(name);
            meta.appendChild(sub);
            li.appendChild(meta);

            var actions = document.createElement('div');
            actions.className = 'dl-actions';
            var btn = document.createElement('button');
            btn.className = 'sv-btn sv-btn-sm ' + (model.present ? 'sv-btn-danger' : 'sv-btn-primary');
            btn.type = 'button';
            btn.setAttribute('data-role', 'action');
            btn.textContent = model.present ? t('downloads.uninstall') : t('downloads.install');
            btn.addEventListener('click', function () {
                if (model.present) uninstallModel(model.id);
                else startTask('model', model.id, btn);
            });
            actions.appendChild(btn);

            var cancelBtn = document.createElement('button');
            cancelBtn.className = 'sv-btn sv-btn-outline sv-btn-sm dl-hidden';
            cancelBtn.type = 'button';
            cancelBtn.setAttribute('data-role', 'cancel');
            cancelBtn.textContent = t('downloads.cancel');
            cancelBtn.addEventListener('click', function () { cancelTask('model', model.id); });
            actions.appendChild(cancelBtn);
            li.appendChild(actions);

            var progressWrap = document.createElement('div');
            progressWrap.className = 'sv-progress dl-hidden';
            progressWrap.setAttribute('data-role', 'progress');
            var bar = document.createElement('div');
            bar.className = 'sv-progress-bar';
            bar.setAttribute('data-role', 'bar');
            progressWrap.appendChild(bar);
            li.appendChild(progressWrap);

            var progressText = document.createElement('p');
            progressText.className = 'dl-progress-text dl-hidden';
            progressText.setAttribute('data-role', 'progress-text');
            li.appendChild(progressText);
            list.appendChild(li);
        });
        if (!(data.models || []).length) {
            list.innerHTML = '<li class="dl-model-item dl-muted">' + t('downloads.no_models') + '</li>';
        }
        setText('dlModelRoot', (t('downloads.path') + ': ') + (data.model_root || ''));
    }

    function renderModelTask(row, task) {
        var wrap = row.querySelector('[data-role="progress"]');
        var bar = row.querySelector('[data-role="bar"]');
        var text = row.querySelector('[data-role="progress-text"]');
        var btn = row.querySelector('[data-role="action"]');
        var cancelBtn = row.querySelector('[data-role="cancel"]');
        var running = !task.finished;
        var pct = Math.max(0, Math.min(100, (task.ratio || 0) * 100));
        if (wrap) wrap.classList.toggle('dl-hidden', !running);
        if (text) text.classList.toggle('dl-hidden', !(running || task.error));
        if (bar) bar.style.transform = 'scaleX(' + (pct / 100).toFixed(4) + ')';
        if (text) {
            text.textContent = task.stage === 'cancelled'
                ? t('status.cancelled')
                : (task.error ? t('downloads.error') + ': ' + task.error : (task.message || task.stage) + ' · ' + pct.toFixed(0) + '%');
        }
        if (btn) btn.classList.toggle('dl-hidden', running);
        if (cancelBtn) cancelBtn.classList.toggle('dl-hidden', !running);
    }

    function renderProgress() {
        // 先把所有模型行复位到非运行态，再叠加当前 tasks：任务从列表消失后不残留运行中进度条
        document.querySelectorAll('#dlModelList .dl-model-item').forEach(function (row) {
            var wrap = row.querySelector('[data-role="progress"]');
            var text = row.querySelector('[data-role="progress-text"]');
            var btn = row.querySelector('[data-role="action"]');
            var cancelBtn = row.querySelector('[data-role="cancel"]');
            if (wrap) wrap.classList.add('dl-hidden');
            if (text) text.classList.add('dl-hidden');
            if (btn) btn.classList.remove('dl-hidden');
            if (cancelBtn) cancelBtn.classList.add('dl-hidden');
        });
        var tasks = state.tasks || [];
        var runtimeTask = null;
        tasks.forEach(function (task) {
            if (task.component === 'runtime') runtimeTask = task;
            else if (task.component && task.component.indexOf('model:') === 0) {
                var row = modelRow(task.component.slice('model:'.length));
                if (row) renderModelTask(row, task);
            }
        });
        if (runtimeTask && !runtimeTask.finished) {
            show('dlRuntimeProgress', true);
            show('dlRuntimeProgressText', true);
            show('dlInstallRuntime', false);
            show('dlCancelRuntime', true);
            var pct = Math.max(0, Math.min(100, (runtimeTask.ratio || 0) * 100));
            var bar = document.getElementById('dlRuntimeBar');
            if (bar) bar.style.transform = 'scaleX(' + (pct / 100).toFixed(4) + ')';
            setText('dlRuntimeProgressText', (runtimeTask.message || runtimeTask.stage) + ' · ' + pct.toFixed(0) + '%');
        } else {
            show('dlRuntimeProgress', false);
            show('dlRuntimeProgressText', false);
            show('dlCancelRuntime', false);
            if (runtimeTask && runtimeTask.finished && runtimeTask.stage === 'cancelled') {
                show('dlRuntimeProgressText', true);
                setText('dlRuntimeProgressText', t('downloads.cancelled') + ': ' + (runtimeTask.error || ''));
            } else if (runtimeTask && runtimeTask.finished && runtimeTask.error) {
                show('dlRuntimeProgressText', true);
                setText('dlRuntimeProgressText', t('downloads.error') + ': ' + runtimeTask.error);
            }
        }
        var anyRunning = tasks.some(function (task) { return !task.finished; });
        if (anyRunning && !pollTimer) startPolling();
        if (!anyRunning && pollTimer) {
            stopPolling();
            // 停止轮询后单独拉取一次最新模型安装状态（保证 status 快照在 progress 终态之后获取）
            api('/api/downloads/status').then(function (statusResp) {
                if (statusResp && statusResp.success) {
                    state.status = statusResp.data;
                    renderStatus();
                }
                renderProgress();
            });
        }
    }

    function refresh() {
        return Promise.all([api('/api/downloads/status'), api('/api/downloads/progress')]).then(function (results) {
            var statusResp = results[0] || {};
            var progressResp = results[1] || {};
            if (statusResp.success) state.status = statusResp.data;
            if (progressResp.success) state.tasks = (progressResp.data || {}).tasks || [];
            renderStatus();
            renderProgress();
        }).catch(function (err) {
            showError(t('downloads.error') + ': ' + err);
        });
    }

    function startPolling() {
        if (pollTimer) return;
        pollTimer = setInterval(function () {
            api('/api/downloads/progress').then(function (resp) {
                if (resp && resp.success) {
                    state.tasks = (resp.data || {}).tasks || [];
                    renderProgress();
                }
            });
        }, POLL_MS);
    }

    function stopPolling() {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    }

    function setBusyUi(on) {
        var rtBtn = document.getElementById('dlInstallRuntime');
        if (rtBtn) rtBtn.disabled = on;
        document.querySelectorAll('#dlModelList [data-role="action"]').forEach(function (b) { b.disabled = on; });
    }

    function startTask(kind, target, btn) {
        if (busy) {
            showError(t('downloads.preparing'));
            return;
        }
        busy = true;
        setBusyUi(true);
        showError('');
        var originalText = btn ? btn.textContent : '';
        if (btn) {
            btn.disabled = true;
            btn.textContent = t('downloads.preparing');
        }
        var sourceEl = document.getElementById('dlModelSource');
        var source = kind === 'model' && sourceEl ? sourceEl.value : 'auto';
        api('/api/downloads/start', {
            method: 'POST',
            body: JSON.stringify({ kind: kind, target: target || '', source: source })
        })
            .then(function (resp) {
                if (!resp.success) {
                    showError((resp.error && resp.error.message) || t('downloads.error'));
                    return;
                }
                startPolling();
                refresh();
            })
            .catch(function (err) { showError(String(err)); })
            .then(function () {
                busy = false;
                setBusyUi(false);
                if (btn) btn.textContent = originalText;
                renderProgress();
            });
    }

    function handleActionResult(resp) {
        if (!resp || resp.success === false) {
            var msg = (resp && resp.error && resp.error.message) ? resp.error.message : t('downloads.error');
            showError(t('downloads.error') + ': ' + msg);
            SeedVR2.toast(msg, 'error', 8000);
        }
        return refresh();
    }

    function cancelTask(kind, target) {
        api('/api/downloads/cancel', {
            method: 'POST',
            body: JSON.stringify({ kind: kind, target: target || '' })
        }).then(handleActionResult);
    }

    async function uninstallModel(id) {
        const ok = await SeedVR2.confirmAsync(t('downloads.uninstall'), t('downloads.confirm_uninstall'), { danger: true });
        if (!ok) return;
        api('/api/downloads/uninstall', { method: 'POST', body: JSON.stringify({ kind: 'model', target: id }) })
            .then(handleActionResult);
    }

    async function uninstallRuntime() {
        const ok = await SeedVR2.confirmAsync(t('downloads.uninstall'), t('downloads.confirm_uninstall_runtime'), { danger: true });
        if (!ok) return;
        api('/api/downloads/uninstall', { method: 'POST', body: JSON.stringify({ kind: 'runtime', target: '' }) })
            .then(handleActionResult);
    }

    document.getElementById('dlInstallRuntime').addEventListener('click', function () { startTask('runtime', '', this); });
    document.getElementById('dlCancelRuntime').addEventListener('click', function () { cancelTask('runtime'); });
    document.getElementById('dlUninstallRuntime').addEventListener('click', uninstallRuntime);
    document.getElementById('dlRefresh').addEventListener('click', refresh);

    refresh();
})();
