/*
 * SeedVR2 桌面壳前端桥接（desktop-bridge.js）
 * ------------------------------------------------------------------
 * 由 Tauri 侧通过 `initialization_script` 注入到主窗口与更新窗口
 * （见 src-tauri/src/window.rs、main.rs），因此**不依赖任何 CDN 或
 * withGlobalTauri 的 window.__TAURI__**：直接走内核注入的
 * `window.__TAURI_INTERNALS__` IPC 通道。
 *
 * 设计约束：
 * 1. 浏览器模式降级：用户在纯浏览器（start.bat + Chrome）打开应用时
 *    `window.__TAURI_INTERNALS__` 不存在，本脚本整体 no-op，绝不报错。
 * 2. 主应用运行在后端源 http://127.0.0.1:PORT，其页面里没有 window.__TAURI__，
 *    但初始化脚本已注入 __TAURI_INTERNALS__，故 IPC 可用（capability 放行本机源）。
 * 3. 任务 4「禁止 CDN」：文件内不外链任何第三方脚本。
 *
 * 与 Rust 的事件/命令契约：
 *   命令(invoke): set_window_busy, show_main_window, save_window_state,
 *                read_dragged_file, check_update, get_pending_update,
 *                get_update_state, start_update, dismiss_update,
 *                open_update_dialog, show_notification
 *   事件(Rust→本窗/广播): update-available, update-progress, update-done,
 *                update-error, open-update-dialog, update-not-available,
 *                update-check-failed
 */
