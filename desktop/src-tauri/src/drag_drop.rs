//! 文件拖拽支持（对应指导文档任务 4）。
//!
//! 文件拖拽支持（对应指导文档任务 4）。
//!
//! 数据流：
//! - Tauri 原生把 `tauri://drag-drop`（含**本地绝对路径**）转发给 WebView，
//!   由前端桥接脚本 `desktop-bridge.js` 消费并区分文件/文件夹：
//!   单文件 → 调 [`read_dragged_file`] 读字节构造 File 填入上传区并自动开始；
//!   多文件/文件夹 → 切批量模式并授权扫描目录（HTML5 drop 拿不到真实路径）。
//! - Rust 侧职责：在 main.rs 的 `on_window_event` 把拖入路径登记进 [`DraggedFiles`]
//!   白名单（Tauri 2 主窗口的拖放事件由窗口层 `WindowEvent::DragDrop` 派发；
//!   `on_webview_event` 分支保留作兜底。见 Issue #227），
//!   [`read_dragged_file`] 只允许读取白名单内的文件，
//!   防止 WebView 借该命令任意读取磁盘。
//!
//! 拖放事件 payload 与 Tauri 转发给前端的一致：`{ paths: string[], position }`。

use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::State;

/// 白名单最大条目数（超出时按最早插入顺序 LRU 淘汰，绝不清空全部有效授权）。
const MAX_WHITELIST_ENTRIES: usize = 512;

/// 与服务端 routes/restore/common.py 的 ALLOWED_IMAGE_EXTENSIONS + ALLOWED_VIDEO_EXTENSIONS 对齐
const ALLOWED_DRAG_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "bmp", "webp", "tiff", "mp4", "avi", "mov", "mkv", "webm", "flv", "wmv",
];

#[derive(Default)]
struct Whitelist {
    allowed: HashSet<PathBuf>,
    order: VecDeque<PathBuf>,
}

/// 允许读取的拖入文件白名单（仅由原生拖拽事件写入）
#[derive(Default)]
pub struct DraggedFiles {
    inner: Mutex<Whitelist>,
}

/// Windows canonicalize 会返回 `\\?\` 逐字路径前缀，与前端传入的普通路径不在同一命名空间。
fn strip_verbatim_prefix(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{}", rest));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    p
}

fn normalize_existing(path: &Path) -> PathBuf {
    // 存在的路径统一 canonicalize 并去除逐字前缀；不存在的路径按组件重组消除 / 与 \ 混用。
    let normalized = fs::canonicalize(path).unwrap_or_else(|_| path.components().collect());
    strip_verbatim_prefix(normalized)
}

impl DraggedFiles {
    /// 登记一批拖入路径（仅由 Rust 原生 WebviewEvent::DragDrop 调用；超容量按 LRU 逐条淘汰）
    pub fn allow_paths(&self, paths: impl IntoIterator<Item = PathBuf>) {
        let mut guard = self.inner.lock().unwrap();
        for p in paths {
            let norm = normalize_existing(&p);
            if guard.allowed.insert(norm.clone()) {
                guard.order.push_back(norm);
            }
        }
        while guard.allowed.len() > MAX_WHITELIST_ENTRIES {
            if let Some(oldest) = guard.order.pop_front() {
                guard.allowed.remove(&oldest);
            } else {
                break;
            }
        }
    }

    fn is_allowed(&self, path: &Path) -> bool {
        let guard = self.inner.lock().unwrap();
        let canon = normalize_existing(path);
        guard.allowed.contains(&canon)
            || guard
                .allowed
                .iter()
                .any(|base| base.is_dir() && canon.starts_with(base))
    }
}

/// 拖拽读取单文件上限（字节）：200MB，超出拒绝并错误提示
pub const MAX_DRAG_FILE_BYTES: u64 = 200 * 1024 * 1024;

/// 是否属于服务端支持的媒体扩展名（防止借拖拽通道读取任意非媒体文件）
pub fn has_allowed_media_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| ALLOWED_DRAG_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// 校验拖拽目标为已授权、类型合法且体积合规的文件。
pub fn validate_dragged_file(path: &Path, store: &DraggedFiles) -> Result<(), String> {
    if !store.is_allowed(path) {
        return Err("该文件未经过原生拖放授权，拒绝访问".into());
    }
    if !has_allowed_media_extension(path) {
        return Err("拖放文件类型不受支持（仅允许图片或视频）".into());
    }
    if !path.is_file() {
        return Err("路径不是文件".into());
    }
    let size = path.metadata().map_err(|e| format!("读取失败: {e}"))?.len();
    if size > MAX_DRAG_FILE_BYTES {
        return Err("文件超过 200MB，无法通过拖拽处理".into());
    }
    Ok(())
}

/// 前端命令：确认拖入路径已通过原生 Drop 授权（不自行添加白名单）。
#[tauri::command]
pub fn register_dragged_path(
    path: String,
    store: State<'_, DraggedFiles>,
) -> Result<String, String> {
    register_dragged_path_inner(&path, &store)
}

fn register_dragged_path_inner(path: &str, store: &DraggedFiles) -> Result<String, String> {
    let p = PathBuf::from(path);
    if !p.is_absolute() {
        return Err("拖入路径必须是绝对路径".into());
    }
    validate_dragged_file(&p, store)?;
    Ok(path.to_string())
}

/// 前端命令：读取已授权拖入文件大小（不读字节），供桥接判断按路径提交还是 base64。
#[tauri::command]
pub fn get_dragged_file_size(
    path: String,
    store: State<'_, DraggedFiles>,
) -> Result<serde_json::Value, String> {
    let p = PathBuf::from(&path);
    get_dragged_file_size_inner(&p, &store)
}

