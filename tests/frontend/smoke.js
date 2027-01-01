// SeedVR2 前端冒烟测试（Jinja2 渲染产物结构校验）
// 运行：先 `python scripts/render_pages.py` 生成渲染产物，
//       再 `npm install`（安装 jsdom）后执行 `node smoke.js`。
// 模拟静态渲染产物，不依赖真实后端服务；断言失败 exit 1。
//
// 断言覆盖（按 SOP-6 ID 契约 + 历史陷阱）：
//   1. 渲染产物无残留 Jinja2 语法
//   2. restore.html 工作台核心 id 齐全（paramsSidebar/canvasToolbar/previewArea/compareHud…）
//   3. 全部参数字段（[name]）必须留在 #paramsSidebar 内（ID 契约）
//   4. 模式分段（sv-mode-tab single/batch）与批量工具条
//   5. CSP 含 media-src blob:（陷阱 #7）与字体异步加载（陷阱 #13）
//   6. i18n 注入脚本 window.__I18N__ 与主题初始化（data-theme）
//   7. 跨页面 html[lang]/data-theme 一致、导航互链
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let JSDOM;
try {
  ({ JSDOM } = require('jsdom'));
} catch (e) {
  console.error('jsdom 未安装。请执行: npm install（package.json 已声明 jsdom devDependency）');
  process.exit(2);
}

// 每次运行都用当前模板重新渲染离线快照，避免陈旧 _rendered 让冒烟测试假绿
(function renderCurrentTemplates() {
    const py = [
        ['../../.venv/Scripts/python.exe', ['../../scripts/render_pages.py']],
        ['../../.venv/bin/python', ['../../scripts/render_pages.py']],
        ['python3', ['../../scripts/render_pages.py']],
        ['python', ['../../scripts/render_pages.py']],
    ];
    for (const [cmd, args] of py) {
        try {
            execFileSync(cmd, args, { cwd: __dirname, stdio: 'pipe' });
            return;
        } catch (e) { /* 尝试下一个可用解释器 */ }
    }
    console.warn('[smoke] 未能重新渲染模板，继续使用已有 _rendered 快照');
})();

const RENDERED = path.join(__dirname, '_rendered');
const PAGES = ['restore', 'index', 'history', 'settings'];

function load(page) {
  const file = path.join(RENDERED, page + '.html');
  if (!fs.existsSync(file)) {
    throw new Error(`渲染产物缺失: ${file}。请先运行 python scripts/render_pages.py`);
  }
  const html = fs.readFileSync(file, 'utf-8');
  // 只解析 DOM 结构，不执行内联脚本（页面内联 JS 依赖真实后端/浏览器 API）
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/' });
  return { dom, html };
}

let pass = 0;
let fail = 0;
function assert(c, m) {
  if (c) { pass++; console.log('  ok - ' + m); } else { fail++; console.log('  FAIL - ' + m); }
}
function $(d, sel) { return d.querySelector(sel); }
function $$(d, sel) { return [...d.querySelectorAll(sel)]; }

