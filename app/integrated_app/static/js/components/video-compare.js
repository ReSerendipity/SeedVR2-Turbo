/* components/video-compare.js — E4 向后兼容薄壳：视频对比内核已合并到 components/compare.js */
(function () {
    'use strict';
    function getCompare() {
        return (window.SeedVR2Components && window.SeedVR2Components.compare) || null;
    }
    window.initVideoCompareSlider = function (taskId, beforeSrc, afterSrc, containerId, sliderId, afterId) {
        const cmp = getCompare();
        if (!cmp) return null;
        const cId = containerId || 'videoCompareContainer';
        const sId = sliderId || 'videoCompareSlider';
        const aId = afterId || 'videoCompareAfter';
        const before = document.getElementById(cId.replace('Container', '') + 'Before');
        const after = document.getElementById(cId.replace('Container', '') + 'AfterImg');
        // 兼容旧签名 initVideoCompareSlider(taskId, videoSrc)：若传入 beforeSrc/afterSrc 则写入两层源
        if (typeof beforeSrc === 'string' && beforeSrc) {
            if (before) before.src = beforeSrc;
            if (after && typeof afterSrc === 'string' && afterSrc) after.src = afterSrc;
        }
        return cmp.initVideoCompareSlider(cId, sId, aId);
    };
    window.getActiveVideoCompareSlider = function () {
        const cmp = getCompare();
        return cmp ? cmp.getActiveVideoCompareSlider() : null;
    };
})();
