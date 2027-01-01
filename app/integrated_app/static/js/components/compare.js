/* components/compare.js — 统一前后对比内核（E4：图片与视频只换图层实现）
 *
 * 一套 CompareKernel 承载方向 / 缩放 / 平移 / 放大镜 / 键盘 / 工具栏 / 50% 吸附 /
 * AbortController 生命周期；CompareSlider（图片 <img>）与 VideoCompareSlider
 * （视频 <video> + 播放/暂停/时间对齐）仅覆写图层加载与媒体特有能力。
 * 原 components/video-compare.js 保留为向后兼容薄壳（委托到本模块）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { setLoupeLayer, decodeScaledUrl } = Core.dom;
    const { saveViewPrefs } = Core.store;

    let activeCompareSlider = null;
    let activeVideoCompareSlider = null;

    function getActiveCompareSlider() { return activeCompareSlider; }
    function getActiveVideoCompareSlider() { return activeVideoCompareSlider; }

    function destroyCompareSlider() {
        if (activeCompareSlider) {
            try { activeCompareSlider.destroy(); } catch (e) { /* ignore */ }
            activeCompareSlider = null;
        }
    }
    function destroyVideoCompareSlider() {
        if (activeVideoCompareSlider) {
            try { activeVideoCompareSlider.destroy(); } catch (e) { /* ignore */ }
            activeVideoCompareSlider = null;
        }
    }

    /** 单一对比内核：所有共享交互在此实现一次。 */
    class CompareKernel {
        constructor(containerId, sliderId, afterId, opts = {}) {
            this.container = document.getElementById(containerId);
            this.slider = document.getElementById(sliderId);
            this.afterEl = document.getElementById(afterId);
            if (!this.container || !this.slider || !this.afterEl) return;

            this.opts = opts;
            this._listeners = new AbortController();
            this.signal = this._listeners.signal;
            this.viewport = this.container.parentElement;
            this.mode = 'horizontal';
            this.position = 0.5;
            this.fitMag = 1;
            this.mag = 1;
            this.oneToOneMag = 4;
            this.tx = 0; this.ty = 0;
            this.isDragging = false;
            this.dragMode = null;
            this.dragAbort = null;
            this.snapThreshold = 0.03;
            this.rafId = null;
            this._alignCleanup = null;
            this.magnifierOn = false;
            this.natW = 0; this.natH = 0;
            this.beforeSrc = ''; this.afterSrc = '';
            this.hudId = opts.hudId || 'compareHud';
            this.zoomLabelId = opts.zoomLabelId || 'compareZoomLabel';
            this.loupeId = opts.loupeId || null;
            this.loupe = opts.loupeId ? document.getElementById(opts.loupeId) : null;
            this._loupeDisposed = false;
            this._loupeGen = 0;
            this._loupeObjectUrls = null;
            this._loupePreparedKey = '';
            this._hasAligned = false;
            this.mgBefore = this.loupe ? this.loupe.querySelector('.mg-before') : null;
            this.mgAfter = this.loupe ? this.loupe.querySelector('.mg-after') : null;

            this._initState();
            this._bindDrag();
            this._bindZoom();
            this._bindKeyboard();
            this._bindDoubleClick();
            this._bindToolbar();
            if (this.loupe) this._bindMagnifier();
            this._bindMediaLoad();
        }

        _initState() {
            this.container.classList.remove('vertical');
            this.afterEl.style.clipPath = 'inset(0 0 0 50%)';
            this._updateSliderUI(0.5);
        }

        _applyTransform() {
            const cw = this.container.offsetWidth, ch = this.container.offsetHeight;
            const vpW = this.viewport.clientWidth, vpH = this.viewport.clientHeight;
            const baseL = this.container.offsetLeft, baseT = this.container.offsetTop;
            const contentW = cw * this.mag, contentH = ch * this.mag;
            if (contentW <= vpW) this.tx = (vpW - contentW) / 2 - baseL;
            else this.tx = Math.min(0, Math.max(vpW - contentW - baseL, this.tx));
            if (contentH <= vpH) this.ty = (vpH - contentH) / 2 - baseT;
            else this.ty = Math.min(0, Math.max(vpH - contentH - baseT, this.ty));
            this.container.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.mag})`;
            this._syncLabel();
        }

        _syncLabel() {
            const pct = Math.round(this.mag / this.oneToOneMag * 100);
            const label = document.getElementById(this.zoomLabelId);
            if (label) label.textContent = pct + '%';
            const hud = document.getElementById(this.hudId);
            if (hud) hud.textContent = pct + '%';
        }

        _fit() { this.mag = this.fitMag; this.tx = 0; this.ty = 0; this._applyTransform(); }
        _oneToOne() { this.mag = this.oneToOneMag; this._applyTransform(); }
        _resetView() { this._fit(); this._updateSliderUI(0.5); }

        _applyMag(newMag, cx, cy) {
            const vp = this.viewport.getBoundingClientRect();
            const oldS = this.mag;
            if (cx === undefined) { cx = vp.left + vp.width / 2; cy = vp.top + vp.height / 2; }
            const px = (cx - vp.left - this.container.offsetLeft - this.tx) / oldS;
            const py = (cy - vp.top - this.container.offsetTop - this.ty) / oldS;
            this.mag = Math.min(8, Math.max(Math.min(this.fitMag * 0.4, 0.5), newMag));
            this.tx = (cx - vp.left) - px * this.mag - this.container.offsetLeft;
            this.ty = (cy - vp.top) - py * this.mag - this.container.offsetTop;
            this._applyTransform();
        }

        _updateSliderUI(pos) {
            this.position = Math.max(0, Math.min(1, pos));
            if (this.mode === 'horizontal') {
                const w = this.container.offsetWidth;
                this.slider.style.transform = `translateX(${this.position * w}px)`;
                this.afterEl.style.clipPath = `inset(0 0 0 ${this.position * 100}%)`;
            } else {
                const h = this.container.offsetHeight;
                this.slider.style.transform = `translateY(${this.position * h}px)`;
                this.afterEl.style.clipPath = `inset(0 0 ${this.position * 100}% 0)`;
            }
        }

        _setPositionFromEvent(clientX, clientY) {
            const rect = this.container.getBoundingClientRect();
            let pos = this.mode === 'horizontal'
                ? (clientX - rect.left) / Math.max(1, rect.width)
                : (clientY - rect.top) / Math.max(1, rect.height);
            if (Math.abs(pos - 0.5) < this.snapThreshold) pos = 0.5;
            this._updateSliderUI(pos);
        }

        _bindDrag() {
            const onStart = (clientX, clientY, mode) => {
                this.isDragging = true;
                this.dragMode = mode;
                this.container.classList.add('no-transition');
                this.slider.classList.remove('snapping');
                this.slider.classList.add('is-dragging');
                if (mode === 'pan') this.container.classList.add('panning');
                if (this.dragAbort) this.dragAbort.abort();
                this.dragAbort = new AbortController();
                const sig = this.dragAbort.signal;
                const startTx = this.tx, startTy = this.ty;
                const onMove = (e) => {
                    if (!this.isDragging) return;
                    e.preventDefault();
                    const cx = e.touches ? e.touches[0].clientX : e.clientX;
                    const cy = e.touches ? e.touches[0].clientY : e.clientY;
                    if (!this.rafId) {
                        this.rafId = requestAnimationFrame(() => {
                            if (this.dragMode === 'div') this._setPositionFromEvent(cx, cy);
                            else {
                                this.tx = startTx + (cx - clientX);
                                this.ty = startTy + (cy - clientY);
                                this._applyTransform();
                            }
                            this.rafId = null;
                        });
                    }
                };
                const onEnd = () => {
                    this.isDragging = false;
                    this.dragMode = null;
                    this.container.classList.remove('no-transition', 'panning');
                    this.slider.classList.remove('is-dragging');
                    if (this.dragAbort) { this.dragAbort.abort(); this.dragAbort = null; }
                    if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = null; }
                };
                document.addEventListener('mousemove', onMove, { signal: sig });
                document.addEventListener('mouseup', onEnd, { signal: sig });
                document.addEventListener('touchmove', onMove, { signal: sig, passive: false });
                document.addEventListener('touchend', onEnd, { signal: sig });
                if (mode === 'div') this._setPositionFromEvent(clientX, clientY);
            };
            this.slider.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); onStart(e.clientX, e.clientY, 'div'); }, { signal: this.signal });
            this.slider.addEventListener('touchstart', (e) => { if (e.touches.length === 1) { e.stopPropagation(); onStart(e.touches[0].clientX, e.touches[0].clientY, 'div'); } }, { passive: true, signal: this.signal });
            this.container.addEventListener('mousedown', (e) => { if (e.button !== 0) return; e.preventDefault(); onStart(e.clientX, e.clientY, this.mag > this.fitMag * 1.02 ? 'pan' : 'div'); }, { signal: this.signal });
            this.container.addEventListener('touchstart', (e) => { if (e.touches.length === 1) onStart(e.touches[0].clientX, e.touches[0].clientY, this.mag > this.fitMag * 1.02 ? 'pan' : 'div'); }, { passive: true, signal: this.signal });
        }

        _bindZoom() {
            this.viewport.addEventListener('wheel', (e) => {
                e.preventDefault();
                this._applyMag(this.mag * (e.deltaY < 0 ? 1.18 : 1 / 1.18), e.clientX, e.clientY);
            }, { passive: false, signal: this.signal });
            let lastTouchDist = 0;
            this.viewport.addEventListener('touchstart', (e) => {
                if (e.touches.length === 2) {
                    const dx = e.touches[0].clientX - e.touches[1].clientX;
                    const dy = e.touches[0].clientY - e.touches[1].clientY;
                    lastTouchDist = Math.sqrt(dx * dx + dy * dy);
                }
            }, { passive: true, signal: this.signal });
            this.viewport.addEventListener('touchmove', (e) => {
                if (e.touches.length === 2) {
                    e.preventDefault();
                    const dx = e.touches[0].clientX - e.touches[1].clientX;
                    const dy = e.touches[0].clientY - e.touches[1].clientY;
                    const dist = Math.sqrt(dx * dx + dy * dy);
                    if (lastTouchDist > 0) this._applyMag(this.mag * (dist / lastTouchDist));
                    lastTouchDist = dist;
                }
            }, { passive: false, signal: this.signal });
            this.viewport.addEventListener('touchend', () => { lastTouchDist = 0; }, { passive: true, signal: this.signal });
        }

        _bindKeyboard() {
            this.viewport.addEventListener('keydown', (e) => {
                const STEP = 60;
                switch (e.key) {
                    case 'ArrowLeft': e.preventDefault(); this.tx += STEP; this._applyTransform(); break;
                    case 'ArrowRight': e.preventDefault(); this.tx -= STEP; this._applyTransform(); break;
                    case 'ArrowUp': e.preventDefault(); this.ty += STEP; this._applyTransform(); break;
                    case 'ArrowDown': e.preventDefault(); this.ty -= STEP; this._applyTransform(); break;
                    case '+': case '=': e.preventDefault(); this._applyMag(this.mag * 1.18); break;
                    case '-': case '_': e.preventDefault(); this._applyMag(this.mag / 1.18); break;
                    case 'f': case 'F': e.preventDefault(); this._fit(); break;
                    case 'Home': e.preventDefault(); this._resetView(); break;
                    case '0': e.preventDefault(); this._oneToOne(); break;
                    case 'h': case 'H': e.preventDefault(); this.setMode('horizontal'); break;
                    case 'v': case 'V': e.preventDefault(); this.setMode('vertical'); break;
                    case 'End': e.preventDefault(); this._updateSliderUI(1); break;
                    case ' ': if (this._togglePlay) { e.preventDefault(); this._togglePlay(); } break;
                }
            }, { signal: this.signal });
        }

        _bindDoubleClick() {
            this.viewport.addEventListener('dblclick', () => {
                if (this.mag > this.fitMag * 1.02) this._fit();
                else this._oneToOne();
            }, { signal: this.signal });
        }

        _bindToolbar() {
            const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn, { signal: this.signal }); };
            bind('btnCompareHorizontal', () => this.setMode('horizontal'));
            bind('btnCompareVertical', () => this.setMode('vertical'));
            bind('btnCompareZoomIn', () => this._applyMag(this.mag * 1.18));
            bind('btnCompareZoomOut', () => this._applyMag(this.mag / 1.18));
            bind('btnCompareFit', () => this._fit());
            bind('btnCompareReset', () => this._resetView());
            bind(this.zoomLabelId, () => this._oneToOne());
        }

        setMode(mode) {
            this.mode = mode;
            const btnH = document.getElementById('btnCompareHorizontal');
            const btnV = document.getElementById('btnCompareVertical');
            if (btnH) btnH.classList.toggle('active', mode === 'horizontal');
            if (btnV) btnV.classList.toggle('active', mode === 'vertical');
            if (mode === 'vertical') {
                this.container.classList.add('vertical');
                const icon = this.slider.querySelector('i');
                if (icon) icon.className = 'bi bi-arrows-expand-vertical';
            } else {
                this.container.classList.remove('vertical');
                const icon = this.slider.querySelector('i');
                if (icon) icon.className = 'bi bi-arrows';
            }
            this._updateSliderUI(this.position);
            saveViewPrefs({ dir: mode });
        }

        _bindMagnifier() {
            this.viewport.addEventListener('mousemove', (e) => this._updateMagnifier(e), { signal: this.signal });
            this.viewport.addEventListener('mouseleave', () => { if (this.loupe) this.loupe.hidden = true; }, { signal: this.signal });
        }

        _updateMagnifier(e) {
            if (!this.magnifierOn || !this.loupe) return;
            const r = this.viewport.getBoundingClientRect();
            const mx = e.clientX - r.left, my = e.clientY - r.top;
            const lensW = this.loupe.clientWidth || 190, lensH = this.loupe.clientHeight || 190;
            const baseL = this.container.offsetLeft, baseT = this.container.offsetTop;
            const imgX = (mx - baseL - this.tx) / this.mag;
            const imgY = (my - baseT - this.ty) / this.mag;
            const w = this.container.offsetWidth, h = this.container.offsetHeight;
            const nx = imgX / w * this.natW, ny = imgY / h * this.natH;
            const dispScale = (this.mag / this.oneToOneMag) * 2;
            // §8.13：前后两层各自独立缩放比例（一层预缩放失败回退原图时另一层取景仍准确）
            const bRx = this.loupeBeforeRatioX || 1, bRy = this.loupeBeforeRatioY || 1;
            const aRx = this.loupeAfterRatioX || 1, aRy = this.loupeAfterRatioY || 1;
            const bSrc = this.loupeBeforeSrc || this.beforeSrc;
            const aSrc = this.loupeAfterSrc || this.afterSrc;
            if (this.mgBefore) setLoupeLayer(this.mgBefore, bSrc, this.natW * bRx, this.natH * bRy, dispScale, nx * bRx, ny * bRy, lensW, lensH);
            if (this.mgAfter) {
                setLoupeLayer(this.mgAfter, aSrc, this.natW * aRx, this.natH * aRy, dispScale, nx * aRx, ny * aRy, lensW, lensH);
                this.mgAfter.style.clipPath = this.mode === 'horizontal'
                    ? `inset(0 0 0 ${this.position * 100}%)`
                    : `inset(${this.position * 100}% 0 0 0)`;
            }
            this.loupe.style.left = `${mx - lensW / 2}px`;
            this.loupe.style.top = `${my - lensH / 2}px`;
            this.loupe.hidden = false;
        }

        setMagnifier(on) {
            this.magnifierOn = !!on;
            if (this.loupe) this.loupe.hidden = !on;
            saveViewPrefs({ magnifier: !!on });
        }

        /** 由子类覆写：绑定图层加载与自然尺寸对齐。 */
        _bindMediaLoad() {}

        /** 对齐完成后统一计算容器尺寸与 1:1 倍率。 */
        _alignToRatio(natW, natH, beforeSrc, afterSrc) {
            const ratio = natW / natH;
            if (!ratio || !isFinite(ratio)) return;
            const vpRect = this.viewport.getBoundingClientRect();
            const maxW = Math.max(200, vpRect.width - 8);
            const maxH = Math.max(200, vpRect.height - 8);
            let w = maxW, h = w / ratio;
            if (h > maxH) { h = maxH; w = h * ratio; }
            this.container.style.aspectRatio = `${ratio}`;
            this.container.style.width = `${w}px`;
            this.container.classList.add('is-aligned');
            this.fitMag = 1;
            this.oneToOneMag = Math.max(1, natW / w);
            this.natW = natW; this.natH = natH;
            this.beforeSrc = beforeSrc; this.afterSrc = afterSrc;
            // 首次对齐进入 fit；后续 resize 对齐保留用户当前缩放和平移
            if (!this._hasAligned) {
                this._fit();
                this._hasAligned = true;
            } else {
                this._applyTransform();
            }
            requestAnimationFrame(() => { if (!this._loupeDisposed) { this._updateSliderUI(this.position); this._applyTransform(); } });
            // 大图放大镜预缩放仅在源 URL 变化时执行一次（resize 不重复生成）
            const key = String(beforeSrc) + '\n' + String(afterSrc);
            if (this.loupeId && decodeScaledUrl && Math.max(natW, natH) > 4096 && key !== this._loupePreparedKey) {
                this._loupePreparedKey = key;
                this._prepareLoupeSources(natW, natH, beforeSrc, afterSrc);
            }
        }

        _watchResize() {
            if (this._alignCleanup) return;
            let raf = 0;
            const onResize = () => {
                cancelAnimationFrame(raf);
                raf = requestAnimationFrame(() => this._tryAlign && this._tryAlign());
            };
            window.addEventListener('resize', onResize);
            let ro = null;
            if (typeof ResizeObserver !== 'undefined') {
                ro = new ResizeObserver(onResize);
                ro.observe(this.viewport);
            }
            this._alignCleanup = () => {
                cancelAnimationFrame(raf);
                window.removeEventListener('resize', onResize);
                if (ro) ro.disconnect();
            };
        }

        /** §8.13：为放大镜并行准备无损预缩放源；代数令牌防乱序与销毁后写入，替换前先清理旧 URL。 */
        async _prepareLoupeSources(natW, natH, beforeSrc, afterSrc) {
            const gen = ++this._loupeGen;
            const revokeList = (urls) => {
                Array.from(new Set(urls || [])).forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) {} });
            };
            const [b, a] = await Promise.all([
                decodeScaledUrl(beforeSrc, natW, natH),
                decodeScaledUrl(afterSrc, natW, natH),
            ]);
            const newUrls = [b, a].filter((x) => x.scaled).map((x) => x.url);
            if (this._loupeDisposed || gen !== this._loupeGen) {
                revokeList(newUrls);
                return;
            }
            const oldUrls = this._loupeObjectUrls || [];
            this.loupeBeforeSrc = b.url;
            this.loupeAfterSrc = a.url;
            this.loupeBeforeRatioX = b.scaled ? b.width / natW : 1;
            this.loupeBeforeRatioY = b.scaled ? b.height / natH : 1;
            this.loupeAfterRatioX = a.scaled ? a.width / natW : 1;
            this.loupeAfterRatioY = a.scaled ? a.height / natH : 1;
            this._loupeObjectUrls = newUrls;
            // 仅释放不再被新图层引用的旧 blob URL
            revokeList(oldUrls.filter((u) => !newUrls.includes(u)));
        }

        destroy() {
            this._loupeDisposed = true;
            this._loupeGen += 1;
            this._loupePreparedKey = '';
            if (this._listeners) { this._listeners.abort(); this._listeners = null; this.signal = null; }
            if (this.dragAbort) { this.dragAbort.abort(); this.dragAbort = null; }
            if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = null; }
            if (this._alignCleanup) { this._alignCleanup(); this._alignCleanup = null; }
            this._tryAlign = null;
            if (this._loupeObjectUrls) {
                this._loupeObjectUrls.forEach((url) => URL.revokeObjectURL(url));
                this._loupeObjectUrls = null;
            }
        }
    }

    /** 图片对比：两层 <img> + 放大镜。 */
    class CompareSlider extends CompareKernel {
        constructor(containerId, sliderId, afterId) {
            super(containerId, sliderId, afterId, { loupeId: 'compareMagnifier' });
        }
        _bindMediaLoad() {
            const beforeImg = document.getElementById('compareBefore');
            const afterImg = document.getElementById('compareAfterImg');
            this.container.classList.remove('is-aligned');
            this.container.style.aspectRatio = '';
            this.container.style.width = '';
            this.container.style.height = '';
            this.container.style.minHeight = '';
            this.container.style.transform = '';
            this._tryAlign = () => {
                const bOK = beforeImg && beforeImg.complete && beforeImg.naturalWidth > 0;
                const aOK = afterImg && afterImg.complete && afterImg.naturalWidth > 0;
                if (!bOK || !aOK) return;
                this._alignToRatio(beforeImg.naturalWidth, beforeImg.naturalHeight, beforeImg.src, afterImg.src);
            };
            [beforeImg, afterImg].forEach((img) => {
                if (!img) return;
                const onReady = () => this._tryAlign && this._tryAlign();
                if (img.complete && img.naturalWidth > 0) onReady();
                else {
                    img.addEventListener('load', onReady, { signal: this.signal });
                    img.addEventListener('error', onReady, { signal: this.signal });
                }
            });
            this._watchResize();
        }
    }

    /** 视频对比：两层 <video> + 播放/暂停/时间对齐（P1-1 + §5.6）。 */
    class VideoCompareSlider extends CompareKernel {
        constructor(containerId, sliderId, afterId) {
            super(containerId, sliderId, afterId, { hudId: 'videoCompareHud', zoomLabelId: 'videoCompareZoomLabel' });
            this.beforeVideo = document.getElementById('videoCompareBefore');
            this.afterVideo = document.getElementById('videoCompareAfterImg');
            // 两侧同步播放/暂停与 seek 对齐（误差 > 40ms 强制追平慢的一侧）
            this._bindVideoSync();
        }
        _bindMediaLoad() {
            const before = document.getElementById('videoCompareBefore');
            const after = document.getElementById('videoCompareAfterImg');
            this.container.classList.remove('is-aligned');
            this.container.style.aspectRatio = '';
            this.container.style.width = '';
            this.container.style.height = '';
            this.container.style.transform = '';
            this._tryAlign = () => {
                const b = before && before.videoWidth > 0;
                const a = after && after.videoWidth > 0;
                if (!b || !a) return;
                this._alignToRatio(before.videoWidth, before.videoHeight, before.currentSrc || before.src, after.currentSrc || after.src);
            };
            [before, after].forEach((v) => {
                if (!v) return;
                const onReady = () => this._tryAlign && this._tryAlign();
                if (v.readyState >= 1 && v.videoWidth > 0) onReady();
                else v.addEventListener('loadedmetadata', onReady, { signal: this.signal });
                v.addEventListener('error', () => console.error('对比视频加载失败'), { signal: this.signal });
            });
            this._watchResize();
        }
        _bindVideoSync() {
            if (!this.beforeVideo || !this.afterVideo) return;
            const b = this.beforeVideo, a = this.afterVideo;
            b.addEventListener('play', () => { if (a.paused) a.play().catch(() => {}); }, { signal: this.signal });
            a.addEventListener('play', () => { if (b.paused) b.play().catch(() => {}); }, { signal: this.signal });
            b.addEventListener('pause', () => { if (!a.paused) a.pause(); }, { signal: this.signal });
            a.addEventListener('pause', () => { if (!b.paused) b.pause(); }, { signal: this.signal });
            // 时间对齐：timeupdate 误差 > 40ms 时追平，避免两侧音画/帧漂移
            const syncTime = (src, dst) => {
                if (Math.abs(src.currentTime - dst.currentTime) > 0.04) {
                    try { dst.currentTime = src.currentTime; } catch (e) { /* 元数据未就绪忽略 */ }
                }
            };
            b.addEventListener('timeupdate', () => syncTime(b, a), { signal: this.signal });
            a.addEventListener('timeupdate', () => syncTime(a, b), { signal: this.signal });
        }
        _togglePlay() {
            if (!this.beforeVideo) return;
            const playing = !this.beforeVideo.paused;
            [this.beforeVideo, this.afterVideo].forEach((v) => {
                if (!v) return;
                if (playing) v.pause(); else v.play().catch(() => {});
            });
        }
    }

    function initCompareSlider(containerId, sliderId, afterId) {
        destroyCompareSlider();
        activeCompareSlider = new CompareSlider(containerId, sliderId, afterId);
        return activeCompareSlider;
    }

    function initVideoCompareSlider(containerId, sliderId, afterId) {
        destroyVideoCompareSlider();
        activeVideoCompareSlider = new VideoCompareSlider(containerId, sliderId, afterId);
        return activeVideoCompareSlider;
    }

    Components.compare = {
        initCompareSlider, destroyCompareSlider, getActiveCompareSlider,
        initVideoCompareSlider, destroyVideoCompareSlider, getActiveVideoCompareSlider,
        CompareKernel, CompareSlider, VideoCompareSlider,
    };
})();
