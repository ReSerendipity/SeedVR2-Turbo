/* 启动页逻辑：直接使用 Tauri 核心 __TAURI_INTERNALS__，不依赖 withGlobalTauri。
 * 先注册 startup-status 监听再主动拉取缓存状态（仅当尚无实时事件到达时应用），消除早失败丢事件竞态。
 */
(function () {
  'use strict';
  var I = window.__TAURI_INTERNALS__;
  if (!I || typeof I.invoke !== 'function') return;

  function invoke(cmd, args) {
    return I.invoke(cmd, args || {});
  }

  function showError(errText) {
    var spinner = document.getElementById('spinner');
    var errEl = document.getElementById('error');
    var retry = document.getElementById('retryBtn');
    if (spinner) spinner.classList.add('hidden');
    if (errEl) { errEl.textContent = errText || ''; errEl.classList.remove('hidden'); }
    if (retry) { retry.classList.remove('hidden'); retry.disabled = false; }
  }

  function applyStatus(data) {
    if (!data) return;
    var statusEl = document.getElementById('status');
    if (statusEl && data.message) statusEl.textContent = data.message;
    if (data.error) {
      showError(data.error);
    } else if (data.message && data.message.indexOf('启动失败') === -1 && data.message.indexOf('超时') === -1) {
      var errEl = document.getElementById('error');
      var retry = document.getElementById('retryBtn');
      if (errEl) errEl.classList.add('hidden');
      if (retry) retry.classList.add('hidden');
    }
  }

  var retryBtn = document.getElementById('retryBtn');
  if (retryBtn) {
    retryBtn.addEventListener('click', function () {
      retryBtn.disabled = true;
      var errEl = document.getElementById('error');
      var spinner = document.getElementById('spinner');
      var statusEl = document.getElementById('status');
      if (errEl) errEl.classList.add('hidden');
      if (spinner) spinner.classList.remove('hidden');
      if (statusEl) statusEl.textContent = '正在重试启动 Python 运行时...';
      Promise.resolve(invoke('retry_start')).catch(function (e) {
        showError('重试失败: ' + (e && e.message ? e.message : e));
      });
    });
  }

  if (typeof I.transformCallback === 'function') {
    var receivedLive = false;
    invoke('plugin:event|listen', {
      event: 'startup-status',
      target: { kind: 'Any' },
      handler: I.transformCallback(function (evt) {
        receivedLive = true;
        applyStatus(evt && evt.payload);
      }),
    }).then(function () {
      // 监听已建立后再拉一次缓存：若期间已有实时事件到达则跳过，避免旧值覆盖新值
      return invoke('get_startup_status', {}).then(function (cached) {
        if (!receivedLive && cached) applyStatus(cached);
      });
    }).catch(function (e) {
      console.error('startup-status listen/init failed', e);
    });
  }
})();