(function () {
  "use strict";
  var I = window.__TAURI_INTERNALS__;
  if (!I || typeof I.invoke !== "function") {
    // 浏览器模式：静默退出，壳功能全部降级为不启用
    return;
  }
  if (window.__SEEDVR2_BRIDGE__) return; // 幂等：避免 init 脚本 + HTML 内联双份执行
  window.__SEEDVR2_BRIDGE__ = true;

  // ---------- IPC 基础封装 ----------
  function invoke(cmd, args) {
    return I.invoke(cmd, args || {});
  }
  function xform(cb) {
    return I.transformCallback(cb);
  }
  var listeners = {}; // event -> [unlistenFn]
  function listen(event, handler) {
    return invoke("plugin:event|listen", {
      event: event,
      target: { kind: "Any" },
      handler: xform(function (e) {
        try { handler(e.payload); } catch (err) { console.error("bridge listener", err); }
      }),
    }).then(function (id) {
      var un = function () {
        return invoke("plugin:event|unlisten", { event: event, eventId: id }).catch(function () {});
      };
      (listeners[event] = listeners[event] || []).push(un);
      return un;
    });
  }

  // ---------- 小工具 ----------
  // SeedVR2 已由 app.js 显式挂到 window；这里保留裸标识符兜底，避免它未来改回
  // 顶层 const 时本文件的判空再次静默失效（曾导致 toast 走兜底框、白名单授权直接 return）。
  function appApi() {
    if (window.SeedVR2 && window.SeedVR2.api) return window.SeedVR2;
    try {
      if (typeof SeedVR2 !== "undefined" && SeedVR2 && SeedVR2.api) return SeedVR2;
    } catch (e) { /* ignore */ }
    return null;
  }
  function toast(msg, type) {
    try {
      var app = appApi();
      if (app && typeof app.toast === "function") {
        app.toast(msg, type || "info");
        return;
      }
    } catch (e) {}
    // 后端 app.js 尚未就绪时兜底
    var box = document.createElement("div");
    box.textContent = msg;
    box.style.cssText = "position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:99999;padding:10px 18px;border-radius:8px;background:#222;color:#fff;font:14px system-ui;box-shadow:0 4px 16px rgba(0,0,0,.25)";
    document.body && document.body.appendChild(box);
    setTimeout(function () { box.remove(); }, 3500);
  }
  function fmtSize(b) {
    if (!b || b <= 0) return "未知";
    if (b < 1024) return b + " B";
    if (b < 1048576) return (b / 1024).toFixed(1) + " KB";
    return (b / 1048576).toFixed(1) + " MB";
  }
  function isImageOrVideo(name) {
    return /\.(png|jpe?g|bmp|webp|gif|mp4|avi|mov|mkv|webm|flv)$/i.test(name);
  }

  // ---------- 任务 3：系统通知（前端→Rust）----------
  // 任务完成时 app.js 里已有 toast；桥接额外向壳请求原生通知（后台时才弹，Rust 侧判定）
  function notifyShell(title, body) {
    invoke("show_notification", { title: title, body: body || "" }).catch(function () {});
  }
  // 通知去重：同一标题 30s 内只发一次（显式钩子与 DOM 观察器双保险时避免重复弹）
  var _lastNotify = { k: "", t: 0 };
  function notifyTaskDone(title, body) {
    var now = Date.now();
    if (_lastNotify.k === title && now - _lastNotify.t < 30000) return;
    _lastNotify = { k: title, t: now };
    notifyShell(title, body);
  }

  // ---------- 任务 2：窗口标题动态更新（显式钩子，供 app.js 调用）----------
  var taskActive = false;
  function setBusy(busy) {
    busy = !!busy;
    if (busy === taskActive) return;
    taskActive = busy;
    invoke("set_window_busy", { busy: busy }).catch(function () {});
  }
  function onTaskStart() {
    setBusy(true);
  }
  function onTaskEnd(status) {
    setBusy(false);
    var ok = status === "completed";
    notifyTaskDone(
      ok ? "SeedVR2 处理完成" : "SeedVR2 处理结束",
      ok ? "任务已完成，点击查看结果" : "任务已结束"
    );
  }

  // 探测任务忙闲：观察后端进度卡片/状态徽标 + fetch 任务态。
  // 采用轻量轮询 + MutationObserver 双保险，避免深改 app.js。
  function detectTaskActivity() {
    var el = document.querySelector("[id*='progress' i],.sv-progress-card,.sv-badge-processing");
    if (!el) return false;
    var st = (el.textContent || "") + " " + (el.className || "");
    return /processing|running|修复中|处理中|上传中|loading|进行中/i.test(st);
  }
  function watchTaskLifecycle() {
    // 开始信号：进度卡片出现
    var startBtn = document.getElementById("btnStartRestore") || document.getElementById("btnStartBatch");
    if (startBtn) {
      startBtn.addEventListener("click", function () { setBusy(true); });
    }
    // 结束信号：轮询忙闲状态（进度卡隐藏/徽标转 completed 即视为结束）
    var idleTicks = 0;
    setInterval(function () {
      if (taskActive) {
        if (detectTaskActivity()) {
          idleTicks = 0;
        } else {
          idleTicks++;
          // 连续多次检测不到活动 → 判定完成
          if (idleTicks >= 6) {
            setBusy(false);
            idleTicks = 0;
          }
        }
      }
    }, 2000);
  }

  // 通过全局 SSE 事件精确感知完成（若 app.js 暴露了钩子则优先用，否则兜底轮询）
  function hookSseCompletion() {
    if (!window.EventSource) return;
    // 监听后端进度事件流的名字由 app.js 决定；桥接只观察 DOM 终态兜底通知
    var mo = new MutationObserver(function () {
      var done = document.querySelector(".sv-badge-completed");
      var processing = document.querySelector(".sv-badge-processing,[class*='processing']");
      if (taskActive && !processing && done) {
        setBusy(false);
        notifyTaskDone("SeedVR2 处理完成", "任务已完成，点击查看详情");
      }
    });
    // §8.9：只观察进度卡/批量进度卡容器（状态徽标都在其中），不再观察整个 document.body
    var containers = ["progressCard", "batchProgressCard"]
      .map(function (id) { return document.getElementById(id); })
      .filter(Boolean);
    if (!containers.length) return;
    containers.forEach(function (el) {
      mo.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    });
  }

  // ---------- 任务 4：文件拖拽 ----------
  function handleDropPaths(paths) {
    if (!paths || !paths.length) return;
    var zone = document.getElementById("restoreUploadZone");
    var input = document.getElementById("restoreFileInput");
    if (!zone || !input) {
      toast("请在“图片修复”页面使用文件拖拽", "warning");
      return;
    }
    var files = paths.filter(function (p) { return !/[\\/]$/.test(p) && isImageOrVideo(p); });
    var dirs = paths.filter(function (p) { return /[\\/]$/.test(p) || !isImageOrVideo(p); });

    if (files.length === 1 && dirs.length === 0) {
      // 单文件 → 大文件走「登记路径 + 表单按路径提交」（B18，避免 1GB 视频 base64 整读进内存），
      // 小文件仍走 base64 兜底构造 File 注入上传区。
      handleSingleDroppedFile(files[0], input, zone);
    } else if (files.length > 1 || dirs.length > 0) {
      // 多文件/文件夹 → 切批量模式，按公共父目录扫描
      var folder = dirs[0] || parentOf(files[0]);
      if (folder) goBatchWithFolder(folder);
    }
  }
  function parentOf(p) {
    var idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
    return idx > 0 ? p.slice(0, idx) : null;
  }
  // B18：单文件拖拽按路径提交阈值（8MB）；超过则该路径随表单 file_path 提交，
  // 后端按路径读 + PathGuard 校验，不再经 base64 整读进内存。
  var MAX_DRAG_BASE64_BYTES = 8 * 1024 * 1024;
  function handleSingleDroppedFile(path, input, zone) {
    var size = get_dragged_file_size(path);
    if (size && size.bytes > MAX_DRAG_BASE64_BYTES && typeof register_dragged_path === "function") {
      var parent = parentOf(path);
      var ready = parent ? authorizeDir(parent) : Promise.resolve();
      ready.then(function () {
        return register_dragged_path({ path: path });
      }).then(function () {
        var hidden = document.getElementById("draggedFilePath");
        if (!hidden) {
          hidden = document.createElement("input");
          hidden.type = "hidden";
          hidden.id = "draggedFilePath";
          hidden.name = "file_path";
          document.body.appendChild(hidden);
        }
        hidden.value = path;
        // 给上传区一个占位 File 供 UI 显示文件名与触发校验，提交时 restore-page.js 读隐藏字段走 file_path
        var name = path.split(/[\\/]/).pop() || "dropped";
        var dt = new DataTransfer();
        dt.items.add(new File([], name, { type: guessMime(name) }));
        input.files = dt.files;
        zone.classList.add("has-file");
        input.dispatchEvent(new Event("change", { bubbles: true }));
        toast("已按路径载入拖入文件：" + name, "success");
        autoStartWhenReady();
      }).catch(function (e) {
        toast("登记拖入路径失败：" + (e && e.message ? e.message : e), "error");
      });
    } else {
      injectSingleFile(path, input, zone);
    }
  }
  function injectSingleFile(path, input, zone) {
    invoke("read_dragged_file", { path: path }).then(function (b64) {
      var bin = atob(b64);
      var len = bin.length;
      var bytes = new Uint8Array(len);
      for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
      var name = path.split(/[\\/]/).pop() || "dropped";
      var type = guessMime(name);
      var file = new File([bytes], name, { type: type });
      var dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      zone.classList.add("has-file");
      input.dispatchEvent(new Event("change", { bubbles: true }));
      toast("已载入拖入文件：" + name, "success");
      // 等待 onFileSelected 校验完成后自动点击“开始修复”
      autoStartWhenReady();
    }).catch(function (e) {
      toast("读取拖入文件失败：" + (e && e.message ? e.message : e), "error");
    });
  }
  function guessMime(name) {
    var m = name.toLowerCase().match(/\.(\w+)$/);
    var ext = m && m[1];
    var map = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", bmp: "image/bmp", webp: "image/webp", gif: "image/gif", mp4: "video/mp4", avi: "video/x-msvideo", mov: "video/quicktime", mkv: "video/x-matroska", webm: "video/webm", flv: "video/x-flv" };
    return map[ext] || "application/octet-stream";
  }
  function autoStartWhenReady() {
    var tries = 0;
    var t = setInterval(function () {
      tries++;
      var btn = document.getElementById("btnStartRestore");
      if (btn && !btn.disabled) {
        clearInterval(t);
        btn.click();
      } else if (tries > 25) {
        clearInterval(t);
        toast("文件已载入，请点击“开始修复”", "info");
      }
    }, 100);
  }
  function goBatchWithFolder(folder) {
    // 复用页面已有：切 tab → 填路径 → 加入允许目录 → 扫描
    var batchTab = document.querySelector('.sv-mode-tab[data-mode="batch"]');
    if (batchTab) batchTab.click();
    var fp = document.getElementById("folderPath");
    var clean = folder.replace(/[\\/]+$/, "");
    // 授权该目录（带 CSRF，走 app.js 的 api）
    authorizeDir(clean).then(function () {
      if (fp) fp.value = clean;
      var scan = document.getElementById("btnScanFolder");
      if (scan) scan.click();
      toast("已切换到批量模式并载入拖入文件夹，扫描中…", "info");
    });
  }
  function authorizeDir(dir) {
    var app = appApi();
    if (!app) return Promise.resolve();
    return Promise.resolve()
      .then(function () { return app.api.get("/api/system/settings"); })
      .then(function (data) {
        var dirs = (data && data.security && Array.isArray(data.security.allowed_base_dirs)) ? data.security.allowed_base_dirs.slice() : [];
        var norm = function (p) { return String(p).replace(/[\\/]+$/, "").toLowerCase(); };
        if (!dirs.some(function (d) { return norm(d) === norm(dir); })) {
          dirs.push(dir);
          return app.api.post("/api/system/settings", { allowed_base_dirs: dirs });
        }
      })
      .catch(function () { /* 授权失败仍可让用户手动添加，忽略 */ });
  }

  // ---------- 任务 8：更新 UI（class 驱动 + i18n + 焦点陷阱） ----------
  // 旧实现把全部样式写成内联 style=""，而页面 CSP 的 style-src 已不含 'unsafe-inline'
  // （见 security_headers.py 的已知偏差记录），于是弹窗在真机上掉样式：无遮罩、无圆角、
  // 无布局；文案也是硬编码中文。现改为纯 class（样式在 style.css 的 .sv-desktop-update 段）
  // + window.__I18N__ 取词 + 焦点陷阱/ESC。
  var dlgEl = null;
  var dlgBusy = false;
  var dlgPrevFocus = null;
  var dlgEscHandler = null;

  /** 桥接层取词：单源 window.__I18N__，缺键 console.warn 一次 */
  var _duMissing = {};
  function duT(key) {
    var dict = window.__I18N__ || {};
    if (typeof dict[key] === "string") return dict[key];
    if (!_duMissing[key]) {
      _duMissing[key] = true;
      console.warn("[i18n] 缺少翻译键: " + key);
    }
    return key;
  }

  function ensureDialog() {
    if (dlgEl || !document.body) return dlgEl;
    dlgEl = document.createElement("div");
    dlgEl.id = "sv-desktop-update-dialog";
    dlgEl.className = "sv-desktop-update";
    dlgEl.setAttribute("role", "dialog");
    dlgEl.setAttribute("aria-modal", "true");
    dlgEl.innerHTML =
      '<div class="sv-du-card" role="document">' +
      '  <div class="sv-du-head"><span class="sv-du-title"></span>' +
      '    <button type="button" class="sv-du-close" data-a="close" aria-label="' + escapeHtml(duT("common.close")) + '">' +
      '      <i class="bi bi-x"></i>' +
      "    </button>" +
      "  </div>" +
      '  <div class="sv-du-body" id="sdu-body"></div>' +
      '  <div class="sv-du-actions" id="sdu-actions"></div>' +
      "</div>";
    document.body.appendChild(dlgEl);
    dlgEl.querySelector(".sv-du-title").textContent = duT("desktop.update_title");
    return dlgEl;
  }

  function focusables() {
    if (!dlgEl) return [];
    return Array.prototype.slice.call(
      dlgEl.querySelectorAll("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")
    ).filter(function (el) { return !el.disabled; });
  }

  function openDialog() {
    if (!dlgEl) return;
    dlgPrevFocus = document.activeElement;
    dlgEl.classList.add("is-open");
    var list = focusables();
    if (list.length) list[0].focus();
    if (!dlgEscHandler) {
      dlgEscHandler = function (e) {
        if (e.key !== "Tab") {
          if (e.key === "Escape" && !dlgBusy) {
            e.preventDefault();
            closeDialog();
          }
          return;
        }
        // 焦点陷阱：Tab/Shift+Tab 在弹窗内循环
        var items = focusables();
        if (!items.length) return;
        var first = items[0];
        var last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      };
      dlgEl.addEventListener("keydown", dlgEscHandler);
    }
  }

  function setActions(html) {
    var actions = document.getElementById("sdu-actions");
    if (actions) actions.innerHTML = html;
    return actions;
  }

  function btn(a, label, variant) {
    return (
      '<button type="button" class="sv-du-btn' + (variant ? " sv-du-btn-" + variant : "") +
      '" data-a="' + a + '">' + escapeHtml(label) + "</button>"
    );
  }

  function showUpdateDialog(info) {
    ensureDialog();
    var body = document.getElementById("sdu-body");
    var actions = document.getElementById("sdu-actions");
    if (!dlgEl || !body) return;
    dlgBusy = false;
    if (!info) {
      body.innerHTML = '<div class="sv-du-note">' + escapeHtml(duT("desktop.update_up_to_date")) + "</div>";
      setActions(btn("close", duT("common.close")));
    } else {
      var log = info.changelog ? escapeHtml(info.changelog) : escapeHtml(duT("desktop.update_no_changelog"));
      body.innerHTML =
        '<div class="sv-du-row"><span>' + escapeHtml(duT("desktop.update_current")) + "</span><strong>" +
        escapeHtml(info.current || "-") + "</strong></div>" +
        '<div class="sv-du-row"><span>' + escapeHtml(duT("desktop.update_latest")) + '</span><strong class="sv-du-version">' +
        escapeHtml(info.version || "-") + "</strong></div>" +
        '<div class="sv-du-row"><span>' + escapeHtml(duT("desktop.update_size")) + "</span><strong>" +
        fmtSize(info.size) + "</strong></div>" +
        '<div class="sv-du-label">' + escapeHtml(duT("desktop.update_changelog")) + "</div>" +
        '<div class="sv-du-log">' + log + "</div>";
      setActions(btn("later", duT("desktop.update_later"), "ghost") + btn("now", duT("desktop.update_now"), "primary"));
    }
    actions.onclick = function (e) {
      var a = e.target.closest("[data-a]");
      if (!a) return;
      var key = a.getAttribute("data-a");
      if (key === "close") closeDialog();
      else if (key === "later") { invoke("dismiss_update").catch(function () {}); closeDialog(); }
      else if (key === "now") startUpdateFlow();
    };
    openDialog();
  }
  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  function closeDialog() {
    if (dlgEl) dlgEl.classList.remove("is-open");
    if (dlgPrevFocus && typeof dlgPrevFocus.focus === "function") dlgPrevFocus.focus();
    dlgPrevFocus = null;
  }

  function renderProgress(prog) {
    ensureDialog();
    var body = document.getElementById("sdu-body");
    if (!body) return;
    dlgBusy = true;
    var phaseKey = "desktop.update_phase_" + (prog.phase || "download");
    var pct = typeof prog.percent === "number" ? prog.percent : 0;
    body.innerHTML =
      '<div class="sv-du-phase">' + escapeHtml(duT(phaseKey)) + "</div>" +
      '<div class="sv-du-bar"><div class="sv-du-fill" data-pct="' + pct + '"></div></div>' +
      '<div class="sv-du-note">' + escapeHtml(prog.message || pct + "%") + "</div>";
    // 进度宽度走 CSSOM（CSP 允许），不写内联 style 属性
    var fill = body.querySelector(".sv-du-fill");
    if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
    setActions('<span class="sv-du-hint">' + escapeHtml(duT("desktop.update_do_not_close")) + "</span>");
    openDialog();
  }

  function startUpdateFlow() {
    renderProgress({ phase: "download", percent: 0, message: duT("desktop.update_preparing") });
    invoke("start_update").catch(function (e) {
      showUpdateDialogError(e && e.message ? e.message : String(e));
    });
  }
  function showUpdateDialogError(msg) {
    ensureDialog();
    var body = document.getElementById("sdu-body");
    dlgBusy = false;
    if (body) {
      body.innerHTML =
        '<div class="sv-du-error">' + escapeHtml(duT("desktop.update_failed")) + "</div>" +
        '<div class="sv-du-note">' + escapeHtml(msg) + "</div>";
    }
    var actions = setActions(btn("close", duT("common.close")));
    if (actions) {
      actions.onclick = function (e) {
        var a = e.target.closest("[data-a]");
        if (a && a.getAttribute("data-a") === "close") closeDialog();
      };
    }
    openDialog();
  }

  // ---------- 事件订阅 ----------
  function wireEvents() {
    listen("update-available", function (info) {
      // 托盘手动检查会 emit open-update-dialog；这里是后台发现更新，标记即可，不主动打扰
      if (window.location.pathname.indexOf("update") >= 0) showUpdateDialog(info);
      else tryShowOnUpdateWindow(info);
    });
    listen("update-progress", function (p) { renderProgress(p); });
    // 自更新：/S /RELAUNCH 安装完自动重启，不会出现 update-done。
    listen("update-installing", function (r) {
      ensureDialog();
      var body = document.getElementById("sdu-body");
      if (body) {
        body.innerHTML = '<div class="sv-du-ok">✓ ' + escapeHtml((r && r.message) || duT("desktop.update_installing")) + "</div>";
      }
      setActions("");
      openDialog();
    });
    listen("update-done", function (r) {
      notifyShell(duT("desktop.update_done"), (r && r.message) || duT("desktop.update_done_desc"));
      ensureDialog();
      var body = document.getElementById("sdu-body");
      dlgBusy = false;
      if (body) {
        body.innerHTML = '<div class="sv-du-ok">✓ ' + escapeHtml((r && r.message) || duT("desktop.update_done")) + "</div>";
      }
      var actions = setActions(btn("close", duT("desktop.update_finish"), "primary"));
      if (actions) {
        actions.onclick = function (e) {
          var a = e.target.closest("[data-a]");
          if (a && a.getAttribute("data-a") === "close") closeDialog();
        };
      }
      openDialog();
    });
    listen("update-error", function (e) { showUpdateDialogError((e && e.message) || duT("desktop.update_failed")); });
    listen("open-update-dialog", function () { showUpdateDialogFromState(); });
    listen("update-not-available", function () { showUpdateDialog(null); });
    listen("update-check-failed", function (e) {
      var m = (e && e.message) || "";
      var hint = m && /请求|连接|超时|TLS|网络|HTTP/i.test(m) ? "\n\n" + duT("desktop.update_check_hint") : "";
      showUpdateDialogError(duT("desktop.update_check_failed") + ": " + m + hint);
    });
  }
  function tryShowOnUpdateWindow(info) {
    // 若更新窗口已存在（本窗非 update.html），交给它自己拉取；主窗只提示角标
    toast(duT("desktop.update_available") + " " + (info.version || ""), "info");
  }
  function showUpdateDialogFromState() {
    Promise.all([invoke("get_update_state", {}), invoke("get_pending_update", {}).catch(function(){return null;})])
      .then(function (res) {
        var st = res[0] || {};
        var pending = (st.pending && st.pending.info) || res[1] || null;
        showUpdateDialog(pending);
      })
      .catch(function (e) { showUpdateDialogError(duT("desktop.update_state_failed") + ": " + (e && e.message ? e.message : e)); });
  }

  // ---------- 拖拽事件（Tauri 原生 → 本窗）----------
  function wireDrag() {
    // 关闭 WebView 原生文件导航兜底（HTML5 模式下页面自身的 drop 处理器优先；
    // 这里只接 Tauri 的 tauri://drag-drop，payload 带真实绝对路径）
    listen("tauri://drag-drop", function (p) {
      if (p && p.paths) handleDropPaths(p.paths);
    });
  }

  // ---------- 更新窗口（update.html）专用：加载即拉取状态 ----------
  function initUpdateWindow() {
    if (window.location.pathname.indexOf("update") < 0) return;
    // 更新窗口独立存在：桥接加载后主动拉取缓存结果
    document.addEventListener("DOMContentLoaded", function () {
      showUpdateDialogFromState();
    });
    if (document.readyState !== "loading") showUpdateDialogFromState();
  }

  // ---------- 主入口 ----------
  function boot() {
    // 防御：极端注入时序下 document 可能尚未就绪（正常 WebView2 恒存在）。
    // 无 document 时不触碰 DOM；文件尾部的顶层导出（__seedvr2Shell）仍会执行。
    if (typeof document === "undefined") return;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () { wire(); });
    } else {
      wire();
    }
  }
  // ---------- 任务 9：自绘标题栏（无边框主界面的 拖拽/最小化/最大化/关闭） ----------
  // 壳侧 decorations(false)（window.rs）：splash 页自带 .winbar；导航到后端页面后
  // 由这里注入统一控制条。拖拽走 window_start_dragging 命令
  // （data-tauri-drag-region 的属性脚本不覆盖远程源页面，不可靠）。
  function installTitleBar() {
    if (!document.body) return;
    if (document.querySelector(".winbar") || document.getElementById("sv-desktop-winbar")) return;
    var bar = document.createElement("div");
    bar.id = "sv-desktop-winbar";
    bar.style.cssText =
      "position:relative;display:flex;align-items:center;height:34px;flex:0 0 auto;" +
      "padding:0 6px 0 14px;user-select:none;-webkit-user-select:none;" +
      "font-family:'Segoe UI','Microsoft YaHei',Arial,sans-serif;font-size:11px;letter-spacing:1.5px;" +
      "background:rgba(127,127,127,.06);color:inherit;border-bottom:1px solid rgba(127,127,127,.14);";
    var brand = document.createElement("span");
    brand.textContent = "SEEDVR2";
    brand.style.cssText = "opacity:.5;font-weight:600;pointer-events:none;";
    var ctr = document.createElement("div");
    ctr.style.cssText = "margin-left:auto;display:flex;gap:2px;";
    function mkBtn(glyph, label, onClick, isClose) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = glyph;
      b.title = label;
      b.setAttribute("aria-label", label);
      b.style.cssText =
        "width:40px;height:28px;display:inline-flex;align-items:center;justify-content:center;" +
        "border:none;background:transparent;color:inherit;border-radius:5px;cursor:pointer;font-size:13px;line-height:1;";
      b.addEventListener("mouseenter", function () {
        b.style.background = isClose ? "#e81123" : "rgba(127,127,127,.28)";
        if (isClose) b.style.color = "#fff";
      });
      b.addEventListener("mouseleave", function () {
        b.style.background = "transparent";
        b.style.color = "";
      });
      b.addEventListener("click", onClick);
      return b;
    }
    var maxBtn;
    function syncMax() {
      invoke("window_is_maximized").then(function (m) {
        if (!maxBtn) return;
        maxBtn.textContent = m ? "\u29C9" : "\u25A1";
        maxBtn.title = m ? "向下还原" : "最大化";
      }).catch(function () {});
    }
    function toggleMax() {
      invoke("window_maximize_toggle").catch(function () {});
      setTimeout(syncMax, 160);
    }
    ctr.appendChild(mkBtn("\u2212", "最小化", function () { invoke("window_minimize").catch(function () {}); }));
    maxBtn = mkBtn("\u25A1", "最大化", toggleMax);
    ctr.appendChild(maxBtn);
    ctr.appendChild(mkBtn("\u2715", "关闭", function () {
      // 与系统 X 同语义：CloseRequested 由 Rust 按 close_to_tray 配置决定隐藏/退出
      invoke("window_request_close").catch(function () { invoke("window_close").catch(function () {}); });
    }, true));
    bar.appendChild(brand);
    bar.appendChild(ctr);
    bar.addEventListener("dblclick", function (e) {
      if (e.target === bar || e.target === brand) toggleMax();
    });
    bar.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      if (e.target !== bar && e.target !== brand) return;
      invoke("window_start_dragging").catch(function () {});
    });
    document.body.insertBefore(bar, document.body.firstChild);
    syncMax();
  }
  function wire() {
    wireEvents();
    wireDrag();
    initUpdateWindow();
    // 自绘标题栏已停用（2026-10-31）：壳改回原生 decorations(true)，窗口控制由
    // 系统标题栏承担。installTitleBar 保留但不再调用——它的注入条会被页面自己的
    // 导航栏盖住（绘制层级随页面 CSS 漂移），正是三个窗口按钮「看不见」的根因。
    // if (false) installTitleBar();
    // 主应用页面才挂任务生命周期观察器
    if (document.getElementById("restoreUploadZone") || document.getElementById("btnStartRestore")) {
      watchTaskLifecycle();
      hookSseCompletion();
    }
  }
  boot();

  // 暴露给控制台/其它脚本（非必需，便于调试与 AI-3 集成）
  window.__seedvr2Shell = {
    invoke: invoke,
    notify: notifyShell,
    showUpdateDialog: showUpdateDialog,
    checkUpdate: function () { return invoke("check_update", { auto: false }); },
    // 设置页「桌面」分区（B13）：壳偏好读写 + 日志目录 + 命令式检查更新
    getAppConfig: function () { return invoke("get_app_config", {}); },
    setCloseToTray: function (enabled) { return invoke("set_close_to_tray", { enabled: !!enabled }); },
    setNotificationSound: function (enabled) { return invoke("set_notification_sound", { enabled: !!enabled }); },
    setAutoCheckUpdate: function (enabled) { return invoke("set_auto_check_update", { enabled: !!enabled }); },
    openLogDir: function () { return invoke("open_log_dir", {}); },
    triggerCheckUpdate: function () { return invoke("trigger_check_update", {}); },
    // 供 app.js / 页面脚本在任务生命周期节点调用（浏览器模式不存在，调用方需判空）
    onTaskStart: onTaskStart,
    onTaskEnd: onTaskEnd,
  };
})();
