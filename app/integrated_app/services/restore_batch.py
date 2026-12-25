# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""SeedVR2 修复编排子模块（SVR-03 从 restore_service.py 拆出）。"""

from __future__ import annotations

import asyncio
import json
import logging
import os

from app.integrated_app.checkpoint import TaskCheckpoint, _file_fingerprint
from app.integrated_app.engines.seedvr2_engine import ImageInferenceConfig
from app.integrated_app.exceptions import DiskSpaceError
from app.integrated_app.history_db import HistoryDB, HistoryRecord
from app.integrated_app.metrics import compute_output_mean_luma, metrics_collector
from app.integrated_app.model_registry import model_registry
from app.integrated_app.optimization.gpu.vram_leak_detector import vram_leak_detector
from app.integrated_app.services.task_state import task_state_store
from app.integrated_app.utils.hashing import compute_file_sha256
from app.integrated_app.utils.retry import exponential_backoff_with_jitter

from .restore_degradation import (
    _DEGRADATION_TRACKED_KEYS,
    apply_ffmpeg_lineage,
    apply_oom_degradation,
)
from .restore_preflight import (
    _checkpoint_output_exists,
    _probe_media_geometry,
    create_batch_item,
    create_db_progress_persister,
    ensure_disk_space,
    is_ram_exhaustion,
)
from .restore_state import oom_breaker, quality_breaker

logger = logging.getLogger(__name__)


