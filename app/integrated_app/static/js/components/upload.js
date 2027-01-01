/* components/upload.js — 上传区点击/拖拽与剪贴板粘贴接管
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};

    // ===== 文件上传区域 =====
    /**
     * @function setupUploadZone
     * @description 初始化文件上传区域，支持点击选择和拖拽上传
     * @param {HTMLElement} zone - 上传区域DOM元素
     * @param {HTMLInputElement} fileInput - 文件输入input元素
     * @param {Object} [callbacks] - 回调函数对象
     * @param {Function} [callbacks.onFileSelected] - 文件选择后的回调，参数为选中的File对象
     * @param {Function} [callbacks.onFileCleared] - 文件清除后的回调
     * @returns {void}
     */
    function setupUploadZone(zone, fileInput, callbacks = {}) {
        if (!zone || !fileInput) return;

        // 点击上传区域触发文件选择
        zone.addEventListener('click', (e) => {
            if (e.target !== fileInput) {
                fileInput.click();
            }
        });

        // 监听文件选择变化
        fileInput.addEventListener('change', () => {
            if (fileInput.files && fileInput.files[0]) {
                zone.classList.add('has-file');
                if (callbacks.onFileSelected) callbacks.onFileSelected(fileInput.files[0]);
            } else {
                zone.classList.remove('has-file');
                if (callbacks.onFileCleared) callbacks.onFileCleared();
            }
        });

        // 拖拽事件处理
        zone.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.stopPropagation();
            zone.classList.add('drag-over');
        });

        zone.addEventListener('dragleave', (e) => {
            e.preventDefault();
            e.stopPropagation();
            zone.classList.remove('drag-over');
        });

        zone.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            zone.classList.remove('drag-over');

            const files = e.dataTransfer.files;
            if (files && files[0]) {
                // 使用DataTransfer API设置文件到input元素
                const dt = new DataTransfer();
                dt.items.add(files[0]);
                fileInput.files = dt.files;

                zone.classList.add('has-file');
                if (callbacks.onFileSelected) callbacks.onFileSelected(files[0]);
            }
        });
    }

    /**
     * @function setupPasteUpload
     * @description Ctrl+V 从剪贴板直接粘贴图片到上传区（移植自 VOSR2-Lite）。
     *   剪贴板截图通常没有文件名（Firefox 甚至给 image.png），这里统一补一个带
     *   合法扩展名的名字，否则后端按扩展名校验时会拒绝。
     *   三类情况不接管：焦点在输入框/可编辑区（用户在粘文字）、上传区不可见
     *   （批量模式或非工作台页）、剪贴板里没有图片。
     * @param {HTMLElement} zone - 上传区域DOM元素
     * @param {HTMLInputElement} fileInput - 文件输入input元素
     * @param {Object} [callbacks] - 与 setupUploadZone 相同的回调，另支持 onPasted
     * @returns {void}
     */
    function setupPasteUpload(zone, fileInput, callbacks = {}) {
        if (!zone || !fileInput || typeof document === 'undefined') return;

        document.addEventListener('paste', (e) => {
            const target = e.target;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' ||
                target.isContentEditable)) return;
            // 上传区不可见时不接管（offsetParent 为 null 表示被 display:none 隐藏）
            if (!zone.isConnected || zone.offsetParent === null) return;

            const items = (e.clipboardData && e.clipboardData.items) || [];
            let file = null;
            for (const item of items) {
                if (item.kind === 'file' && item.type && item.type.indexOf('image/') === 0) {
                    file = item.getAsFile();
                    if (file) break;
                }
            }
            if (!file) return;

            const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
            const named = new File([file], 'pasted-' + Date.now() + '.' + ext, { type: file.type });

            const dt = new DataTransfer();
            dt.items.add(named);
            fileInput.files = dt.files;

            e.preventDefault();
            zone.classList.add('has-file');
            if (callbacks.onFileSelected) callbacks.onFileSelected(named);
            if (callbacks.onPasted) callbacks.onPasted(named);
        });
    }
    Components.upload = { setupUploadZone, setupPasteUpload };
})();