fn get_dragged_file_size_inner(path: &Path, store: &DraggedFiles) -> Result<serde_json::Value, String> {
    validate_dragged_file(path, store)?;
    let bytes = path.metadata().map_err(|e| format!("读取失败: {e}"))?.len();
    Ok(serde_json::json!({ "bytes": bytes, "path": path.to_string_lossy() }))
}

/// 前端命令：读取已授权拖入文件字节（base64），供桥接脚本构造 File 对象（<8MB 兜底）。
#[tauri::command]
pub fn read_dragged_file(
    path: String,
    store: State<'_, DraggedFiles>,
) -> Result<String, String> {
    read_dragged_file_inner(&path, &store)
}

/// 前端命令：查询本次原生 Drop 已授权路径的类型/大小（前端不再靠扩展名猜目录）。
#[tauri::command]
pub fn inspect_dropped_paths(
    paths: Vec<String>,
    store: State<'_, DraggedFiles>,
) -> Vec<serde_json::Value> {
    paths
        .into_iter()
        .take(512)
        .filter_map(|p| {
            let path = PathBuf::from(&p);
            if !store.is_allowed(&path) {
                return None;
            }
            let meta = fs::metadata(&path).ok()?;
            Some(serde_json::json!({
                "path": p,
                "is_dir": meta.is_dir(),
                "is_file": meta.is_file(),
                "size": meta.len(),
                "media_ext": has_allowed_media_extension(&path),
            }))
        })
        .collect()
}

fn read_dragged_file_inner(path: &str, store: &DraggedFiles) -> Result<String, String> {
    let p = PathBuf::from(path);
    validate_dragged_file(&p, store)?;
    let bytes = fs::read(&p).map_err(|e| format!("读取失败: {e}"))?;
    use base64::Engine as _;
    Ok(base64::engine::general_purpose::STANDARD.encode(&bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;

    #[test]
    fn whitelist_allows_registered_and_denies_others() {
        let store = DraggedFiles::default();
        store.allow_paths(vec![PathBuf::from("C:/imgs/a.png")]);
        assert!(store.is_allowed(Path::new("C:/imgs/a.png")));
        assert!(!store.is_allowed(Path::new("C:/Windows/system32/config/sam")));
    }

    #[test]
    fn whitelist_dir_covers_children() {
        let store = DraggedFiles::default();
        let dir = std::env::temp_dir().join(format!("seedvr2_drag_{}", std::process::id()));
        let child_dir = dir.join("sub");
        let child = child_dir.join("x.png");
        fs::create_dir_all(&child_dir).unwrap();
        fs::write(&child, b"fake png").unwrap();
        store.allow_paths(vec![dir.clone()]);
        assert!(store.is_allowed(&child));
        assert!(validate_dragged_file(&child, &store).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn whitelist_overflow_evicts_lru_without_clearing_recent_entries() {
        let store = DraggedFiles::default();
        let many: Vec<PathBuf> = (0..600).map(|i| PathBuf::from(format!("C:/p{i}.png"))).collect();
        store.allow_paths(many);
        assert!(store.is_allowed(Path::new("C:/p599.png")));
        assert!(!store.is_allowed(Path::new("C:/p0.png")));
        assert_eq!(store.inner.lock().unwrap().allowed.len(), MAX_WHITELIST_ENTRIES);
    }

    #[test]
    fn register_dragged_path_cannot_self_authorize_unregistered_file() {
        let dir = tempfile::tempdir().unwrap();
        let secret = dir.path().join("credentials.png");
        fs::write(&secret, b"private-bytes").unwrap();
        let store = DraggedFiles::default();
        let path_str = secret.to_string_lossy().to_string();

        assert!(register_dragged_path_inner(&path_str, &store).is_err());
        assert!(get_dragged_file_size_inner(&secret, &store).is_err());
        assert!(read_dragged_file_inner(&path_str, &store).is_err());

        store.allow_paths(vec![secret.clone()]);
        assert!(register_dragged_path_inner(&path_str, &store).is_ok());
        assert!(get_dragged_file_size_inner(&secret, &store).is_ok());
        assert_eq!(
            read_dragged_file_inner(&path_str, &store).unwrap(),
            base64::engine::general_purpose::STANDARD.encode(b"private-bytes")
        );
    }

    #[test]
    fn non_media_extensions_rejected_even_after_drop_allowlist() {
        let dir = tempfile::tempdir().unwrap();
        let secret = dir.path().join("id_ed25519.txt");
        fs::write(&secret, b"private-key-material").unwrap();
        let store = DraggedFiles::default();
        store.allow_paths(vec![secret.clone()]);
        assert!(read_dragged_file_inner(&secret.to_string_lossy(), &store).is_err());
        assert!(register_dragged_path_inner(&secret.to_string_lossy(), &store).is_err());
    }

    #[test]
    fn relative_paths_and_directories_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let store = DraggedFiles::default();
        store.allow_paths(vec![dir.path().to_path_buf()]);
        assert!(register_dragged_path_inner("relative/a.png", &store).is_err());
        assert!(register_dragged_path_inner(&dir.path().to_string_lossy(), &store).is_err());
    }

    #[test]
    fn validate_accepts_normal_file_and_rejects_missing() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.png");
        fs::write(&f, b"fake png").unwrap();
        let store = DraggedFiles::default();
        store.allow_paths(vec![f.clone()]);
        assert!(validate_dragged_file(&f, &store).is_ok());
        assert!(validate_dragged_file(&dir.path().join("missing.png"), &store).is_err());
    }
}
