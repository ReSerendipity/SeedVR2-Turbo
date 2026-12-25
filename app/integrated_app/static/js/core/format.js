/* core/format.js — 文件大小 / 时间戳 / 运行时长格式化（单一实现）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;

    // ===== 工具函数 =====
    /**
     * @function formatFileSize
     * @description 格式化文件大小为易读的字符串（B/KB/MB/GB/TB）
     * @param {number} bytes - 文件大小（字节）
     * @returns {string} 格式化后的文件大小字符串
     */
    function formatFileSize(bytes) {
        bytes = Number(bytes);
        if (!Number.isFinite(bytes) || bytes < 0) return '--';
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    /**
     * @function formatTimestamp
     * @description 格式化ISO时间戳为本地化的日期时间字符串
     * @param {string} isoString - ISO格式的时间字符串
     * @returns {string} 本地化的日期时间字符串
     */
    function formatTimestamp(isoString) {
        if (!isoString) return '--';
        try {
            const date = new Date(isoString);
            if (Number.isNaN(date.getTime())) return String(isoString);
            const localeMap = { zh: 'zh-CN', 'zh-TW': 'zh-TW', en: 'en-US', ja: 'ja-JP', fr: 'fr-FR' };
            const currentLocale = window.__LOCALE__ || 'zh';
            return date.toLocaleString(localeMap[currentLocale] || 'zh-CN', {
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
            });
        } catch {
            return isoString;
        }
    }

    /**
     * @function formatUptime
     * @description 格式化运行时间（秒）为天/时/分/秒格式
     * @param {number} seconds - 运行时间（秒）
     * @returns {string} 格式化后的运行时间字符串
     */
    function formatUptime(seconds) {
        if (!seconds || seconds < 0) return '--';
        const days = Math.floor(seconds / 86400);
        const hours = Math.floor((seconds % 86400) / 3600);
        const mins = Math.floor((seconds % 3600) / 60);
        const secs = Math.floor(seconds % 60);

        const parts = [];
        if (days > 0) parts.push(`${days}${t('time.day')}`);
        if (hours > 0) parts.push(`${hours}${t('time.hour')}`);
        if (mins > 0) parts.push(`${mins}${t('time.minute')}`);
        parts.push(`${secs}${t('time.second')}`);
        return parts.join(' ');
    }

    /**
     * @function formatDuration
     * @description 格式化预估持续时间（秒）为易读格式（秒/分/小时）
     * @param {number} seconds - 持续时间（秒）
     * @returns {string} 格式化后的持续时间字符串
     */
    function formatDuration(seconds) {
        if (seconds < 60) return `${Math.round(seconds)}${t('time.second')}`;
        if (seconds < 3600) return `${Math.round(seconds / 60)}${t('time.minute')}`;
        return `${(seconds / 3600).toFixed(1)}${t('time.hour')}`;
    }

    /**
     * @function formatBytesShort
     * @description 历史统计卡片用的紧凑字节格式（<100 保留 1 位小数，其余取整；0 显示 0 B）。
     *              E1 统一：原 pages/history.js 的 formatBytes 迁入此处，页面不再各带一份。
     * @param {number} bytes
     * @returns {string}
     */
    function formatBytesShort(bytes) {
        if (!bytes || bytes <= 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let v = bytes, i = 0;
        while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
        return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
    }

    /**
     * @function formatBytesCompact
     * @description 下载管理页用的字节格式（空值显示破折号；>=10 取整，否则 1 位小数）。
     *              E1 统一：原 pages/downloads.js 的 humanSize 迁入此处。
     * @param {number} bytes
     * @returns {string}
     */
    function formatBytesCompact(bytes) {
        if (!bytes) return '—';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let i = 0, value = bytes;
        while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
        return value.toFixed(value >= 10 || i === 0 ? 0 : 1) + ' ' + units[i];
    }

    Core.format = {
        formatFileSize, formatTimestamp, formatUptime, formatDuration,
        formatBytesShort, formatBytesCompact,
    };
})();
