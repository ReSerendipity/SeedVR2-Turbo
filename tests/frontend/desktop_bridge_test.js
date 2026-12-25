/* 桌面壳桥接层行为测试：在 jsdom 中模拟真实 Tauri __TAURI_INTERNALS__ IPC。
 * 运行：node tests/frontend/desktop_bridge_test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const REPO = path.resolve(__dirname, '..', '..');
const BRIDGE = fs.readFileSync(path.join(REPO, 'desktop/src/desktop-bridge.js'), 'utf8');

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function createBridgeWindow({ fileSizeBytes, filePayload }) {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="restoreUploadZone"></div><input id="restoreFileInput" type="file"></body></html>',
    { url: 'http://127.0.0.1:12345/restore', runScripts: 'outside-only', pretendToBeVisual: true }
  );
  const w = dom.window;
  const inputEl = w.document.getElementById('restoreFileInput');
  let assignedFiles = [];
  Object.defineProperty(inputEl, 'files', {
    get: () => assignedFiles,
    set: (v) => { assignedFiles = v || []; },
  });
  const calls = [];
  const errors = [];
  const toasts = [];
  const listenersByEvent = {};
  const callbacks = new Map();
  let cbSeq = 1;
  let externalEvents = [];
  w.addEventListener('sv:external-file-ready', (e) => externalEvents.push(e.detail));
  w.DataTransfer = class {
    constructor() {
      this._files = [];
      this.items = { add: (f) => this._files.push(f) };
    }
    get files() { return this._files; }
  };
  w.__TAURI_INTERNALS__ = {
    transformCallback(cb) {
      const id = cbSeq++;
      callbacks.set(id, cb);
      return id;
    },
    invoke(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === 'plugin:event|listen') {
        listenersByEvent[args.event] = callbacks.get(args.handler);
        return Promise.resolve(Object.keys(listenersByEvent).length);
      }
      if (cmd === 'inspect_dropped_paths') {
        return Promise.resolve((args.paths || []).map((p) => ({
          path: p,
          is_dir: !!w.__mockIsDir,
          is_file: !w.__mockIsDir,
          size: fileSizeBytes,
          media_ext: true,
        })));
      }
      if (cmd === 'get_dragged_file_size') {
        return Promise.resolve({ bytes: fileSizeBytes, path: args.path });
      }
      if (cmd === 'register_dragged_path') {
        return Promise.resolve(args.path);
      }
      if (cmd === 'read_dragged_file') {
        return Promise.resolve(Buffer.from(filePayload).toString('base64'));
      }
      return Promise.resolve(null);
    },
  };
  w.__I18N__ = {
    'restore.allow_dir_added': '目录已加入允许列表',
    'restore.allow_dir_add_failed': '加入允许目录失败',
  };
  w.SeedVR2 = {
    api: {
      get: () => Promise.resolve({ security: { allowed_base_dirs: ['outputs/'] } }),
      post: () => Promise.resolve({ status: 'ok' }),
    },
    toast: (msg, type) => toasts.push({ msg, type }),
  };
  const origErr = w.console.error.bind(w.console);
  w.console.error = (...a) => { errors.push(a.map(String).join(' ')); origErr(...a); };

  w.eval(BRIDGE);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded', { bubbles: true }));
  await sleep(20);

  async function drop(paths) {
    const cb = listenersByEvent['tauri://drag-drop'];
    assert.strictEqual(typeof cb, 'function', 'tauri://drag-drop listener must be registered');
    cb({ payload: { paths } });
    await sleep(80);
  }

  return { w, calls, errors, toasts, drop, close: () => dom.window.close(), externalEvents: () => externalEvents };
}

(async () => {
  // 1) Large file (>8MB) goes through invoke('get_dragged_file_size') -> invoke('register_dragged_path') -> path event
  {
    const env = await createBridgeWindow({ fileSizeBytes: 12 * 1024 * 1024, filePayload: 'LARGE' });
    await env.drop(['C:\\media\\big.mp4']);
    const cmds = env.calls.map((c) => c.cmd);
    assert(cmds.includes('get_dragged_file_size'), 'must call get_dragged_file_size via invoke');
    assert(cmds.includes('register_dragged_path'), 'must call register_dragged_path via invoke');
    assert(!cmds.includes('read_dragged_file'), 'large file must not read full bytes via base64');
    const sizeCall = env.calls.find((c) => c.cmd === 'get_dragged_file_size');
    assert.strictEqual(sizeCall.args.path, 'C:\\media\\big.mp4');
    assert.strictEqual(env.w.document.getElementById('draggedFilePath').value, 'C:\\media\\big.mp4');
    assert.strictEqual(env.externalEvents().length, 1, 'external file ready event dispatched once');
    assert.strictEqual(env.externalEvents()[0].size, 12 * 1024 * 1024);
    assert.strictEqual(env.w.document.getElementById('restoreFileInput').files.length, 0, 'no fake 0-byte File injected');
    assert.strictEqual(env.errors.filter((e) => e.includes('ReferenceError')).length, 0, 'no ReferenceError in bridge');
    console.log('ok - large dropped file uses invoke size/register and dispatches external-file-ready');
    env.close();
  }

  // 2) Small file (<=8MB) goes through invoke('read_dragged_file') and injects real bytes File
  {
    const payload = 'PNGDATA';
    const env = await createBridgeWindow({ fileSizeBytes: payload.length, filePayload: payload });
    await env.drop(['C:\\media\\cat.png']);
    const cmds = env.calls.map((c) => c.cmd);
    assert(cmds.includes('get_dragged_file_size'));
    assert(cmds.includes('read_dragged_file'), 'small file reads via read_dragged_file invoke');
    assert(!cmds.includes('register_dragged_path'));
    const input = env.w.document.getElementById('restoreFileInput');
    assert.strictEqual(input.files.length, 1);
    assert.strictEqual(input.files[0].size, payload.length, 'injected File has real payload byte size');
    assert.strictEqual(env.w.document.getElementById('draggedFilePath'), null, 'no stale file_path field');
    assert.strictEqual(env.errors.length, 0, 'no console errors on small file drop');
    console.log('ok - small dropped file reads via invoke and injects File with real bytes');
    env.close();
  }

  // 3) Folder named "foo.png" is classified by Rust inspect_dropped_paths (not by its extension)
  {
    const env = await createBridgeWindow({ fileSizeBytes: 100, filePayload: 'X' });
    env.w.__mockIsDir = true;
    const zone = env.w.document.getElementById('restoreUploadZone');
    zone.innerHTML = '<div class="sv-mode-tab" data-mode="batch"></div><input id="folderPath"><button id="btnScanFolder"></button>';
    let batchClicked = false;
    zone.querySelector('.sv-mode-tab').addEventListener('click', () => { batchClicked = true; });
    await env.drop(['D:\\media\\foo.png']);
    assert(batchClicked, 'directory named foo.png must switch to batch mode');
    assert(!env.calls.some((c) => c.cmd === 'read_dragged_file'), 'directory must never be read as a file');
    assert(env.w.document.getElementById('folderPath').value, 'common parent folder must be filled for batch scan');
    console.log('ok - directory named foo.png classified via inspect_dropped_paths as folder');
    env.close();
  }

  // 4) Static guard: never reference Tauri commands as bare JS functions
  {
    assert(!/(?<![\w.])get_dragged_file_size\s*\(/.test(BRIDGE), 'bare get_dragged_file_size call forbidden');
    assert(!/(?<![\w.])register_dragged_path\s*\(/.test(BRIDGE), 'bare register_dragged_path call forbidden');
    console.log('ok - static guard forbids bare command identifiers');
  }
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
