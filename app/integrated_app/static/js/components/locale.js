/* components/locale.js — 语言切换与导航栏语言下拉菜单
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;
    const { api } = Core;
    const { toast } = Components.toast;

    // ===== 语言切换下拉菜单 =====
    /**
     * @constant {string[]} LOCALE_ORDER
     * @description 支持的语言代码列表，按显示顺序排列
     * @default ['zh', 'zh-TW', 'en', 'ja', 'fr']
     */
    const LOCALE_ORDER = ['zh', 'zh-TW', 'en', 'ja', 'fr'];

    /**
     * @function switchLocale
     * @description 切换界面语言，调用API后刷新页面
     * @param {string} localeCode - 语言代码（zh/zh-TW/en/ja/fr）
     * @returns {Promise<void>}
     */
    let _switchingLocale = false;
    async function switchLocale(localeCode) {
        if (_switchingLocale) return;
        // 正在上传/推理时禁止整页 reload，防止中断上传 XHR 或丢失进度跟踪
        if (window.SeedVR2 && typeof window.SeedVR2.isRestoreTaskActive === 'function' && window.SeedVR2.isRestoreTaskActive()) {
            toast(t('restore.task_running'), 'warning', 5000);
            return;
        }
        _switchingLocale = true;
        try {
            const data = await api.post('/api/system/locale', { locale: localeCode });
            toast(data.message || t('locale.switched'), 'success');
            // 显示过渡遮罩层，实现平滑刷新效果
            const overlay = document.createElement('div');
            // 静态样式（含 display:flex）已迁到 CSS 类，见 style.css `.sv-locale-overlay`
            overlay.className = 'sv-locale-overlay';
            const spinner = document.createElement('span');
            spinner.className = 'sv-spinner';
            spinner.style.cssText = 'width:32px;height:32px;';
            overlay.appendChild(spinner);
            document.body.appendChild(overlay);
            requestAnimationFrame(() => { overlay.style.opacity = '1'; });
            setTimeout(() => window.location.reload(), 300);
        } catch (err) {
            _switchingLocale = false;
            toast((t('locale.switch_failed') + ': ' + err.message), 'error');
        }
    }

    // ===== 语言切换下拉菜单 =====
    /**
     * @function initLocaleDropdown
     * @description 初始化语言切换下拉菜单，处理点击切换、外部点击关闭、ESC关闭
     * @returns {void}
     */
    function initLocaleDropdown() {
        const btn = document.getElementById('btnLocaleSwitch');
        const menu = document.getElementById('localeMenu');
        const dropdown = document.getElementById('localeDropdown');

        if (!btn || !menu || !dropdown) return;

        // 点击按钮切换菜单
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = menu.classList.toggle('show');
            btn.setAttribute('aria-expanded', isOpen.toString());
        });

        // 点击菜单项切换语言
        menu.querySelectorAll('.sv-locale-item').forEach(item => {
            item.addEventListener('click', async () => {
                const locale = item.dataset.locale;
                if (locale) {
                    await switchLocale(locale);
                    menu.classList.remove('show');
                    btn.setAttribute('aria-expanded', 'false');
                }
            });
        });

        // 点击外部关闭菜单
        document.addEventListener('click', (e) => {
            if (!dropdown.contains(e.target)) {
                menu.classList.remove('show');
                btn.setAttribute('aria-expanded', 'false');
            }
        });

        // ESC关闭菜单
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && menu.classList.contains('show')) {
                menu.classList.remove('show');
                btn.setAttribute('aria-expanded', 'false');
                btn.focus();
            }
        });
    }
    Components.locale = { switchLocale, initLocaleDropdown };
})();
