/* components/form.js — Shrink 参数联动与数值表单验证
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;

    // ===== Shrink 参数联动 =====
    /**
     * @function initShrinkToggle
     * @description 初始化Shrink（缩放）参数联动，启用/禁用复选框控制相关参数的禁用状态
     * @returns {void}
     */
    function initShrinkToggle() {
        // shrink_enabled/shrink_algorithm/shrink_scale 在当前参数面板模板中已不存在；
        // 保留导出空实现以兼容 app.js 调用与未来旧参数页注入场景（动态出现时再绑定）。
        const shrinkEnabled = document.getElementById('shrink_enabled');
        const shrinkAlgorithm = document.getElementById('shrink_algorithm');
        const shrinkScale = document.getElementById('shrink_scale');

        if (!shrinkEnabled || !shrinkAlgorithm) return;

        /**
         * @function updateShrinkState
         * @description 根据复选框状态更新相关参数的禁用状态
         * @returns {void}
         */
        const updateShrinkState = () => {
            const enabled = shrinkEnabled.checked;
            shrinkAlgorithm.disabled = !enabled;
            if (shrinkScale) shrinkScale.disabled = !enabled;
        };

        // 初始设置
        updateShrinkState();

        // 监听变化
        shrinkEnabled.addEventListener('change', updateShrinkState);
    }

    // ===== 表单验证 =====
    /**
     * @function initFormValidation
     * @description 初始化表单验证，为数值类型输入框添加范围验证，实时显示错误提示
     * @returns {void}
     */
    function initFormValidation() {
        document.querySelectorAll('input[type="number"].sv-form-control').forEach(input => {
            const min = parseFloat(input.min);
            const max = parseFloat(input.max);

            if (isNaN(min) && isNaN(max)) return;

            // 添加错误提示元素
            let errorEl = input.parentElement.querySelector('.sv-form-error');
            if (!errorEl) {
                errorEl = document.createElement('div');
                errorEl.className = 'sv-form-error';
                input.parentElement.appendChild(errorEl);
            }

            input.addEventListener('input', () => {
                const val = parseFloat(input.value);
                const group = input.closest('.sv-form-group');

                if (input.value === '') {
                    const invalidEmpty = input.required || input.min !== '';
                    input.classList.toggle('is-invalid', invalidEmpty);
                    if (group) group.classList.toggle('has-error', invalidEmpty);
                    errorEl.textContent = invalidEmpty ? t('form.min_value', { min: input.min || min }) : '';
                    return;
                }

                let errorMsg = '';
                if (isNaN(val)) {
                    errorMsg = t('form.min_value', { min: isNaN(min) ? 0 : min });
                } else if (!isNaN(min) && val < min) {
                    errorMsg = t('form.min_value', {min});
                }
                if (!isNaN(max) && val > max) {
                    errorMsg = t('form.max_value', {max});
                }

                if (errorMsg) {
                    input.classList.add('is-invalid');
                    if (group) group.classList.add('has-error');
                    errorEl.textContent = errorMsg;
                } else {
                    input.classList.remove('is-invalid');
                    if (group) group.classList.remove('has-error');
                    errorEl.textContent = '';
                }
            });
        });
    }
    Components.form = { initShrinkToggle, initFormValidation };
})();
