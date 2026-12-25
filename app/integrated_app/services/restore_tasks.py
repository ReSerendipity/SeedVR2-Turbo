# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""SeedVR2 修复编排子模块（SVR-03 从 restore_service.py 拆出）。"""

from __future__ import annotations

import asyncio
import dataclasses
import logging
import os
from collections.abc import Callable

from app.integrated_app.bad_case_retry import (
    FailureType,
    classify_failure,
    retry_with_bad_case_detection,
)
from app.integrated_app.engines.seedvr2_engine import ImageInferenceConfig
from app.integrated_app.history_db import HistoryDB
from app.integrated_app.metrics import compute_output_mean_luma, metrics_collector
from app.integrated_app.model_registry import model_registry
from app.integrated_app.optimization.gpu.vram_leak_detector import vram_leak_detector
from app.integrated_app.services.task_state import task_state_store

from .restore_degradation import (
    apply_ffmpeg_lineage,
    build_degradation_metadata,
    merge_degradation_into_parameters,
    merge_provenance_into_parameters,
)
from .restore_preflight import (
    create_db_progress_persister,
    model_size_from_dit_model,
    resolve_retry_config,
)
from .restore_state import oom_breaker, quality_breaker

logger = logging.getLogger(__name__)


async def run_task_with_state(
    task_id: str,
    record_id: int,
    task_fn: Callable,
    history_db: HistoryDB,
    task_queue,
    input_type: str = "image",
    model_size: str = "unknown",
):
    """公共任务执行模板 - 统一状态管理和异常处理。

    封装任务执行的通用流程：
    1. 更新状态为 processing
    2. 检查取消状态
    3. 获取引擎实例
    4. 执行实际推理函数
    5. 根据结果更新状态为 completed/failed/cancelled，并记录推理指标与输出体积
    6. 异常统一处理并记录日志

    Args:
        task_id: 任务 ID。
        record_id: 历史记录 ID。
        task_fn: 实际推理函数，接收 engine 参数，返回 RestoreResult。
        history_db: 历史数据库实例。
        task_queue: 任务队列实例。
        input_type: 输入类型（"image"/"video"），用于推理指标归因（P1-1）。
        model_size: 模型档位标识，用于推理指标归因（P1-1）。
    """
    try:
        # P1-2: 任务开始即刷新活动时间戳，空闲卸载不会打断执行中的任务
        model_registry.touch_activity()
        await task_state_store.update(task_id, history_db, status="processing")
        await history_db.update_record(record_id, status="processing")

        if task_queue.is_cancelled(task_id):
            raise asyncio.CancelledError()

        engine = model_registry.get_engine()
        if engine is None:
            raise RuntimeError("引擎实例不可用")

        result = await task_fn(engine)

        if task_queue.is_cancelled(task_id):
            raise asyncio.CancelledError()

        if result.success:
            output_size = 0
            try:
                if result.output_path and os.path.exists(result.output_path):
                    output_size = os.path.getsize(result.output_path)
            except OSError:
                output_size = 0
            # MLOps P-2：输出侧轻量质量信号（best-effort，失败不影响主流程）
            # P2-9：解码输出图计算亮度是同步 CPU/IO 操作，移入线程避免阻塞事件循环
            output_mean_luma = await asyncio.to_thread(compute_output_mean_luma, result.output_path or "")
            # P2-1: VRAM 峰值落库（引擎 metadata.vram_peak_mb）
            vram_peak_mb = float((getattr(result, "metadata", None) or {}).get("vram_peak_mb") or 0.0)
            await task_state_store.update(
                task_id,
                history_db,
                status="completed",
                progress=100.0,
                output_path=result.output_path,
                processing_time=result.processing_time,
            )
            await history_db.update_record(
                record_id,
                status="completed",
                output_file=result.output_path,
                processing_time=result.processing_time,
                output_size_bytes=output_size,
                vram_peak_mb=vram_peak_mb,
            )
            # 推理指标记账（成本治理 P1-1）：/api/system/metrics 的推理计数由此点亮
            metrics_collector.record_inference(
                success=True,
                duration=result.processing_time or 0.0,
                model_size=model_size,
                input_type=input_type,
                output_mean_luma=output_mean_luma,
            )
            # 评估 A3 整改：输出亮度喂入质量劣化熔断（阈值判定 + 告警 + 自动回滚钩子）。
            # best-effort：熔断内部吞异常，不拖垮任务收尾路径
            try:
                quality_breaker.record_output_luma(output_mean_luma)
            except Exception as qb_err:  # noqa: BLE001 — 观测面失败不影响主流程
                logger.warning(f"质量劣化熔断记录失败（忽略）: {qb_err}")
            # P2-4：显存泄漏自动告警（峰值落库后喂给趋势检测器）
            if vram_peak_mb > 0:
                try:
                    vram_leak_detector.record(
                        peak_mb=vram_peak_mb,
                        model_size=model_size,
                        input_type=input_type,
                        task_id=task_id,
                    )
                except Exception as leak_err:  # noqa: BLE001 — 检测失败不影响主流程
                    logger.warning(f"[{task_id}] 显存泄漏检测失败: {leak_err}")
            # P2-12：成功推理复位 OOM 熔断器
            oom_breaker.record_success()
            logger.info(f"任务完成: {task_id}, 耗时 {result.processing_time:.1f}s, 输出 {output_size} 字节")
        else:
            error = result.error or "未知错误"
            await task_state_store.update(task_id, history_db, status="failed", error_message=error)
            await history_db.update_record(record_id, status="failed", error_message=error)
            metrics_collector.record_inference(
                success=False,
                duration=result.processing_time or 0.0,
                model_size=model_size,
                input_type=input_type,
            )
            # P2-12：OOM 失败计入熔断（非 OOM 失败重置连续计数）；
            # 系统内存守卫（RAM）同属资源耗尽，同样计入熔断（评估 P2-2）
            _has_failure, failure_type, _reason = classify_failure(message=error)
            oom_breaker.record_failure(is_oom=(failure_type in (FailureType.OOM, FailureType.RAM)))
            logger.error(f"任务失败: {task_id}, 错误: {result.error}")

    except asyncio.CancelledError:
        # P0-3：超时与用户取消都表现为 CancelledError（worker 先打 _timed_out_ids 标记），
        # 必须区分记账：超时记 failed + 超时原因，用户取消才记 cancelled/用户取消
        if getattr(task_queue, "is_timed_out", lambda _tid: False)(task_id):
            timeout_s = getattr(task_queue, "task_timeout_seconds", 0)
            timeout_msg = f"任务执行超时（超过 {timeout_s}s），已强制终止"
            await task_state_store.update(task_id, history_db, status="failed", error_message=timeout_msg)
            await history_db.update_record(record_id, status="failed", error_message=timeout_msg)
            logger.error(f"任务超时终止: {task_id}（{timeout_msg}）")
        else:
            await task_state_store.update(task_id, history_db, status="cancelled", error_message="用户取消")
            await history_db.update_record(record_id, status="cancelled", error_message="用户取消")
            logger.info(f"任务已取消: {task_id}")
        raise
    except Exception as e:
        logger.error(f"任务异常: {task_id}, {e}")
        await task_state_store.update(task_id, history_db, status="failed", error_message=str(e))
        await history_db.update_record(record_id, status="failed", error_message=str(e))


