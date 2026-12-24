/* components/fonts.js — 标题字体切换（14 种免费开源字体；样式表按需注入）
 * E2：自 app.js 末尾原样拆出；顺带修正原顶层 IIFE 误用未定义 t() 的潜在 ReferenceError（改走 SeedVR2.t）。
 */
/* ===== 标题字体切换（14 种免费开源字体，Google Fonts / SIL OFL / Apache 2.0） ===== */
(function () {
    /**
     * 装饰字体样式表**按需注入**，不再写在 base.html 里阻塞页面。
     * 默认界面字体（DM Sans / Instrument Serif）由本地 /static/fonts/fonts.css 提供，
     * 所以这条外链缺席时界面依然正常；只有用户主动选装饰字体才需要它。
     * 根因：外链一旦网络挂起（弱网 / 该域名不可达），阻塞式 <link> 会让整页
     * 连 DOMContentLoaded 都等不到——实测 >30s，正常时 load 仅 176ms。
     */
    var WEBFONT_CSS = 'https://fonts.googleapis.com/css2'
        + '?family=Noto+Sans+SC:wght@400;500;700'
        + '&family=Noto+Serif+SC:wght@400;600;700'
        + '&family=Ma+Shan+Zheng&family=ZCOOL+XiaoWei&family=ZCOOL+QingKe+HuangYou&family=ZCOOL+KuaiLe'
        + '&family=Long+Cang&family=Liu+Jian+Mao+Cao&family=Zhi+Mang+Xing'
        + '&family=Playfair+Display:wght@400;600&family=Cinzel:wght@400;600'
        + '&family=Great+Vibes&family=Pacifico&family=Dancing+Script:wght@400;600'
        + '&display=swap';
    // idle → loading → loaded | failed；failed 允许用户再次打开菜单时重试
    var webfontState = 'idle';

    function ensureWebfonts() {
        if (webfontState === 'loading' || webfontState === 'loaded') return;
        webfontState = 'loading';
        var link = document.createElement('link');
        link.rel = 'stylesheet';
        link.id = 'sv-webfont-css';
        link.href = WEBFONT_CSS;
        link.onload = function () { webfontState = 'loaded'; };
        link.onerror = function () {
            webfontState = 'failed';
            if (link.parentNode) link.parentNode.removeChild(link);
            // 如实告知：不静默退回系统字体，否则用户以为「选了没反应」= 假功能
            if (window.SeedVR2 && SeedVR2.toast) {
                SeedVR2.toast(SeedVR2.t('common.font_load_failed'), 'warning', 8000);
            }
        };
        document.head.appendChild(link);
    }

    var FONTS = [
        { g: '中文现代', items: [
            { n: '思源黑体', f: '"Noto Sans SC",sans-serif', d: '现代简洁 · 默认' },
            { n: '思源宋体', f: '"Noto Serif SC",serif', d: '优雅衬线' },
            { n: '站酷小薇', f: '"ZCOOL XiaoWei",serif', d: '文艺手写' },
            { n: '站酷庆科黄油体', f: '"ZCOOL QingKe HuangYou",sans-serif', d: '圆润趣味' },
            { n: '站酷快乐体', f: '"ZCOOL KuaiLe",sans-serif', d: '活泼可爱' }
        ]},
        { g: '中文书法', items: [
            { n: '马善政楷书', f: '"Ma Shan Zheng",cursive', d: '毛笔楷书' },
            { n: '龙藏手书', f: '"Long Cang",cursive', d: '手写行书' },
            { n: '志莽行书', f: '"Zhi Mang Xing",cursive', d: '洒脱行书' },
            { n: '柳建茂草书', f: '"Liu Jian Mao Cao",cursive', d: '狂草艺术' }
        ]},
        { g: '西文艺术', items: [
            { n: 'Playfair Display', f: '"Playfair Display",serif', d: '优雅衬线' },
            { n: 'Cinzel', f: '"Cinzel",serif', d: '古典罗马' },
            { n: 'Great Vibes', f: '"Great Vibes",cursive', d: '花体手写' },
            { n: 'Pacifico', f: '"Pacifico",cursive', d: '复古圆润' },
            { n: 'Dancing Script', f: '"Dancing Script",cursive', d: '流畅手写' }
        ]}
    ];
    var menu = document.getElementById('fontMenu');
    var btn = document.getElementById('btnFontSwitch');
    if (!menu || !btn) return;

    function curFont() { try { return localStorage.getItem('sv-font') || ''; } catch (e) { return ''; } }

    function build() {
        menu.innerHTML = '';
        FONTS.forEach(function (grp) {
            var g = document.createElement('div');
            g.className = 'sv-font-group';
            g.textContent = grp.g;
            menu.appendChild(g);
            grp.items.forEach(function (f) {
                var b = document.createElement('button');
                b.className = 'sv-font-item';
                b.setAttribute('role', 'menuitem');
                b.type = 'button';
                b.style.fontFamily = f.f;
                b.dataset.f = f.f;
                b.innerHTML = f.n + '<span class="fd">' + f.d + '</span><span class="fg">' + f.f + '</span>';
                b.addEventListener('click', function () { apply(f.f); });
                menu.appendChild(b);
            });
        });
        sync();
    }

    function apply(f) {
        // 消费方是 style.css 的 --sv-font-display（h1/h2 等展示字体）。
        // 历史坑：旧主题用单一 --sv-font，新主题拆成 -display/-body/-mono 后
        // 这里没跟上，选中字体写进了一个无人读取的变量（选了没反应）。
        document.documentElement.style.setProperty('--sv-font-display', f);
        try { localStorage.setItem('sv-font', f); } catch (e) {}
        sync();
    }

    function sync() {
        var cur = curFont();
        menu.querySelectorAll('.sv-font-item').forEach(function (b) {
            b.classList.toggle('active', b.dataset.f === cur);
        });
    }

    function restore() {
        var saved = curFont();
        if (saved) {
            ensureWebfonts();
            document.documentElement.style.setProperty('--sv-font-display', saved);
        }
        sync();
    }

    btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var lm = document.getElementById('localeMenu');
        if (lm) lm.classList.remove('show');
        menu.classList.toggle('show');
        btn.setAttribute('aria-expanded', menu.classList.contains('show'));
        // 只在菜单真要展示时才拉装饰字体：菜单项预览需要它们，页面本身不需要
        if (menu.classList.contains('show')) ensureWebfonts();
    });
    document.addEventListener('click', function (e) {
        if (!e.target.closest('#fontDropdown')) {
            menu.classList.remove('show');
            btn.setAttribute('aria-expanded', 'false');
        }
    });
    build();
    restore();
})();
