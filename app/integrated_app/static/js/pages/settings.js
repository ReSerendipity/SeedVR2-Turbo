/* SeedVR2 页面脚本 settings（E3：由 templates/settings.html 内联脚本原样外置，支持 ?v= immutable 缓存） */
document.addEventListener('DOMContentLoaded', function () {
    // 界面语言（复用右上角语言切换逻辑，切换后自动刷新）
    var localeSel = document.getElementById('settingsLocale');
    if (localeSel) {
        localeSel.addEventListener('change', function () {
            SeedVR2.switchLocale(localeSel.value);
        });
    }
    // 主题（与全局主题按钮共用 localStorage('sv-theme-brand')）
    var themeSel = document.getElementById('settingsTheme');
    if (themeSel) {
        var savedTheme = 'light';
        try { savedTheme = localStorage.getItem('sv-theme-brand') || 'light'; } catch (e) {}
        themeSel.value = (savedTheme === 'dark' || savedTheme === 'light') ? savedTheme : 'light';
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

        var touchedEls = new WeakSet();
        if (typeof shell.getAppConfig === 'function') {
            shell.getAppConfig().then(function (cfg) {
                cfg = cfg || {};
                // 用户已先行操作过的开关不被迟到的初始读取覆盖
                if (cttEl && !touchedEls.has(cttEl)) cttEl.checked = !!cfg.close_to_tray;
                if (soundEl && !touchedEls.has(soundEl)) soundEl.checked = !!cfg.notification_sound;
                if (autoEl && !touchedEls.has(autoEl)) autoEl.checked = !!cfg.auto_check_update;
            }).catch(function () { /* 读取失败保持默认勾选状态 */ });
        }

        var bindToggle = function (el, call) {
            if (!el) return;
            el.addEventListener('change', function () {
                touchedEls.add(el);
                var prev = !el.checked;
                el.disabled = true;
                Promise.resolve(call(el.checked))
                    .then(function () { notify(savedText, 'success'); })
                    .catch(function (err) {
                        el.checked = prev; // 保存失败回滚 UI 勾选，保持与 Rust 配置一致
                        notify(failedText + ': ' + (err && err.message ? err.message : err), 'error');
                    })
                    .finally(function () { el.disabled = false; });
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
                if (btnCheck.disabled) return;
                btnCheck.disabled = true;
                notify(SeedVR2.t('settings.desktop_checking'), 'info');
                // 桥接触发检查并负责弹「新版本/已最新/失败详情」对话框；若拒绝且未弹窗时在此兜底提示
                Promise.resolve(shell.triggerCheckUpdate()).catch(function (err) {
                    var msg = (err && err.message ? err.message : String(err || ''));
                    if (!msg) notify(SeedVR2.t('desktop.update_check_failed'), 'error');
                }).finally(function () {
                    btnCheck.disabled = false;
                });
            });
        }
    }
});