async def process_image_task(
    task_id: str,
    record_id: int,
    input_path: str,
    params,
    history_db: HistoryDB,
    task_queue,
    output_name: str | None = None,
):
    """后台单张图像修复任务（服务层编排）。

    Args:
        task_id: 任务 ID。
        record_id: 历史记录 ID。
        input_path: 输入图片路径。
        params: 图像修复参数（ImageRestoreParams）。
        history_db: 历史数据库实例。
        task_queue: 任务队列实例。
        output_name: 期望输出文件名（上传分支用来保住用户原始文件名——输入路径
            已被上传缓存层改名为 `<时间戳>_<原名>_<uuid6>`，引擎从路径推会丢原名）。
            None 时由引擎按输入名生成。
    """

    # 重要：进度回调必须为同步函数。
    # infer_image 在 asyncio.to_thread 中同步执行，回调被同步调用；
    # 若此处注册 async 函数，其函数体不会被执行（仅产生未 await 的 coroutine），
    # 导致进度永远停留在 0%。
    # db_persist: 定期把进度写入 DB（刷新 updated_at + 断点续传），在异步上下文创建。
    db_persist = create_db_progress_persister(task_id, history_db)

    def _progress_callback(current_frame: int, total_frames: int, progress: float, **kwargs):
        # 仅更新内存缓存（同步），DB 持久化由 run_task_with_state 在终态时统一写
        task_state_store.update_cached(
            task_id,
            current_frame=current_frame,
            total_frames=total_frames,
            progress=round(progress, 1),
            message=kwargs.get("message", ""),
        )
        # 定期把进度同步到 DB，保证长任务工作期间 updated_at 保持新鲜
        db_persist(progress)

    async def _do_infer(engine):
        engine.set_progress_callback(_progress_callback)
        output_dir = os.path.join(os.getcwd(), "outputs", "image")
        image_config = ImageInferenceConfig(
            **{k: v for k, v in params.model_dump().items() if k in ImageInferenceConfig.__dataclass_fields__}
        )

        # OOM 坏案例自动重试（成本治理 P0-2）：降级阶梯 blocks_to_swap↑ → resolution↓ → 种子轮换。
        # 精度降级（fp16→fp8）在当前引擎架构下不生效（checkpoint 在 load_model 时固定），
        # 保留在阶梯中，引擎未来支持精度热切换后自动获益
        force_reload = {"flag": False}

        def _on_retry(attempt: int, max_attempts: int, reason: str) -> None:
            if attempt > 0:
                force_reload["flag"] = True
                logger.warning(f"[{task_id}] 推理失败，自动重试 {attempt}/{max_attempts}: {reason}")

        async def _generate(**kwargs):
            cfg = kwargs.get("config") or image_config
            if force_reload["flag"] and not cfg.force_reload_dit:
                # 已缓存的 DiT 以旧 blocks_to_swap 加载，重试必须强制重载新参数才生效
                cfg = dataclasses.replace(cfg, force_reload_dit=True)
            # P3-1：水印 payload 绑定 task_id（输出图可反查到本任务与参数）
            return await engine.infer_image(
                image_path=input_path,
                output_dir=output_dir,
                config=cfg,
                output_name=output_name,
                watermark_payload=task_id,
            )

        retry_result = await retry_with_bad_case_detection(
            _generate,
            {"config": image_config},
            config=resolve_retry_config(),
            progress_callback=_on_retry,
        )
        if retry_result.result is None:
            raise RuntimeError(retry_result.failure_reason or "推理重试耗尽")
        if retry_result.attempts > 1 and getattr(retry_result.result, "success", False):
            task_state_store.update_cached(
                task_id,
                message=(
                    f"自动重试成功（第 {retry_result.attempts} 次尝试"
                    + ("，参数已自动降级" if retry_result.degraded else "")
                    + "）"
                ),
            )
        # P0-3：降级事件写入历史 parameters（血缘可解释性，best-effort 不影响主流程）
        degradation_meta = build_degradation_metadata({"config": image_config}, retry_result.final_params, retry_result)
        # MLOps P1-1：实际物化的种子（-1 随机抽签或重试轮换）必须落库，否则该记录不可复现
        seed_effective = (getattr(retry_result.result, "metadata", None) or {}).get("seed_effective")
        if degradation_meta or isinstance(seed_effective, int):
            try:
                merged = merge_degradation_into_parameters(params.model_dump_json(), degradation_meta)
                if isinstance(seed_effective, int):
                    merged = merge_provenance_into_parameters(merged, {"seed_effective": seed_effective})
                await history_db.update_record(record_id, parameters=merged)
            except Exception as meta_err:  # noqa: BLE001 — 血缘记录失败不阻断任务
                logger.warning(f"[{task_id}] 降级/种子血缘写入历史失败: {meta_err}")
        return retry_result.result

    await run_task_with_state(
        task_id,
        record_id,
        _do_infer,
        history_db,
        task_queue,
        input_type="image",
        model_size=model_size_from_dit_model(params.dit_model),
    )


