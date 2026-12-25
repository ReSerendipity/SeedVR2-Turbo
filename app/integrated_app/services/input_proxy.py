#!/usr/bin/env python3
"""修复前素材低码率代理（B19 / P0-1 长期方案）。

背景：``data/uploads/`` 原始上传按 ``uploads_max_age_days``（默认 7 天）清理，
导致历史记录里的「修复前」素材在多数旧任务上 404，视频前后对比没有 before 源。
本模块在任务提交时尽力生成一份**与原始上传清理解耦**的低码率/缩略代理，
存放在 ``data/proxies/``（独立于 uploads 与 outputs），供 ``GET /api/restore/{id}/input``
优先命中；代理按 ``outputs_max_age_days`` 单独判龄清理，避免无限增长。

设计要点：
- 全部 best-effort：ffmpeg / Pillow 不可用或生成失败时返回 None，绝不影响任务提交；
- 代理文件命名 ``{task_id}.{ext}``，按 task_id 前缀唯一匹配，无需改 DB schema；
- 视频代理 ≤480px 宽、24fps、crf 32（约原文件的 5-10%），图片代理 ≤960px JPEG quality 72。
"""

from __future__ import annotations

import logging
import os
import subprocess
import threading
import time
import uuid
from pathlib import Path

logger = logging.getLogger(__name__)

PROXY_DIRNAME = "proxies"
_PROXY_TIMEOUT_SEC = 60
_PROXY_VIDEO_MAX_WIDTH = 480
_PROXY_IMAGE_MAX_SIDE = 960


def proxies_dir() -> Path:
    """返回代理目录绝对路径（相对项目根 cwd）。"""
    return Path(os.getcwd()) / "data" / PROXY_DIRNAME


def find_input_proxy(task_id: str) -> str | None:
    """按 task_id 查找已存在的代理文件，找不到返回 None。

    task_id 来自服务端生成或严格校验过的幂等键（[A-Za-z0-9_.-]{1,64}），
    不含路径分隔符，可安全用于文件名匹配。
    """
    if not task_id or any(c in task_id for c in "/\\"):
        return None
    root = proxies_dir()
    if not root.is_dir():
        return None
    for candidate in sorted(root.glob(f"{task_id}.*")):
        if candidate.is_file() and candidate.stat().st_size > 0:
            return str(candidate)
    return None


def _make_image_proxy(src: str, dst: Path) -> bool:
    try:
        from PIL import Image, ImageOps

        with Image.open(src) as raw:
            im = ImageOps.exif_transpose(raw)
            im.thumbnail((_PROXY_IMAGE_MAX_SIDE, _PROXY_IMAGE_MAX_SIDE))
            if im.mode not in ("RGB", "L"):
                im = im.convert("RGB")
            im.save(dst, format="JPEG", quality=72, optimize=True)
        return True
    except Exception as e:  # noqa: BLE001
        logger.debug("生成图片代理失败: %s", e)
        return False


def _make_video_proxy(src: str, dst: Path) -> bool:
    from app.integrated_app.video_processor import FFmpegWrapper

    ffmpeg = FFmpegWrapper().ffmpeg_path
    if not ffmpeg:
        return False
    cmd = [
        ffmpeg,
        "-y",
        "-i",
        src,
        "-vf",
        f"scale='min({_PROXY_VIDEO_MAX_WIDTH},iw)':-2",
        "-r",
        "24",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "32",
        "-movflags",
        "+faststart",
        str(dst),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=_PROXY_TIMEOUT_SEC, check=False)
        return proc.returncode == 0 and dst.is_file() and dst.stat().st_size > 0
    except (OSError, subprocess.SubprocessError) as e:
        logger.debug("生成视频代理失败: %s", e)
        return False


def ensure_input_proxy(task_id: str, input_path: str, media_type: str) -> str | None:
    """为已保存的原始素材生成低码率代理，返回代理路径；失败返回 None。

    Args:
       task_id: 修复任务 ID（用于代理命名）。
       input_path: 原始上传文件路径。
       media_type: "image" 或 "video"。
    """
    if not task_id or not input_path or not os.path.isfile(input_path):
        return None
    existing = find_input_proxy(task_id)
    if existing:
        return existing
    root = proxies_dir()
    try:
        root.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        logger.debug("创建代理目录失败: %s", e)
        return None

    if media_type == "video":
        dst = root / f"{task_id}.mp4"
        ok = _make_video_proxy(input_path, dst)
    else:
        dst = root / f"{task_id}.jpg"
        ok = _make_image_proxy(input_path, dst)

    if not ok:
        dst.unlink(missing_ok=True)
        logger.debug("跳过代理生成: task_id=%s media_type=%s", task_id, media_type)
        return None
    return str(dst)