/* ============ 全页面：无 Jinja 残留 + html 属性 ============ */
console.log('[all-pages]');
{
  for (const page of PAGES) {
    const { dom, html } = load(page);
    const d = dom.window.document;
    assert(!/{{\s*[\w.]+\s*}}/.test(html) && !/{%\s*/.test(html), `${page}: 无残留 Jinja2 语法`);
    assert(d.documentElement.getAttribute('lang') === 'zh', `${page}: <html lang="zh">`);
    assert(d.documentElement.hasAttribute('data-theme'), `${page}: <html data-theme> 存在`);
    assert(d.querySelector('title') && d.querySelector('title').textContent.trim().length > 0, `${page}: <title> 非空`);
  }
}

/* ============ restore.html：工作台核心结构（SOP-6 ID 契约） ============ */
console.log('[restore]');
{
  const { dom, html } = load('restore');
  const d = dom.window.document;

  assert(d.title.includes('SeedVR2'), '标题含 SeedVR2');

  // 工作台骨架
  assert($(d, '#paramsSidebar'), '#paramsSidebar 存在（参数侧栏）');
  assert($(d, '#sv2Body'), '#sv2Body 存在（工作台主体）');
  assert($(d, '#canvasToolbar'), '#canvasToolbar 存在（一体化画布工具条）');
  assert($(d, '#previewArea'), '#previewArea 存在（画布舞台）');
  assert($(d, '#batchToolbar'), '#batchToolbar 存在（批量工具条）');
  assert($(d, '#compareHud'), '#compareHud 存在（对比 HUD）');
  assert($(d, '#btnStartRestore'), '#btnStartRestore 存在（开始修复按钮）');
  assert($(d, '#btnStartBatch'), '#btnStartBatch 存在（批量开始按钮）');
  assert($(d, '#restoreUploadZone'), '#restoreUploadZone 存在（上传区）');
  assert($(d, '#advParams'), '#advParams 存在（高级参数区）');

  // 模式分段
  const tabs = $$(d, '.sv-mode-tab');
  assert(tabs.length === 2, `模式分段 2 个 tab（实际 ${tabs.length}）`);
  assert(tabs.some(t => t.dataset.mode === 'single') && tabs.some(t => t.dataset.mode === 'batch'), 'single/batch 两种模式');
  assert(tabs.some(t => t.classList.contains('active')), '默认模式 tab 高亮');

  // 隐藏参数字段留在侧栏（collectParams 契约）
  const hiddenNames = ['seed', 'attention_mode', 'dit_cache_model', 'vae_cache_model', 'temporal_overlap', 'prepend_frames', 'input_noise_scale', 'latent_noise_scale', 'dit_device', 'offload_device'];
  const inSidebar = $$(d, '#paramsSidebar [name]').map(i => i.getAttribute('name'));
  for (const n of hiddenNames) {
    assert(inSidebar.includes(n), `隐藏参数字段 ${n} 在 #paramsSidebar 内`);
  }
}

/* ============ restore.html：CSP 与字体异步加载（陷阱 #7/#13） ============ */
console.log('[restore-csp]');
{
  const { dom, html } = load('restore');
  const d = dom.window.document;

  const cspEl = $(d, 'meta[http-equiv="Content-Security-Policy"]');
  const csp = cspEl ? cspEl.getAttribute('content') : '';
  assert(/media-src[^;]*blob:/.test(csp), `CSP 含 media-src blob:（陷阱 #7，实际: ${csp.slice(0, 120)}…）`);
  assert(/img-src[^;]*blob:/.test(csp), 'CSP 含 img-src blob:');

  const fontLinks = $$(d, 'link[href*="fonts.googleapis.com"]');
  assert(fontLinks.length === 0, '无阻塞式 Google Fonts 外链（装饰字体改为 app.js 按需注入，陷阱 #13）');

  // CSP nonce 一致性（盲区补齐）：meta CSP 带 nonce 时，所有内联 <script> 必须带 nonce，
  // 否则浏览器会静默拦下整段脚本（接口永不调用、页面无报错）。
  const hasNonce = /'nonce-/.test(csp);
  const inlineScripts = $$(d, 'script:not([src])');
  if (hasNonce) {
    const missing = inlineScripts.filter((s) => !s.getAttribute('nonce'));
    assert(missing.length === 0, `内联脚本全部带 nonce（缺失 ${missing.length} 个）`);
  } else {
    assert(/'unsafe-inline'/.test(csp), '无 nonce 时 CSP 应回退 unsafe-inline（离线渲染兜底路径）');
  }

  // 主题初始化脚本
  const themeScript = $$(d, 'script').find(s => s.textContent.includes('sv-theme'));
  assert(!!themeScript, '主题初始化脚本存在（data-theme 防闪烁）');
}

/* ============ restore.html：i18n 注入 ============ */
console.log('[restore-i18n]');
{
  const { dom, html } = load('restore');
  const d = dom.window.document;

  assert(html.includes('window.__I18N__'), 'window.__I18N__ 注入存在');
  assert(html.includes('window.__LOCALE__'), 'window.__LOCALE__ 注入存在');
  const localeMatch = html.match(/window\.__LOCALE__ = "([a-zA-Z-]+)"/);
  assert(!!localeMatch && localeMatch[1] === 'zh', `__LOCALE__ 为 zh（实际 ${localeMatch && localeMatch[1]}）`);
  // 翻译必须已展开（无未翻译的英文 key 裸串）
  assert(!/\{\{\s*t\(['"]/.test(html), '翻译函数调用已展开（无未渲染 t() 调用）');
}

/* ============ index.html：首页导航互链 ============ */
console.log('[index]');
{
  const { dom, html } = load('index');
  const d = dom.window.document;

  const links = $$(d, 'a[href]').map(a => a.getAttribute('href'));
  assert(links.includes('/restore') || links.some(l => l.startsWith('/restore')), '首页导航含 /restore');
  assert(links.some(l => l.includes('/settings')), '首页导航含 /settings');
  assert(links.some(l => l.includes('/history')), '首页导航含 /history');
}

/* ============ history.html：历史页结构 ============ */
console.log('[history]');
{
  const { dom, html } = load('history');
  const d = dom.window.document;

  assert(!!$(d, '#btnRefresh') || html.includes('btnRefresh'), '历史页含 #btnRefresh');
  assert(!/\bhx-post=/.test(html) && html.includes('/static/js/pages/history.js'), '历史页取消按钮不再使用无 CSRF 的 hx-post');
  assert(!!$(d, 'table') || html.includes('<table'), '历史页含表格结构');
}

/* ============ settings.html：设置页结构 ============ */
console.log('[settings]');
{
  const { dom, html } = load('settings');
  const d = dom.window.document;

  const inputs = $$(d, 'input, select');
  assert(inputs.length >= 3, `设置页含 ≥3 个 input/select（实际 ${inputs.length}）`);
  const forms = $$(d, 'form');
  assert(forms.length === 0, '设置页无 <form>（语言/主题改为 select 直绑，改版后不再使用表单）');
  assert(!!$(d, '#settingsTheme'), '设置页含 #settingsTheme 下拉');
}

/* ============ restore.html：禁止原生 confirm/prompt（D3 统一弹窗）+ C4 外置接线 ============ */
console.log('[restore-dialogs]');
{
  const { html } = load('restore');
  // C4：内联脚本已外置到 static/js/pages/restore-page.js；模板必须引用该外置文件（defer），
  // 且原生 confirm/prompt 检查要同时覆盖模板 HTML 与外置脚本，防止外置后护栏形同虚设。
  const scriptTags = (html.match(/<script\b[^>]*>/gi) || []).filter((s) => s.includes('/static/js/pages/restore-page.js'));
  assert(scriptTags.length === 1 && /\bdefer\b/.test(scriptTags[0]), 'restore 页以 defer 引用外置脚本 restore-page.js');
  const extJsPath = path.join(__dirname, '../../app/integrated_app/static/js/pages/restore-page.js');
  assert(fs.existsSync(extJsPath), '外置脚本 static/js/pages/restore-page.js 存在');
  const extJs = fs.existsSync(extJsPath) ? fs.readFileSync(extJsPath, 'utf-8') : '';
  const stripApi = (s) => s
    .replace(/SeedVR2\.confirm(?:Async)?\s*\(/g, '')
    .replace(/SeedVR2\.promptAsync\s*\(/g, '');
  const combined = stripApi(html + '\n' + extJs);
  assert(!/(^|[^.\w])confirm\s*\(/.test(combined), 'restore 页（含外置 JS）无原生 confirm（统一走 SeedVR2.confirmAsync）');
  assert(!/(^|[^.\w])prompt\s*\(/.test(combined), 'restore 页（含外置 JS）无原生 prompt（统一走 SeedVR2.promptAsync）');
}

console.log('[restore-f3-section-hints]');
{
  const { dom } = load('restore');
  const d = dom.window.document;
  const descs = Array.from(d.querySelectorAll('.sv-adv-section-desc'));
  assert(descs.length === 3, '高级参数三个分组各有「何时调整」说明（DiT/VAE/Upscaler，实际 ' + descs.length + '）');
  assert(descs.every((el) => (el.textContent || '').trim().length > 10 && !/^restore\./.test((el.textContent || '').trim())), '分组说明已本地化且非裸键');
}

/* ============ E3：全部页面的脚本均已外置为 pages/*.js（defer 引用 + 文件存在） ============ */
console.log('[pages-external-scripts]');
{
  const pageScripts = {
    restore: 'restore-page.js',
    index: 'index.js',
    history: 'history.js',
    settings: 'settings.js',
    downloads: 'downloads.js',
    'system-status': 'system_status.js',
  };
  const pagesDir = path.join(__dirname, '../../app/integrated_app/static/js/pages');
  for (const page of PAGES) {
    const { html } = load(page);
    const file = pageScripts[page];
    const tags = (html.match(/<script\b[^>]*>/gi) || []).filter((s) => s.includes('/static/js/pages/' + file));
    assert(tags.length === 1 && /\bdefer\b/.test(tags[0]), `${page}: 以 defer 引用外置脚本 pages/${file}`);
    assert(fs.existsSync(path.join(pagesDir, file)), `pages/${file} 存在`);
  }
  // downloads / system_status 不在 render_pages 离线渲染集合里，直接扫模板源码
  for (const page of ['downloads', 'system_status']) {
    const tpl = fs.readFileSync(path.join(__dirname, '../../app/integrated_app/templates', page + '.html'), 'utf-8');
    const file = pageScripts[page === 'system_status' ? 'system-status' : page];
    assert(tpl.includes('/static/js/pages/' + file + '?v='), `${page}.html 引用外置脚本 pages/${file}`);
    assert(fs.existsSync(path.join(pagesDir, file)), `pages/${file} 存在`);
  }
}

console.log(`\nRESULT: pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