async def process_video_task(
    task_id: str,
    record_id: int,
    input_path: str,
    model_size: str,
    params,
    history_db: HistoryDB,
    task_queue,
    resume_frames: bool = False,
    output_name: str | None = None,
):
    """后台单视频修复任务（服务层编排）。

    包含帧进度回调，实时更新任务进度到缓存和数据库。

    Args:
        task_id: 任务 ID。
        record_id: 历史记录 ID。
        input_path: 输入视频路径。
        model_size: 模型尺寸标识。
        params: 视频修复参数（VideoRestoreParams）。
        history_db: 历史数据库实例。
        task_queue: 任务队列实例。
        resume_frames: 启用段级帧续跑（评估 P2-6）。崩溃恢复（recovery）以
            True 调用：任务自有帧目录中已完整写盘的段帧将被跳过复用。
            帧目录始终为任务隔离的 ``_frames_<task_id>``，跨任务无污染。
    """

    async def _do_infer(engine):
        # 重要：进度回调必须为同步函数。
        # infer_video 在 asyncio.to_thread 中同步执行，回调被同步调用；
        # 若此处注册 async 函数，其函数体不会被执行（仅产生未 await 的 coroutine），
        # 导致进度永远停留在 0%。
        # db_persist: 定期把进度写入 DB（刷新 updated_at + 断点续传）。
        db_persist = create_db_progress_persister(task_id, history_db)

        def progress_callback(current_frame: int, total_frames: int, progress: float, **kwargs):
            task_state_store.update_cached(
                task_id,
                current_frame=current_frame,
                total_frames=total_frames,
                progress=round(progress, 1),
            )
            # 定期把进度同步到 DB，保证长视频工作期间 updated_at 保持新鲜
            db_persist(progress)

        engine.set_progress_callback(progress_callback)

        output_dir = os.path.join(os.getcwd(), "outputs", "video")
        # P0-2: tile 参数以引擎当前 VAE 全局配置为基线，显式传给 infer_video。
        # 视频侧 _vae_encode/_vae_decode 只读加载期的 _vae_tiled_config，
        # 不显式透传的话重试里的 TILE_DECREASE 不会生效
        vae_cfg = (getattr(engine, "config", None) or {}).get("model", {}).get("vae", {}) or {}
        video_params = {
            "resolution": params.resolution,
            "max_resolution": params.max_resolution,
            "cache_model": params.cache_model,
            "seed": params.seed,
            "blocks_to_swap": params.blocks_to_swap,
            "batch_size": params.batch_size,
            "force_reload_dit": params.force_reload_dit,
            "encode_tile_size": int(vae_cfg.get("encode_tile_size", 1024) or 1024),
            "encode_tile_overlap": int(vae_cfg.get("encode_tile_overlap", 128) or 0),
            "decode_tile_size": int(vae_cfg.get("decode_tile_size", 1024) or 1024),
            "decode_tile_overlap": int(vae_cfg.get("decode_tile_overlap", 128) or 0),
        }

        # OOM 坏案例自动重试（成本治理 P0-2）：
        # blocks_to_swap↑ → VAE tile↓ → resolution↓ → 种子轮换
        force_reload = {"flag": False}
        # 帧级断点续跑（成本治理 P2 + 评估 P2-6）：任务级帧目录隔离后，
        # 续跑意图=崩溃恢复传入 or 自动重试已启用。意图为 True 时引擎在
        # 失败路径保留段帧，重试/恢复才能跳过已完成段（否则退化为整体重跑）
        resume_frames_flag = {"flag": bool(resume_frames) or resolve_retry_config().max_retries > 0}
        # 任务隔离帧目录：段级续跑只在任务自有目录判定帧完整性，杜绝跨任务污染
        frames_dir_override = os.path.join(output_dir, f"_frames_{task_id}")

        def _on_retry(attempt: int, max_attempts: int, reason: str) -> None:
            if attempt > 0:
                force_reload["flag"] = True
                resume_frames_flag["flag"] = True
                logger.warning(f"[{task_id}] 视频推理失败，自动重试 {attempt}/{max_attempts}: {reason}")

        async def _generate(**kwargs):
            merged = {**video_params, **kwargs}
            if force_reload["flag"]:
                # 已缓存的 DiT 以旧 blocks_to_swap 加载，重试必须强制重载新参数才生效
                merged["force_reload_dit"] = True
            return await engine.infer_video(
                video_path=input_path,
                output_dir=output_dir,
                resolution=merged["resolution"],
                max_resolution=merged["max_resolution"],
                cache_model=merged["cache_model"],
                seed=merged["seed"],
                blocks_to_swap=merged["blocks_to_swap"],
                batch_size=merged["batch_size"],
                force_reload_dit=merged["force_reload_dit"],
                encode_tile_size=merged["encode_tile_size"],
                encode_tile_overlap=merged["encode_tile_overlap"],
                decode_tile_size=merged["decode_tile_size"],
                decode_tile_overlap=merged["decode_tile_overlap"],
                resume_frames=resume_frames_flag["flag"],
                frames_dir_override=frames_dir_override,
                output_name=output_name,
                # P3-1：水印 payload 绑定 task_id
                watermark_payload=task_id,
            )

        retry_result = await retry_with_bad_case_detection(
            _generate,
            dict(video_params),
            config=resolve_retry_config(),
            progress_callback=_on_retry,
        )
        if retry_result.result is None:
            raise RuntimeError(retry_result.failure_reason or "视频推理重试耗尽")
        if retry_result.attempts > 1 and getattr(retry_result.result, "success", False):
            task_state_store.update_cached(
                task_id,
                message=(
                    f"自动重试成功（第 {retry_result.attempts} 次尝试"
                    + ("，参数已自动降级" if retry_result.degraded else "")
                    + "）"
                ),
            )
        # P0-3：降级事件写入历史 parameters（血缘可解释性，best-effort 不影响主流程）
        degradation_meta = build_degradation_metadata(dict(video_params), retry_result.final_params, retry_result)
        # MLOps P1-1：实际物化的种子（-1 随机抽签或重试轮换）必须落库，否则该记录不可复现
        seed_effective = (getattr(retry_result.result, "metadata", None) or {}).get("seed_effective")
        if degradation_meta or isinstance(seed_effective, int):
            try:
                # 重写 parameters 会整体覆盖创建时的值，先重注入 ffmpeg 版本血缘（数据治理 P1-2）
                merged = apply_ffmpeg_lineage(params.model_dump_json(), "video")
                merged = merge_degradation_into_parameters(merged, degradation_meta)
                if isinstance(seed_effective, int):
                    merged = merge_provenance_into_parameters(merged, {"seed_effective": seed_effective})
                await history_db.update_record(record_id, parameters=merged)
            except Exception as meta_err:  # noqa: BLE001 — 血缘记录失败不阻断任务
                logger.warning(f"[{task_id}] 降级/种子血缘写入历史失败: {meta_err}")
        return retry_result.result

    await run_task_with_state(
        task_id,
        record_id,
        _do_infer,
        history_db,
        task_queue,
        input_type="video",
        model_size=model_size,
    )
