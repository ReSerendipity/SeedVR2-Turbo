/* core/dom.js — 通用 DOM 工具（HTML 转义 / 文件名翻译 / 缩略图降级 / 卡片显隐 / 按钮 loading / 放大镜图层）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;

    /**
     * @function clickIfPresent
     * @description 点击页面上既有的入口元素（不存在时返回 false，由调用方决定降级动作）
     * @param {string} id - 元素 ID
     * @returns {boolean} 是否点到了
     * @private
     */
    function clickIfPresent(id) {
        const el = document.getElementById(id);
        if (!el) return false;
        el.click();
        return true;
    }

    /**
     * @function dispatchOrNavigate
     * @description 先派发页面级事件；当前页若处理（preventDefault）则就地解决，否则跳到承载页
     * @param {string} eventName - 事件名（如 sv:switch-batch）
     * @param {string} fallbackUrl - 无处理方时的跳转地址
     * @returns {void}
     * @private
     */
    function dispatchOrNavigate(eventName, fallbackUrl) {
        const evt = new CustomEvent(eventName, { cancelable: true });
        const handled = !window.dispatchEvent(evt);
        if (!handled && fallbackUrl) window.location.assign(fallbackUrl);
    }

    /**
     * @function escapeHtml
     * @description HTML转义函数，防止XSS攻击，将特殊字符转换为HTML实体
     * @param {string} str - 要转义的字符串
     * @returns {string} 转义后的HTML安全字符串
     */

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    /**
     * 把上传文件名翻译成人类可识别的标签。
     *
     * 背景：旧命名方案 `generate_unique_filename` 只保留扩展名，产出
     * `1788144794_dfccfe517746.png` 这类时间戳+哈希串，在历史记录与修复页里
     * 对用户零信息量（移动端还会被截成 `1788144…`）。新方案已保留清洗后的原始词干，
     * 但存量记录无法还原，只能退化成「类型 · 日期」标签。
     *
     * @param {Object} record 含 input_file / task_type / created_at 的记录
     * @returns {string} 可展示的文件名（不含路径）
     */
    function displayFileName(record) {
        const raw = String((record && record.input_file) || "").split(/[\\/]/).pop();
        if (!raw) return "--";

        // 新方案：<epoch>_<清洗词干>_<6位hex><ext>
        const modern = raw.match(/^(\d{10})_(.+)_([0-9a-f]{6})(\.[A-Za-z0-9]{1,5})$/);
        if (modern && modern[2]) return modern[2] + modern[4];

        // 旧方案：<epoch>_<8位以上hex><ext> —— 原始名已丢失，用类型+日期兜底。
        // 第 1 段本就是 epoch 秒，直接构造紧凑 MM-DD HH:MM；
        // 别用 formatTimestamp（它只收一个参数，且完整日期时间会撑爆窄列）。
        const legacy = raw.match(/^(\d{10})_([0-9a-f]{8,})(\.[A-Za-z0-9]{1,5})$/);
        if (legacy) {
            const kind = record.task_type === "video"
                ? t('history.video')
                : t('history.image');
            const d = new Date(Number(legacy[1]) * 1000);
            const pad = (n) => String(n).padStart(2, "0");
            const stamp = Number.isNaN(d.getTime())
                ? ""
                : pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " "
                  + pad(d.getHours()) + ":" + pad(d.getMinutes());
            return stamp ? kind + " \u00b7 " + stamp : kind;
        }

        return raw;
    }


    /**
     * 缩略图降级：产物文件被清理后 <img> 会 404 并显示浏览器破图占位符。
     * 对历史卡片与修复页最近任务条同型适用，故收敛到一处。
     * error 事件不冒泡，必须在插入 DOM 后逐个挂载；同时补判 already-failed
     * （complete 且 naturalWidth===0 表示加载已结束且失败）。
     * @param {ParentNode} root 包含 .sv-history-card-thumb img 的容器
     * @param {string} [fallbackIcon] 降级后显示的 Bootstrap Icons 类名
     * @returns {void}
     */
    function guardBrokenThumbs(root, fallbackIcon) {
        if (!root || typeof root.querySelectorAll !== "function") return;
        const icon = fallbackIcon || "bi-image";
        /** @param {HTMLImageElement} img */
        const degrade = (img) => {
            const holder = img.closest(".sv-history-card-thumb");
            if (!holder) return;
            holder.innerHTML = `<i class="bi ${icon}" aria-hidden="true"></i>`;
            holder.classList.add("is-fallback");
        };
        root.querySelectorAll(".sv-history-card-thumb img").forEach((node) => {
            const img = /** @type {HTMLImageElement} */ (node);
            img.addEventListener("error", () => degrade(img));
            if (img.complete && img.naturalWidth === 0) degrade(img);
        });
    }

    /**
     * @function setLoupeLayer
     * @description 设置放大镜单个图层：按「主视图当前倍率 × 2」渲染局部放大背景
     */
    function setLoupeLayer(layer, imgUrl, natW, natH, dispScale, nx, ny, lensW, lensH) {
        if (!layer || !imgUrl) return;
        layer.style.backgroundImage = `url("${imgUrl}")`;
        layer.style.backgroundSize = `${natW * dispScale}px ${natH * dispScale}px`;
        layer.style.backgroundPosition = `${lensW / 2 - nx * dispScale}px ${lensH / 2 - ny * dispScale}px`;
    }

    /**
     * @function decodeScaledUrl
     * @description §8.13 大图解码优化：用 createImageBitmap 在解码期直接降采样，
     * 避免 8K 原图在放大镜 background-image 中反复全分辨率解码导致主线程卡顿与内存峰值。
     *
     * 仅当源图自然尺寸超过 `threshold` 时生成预缩放 blob URL；不支持 createImageBitmap
     * 或任意步骤失败时回退原 URL（永不阻塞对比交互）。调用方负责在销毁时 revoke 返回的 URL。
     *
     * @param {string} src - 图片 URL
     * @param {number} natW - 自然宽度
     * @param {number} natH - 自然高度
     * @param {number} [maxSide=2048] - 预缩放最长边
     * @param {number} [threshold=4096] - 触发阈值（自然宽或高超过它才处理）
     * @returns {Promise<{url: string, width: number, height: number, scaled: boolean}>}
     */
    async function decodeScaledUrl(src, natW, natH, maxSide = 2048, threshold = 4096) {
        if (!src || typeof createImageBitmap !== 'function' || !natW || !natH) {
            return { url: src, width: natW, height: natH, scaled: false };
        }
        if (Math.max(natW, natH) <= threshold) {
            return { url: src, width: natW, height: natH, scaled: false };
        }
        try {
            const resp = await fetch(src);
            if (!resp.ok) return { url: src, width: natW, height: natH, scaled: false };
            const blob = await resp.blob();
            const ratio = Math.min(1, maxSide / Math.max(natW, natH));
            const width = Math.max(1, Math.round(natW * ratio));
            const height = Math.max(1, Math.round(natH * ratio));
            const bitmap = await createImageBitmap(blob, {
                resizeWidth: width,
                resizeHeight: height,
                resizeQuality: 'high',
            });
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) { bitmap.close(); return { url: src, width: natW, height: natH, scaled: false }; }
            ctx.drawImage(bitmap, 0, 0, width, height);
            bitmap.close();
            // 修复前后对比必须保真且保留 alpha：用无损 PNG，避免 JPEG 压缩伪影和黑底误导细节判断
            const outBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
            if (!outBlob) return { url: src, width: natW, height: natH, scaled: false };
            return { url: URL.createObjectURL(outBlob), width, height, scaled: true };
        } catch (e) {
            console.warn('[decodeScaledUrl] 预缩放失败，回退原图:', e);
            return { url: src, width: natW, height: natH, scaled: false };
        }
    }

    // ===== 卡片显示/隐藏动画 =====
    /**
     * @function showCard
     * @description 显示指定元素并添加淡入动画效果
     * @param {string} elementId - 要显示的元素ID
     * @returns {void}
     */
    function showCard(elementId) {
        const el = document.getElementById(elementId);
        if (!el) return;
        SvVisibility.show(el, 'block');
        el.classList.add('sv-fade-in');
        setTimeout(() => el.classList.remove('sv-fade-in'), 300);
    }

    /**
     * @function hideCard
     * @description 隐藏指定元素
     * @param {string} elementId - 要隐藏的元素ID
     * @returns {void}
     */
    function hideCard(elementId) {
        const el = document.getElementById(elementId);
        if (!el) return;
        SvVisibility.hide(el);
    }

    // ===== 按钮 Loading 状态工具 =====
    /**
     * @function setButtonLoading
     * @description 设置按钮为加载状态，显示spinner并禁用交互
     * @param {HTMLButtonElement|string} button - 按钮元素或按钮ID
     * @param {string} [loadingText] - 加载时显示的文本（可选）
     * @returns {Function} 恢复按钮原始状态的函数
     */
    function setButtonLoading(button, loadingText) {
        const btn = typeof button === 'string' ? document.getElementById(button) : button;
        if (!btn) return () => {};

        const originalHTML = btn.innerHTML;
        const originalDisabled = btn.disabled;

        btn.classList.add('loading');
        btn.disabled = true;

        const spinner = document.createElement('span');
        spinner.className = 'sv-spinner-btn';
        btn.innerHTML = '';
        btn.appendChild(spinner);
        if (loadingText) {
            const textSpan = document.createElement('span');
            textSpan.className = 'sv-loading-text';
            textSpan.textContent = loadingText;
            textSpan.style.marginLeft = '24px';
            textSpan.style.color = 'var(--sv-btn-primary-text)';
            btn.appendChild(textSpan);
        }

        return function restoreButton() {
            btn.classList.remove('loading');
            btn.disabled = originalDisabled;
            btn.innerHTML = originalHTML;
        };
    }
    Core.dom = {
        clickIfPresent, dispatchOrNavigate, escapeHtml, displayFileName, guardBrokenThumbs,
        setLoupeLayer, decodeScaledUrl, showCard, hideCard, setButtonLoading,
    };
})();
