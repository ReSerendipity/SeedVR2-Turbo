/* SeedVR2 页面脚本 settings（E3：由 templates/settings.html 内联脚本原样外置，支持 ?v= immutable 缓存） */
document.addEventListener('DOMContentLoaded', function () {
    // 界面语言（复用右上角语言切换逻辑，切换后自动刷新）
    var localeSel = document.getElementById('settingsLocale');
    if (localeSel) {
        localeSel.addEventListener('change', function () {
            SeedVR2.switchLocale(localeSel.value);
        });
    }
    // 主题（与全局主题按钮共用 localStorage('sv-theme')）
    var themeSel = document.getElementById('settingsTheme');
    if (themeSel) {
        themeSel.value = localStorage.getItem('sv-theme-brand') || 'light';
        themeSel.addEventListener('change', function () {
            SeedVR2.applyTheme(themeSel.value);
            // 主题选择必须落盘（此前由 app.js 的重复绑定负责，去重后在此单点持久化）
            try { localStorage.setItem('sv-theme-brand', themeSel.value); } catch (e) { /* ignore */ }
        });
    }

    // ===== 桌面壳偏好（B13）：只在壳内渲染（桥接注入 window.__seedvr2Shell） =====
    var shell = window.__seedvr2Shell;
    var prefsPanel = document.getElementById('desktopPrefsPanel');
    if (shell && prefsPanel) {
        SvVisibility.show(prefsPanel);
        var savedText = SeedVR2.t('settings.desktop_saved');
        var failedText = SeedVR2.t('settings.desktop_save_failed');
        var notify = function (msg, type) {
            if (SeedVR2 && SeedVR2.toast) SeedVR2.toast(msg, type || 'success');
        };
        var cttEl = document.getElementById('desktopCloseToTray');
        var soundEl = document.getElementById('desktopNotificationSound');
        var autoEl = document.getElementById('desktopAutoCheckUpdate');

        if (typeof shell.getAppConfig === 'function') {
            shell.getAppConfig().then(function (cfg) {
                cfg = cfg || {};
                if (cttEl) cttEl.checked = !!cfg.close_to_tray;
                if (soundEl) soundEl.checked = !!cfg.notification_sound;
                if (autoEl) autoEl.checked = !!cfg.auto_check_update;
            }).catch(function () { /* 读取失败保持默认勾选状态，改任一项会重新落盘 */ });
        }

        var bindToggle = function (el, call) {
            if (!el) return;
            el.addEventListener('change', function () {
                Promise.resolve(call(el.checked))
                    .then(function () { notify(savedText, 'success'); })
                    .catch(function (err) { notify(failedText + ': ' + (err && err.message ? err.message : err), 'error'); });
            });
        };
        bindToggle(cttEl, function (on) { return shell.setCloseToTray(on); });
        bindToggle(soundEl, function (on) { return shell.setNotificationSound(on); });
        bindToggle(autoEl, function (on) { return shell.setAutoCheckUpdate(on); });

        var btnLogs = document.getElementById('btnDesktopOpenLogs');
        if (btnLogs) {
            btnLogs.addEventListener('click', function () {
                Promise.resolve(shell.openLogDir()).catch(function (err) {
                    notify(failedText + ': ' + (err && err.message ? err.message : err), 'error');
                });
            });
        }
        var btnCheck = document.getElementById('btnDesktopCheckUpdate');
        if (btnCheck) {
            btnCheck.addEventListener('click', function () {
                notify(SeedVR2.t('settings.desktop_checking'), 'info');
                // 结果由桥接事件驱动（update-available/update-not-available/update-check-failed 各自弹窗）
                Promise.resolve(shell.triggerCheckUpdate()).catch(function (err) {
                    notify(failedText + ': ' + (err && err.message ? err.message : err), 'error');
                });
            });
        }
    }
});
