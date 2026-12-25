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
        const status = response && response.status;
        if (data?.error?.message) return data.error.message;
        if (Array.isArray(data?.detail) && data.detail.length) {
            const fields = data.detail.slice(0, 4).map((item) => {
                const loc = Array.isArray(item.loc) ? item.loc.slice(1).join('.') : '';
                return loc ? `${loc}: ${item.msg || ''}` : String(item.msg || '');
            }).filter(Boolean).join('; ');
            if (fields) return fields;
        }
        if (typeof data?.detail === 'string' && data.detail) return data.detail;
        if (typeof data?.error === 'string' && data.error) return data.error;
        return httpStatusText(status || 0);
    }

    function toApiError(response, data) {
        const err = new Error(parseApiError(response, data));
        err.status = response ? response.status : 0;
        err.code = (data && data.error && data.error.code) || null;
        err.data = data;
        return err;
    }

    async function readJsonSafe(response) {
        if (response.status === 204 || response.status === 205) return {};
        const text = await response.text();
        if (!text) return {};
        try { return JSON.parse(text); } catch (e) {
            throw new Error('响应不是有效的 JSON (HTTP ' + response.status + ')');
        }
    }

    function mergeHeaders(base, extra) {
        const out = {};
        const copy = (h) => {
            if (!h) return;
            if (typeof Headers !== 'undefined' && h instanceof Headers) {
                h.forEach((v, k) => { out[k] = v; });
            } else {
                Object.keys(h).forEach((k) => { out[k] = h[k]; });
            }
        };
        copy(base);
        copy(extra);
        return out;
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
    let _csrfBootstrapPromise = null;
    function ensureCsrfToken() {
        let token = getCsrfToken();
        if (token) return Promise.resolve(token);
        if (!_csrfBootstrapPromise) {
            // 并发请求单飞：拉轻量只读接口让中间件种下签名 cookie，避免同时下载整页 HTML
            _csrfBootstrapPromise = fetch('/api/system/ping', { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
                .catch(() => null)
                .then(() => {
                    _csrfBootstrapPromise = null;
                    return getCsrfToken();
                });
        }
        return _csrfBootstrapPromise;
    }

    async function fetchWithOptionalTimeout(url, init, timeoutMs) {
        if (!timeoutMs || timeoutMs <= 0 || typeof AbortController === 'undefined') {
            return fetch(url, init);
        }
        const ctrl = new AbortController();
        const external = init.signal;
        if (external) {
            if (external.aborted) ctrl.abort();
            else external.addEventListener('abort', () => ctrl.abort(), { once: true });
        }
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            return await fetch(url, { ...init, signal: ctrl.signal });
        } finally {
            clearTimeout(timer);
        }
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
            const headers = { ...mergeHeaders(options.headers, csrfHeaders()) };
            const response = await fetchWithOptionalTimeout(url, { credentials: 'same-origin', ...options, headers }, options.timeoutMs);
            if (response.status !== 403) return response;
            // 只对明确的 CSRF token 失效重试一次；PathGuard 等业务 403 绝不重发非幂等请求
            let errData = null;
            try { errData = JSON.parse(await response.clone().text()); } catch (e) { errData = null; }
            if (attempt === 1 || !errData || !errData.error || errData.error.code !== 'CSRF_INVALID') {
                return response;
            }
            await response.text().catch(() => {}); // 排空响应释放连接
            await ensureCsrfToken();
        }
        return response;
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
        async get(url, options = {}) {
            const response = await fetchWithOptionalTimeout(url, { credentials: 'same-origin', ...options }, options.timeoutMs);
            const data = await readJsonSafe(response);
            if (!response.ok || (data && data.success === false)) {
                throw toApiError(response, data);
            }
            return data;
        },

        /**
         * @function api.post
         * @description 发送POST请求（JSON格式）
         * @param {string} url - 请求URL
         * @param {Object} data - 要发送的JSON数据
         * @returns {Promise<Object>} 解析后的JSON响应数据
         * @throws {Error} 请求失败时抛出包含错误消息的Error对象
         */
        async post(url, data, options = {}) {
            const isFormData = typeof FormData !== 'undefined' && data instanceof FormData;
            const defaultHeaders = isFormData ? {} : { 'Content-Type': 'application/json' };
            const headers = mergeHeaders(defaultHeaders, options.headers);
            const response = await csrfSafeFetch(url, {
                method: 'POST',
                headers,
                body: isFormData ? data : JSON.stringify(data),
                signal: options.signal,
                timeoutMs: options.timeoutMs,
            });
            const errData = response.ok ? null : await response.json().catch(() => ({}));
            if (!response.ok) throw toApiError(response, errData);
            const result = await readJsonSafe(response);
            if (result && result.success === false) throw toApiError({ status: response.status }, result);
            return result;
        },

        /**
         * @function api.delete
         * @description 发送DELETE请求
         * @param {string} url - 请求URL
         * @returns {Promise<Object>} 解析后的JSON响应数据
         * @throws {Error} 请求失败时抛出包含错误消息的Error对象
         */
        async delete(url, options = {}) {
            const response = await csrfSafeFetch(url, { method: 'DELETE', headers: options.headers, signal: options.signal, timeoutMs: options.timeoutMs });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw toApiError(response, data);
            }
            const result = await readJsonSafe(response);
            if (result && result.success === false) throw toApiError({ status: response.status }, result);
            return result;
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
            const extraHeaders = options.headers || {};
            for (let attempt = 0; attempt < 2; attempt++) {
                const result = await new Promise((resolve) => {
                    const xhr = new XMLHttpRequest();
                    xhr.open('POST', '/api/restore', true);
                    if (options.timeoutMs) xhr.timeout = options.timeoutMs;
                    const headers = mergeHeaders(extraHeaders, csrfHeaders());
                    Object.keys(headers).forEach((name) => xhr.setRequestHeader(name, headers[name]));
                    if (onProgress) {
                        xhr.upload.onprogress = (evt) => {
                            if (evt.lengthComputable) onProgress(evt.loaded, evt.total);
                        };
                    }
                    if (options.signal) {
                        if (options.signal.aborted) { xhr.abort(); }
                        else options.signal.addEventListener('abort', () => xhr.abort(), { once: true });
                    }
                    xhr.onload = () => {
                        let data = {};
                        try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = {}; }
                        resolve({ status: xhr.status, data });
                    };
                    xhr.onerror = () => resolve({ status: 0, data: {}, reason: 'network' });
                    xhr.ontimeout = () => resolve({ status: 0, data: {}, reason: 'timeout' });
                    xhr.onabort = () => resolve({ status: 0, data: {}, reason: 'abort' });
                    xhr.send(formData);
                });
                if (result.status === 403 && attempt === 0 && result.data && result.data.error && result.data.error.code === 'CSRF_INVALID') {
                    await ensureCsrfToken();
                    continue;
                }
                if (result.status === 0) {
                    const msg = result.reason === 'abort' ? '上传已取消' : (result.reason === 'timeout' ? t('error.timeout') : t('error.network_error'));
                    throw new Error(msg);
                }
                if (result.status < 200 || result.status >= 300 || (result.data && result.data.success === false)) {
                    throw toApiError({ status: result.status }, result.data);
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
            if (typeof btn._loadingDepth !== 'number') {
                btn._loadingDepth = 0;
                btn._savedHtml = btn.innerHTML;
                btn._savedDisabled = btn.disabled;
            }
            btn._loadingDepth += 1;
            const spinner = options.loadingHtml || '<span class="sv-spinner sv-spinner-sm"></span>';
            const loadingText = options.loadingText || '';
            btn.disabled = true;
            btn.innerHTML = spinner + (loadingText ? ' ' + loadingText : '');
            try {
                return await promise;
            } finally {
                btn._loadingDepth = Math.max(0, btn._loadingDepth - 1);
                if (btn._loadingDepth === 0) {
                    btn.disabled = btn._savedDisabled;
                    if (options.restoreHtml !== false) btn.innerHTML = btn._savedHtml;
                    delete btn._savedHtml;
                    delete btn._savedDisabled;
                }
            }
        },
    };
    Core.api = api;
    Core.csrf = { getCsrfToken, csrfHeaders, ensureCsrfToken, csrfSafeFetch };
    Core.apiErrors = { httpStatusText, parseApiError };
})();