def thumbnails_dir() -> Path:
    """历史记录缩略图缓存目录（data/proxies/thumbs/），与原始 uploads 清理解耦。"""
    return proxies_dir() / "thumbs"


_THUMB_LOCKS_GUARD = threading.Lock()
_THUMB_LOCKS: dict[str, threading.Lock] = {}
_FFMPEG_THUMB_SEMAPHORE = threading.BoundedSemaphore(2)


def ensure_thumbnail(record_id: int, src: str, task_type: str, size: int = 240) -> str | None:
    """生成或复用历史记录缩略图 JPEG（按源文件 mtime 命名，原子写避免并发坏图）。

    Args:
        record_id: 历史记录 ID（用于缓存命名）。
        src: 产物文件路径。
        task_type: "image" 或 "video"。
        size: 缩略图最长边（像素，调用方已钳位 64–512）。

    Returns:
        缩略图路径；失败返回 None（前端回退占位图标）。
    """
    if not src or not os.path.isfile(src):
        return None
    root = thumbnails_dir()
    try:
        root.mkdir(parents=True, exist_ok=True)
        src_mtime = os.path.getmtime(src)
    except OSError as e:
        logger.debug("准备缩略图目录失败: %s", e)
        return None

    # 文件名嵌入源文件 mtime：产物被覆盖后 URL 虽不变但 ETag/响应体立即刷新
    dst = root / f"{record_id}_{size}_{int(src_mtime)}.jpg"
    if dst.is_file() and dst.stat().st_size > 0:
        return str(dst)

    lock_key = f"{record_id}_{size}"
    with _THUMB_LOCKS_GUARD:
        lock = _THUMB_LOCKS.setdefault(lock_key, threading.Lock())
    with lock:
        if dst.is_file() and dst.stat().st_size > 0:
            return str(dst)
        tmp = root / f".{record_id}_{size}_{uuid.uuid4().hex}.tmp.jpg"
        try:
            if task_type == "video":
                # 限制并发 ffmpeg 抽帧进程数，避免历史列表首屏拉起大量子进程
                with _FFMPEG_THUMB_SEMAPHORE:
                    ok = _extract_video_thumbnail(src, tmp, size)
            else:
                ok = _make_image_thumbnail(src, tmp, size)
            if not ok or not tmp.is_file() or tmp.stat().st_size == 0:
                return None
            os.replace(tmp, dst)  # 同目录原子替换，读者不会看到半截 JPEG
            for old in root.glob(f"{record_id}_{size}_*.jpg"):
                if old != dst:
                    old.unlink(missing_ok=True)
            return str(dst)
        finally:
            tmp.unlink(missing_ok=True)


def _make_image_thumbnail(src: str, dst: Path, size: int) -> bool:
    try:
        from PIL import Image, ImageOps

        with Image.open(src) as raw:
            im = ImageOps.exif_transpose(raw)
            im.thumbnail((size, size))
            if im.mode not in ("RGB", "L"):
                im = im.convert("RGB")
            im.save(dst, format="JPEG", quality=78, optimize=True)
        return True
    except Exception as e:  # noqa: BLE001
        logger.debug("生成历史缩略图失败: %s", e)
        return False


def _extract_video_thumbnail(src: str, dst: Path, size: int) -> bool:
    from app.integrated_app.video_processor import FFmpegWrapper

    ffmpeg = FFmpegWrapper().ffmpeg_path
    if not ffmpeg:
        return False
    cmd = [
        ffmpeg,
        "-y",
        "-i",
        src,
        "-frames:v",
        "1",
        "-vf",
        f"scale='min({size},iw)':-2",
        "-q:v",
        "4",
        str(dst),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=_PROXY_TIMEOUT_SEC, check=False)
        return proc.returncode == 0 and dst.is_file() and dst.stat().st_size > 0
    except (OSError, subprocess.SubprocessError) as e:
        logger.debug("抽取视频首帧缩略图失败: %s", e)
        return False


def cleanup_expired_proxies(max_age_days: int) -> tuple[int, int]:
    """按保留天数清理过期代理文件（与原始 uploads 7 天清理解耦）。

    Returns:
        (删除文件数, 释放字节数)。
    """
    root = proxies_dir()
    if max_age_days <= 0 or not root.is_dir():
        return 0, 0
    cutoff = time.time() - max_age_days * 86400
    removed, freed = 0, 0
    for entry in root.rglob("*"):
        if not entry.is_file():
            continue
        try:
            st = entry.stat()
            if st.st_mtime < cutoff:
                size = st.st_size
                entry.unlink()
                removed += 1
                freed += size
        except OSError:
            continue
    if removed:
        logger.info("input proxy 清理: 删除 %d 个过期代理，释放 %.1fMB", removed, freed / (1024 * 1024))
    return removed, freed
