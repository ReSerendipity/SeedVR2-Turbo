/* core/api.js — HTTP API 封装 + CSRF 自愈（Double-Submit Cookie）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;
    const _lookup = Core.i18n.lookup;

    // ===== API 封装 =====
    /**
     * @function httpStatusText
     * @description 根据HTTP状态码获取对应的错误消息文本
     * @param {number} status - HTTP状态码
     * @returns {string} 本地化的错误消息文本
     */
    function httpStatusText(status) {
        const specific = _lookup(`error.${status}`);
        return specific !== null ? specific : `${t('error.default')} (${status})`;
    }

    /**
     * @function parseApiError
     * @description 解析API响应错误，优先从响应数据中提取错误消息，否则使用HTTP状态码对应的消息
     * @param {Response} response - Fetch API Response对象
     * @param {Object} data - 解析后的响应JSON数据
     * @returns {string} 错误消息文本
     */
    function parseApiError(response, data) {
        if (data?.error?.message) return data.error.message;
        if (data?.detail) return typeof data.detail === 'string' ? data.detail : httpStatusText(response.status);
        return httpStatusText(response.status);
    }

    // ===== CSRF Token Helper =====
    /**
     * @function getCsrfToken
     * @description 从Cookie中获取CSRF Token，用于防止跨站请求伪造攻击
     * @returns {string|null} CSRF Token值，如果不存在则返回null
     */
    function getCsrfToken() {
        const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]*)/);
        return match ? decodeURIComponent(match[1]) : null;
    }

    /**
     * @function csrfHeaders
     * @description 构造包含CSRF Token的请求头对象
     * @returns {Object} 请求头对象，始终包含X-CSRF-Token字段（Token为空时传空字符串）
     */
    function csrfHeaders() {
        const token = getCsrfToken();
        return { 'X-CSRF-Token': token || '' };
    }

    /**
     * @function ensureCsrfToken
     * @description 确保拿到 CSRF Token 后再发非安全请求。若 cookie 中尚无
     * csrf_token（如新会话 / 跨来源预览 / cookie 分区未同步等场景），先请求一个
     * 安全 GET，服务端 CSRF 中间件会在响应中 Set-Cookie 种下 token，避免上传时
     * token 缺失被 403 拦截。依旧是 Double-Submit Cookie，不降级安全性。
     * @returns {Promise<string|null>} 引导后的 CSRF Token 值
     */
    async function ensureCsrfToken() {
        let token = getCsrfToken();
        if (token) {
            return token;
        }
        // 安全方法 (GET) 会触发中间件种下 csrf_token cookie；用 no-store 防止拿到缓存页
        await fetch('/', { method: 'GET', credentials: 'same-origin', cache: 'no-store' });
        return getCsrfToken();
    }

    /**
     * @function csrfSafeFetch
     * @description 非安全请求的统一封装：自动携带 CSRF token 头；若被 403 拦截
     * （典型原因是浏览器里残留了一个失效的 csrf_token cookie），服务端会在 403
     * 响应里补发一个新 token，此处重新引导读取后自动重试一次，实现自愈。
     * @param {string} url - 请求 URL
     * @param {Object} [options] - fetch 选项（method/headers/body）
     * @returns {Promise<Response>} fetch 返回的 Response 对象
     */
    async function csrfSafeFetch(url, options = {}) {
        await ensureCsrfToken();
        for (let attempt = 0; attempt < 2; attempt++) {
            const headers = { ...(options.headers || {}), ...csrfHeaders() };
            const response = await fetch(url, { ...options, headers });
            if (response.status !== 403 || attempt === 1) {
                return response;
            }
            // 排空并关闭 403 响应体，释放连接；随后读取服务端补发的新 token 重试
            response.text().catch(() => {});
            await ensureCsrfToken();
        }
        return new Response(JSON.stringify({ error: 'CSRF token 验证失败' }), { status: 403 });
    }

    /**
     * @namespace api
     * @description HTTP API请求封装对象，提供统一的请求方法和错误处理
     */
    const api = {
        /**
         * @function api.get
         * @description 发送GET请求
         * @param {string} url - 请求URL
         * @returns {Promise<Object>} 解析后的JSON响应数据
         * @throws {Error} 请求失败时抛出包含错误消息的Error对象
         */
        async get(url) {
            const response = await fetch(url);
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(parseApiError(response, data));
            }
            return response.json();
        },

        /**
         * @function api.post
         * @description 发送POST请求（JSON格式）
         * @param {string} url - 请求URL
         * @param {Object} data - 要发送的JSON数据
         * @returns {Promise<Object>} 解析后的JSON响应数据
         * @throws {Error} 请求失败时抛出包含错误消息的Error对象
         */
        async post(url, data) {
            const isFormData = typeof FormData !== 'undefined' && data instanceof FormData;
            const headers = isFormData ? {} : { 'Content-Type': 'application/json' };
            const response = await csrfSafeFetch(url, {
                method: 'POST',
                headers,
                body: isFormData ? data : JSON.stringify(data),
            });
            if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                throw new Error(parseApiError(response, errData));
            }
            return response.json();
        },

        /**
         * @function api.delete
         * @description 发送DELETE请求
         * @param {string} url - 请求URL
         * @returns {Promise<Object>} 解析后的JSON响应数据
         * @throws {Error} 请求失败时抛出包含错误消息的Error对象
         */
        async delete(url) {
            const response = await csrfSafeFetch(url, { method: 'DELETE' });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(parseApiError(response, data));
            }
            return response.json();
        },

        /**
         * @function api.uploadRestore
         * @description 上传修复文件（FormData），经 XMLHttpRequest 暴露上传进度
         * @param {FormData} formData - 包含文件和其他参数的FormData对象
         * @param {Object} [options] - 可选配置
         * @param {function(number, number):void} [options.onProgress] - 上传进度回调（已传字节, 总字节）
         * @returns {Promise<Object>} 解析后的JSON响应数据，包含任务ID等信息
         * @throws {Error} 请求失败时抛出包含错误消息的Error对象
         */
        async uploadRestore(formData, options = {}) {
            const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
            await ensureCsrfToken();
            for (let attempt = 0; attempt < 2; attempt++) {
                const result = await new Promise((resolve) => {
                    const xhr = new XMLHttpRequest();
                    xhr.open('POST', '/api/restore', true);
                    const headers = csrfHeaders();
                    Object.keys(headers).forEach((name) => xhr.setRequestHeader(name, headers[name]));
                    if (onProgress) {
                        // 上传阶段进度（fetch 无法观测请求体上传进度，故此处用 XHR）
                        xhr.upload.onprogress = (evt) => {
                            if (evt.lengthComputable) onProgress(evt.loaded, evt.total);
                        };
                    }
                    xhr.onload = () => {
                        let data = {};
                        try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = {}; }
                        resolve({ status: xhr.status, data });
                    };
                    xhr.onerror = () => resolve({ status: 0, data: {} });
                    xhr.send(formData);
                });
                if (result.status === 403 && attempt === 0) {
                    // 与 csrfSafeFetch 同款自愈：服务端在 403 里补发新 token，读回后重试一次
                    await ensureCsrfToken();
                    continue;
                }
                if (result.status === 0) throw new Error(t('error.network_error'));
                if (result.status < 200 || result.status >= 300) {
                    throw new Error(parseApiError({ status: result.status }, result.data));
                }
                return result.data;
            }
            throw new Error(t('error.request_failed'));
        },

        /**
         * @function api.submitWithLoading
         * @description 提交异步操作时显示按钮加载状态，操作完成后自动恢复
         * @param {HTMLElement} btn - 按钮元素
         * @param {Promise} promise - 要执行的异步操作Promise
         * @param {Object} [options] - 配置选项
         * @param {string} [options.loadingHtml] - 加载中显示的HTML内容
         * @param {string} [options.loadingText] - 加载中显示的文本
         * @param {boolean} [options.restoreHtml=true] - 是否在完成后恢复原始HTML
         * @returns {Promise} 异步操作的结果
         */
        async submitWithLoading(btn, promise, options = {}) {
            if (!btn || !(btn instanceof Element)) return promise;
            const originalHtml = btn.innerHTML;
            const spinner = options.loadingHtml || '<span class="sv-spinner sv-spinner-sm"></span>';
            const loadingText = options.loadingText || '';
            btn.disabled = true;
            btn.innerHTML = spinner + (loadingText ? ' ' + loadingText : '');
            try {
                return await promise;
            } finally {
                btn.disabled = false;
                if (options.restoreHtml !== false) {
                    btn.innerHTML = originalHtml;
                }
            }
        },
    };
    Core.api = api;
    Core.csrf = { getCsrfToken, csrfHeaders, ensureCsrfToken, csrfSafeFetch };
    Core.apiErrors = { httpStatusText, parseApiError };
})();
