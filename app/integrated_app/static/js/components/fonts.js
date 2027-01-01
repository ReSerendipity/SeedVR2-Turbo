/* components/fonts.js — 标题字体切换（14 种免费开源字体；按选中字体族按需加载 Google Fonts）
 * 不再一次性注入 14 个字体族（含多个 CJK 大字库），避免打开菜单即触发数十 MB 字体请求；
 * 菜单打开只展示，悬停/点击具体条目时才加载该字体族，并对挂起请求做 8s 超时重试。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const t = Core.i18n.t;
    const esc = Core.dom.escapeHtml;

    // 按需注入的 Google Fonts 基址；具体 family= 参数按用户选中的字体族追加（CSP 门禁绑定此常量）
    const WEBFONT_CSS = 'https://fonts.googleapis.com/css2?';
    const FONT_TIMEOUT_MS = 8000;

    const FONTS = [
        { g: 'common.font_group_modern', items: [
            { n: '思源黑体', f: '"Noto Sans SC",sans-serif', d: '现代简洁 · 默认', q: 'family=Noto+Sans+SC:wght@400;500;700' },
            { n: '思源宋体', f: '"Noto Serif SC",serif', d: '优雅衬线', q: 'family=Noto+Serif+SC:wght@400;600;700' },
            { n: '站酷小薇', f: '"ZCOOL XiaoWei",serif', d: '文艺手写', q: 'family=ZCOOL+XiaoWei' },
            { n: '站酷庆科黄油体', f: '"ZCOOL QingKe HuangYou",sans-serif', d: '圆润趣味', q: 'family=ZCOOL+QingKe+HuangYou' },
            { n: '站酷快乐体', f: '"ZCOOL KuaiLe",sans-serif', d: '活泼可爱', q: 'family=ZCOOL+KuaiLe' },
        ]},
        { g: 'common.font_group_calligraphy', items: [
            { n: '马善政楷书', f: '"Ma Shan Zheng",cursive', d: '毛笔楷书', q: 'family=Ma+Shan+Zheng' },
            { n: '龙藏手书', f: '"Long Cang",cursive', d: '手写行书', q: 'family=Long+Cang' },
            { n: '志莽行书', f: '"Zhi Mang Xing",cursive', d: '洒脱行书', q: 'family=Zhi+Mang+Xing' },
            { n: '柳建茂草书', f: '"Liu Jian Mao Cao",cursive', d: '狂草艺术', q: 'family=Liu+Jian+Mao+Cao' },
        ]},
        { g: 'common.font_group_western', items: [
            { n: 'Playfair Display', f: '"Playfair Display",serif', d: '优雅衬线', q: 'family=Playfair+Display:wght@400;600' },
            { n: 'Cinzel', f: '"Cinzel",serif', d: '古典罗马', q: 'family=Cinzel:wght@400;600' },
            { n: 'Great Vibes', f: '"Great Vibes",cursive', d: '花体手写', q: 'family=Great+Vibes' },
            { n: 'Pacifico', f: '"Pacifico",cursive', d: '复古圆润', q: 'family=Pacifico' },
            { n: 'Dancing Script', f: '"Dancing Script",cursive', d: '流畅手写', q: 'family=Dancing+Script:wght@400;600' },
        ]}
    ];
    const menu = document.getElementById('fontMenu');
    const btn = document.getElementById('btnFontSwitch');
    if (!menu || !btn) return;

    const loaded = new Set();
    const pending = new Map();
    let warnedFailed = false;

    function ensureFontFamily(item) {
        if (!item || !item.q || loaded.has(item.q) || pending.has(item.q)) return;
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = WEBFONT_CSS + item.q + '&display=swap';
        link.dataset.svFontFamily = item.q;
        const timer = setTimeout(() => {
            pending.delete(item.q);
            if (link.parentNode) link.parentNode.removeChild(link);
        }, FONT_TIMEOUT_MS);
        link.onload = () => {
            clearTimeout(timer);
            pending.delete(item.q);
            loaded.add(item.q);
        };
        link.onerror = () => {
            clearTimeout(timer);
            pending.delete(item.q);
            if (link.parentNode) link.parentNode.removeChild(link);
            if (!warnedFailed && window.SeedVR2 && SeedVR2.toast) {
                warnedFailed = true;
                SeedVR2.toast(SeedVR2.t('common.font_load_failed'), 'warning', 8000);
            }
        };
        pending.set(item.q, link);
        document.head.appendChild(link);
    }

    function curFont() { try { return localStorage.getItem('sv-font') || ''; } catch (e) { return ''; } }

    function build() {
        menu.innerHTML = '';
        FONTS.forEach((grp) => {
            const g = document.createElement('div');
            g.className = 'sv-font-group';
            g.textContent = t(grp.g);
            menu.appendChild(g);
            grp.items.forEach((f) => {
                const b = document.createElement('button');
                b.className = 'sv-font-item';
                b.setAttribute('role', 'menuitem');
                b.type = 'button';
                b.style.fontFamily = f.f;
                b.dataset.f = f.f;
                b.innerHTML = esc(f.n) + '<span class="fd">' + esc(f.d) + '</span><span class="fg">' + esc(f.f) + '</span>';
                b.addEventListener('mouseenter', () => ensureFontFamily(f), { once: true });
                b.addEventListener('click', () => apply(f));
                menu.appendChild(b);
            });
        });
        sync();
    }

    function apply(f) {
        const item = FONTS.flatMap((g) => g.items).find((x) => x.f === f.f);
        if (item) ensureFontFamily(item);
        document.documentElement.style.setProperty('--sv-font-display', f.f);
        try { localStorage.setItem('sv-font', f.f); } catch (e) { /* ignore */ }
        sync();
    }

    function sync() {
        const cur = curFont();
        menu.querySelectorAll('.sv-font-item').forEach((b) => {
            b.classList.toggle('active', b.dataset.f === cur);
        });
    }

    function restore() {
        const saved = curFont();
        const item = FONTS.flatMap((g) => g.items).find((x) => x.f === saved);
        if (item) {
            ensureFontFamily(item);
            document.documentElement.style.setProperty('--sv-font-display', saved);
        }
        sync();
    }

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const lm = document.getElementById('localeMenu');
        if (lm) lm.classList.remove('show');
        menu.classList.toggle('show');
        btn.setAttribute('aria-expanded', menu.classList.contains('show') ? 'true' : 'false');
    });
    document.addEventListener('click', (e) => {
        if (!e.target.closest('#fontDropdown')) {
            menu.classList.remove('show');
            btn.setAttribute('aria-expanded', 'false');
        }
    });
    build();
    restore();
})();
