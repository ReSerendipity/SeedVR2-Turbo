/* components/preview.js — 图片预览查看器（缩放 / 拖动 / 双击适配 / 放大镜，P1-2 生命周期）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { setLoupeLayer } = Core.dom;
    const { saveViewPrefs } = Core.store;

    let activePreviewViewer = null;

    /**
     * @function initPreviewViewer
     * @description 初始化上传后图片预览查看器（缩放/拖动/双击适配/放大镜），图片类任务每次载入时调用
     * @param {string} stageId - 预览舞台容器ID
     * @param {string} wrapId - 图片包裹层ID（transform 作用在它上面）
     * @param {string} imgId - 预览图片ID
     * @returns {object} PreviewViewer 实例
     */
    function initPreviewViewer(stageId, wrapId, imgId) {
        destroyPreviewViewer();
        activePreviewViewer = new PreviewViewer(stageId, wrapId, imgId);
        return activePreviewViewer;
    }

    function destroyPreviewViewer() {
        if (activePreviewViewer) {
            try { activePreviewViewer.destroy(); } catch (e) { /* ignore */ }
            activePreviewViewer = null;
        }
    }

    function getActivePreviewViewer() { return activePreviewViewer; }

    /**
     * @class PreviewViewer
     * @description 上传后图片预览查看器：滚轮以光标为中心缩放、左/右键拖动平移、
     *              双击 适配/1:1、HUD 显示真实倍率、可选放大镜局部放大
     */
    class PreviewViewer {
        constructor(stageId, wrapId, imgId) {
            this.stage = document.getElementById(stageId);
            this.wrap = document.getElementById(wrapId);
            this.img = document.getElementById(imgId);
            if (!this.stage || !this.wrap || !this.img) return;

            this.mag = 1;            // 1 = 适配窗口
            this.fitMag = 1;
            this.oneToOneMag = 4;
            this.tx = 0; this.ty = 0;
            this.natW = 0; this.natH = 0;
            this.dragging = false;
            this.dragAbort = null;
            this.rafId = null;
            this.magnifierOn = false;
            this.loupe = document.getElementById('previewMagnifier');
            this.mgBefore = this.loupe ? this.loupe.querySelector('.mg-before') : null;
            this.mgAfter = this.loupe ? this.loupe.querySelector('.mg-after') : null;
            this._resizeCleanup = null;
            // 全量监听解绑句柄（P1-2 同型缺陷）：重复选文件时 initPreviewViewer 会先 destroy，
            // 但旧版 destroy 只清拖拽与 resize，wheel/dblclick/放大镜监听会逐次叠加。
            this._listeners = new AbortController();
            this.signal = this._listeners.signal;

            this._bindWheel();
            this._bindDrag();
            this._bindDblClick();
            this._bindMagnifier();
            this._bindResize();
            this._align();
        }

        _align() {
            const img = this.img;
            if (!img.complete || img.naturalWidth <= 0) {
                // 同一 viewer 等待同一张图只挂一个 load 监听并绑定生命周期 signal，避免 resize 叠加监听器
                if (!this._pendingLoadBound) {
                    this._pendingLoadBound = true;
                    img.addEventListener('load', () => {
                        this._pendingLoadBound = false;
                        if (this.signal && !this.signal.aborted) this._align();
                    }, { once: true, signal: this.signal });
                }
                return;
            }
            this.natW = img.naturalWidth;
            this.natH = img.naturalHeight;
            const ratio = this.natW / this.natH;
            const rect = this.stage.getBoundingClientRect();
            const maxW = Math.max(200, rect.width - 16);
            const maxH = Math.max(200, rect.height - 16);
            let w = maxW, h = w / ratio;
            if (h > maxH) { h = maxH; w = h * ratio; }
            this.wrap.style.width = `${w}px`;
            this.wrap.style.height = `${h}px`;
            this.fitMag = 1;
            this.oneToOneMag = Math.max(1, this.natW / w);
            this._fit();
        }

        _applyTransform() {
            const cw = this.wrap.offsetWidth, ch = this.wrap.offsetHeight;
            const vpW = this.stage.clientWidth, vpH = this.stage.clientHeight;
            const baseL = this.wrap.offsetLeft, baseT = this.wrap.offsetTop;
            const contentW = cw * this.mag, contentH = ch * this.mag;
            if (contentW <= vpW) this.tx = (vpW - contentW) / 2 - baseL;
            else this.tx = Math.min(0, Math.max(vpW - contentW - baseL, this.tx));
            if (contentH <= vpH) this.ty = (vpH - contentH) / 2 - baseT;
            else this.ty = Math.min(0, Math.max(vpH - contentH - baseT, this.ty));
            this.wrap.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.mag})`;
            const pct = Math.round(this.mag / this.oneToOneMag * 100);
            const hud = document.getElementById('previewHud');
            if (hud) hud.textContent = pct + '%';
        }

        _fit() { this.mag = this.fitMag; this.tx = 0; this.ty = 0; this._applyTransform(); }
        _oneToOne() { this.mag = this.oneToOneMag; this._applyTransform(); }

        _setMag(m, cx, cy) {
            const r = this.stage.getBoundingClientRect();
            if (cx === undefined) { cx = r.width / 2; cy = r.height / 2; }
            const oldS = this.mag;
            const px = (cx - this.tx) / oldS, py = (cy - this.ty) / oldS;
            this.mag = Math.min(8, Math.max(Math.min(this.fitMag * 0.4, 0.5), m));
            this.tx = cx - px * this.mag;
            this.ty = cy - py * this.mag;
            this._applyTransform();
        }

        _bindWheel() {
            this.stage.addEventListener('wheel', (e) => {
                e.preventDefault();
                const r = this.stage.getBoundingClientRect();
                this._setMag(this.mag * (e.deltaY < 0 ? 1.18 : 1 / 1.18), e.clientX - r.left, e.clientY - r.top);
            }, { passive: false, signal: this.signal });
        }

        _bindDrag() {
            const onStart = (clientX, clientY) => {
                this.dragging = true;
                this.stage.classList.add('grabbing');
                if (this.dragAbort) this.dragAbort.abort();
                this.dragAbort = new AbortController();
                const sig = this.dragAbort.signal;
                const sx = this.tx, sy = this.ty;
                const onMove = (e) => {
                    if (!this.dragging) return;
                    e.preventDefault();
                    const cx = e.touches ? e.touches[0].clientX : e.clientX;
                    const cy = e.touches ? e.touches[0].clientY : e.clientY;
                    if (!this.rafId) {
                        this.rafId = requestAnimationFrame(() => {
                            this.tx = sx + (cx - clientX);
                            this.ty = sy + (cy - clientY);
                            this._applyTransform();
                            this.rafId = null;
                        });
                    }
                };
                const onEnd = () => {
                    this.dragging = false;
                    this.stage.classList.remove('grabbing');
                    if (this.dragAbort) { this.dragAbort.abort(); this.dragAbort = null; }
                    if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = null; }
                };
                document.addEventListener('mousemove', onMove, { signal: sig });
                document.addEventListener('mouseup', onEnd, { signal: sig });
                document.addEventListener('touchmove', onMove, { signal: sig, passive: false });
                document.addEventListener('touchend', onEnd, { signal: sig });
            };

            // 仅左键平移（预览无分割线；右键交给浏览器/手势，避免冲突）
            this.stage.addEventListener('mousedown', (e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                onStart(e.clientX, e.clientY);
            }, { signal: this.signal });
            this.stage.addEventListener('touchstart', (e) => {
                if (e.touches.length === 1) onStart(e.touches[0].clientX, e.touches[0].clientY);
            }, { passive: true, signal: this.signal });
        }

        _bindDblClick() {
            this.stage.addEventListener('dblclick', () => {
                if (this.mag > this.fitMag * 1.02) this._fit();
                else this._oneToOne();
            }, { signal: this.signal });
        }

        _bindMagnifier() {
            this.stage.addEventListener('mousemove', (e) => this._updateMagnifier(e), { signal: this.signal });
            this.stage.addEventListener('mouseleave', () => { if (this.loupe) this.loupe.hidden = true; }, { signal: this.signal });
        }

        _updateMagnifier(e) {
            if (!this.magnifierOn || !this.loupe) return;
            const r = this.stage.getBoundingClientRect();
            const mx = e.clientX - r.left, my = e.clientY - r.top;
            const lensW = this.loupe.clientWidth || 190, lensH = this.loupe.clientHeight || 190;
            const imgX = (mx - this.tx) / this.mag;
            const imgY = (my - this.ty) / this.mag;
            const w = this.wrap.offsetWidth, h = this.wrap.offsetHeight;
            const nx = imgX / w * this.natW, ny = imgY / h * this.natH;
            const dispScale = (this.mag / this.oneToOneMag) * 2;
            if (this.mgBefore) setLoupeLayer(this.mgBefore, this.img.src, this.natW, this.natH, dispScale, nx, ny, lensW, lensH);
            this.loupe.style.left = `${mx - lensW / 2}px`;
            this.loupe.style.top = `${my - lensH / 2}px`;
            this.loupe.hidden = false;
        }

        setMagnifier(on) {
            this.magnifierOn = !!on;
            if (this.loupe) this.loupe.hidden = !on;
            saveViewPrefs({ magnifier: !!on });
        }

        _bindResize() {
            if (this._resizeCleanup) return;
            let raf = 0;
            const onResize = () => {
                cancelAnimationFrame(raf);
                raf = requestAnimationFrame(() => this._align());
            };
            window.addEventListener('resize', onResize);
            let ro = null;
            if (typeof ResizeObserver !== 'undefined') {
                ro = new ResizeObserver(onResize);
                ro.observe(this.stage);
            }
            this._resizeCleanup = () => {
                cancelAnimationFrame(raf);
                window.removeEventListener('resize', onResize);
                if (ro) ro.disconnect();
            };
        }

        destroy() {
            if (this._listeners) { this._listeners.abort(); this._listeners = null; this.signal = null; }
            if (this.dragAbort) { this.dragAbort.abort(); this.dragAbort = null; }
            if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = null; }
            if (this._resizeCleanup) { this._resizeCleanup(); this._resizeCleanup = null; }
            this.magnifierOn = false;
            if (this.loupe) this.loupe.hidden = true;
        }
    }
    Components.preview = { initPreviewViewer, destroyPreviewViewer, getActivePreviewViewer };
})();