async def process_batch_background(
    batch_id: str,
    media_files: list,
    media_type: str,
    config: dict,
    use_model_size: str,
    history_db: HistoryDB,
    task_queue,
    app_config: dict,
    results_to_update: list | None = None,
    double_res: bool = False,
):
    """后台逐个处理批量任务（含自动重试 + 断点续跑）（服务层编排）。

    顺序处理媒体文件列表，每个文件失败后使用指数退避 + 抖动自动重试，
    重试次数和间隔从配置读取。处理过程中实时更新缓存和数据库状态。
    支持断点续跑：每个文件处理完成后保存 checkpoint，崩溃重启后可恢复。
    历史账目逐文件即时落库（P1-7），崩溃不丢已完成文件的记录。

    Args:
        batch_id: 批量任务 ID。
        media_files: 待处理文件路径列表。
        media_type: 媒体类型 "image"/"video"。
        config: 推理参数配置。
        use_model_size: 模型尺寸标识。
        history_db: 历史数据库实例。
        task_queue: 任务队列实例。
        app_config: 应用全局配置。
        results_to_update: 重试时传入的已有结果项列表（复用原结构），可选。
        double_res: 两倍模式开关（每个文件单独按短边×2 计算分辨率）。
    """
    task_state = await task_state_store.get(batch_id, history_db)
    if task_state is None:
        return

    # 心跳持久化器：在批量处理期间定期把进度写入 DB（刷新 updated_at + 断点续传），
    # 避免长视频被「卡死清理」因 DB 时间戳陈旧而误杀。
    db_persist = create_db_progress_persister(batch_id, history_db)

    # 初始化断点续跑管理器
    task_cfg = app_config.get("runtime", {}).get("task", {})
    checkpoint_dir = task_cfg.get("checkpoint_dir", "data/checkpoints")
    checkpoint_every = task_cfg.get("checkpoint_every", 1)
    project_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    checkpoint_mgr = TaskCheckpoint(os.path.join(project_root, checkpoint_dir))

    # 加载已有 checkpoint，跳过已完成的文件
    completed_fingerprints = checkpoint_mgr.get_completed_fingerprints(batch_id)
    completed_files_list: list[dict] = []
    if completed_fingerprints:
        # 从 checkpoint 恢复已完成文件列表
        ckpt_data = checkpoint_mgr.load_checkpoint(batch_id)
        if ckpt_data:
            completed_files_list = ckpt_data.get("completed_files", [])
        logger.info(f"批量任务 {batch_id} 从断点恢复：已完成 {len(completed_fingerprints)} 个文件")

    cached = task_state_store.get_cached_or_create(
        batch_id,
        template={
            "task_id": batch_id,
            "type": "batch",
            "media_type": media_type,
            "total": len(media_files),
            "completed": 0,
            "failed": 0,
            "current_index": -1,
            "current_file": "",
            "results": [],
            "config": config,
            "use_model_size": use_model_size,
        },
    )

    results = cached["results"]
    if results_to_update is not None:
        # P1-5：重试场景 results 里已有上一轮结果（已完成项保持 completed），
        # 计数必须续算——历史实现从 0 重来并在每步覆盖缓存，重试 2 个失败文件后
        # 进度会显示 completed=2/total=10
        completed = sum(1 for r in results if r.get("status") == "completed")
        failed = 0
        # 缓存里的 failed 计数同步清零（重试前失败项已被端点重置为 pending）
        task_state_store.update_cached(batch_id, completed=completed, failed=0)
    else:
        completed = 0
        failed = 0
    engine = model_registry.get_engine()

    # D9：批量进度 SSE 事件推送（发布到 task_event_bus，按 batch_id 分片；
    # 无订阅者时 publish 为 O(1) 早退，不影响既有轮询路径）
    from app.integrated_app.services.task_events import task_event_bus

    def _emit_progress() -> None:
        snap = task_state_store.get_cached(batch_id) or {}
        task_event_bus.publish(
            batch_id,
            {
                "batch_id": batch_id,
                "status": snap.get("status", "processing"),
                "progress": snap.get("progress", 0),
                "completed": snap.get("completed", 0),
                "failed": snap.get("failed", 0),
                "current_index": snap.get("current_index", -1),
                "current_file": snap.get("current_file", ""),
                "current_progress": snap.get("current_progress", 0),
            },
        )

    if engine is None:
        await task_state_store.update(
            batch_id,
            history_db,
            status="failed",
            error_message="引擎实例不可用",
        )
        return

    # 磁盘空间预检（成本治理 P0-1）：批量任务输出量大，启动前先确认剩余空间。
    # 空间不足时直接标记任务失败并返回（逐文件落库语义下不会有任何账目残留）
    try:
        ensure_disk_space(
            os.path.join(os.getcwd(), "outputs"),
            float((app_config.get("retention", {}) or {}).get("disk_min_free_gb", 5.0) or 0),
        )
    except DiskSpaceError as e:
        await task_state_store.update(batch_id, history_db, status="failed", error_message=e.message)
        return

    # 默认输出子目录名 (仅模板解析失败时回退时使用)
    output_subdir = "image" if media_type == "image" else "video"

    batch_cfg = app_config.get("runtime", {}).get("batch", {})
    max_retries = batch_cfg.get("max_retries", 2)
    retry_base = batch_cfg.get("retry_base_delay_seconds", 1.0)
    retry_max = batch_cfg.get("retry_max_delay_seconds", 30.0)

    for i, media_path in enumerate(media_files):
        # 断点续跑：跳过已完成的文件
        if media_path in completed_fingerprints:
            fp = completed_fingerprints[media_path]
            # 验证文件指纹（大小 + 修改时间）是否一致
            current_fp = _file_fingerprint(media_path)
            if fp.get("size", 0) == current_fp.get("size", 0) and fp.get("mtime", 0) == current_fp.get("mtime", 0):
                if not _checkpoint_output_exists(fp.get("output_path")):
                    logger.warning(f"断点续跑：成品缺失或为空，重新处理 {media_path}")
                    completed_files_list = [item for item in completed_files_list if item.get("path") != media_path]
                else:
                    logger.debug(f"断点续跑：跳过已结束文件 {media_path}")
                    completed += 1
                    task_state_store.update_cached(batch_id, completed=completed)
                    # 为跳过的文件创建结果项
                    task_item = create_batch_item(media_path)
                    task_item["status"] = "completed"
                    task_item["output_path"] = fp.get("output_path", "")
                    results.append(task_item)
                    # P1-7：逐文件即时落库，崩溃/重启不再丢失已完成文件的账目
                    skip_geometry = await asyncio.to_thread(_probe_media_geometry, media_path, media_type)
                    await history_db.add_record(
                        HistoryRecord(
                            task_type=media_type,
                            input_file=media_path,
                            model_size=use_model_size,
                            status="completed",
                            output_file=fp.get("output_path", ""),
                            input_width=skip_geometry[0] if skip_geometry else 0,
                            input_height=skip_geometry[1] if skip_geometry else 0,
                            input_duration_sec=skip_geometry[2] if skip_geometry else 0.0,
                        )
                    )
                    continue
            else:
                logger.warning(f"断点续跑：文件指纹不匹配，重新处理 {media_path}")

        if task_queue.is_cancelled(batch_id):
            for remaining in media_files[i:]:
                cancel_geometry = await asyncio.to_thread(_probe_media_geometry, remaining, media_type)
                await history_db.add_record(
                    HistoryRecord(
                        task_type=media_type,
                        input_file=remaining,
                        model_size=use_model_size,
                        status="cancelled",
                        error_message="批量任务被取消",
                        input_width=cancel_geometry[0] if cancel_geometry else 0,
                        input_height=cancel_geometry[1] if cancel_geometry else 0,
                        input_duration_sec=cancel_geometry[2] if cancel_geometry else 0.0,
                    )
                )
            break

        if results_to_update is not None and i < len(results_to_update):
            task_item = results_to_update[i]
            task_item["status"] = "processing"
            task_item["retry_count"] = 0
        else:
            task_item = create_batch_item(media_path)
            task_item["status"] = "processing"
            results.append(task_item)
        current_filename = os.path.basename(media_path)
        task_state_store.update_cached(batch_id, current_index=i, current_file=current_filename)
        _emit_progress()

        last_error = None
        # P0-3：本文件的 OOM 降级事件记录（写入该文件历史记录 parameters）
        degradation_events: list[dict] = []

        # 两倍模式：每个文件需要单独计算分辨率（因为不同文件分辨率可能不同）
        current_config = config.copy()  # 为当前文件创建配置副本
        if double_res and media_type == "image":
            try:
                from PIL import Image

                from app.integrated_app.spec import (
                    capped_double_res_target,
                    double_res_tile_params,
                    resolve_max_output_side,
                )

                with Image.open(media_path) as im:
                    width, height = im.size
                if width > 0 and height > 0:
                    short_edge = min(width, height)
                    # P1-7：复用单任务链路的像素上限（8MP）与 inference.max_output_side
                    # 钳位，历史实现直接 short_edge*2 会绕过上限导致大图显存超卖
                    target_res = capped_double_res_target(
                        width,
                        height,
                        max_output_side=resolve_max_output_side(app_config),
                    )
                    tile_size, tile_overlap = double_res_tile_params(short_edge)
                    current_config["resolution"] = target_res
                    current_config["encode_tile_size"] = tile_size
                    current_config["encode_tile_overlap"] = tile_overlap
                    current_config["decode_tile_size"] = tile_size
                    current_config["decode_tile_overlap"] = tile_overlap
                    logger.info(
                        f"[double_res] 文件 {os.path.basename(media_path)}: 图片尺寸 {width}x{height} "
                        f"-> 短边 {short_edge} -> 分辨率 {target_res}"
                    )
            except Exception as e:
                logger.warning(f"[double_res] 无法读取图片尺寸 {media_path}, 保留原分辨率：{e}")

        for attempt in range(max_retries + 1):
            task_item["retry_count"] = attempt
            try:
                # 输出路径模板渲染 (user_preferences.output_path_template):
                # 占位符 {project_root}/{task_type}/{input_dir}/{input_name}/{ext}
                # -> 项目根目录/任务类型 (image/video)/输入目录/输入文件名 (不含扩展名)/扩展名 (含点号)
                # 默认模板 "{project_root}/outputs/{task_type}/restored/{input_name}{ext}" 输出到项目根目录的 outputs 子目录
                try:
                    template = app_config.get("user_preferences", {}).get(
                        "output_path_template", "{project_root}/outputs/{task_type}/restored/{input_name}{ext}"
                    )
                    project_root = os.getcwd()
                    task_type_for_template = media_type  # "image" or "video"
                    input_dir = os.path.dirname(media_path)
                    input_stem = os.path.splitext(os.path.basename(media_path))[0]
                    input_ext = os.path.splitext(media_path)[1]  # 含点号，如 ".png"
                    rendered = (
                        template.replace("{project_root}", project_root)
                        .replace("{task_type}", task_type_for_template)
                        .replace("{input_dir}", input_dir)
                        .replace("{input_name}", input_stem)
                        .replace("{ext}", input_ext)
                    )
                    # 渲染结果缺少文件名 (空模板/以分隔符结尾): 视为解析失败
                    # 注：必须在 normpath 之前检查，否则空串被归一化为 "." 会绕过校验
                    if not os.path.basename(rendered):
                        raise ValueError(f"模板渲染结果缺少文件名：{rendered!r}")
                    # 归一化分隔符 (模板用 / 而 Windows 用反斜杠): 保证输出路径风格统一
                    rendered = os.path.normpath(rendered)
                    output_dir = os.path.dirname(rendered)
                    output_name = os.path.basename(rendered)
                    # 模板未含目录 (如仅文件名) 时回退到输入文件所在目录，再回退当前工作目录
                    if not output_dir:
                        output_dir = input_dir or os.getcwd()
                    # 渲染结果为 "."/".." 等相对名：视为解析失败
                    if output_name in (".", ".."):
                        raise ValueError(f"模板渲染结果缺少有效文件名：{rendered!r}")
                except Exception as e:
                    # 模板解析失败：回退到原行为 (outputs/{image|video} + 默认随机命名), 不中断批量任务
                    logger.warning(f"输出路径模板解析失败，回退默认输出目录：{e}")
                    output_dir = os.path.join(os.getcwd(), "outputs", output_subdir)
                    output_name = None
                await asyncio.to_thread(os.makedirs, output_dir, exist_ok=True)

                if media_type == "image":
                    image_config = ImageInferenceConfig(
                        **{k: v for k, v in current_config.items() if k in ImageInferenceConfig.__dataclass_fields__}
                    )
                    result = await engine.infer_image(
                        image_path=media_path,
                        output_dir=output_dir,
                        config=image_config,
                        output_name=output_name,
                        # P3-1：批量场景水印绑定 batch_id（批内统一归属）
                        watermark_payload=batch_id,
                    )
                else:
                    # 批量任务的进度回调（同步函数 - 推理在工作线程同步执行）
                    # 注意：使用默认参数捕获 i，避免闭包延迟绑定问题
                    def progress_callback(current_frame: int, total_frames: int, progress: float, _i=i, **kwargs):
                        task_state_store.update_cached(
                            batch_id,
                            current_index=_i,
                            current_progress=round(progress, 1),
                        )
                        # 定期把进度写 DB，保证批处理内长视频期间 updated_at 保持新鲜
                        db_persist(progress)
                        _emit_progress()

                    engine.set_progress_callback(progress_callback)
                    # OOM 降级可能向 current_config 注入 blocks_to_swap / tile 参数；
                    # 仅在键存在时传入，避免用 0 覆盖引擎默认的 blockswap 配置
                    infer_kwargs = {
                        "resolution": current_config["resolution"],
                        "max_resolution": current_config["max_resolution"],
                        "cache_model": current_config["cache_model"],
                        "seed": current_config["seed"],
                        # 首次尝试就保留段帧，失败后的重试才有可校验的续跑素材。
                        "resume_frames": (max_retries > 0),
                    }
                    # P1-4：与单任务链路对齐透传 blocks_to_swap / batch_size /
                    # force_reload_dit 及 VAE tile（tile 键让 TILE_DECREASE 生效）
                    for key in (
                        "blocks_to_swap",
                        "batch_size",
                        "force_reload_dit",
                        "encode_tile_size",
                        "encode_tile_overlap",
                        "decode_tile_size",
                        "decode_tile_overlap",
                    ):
                        if key in current_config:
                            infer_kwargs[key] = current_config[key]
                    result = await engine.infer_video(
                        video_path=media_path,
                        output_dir=output_dir,
                        output_name=output_name,
                        # P3-1：批量场景水印绑定 batch_id
                        watermark_payload=batch_id,
                        **infer_kwargs,
                    )

                if result.success:
                    task_item["status"] = "completed"
                    task_item["output_path"] = result.output_path
                    task_item["processing_time"] = result.processing_time
                    task_item["error"] = None
                    completed += 1
                    # 推理指标记账 + 输出体积统计（成本治理 P1-1）
                    output_size = 0
                    try:
                        if result.output_path and os.path.exists(result.output_path):
                            output_size = os.path.getsize(result.output_path)
                    except OSError:
                        output_size = 0
                    # MLOps P-2：输出侧轻量质量信号（视频产出由 helper 判扩展名后返回 None）
                    output_mean_luma = await asyncio.to_thread(compute_output_mean_luma, result.output_path or "")
                    task_item["output_size_bytes"] = output_size
                    task_item["vram_peak_mb"] = float(
                        (getattr(result, "metadata", None) or {}).get("vram_peak_mb") or 0.0
                    )
                    metrics_collector.record_inference(
                        success=True,
                        duration=result.processing_time or 0.0,
                        model_size=use_model_size,
                        input_type=media_type,
                        output_mean_luma=output_mean_luma,
                    )
                    # 评估 A3 整改：批量链路同样喂入质量劣化熔断（与单任务路径同语义）
                    try:
                        quality_breaker.record_output_luma(output_mean_luma)
                    except Exception as qb_err:  # noqa: BLE001 — 观测面失败不影响主流程
                        logger.warning(f"[{batch_id}] 质量劣化熔断记录失败（忽略）: {qb_err}")
                    # P2-4：批量链路同样喂入显存泄漏检测器
                    batch_vram = float(task_item.get("vram_peak_mb") or 0.0)
                    if batch_vram > 0:
                        try:
                            vram_leak_detector.record(
                                peak_mb=batch_vram,
                                model_size=use_model_size,
                                input_type=media_type,
                                task_id=batch_id,
                            )
                        except Exception as leak_err:  # noqa: BLE001 — 检测失败不影响主流程
                            logger.warning(f"[{batch_id}] 显存泄漏检测失败: {leak_err}")
                    task_state_store.update_cached(batch_id, completed=completed)

                    # 断点续跑：保存 checkpoint
                    completed_files_list.append({**_file_fingerprint(media_path), "output_path": result.output_path})
                    remaining_files = media_files[i + 1 :]
                    if checkpoint_mgr.should_checkpoint(completed, checkpoint_every):
                        checkpoint_mgr.save_checkpoint(
                            batch_id,
                            total=len(media_files),
                            completed_files=completed_files_list,
                            remaining=remaining_files,
                            config=current_config,
                            media_type=media_type,
                            use_model_size=use_model_size,
                        )
                    break
                else:
                    last_error = result.error or "未知错误"
                    if attempt < max_retries and not is_ram_exhaustion(last_error):
                        task_item["status"] = "retrying"
                        logger.warning(
                            f"批量处理 {batch_id} {media_type} {i+1}/{len(media_files)} 第{attempt+1}次失败，重试中：{media_path}, {last_error}"
                        )
                        # OOM 坏案例降级（P0-2）：重试前分类失败并调整参数
                        if apply_oom_degradation(current_config, config, last_error, attempt + 1, app_config):
                            # P0-3：记录降级事件供血缘落库
                            degradation_events.append(
                                {
                                    "attempt": attempt + 1,
                                    "error": last_error[:300],
                                    "adjusted": {
                                        k: current_config.get(k)
                                        for k in _DEGRADATION_TRACKED_KEYS
                                        if k in current_config
                                    },
                                }
                            )
                        await exponential_backoff_with_jitter(attempt, base=retry_base, max_delay=retry_max)
                    else:
                        task_item["status"] = "failed"
                        task_item["error"] = last_error
                        failed += 1
                        metrics_collector.record_inference(
                            success=False,
                            duration=float(result.processing_time or 0.0),
                            model_size=use_model_size,
                            input_type=media_type,
                        )
                        task_state_store.update_cached(batch_id, failed=failed)
                        if is_ram_exhaustion(last_error):
                            # 评估 P2-2：RAM 守卫属资源耗尽，跳过重试并计入熔断
                            logger.error(f"批量处理遇系统内存耗尽，跳过该文件重试：{media_path}")
                            oom_breaker.record_failure(is_oom=True)

            except asyncio.CancelledError:
                # P0-3 / P2-14：取消或超时都要为「当前文件」补写账目（此前直接 raise 跳过
                # 批末落账），并按 is_timed_out 区分超时与用户取消
                timed_out = getattr(task_queue, "is_timed_out", lambda _tid: False)(batch_id)
                cancel_reason = "任务执行超时" if timed_out else "用户取消"
                task_item["status"] = "cancelled"
                task_item["error"] = cancel_reason
                try:
                    cancel_geometry = await asyncio.to_thread(_probe_media_geometry, media_path, media_type)
                    await history_db.add_record(
                        HistoryRecord(
                            task_type=media_type,
                            input_file=media_path,
                            model_size=use_model_size,
                            status="cancelled",
                            error_message=f"{cancel_reason}：{current_filename}",
                            input_width=cancel_geometry[0] if cancel_geometry else 0,
                            input_height=cancel_geometry[1] if cancel_geometry else 0,
                            input_duration_sec=cancel_geometry[2] if cancel_geometry else 0.0,
                        )
                    )
                except Exception as record_err:  # noqa: BLE001 — 取消路径落账失败不掩盖取消语义
                    logger.warning(f"[{batch_id}] 取消路径补写当前文件账目失败: {record_err}")
                if timed_out:
                    await task_state_store.update(
                        batch_id,
                        history_db,
                        status="failed",
                        error_message=f"批量任务执行超时（文件 {current_filename}），已强制终止",
                    )
                raise
            except Exception as e:
                last_error = str(e)
                if attempt < max_retries and not is_ram_exhaustion(last_error):
                    task_item["status"] = "retrying"
                    logger.warning(
                        f"批量处理 {batch_id} {media_type} {i+1}/{len(media_files)} 第{attempt+1}次异常，重试中：{media_path}, {e}"
                    )
                    # OOM 坏案例降级（P0-2）：重试前分类异常并调整参数
                    if apply_oom_degradation(current_config, config, last_error, attempt + 1, app_config):
                        # P0-3：记录降级事件供血缘落库
                        degradation_events.append(
                            {
                                "attempt": attempt + 1,
                                "error": last_error[:300],
                                "adjusted": {
                                    k: current_config.get(k) for k in _DEGRADATION_TRACKED_KEYS if k in current_config
                                },
                            }
                        )
                    await exponential_backoff_with_jitter(attempt, base=retry_base, max_delay=retry_max)
                else:
                    task_item["status"] = "failed"
                    task_item["error"] = last_error
                    failed += 1
                    metrics_collector.record_inference(
                        success=False,
                        duration=0.0,
                        model_size=use_model_size,
                        input_type=media_type,
                    )
                    task_state_store.update_cached(batch_id, failed=failed)
                    if is_ram_exhaustion(last_error):
                        # 评估 P2-2：RAM 守卫属资源耗尽，跳过重试并计入熔断
                        logger.error(f"批量处理遇系统内存耗尽，跳过该文件重试：{media_path}")
                        oom_breaker.record_failure(is_oom=True)
                    logger.error(
                        f"批量处理 {batch_id} {media_type} {i+1}/{len(media_files)} 最终失败：{media_path}, {e}"
                    )

        # P1-7：每个文件处理完成后立即落库（原实现攒到批末一次性插入，
        # 崩溃即丢失整批账目；逐文件插入在 WAL 单写者模型下开销可忽略）
        # P0-3：批量链路发生降级时，把事件写入该文件记录的 parameters（血缘可解释性）
        batch_parameters_json = ""
        # P1-1：源文件内容哈希（内容寻址血缘，线程内计算不阻塞事件循环）
        input_sha256 = await asyncio.to_thread(compute_file_sha256, media_path)
        if degradation_events:
            batch_parameters_json = json.dumps(
                {
                    "degradation": {
                        "degraded": True,
                        "events": degradation_events,
                        "note": "批量推理失败自动重试，参数已按降级阶梯调整",
                    }
                },
                ensure_ascii=False,
            )
        # 数据治理 P1-2：视频任务把 ffmpeg 版本写入 parameters（编码器血缘，
        # 进程级缓存；置于降级合并之后，避免被覆盖）
        batch_parameters_json = apply_ffmpeg_lineage(batch_parameters_json, media_type)
        # 输入分布台账（评估 P2-4a）：批量主路径每文件探测一次宽高/时长；失败留 0
        geometry = await asyncio.to_thread(_probe_media_geometry, media_path, media_type)
        await history_db.add_record(
            HistoryRecord(
                task_type=media_type,
                input_file=media_path,
                model_size=use_model_size,
                status=task_item["status"],
                parameters=batch_parameters_json,
                output_file=task_item.get("output_path") or "",
                processing_time=float(task_item.get("processing_time") or 0.0),
                error_message=task_item.get("error") or "",
                output_size_bytes=int(task_item.get("output_size_bytes") or 0),
                vram_peak_mb=float(task_item.get("vram_peak_mb") or 0.0),
                input_sha256=input_sha256,
                input_width=geometry[0] if geometry else 0,
                input_height=geometry[1] if geometry else 0,
                input_duration_sec=geometry[2] if geometry else 0.0,
            )
        )

        progress = round(((i + 1) / len(media_files)) * 100, 1)
        await task_state_store.update(batch_id, history_db, progress=progress)
        _emit_progress()

    final_status = "cancelled" if task_queue.is_cancelled(batch_id) else "completed"
    final_cached = task_state_store.get_cached(batch_id) or {}
    final_progress = 100.0 if final_status == "completed" else final_cached.get("progress", 0)
    await task_state_store.update(
        batch_id,
        history_db,
        status=final_status,
        progress=final_progress,
    )
    # D9：推送批量终态（缓存最终状态，迟到订阅者也能立即拿到）
    task_event_bus.publish_final(
        batch_id,
        {
            "batch_id": batch_id,
            "status": final_status,
            "progress": final_progress,
            "completed": completed,
            "failed": failed,
        },
    )

    # 批量任务完成后清理 checkpoint
    if final_status == "completed":
        checkpoint_mgr.remove_checkpoint(batch_id)
        logger.info(f"批量任务 {batch_id} checkpoint 已清理")

    logger.info(f"批量任务 {batch_id} 完成：{completed} 成功，{failed} 失败")
