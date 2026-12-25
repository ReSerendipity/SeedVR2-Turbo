# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""应用启动/关闭生命周期（SVR-03 从 app_server.py 拆出）。

本模块只做装配：启动自检、任务队列、保留策略、模型自动加载与优雅关闭。
路由发现、中间件、静态文件仍在 app_server.py。
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
import webbrowser
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.integrated_app.cache import FileCache
from app.integrated_app.gpu_backend import gpu_manager
from app.integrated_app.history_db import HistoryDB
from app.integrated_app.model_registry import model_registry
from app.integrated_app.task_queue import TaskQueue

logger = logging.getLogger(__name__)

from app.integrated_app.lifecycle_shutdown import _bridge_model_status_to_sse, shutdown_components  # noqa: E402


@asynccontextmanager
async def lifespan(app: FastAPI):
    """FastAPI 应用生命周期管理上下文管理器。

    处理应用启动和关闭时的资源初始化与清理：

    启动阶段（yield 前）：
        1. 初始化历史记录数据库
        2. 启动异步任务队列
        3. 注册模型状态到 SSE 的桥接监听器
        4. 恢复数据库中未完成的任务
        5. 启动缓存定期清理任务
        6. 检测 GPU 后端与兼容性
        7. 可选自动加载模型（GPU 可用且配置启用时）
        8. 可选自动打开浏览器访问应用

    关闭阶段（yield 后）：
        1. 移除模型状态监听器
        2. 停止缓存清理任务
        3. 优雅停止任务队列（最多等待30秒）
        4. 卸载模型释放 GPU 显存
        5. 关闭数据库连接

    Args:
        app: FastAPI 应用实例，通过 app.state 访问已初始化的组件。

    Yields:
        None:  yield 点分隔启动和关闭阶段，应用在此期间运行。
    """
    config = app.state.config

    # 核心模块完整性自检 (CWE-912 防御)
    try:
        from app.integrated_app.security.integrity_selfcheck import (
            periodic_selfcheck_loop,
            run_startup_selfcheck,
        )

        def _store_integrity_result(result: dict) -> None:
            """把自检结果写入 app.state，供 /api/system/health 等接口对外展示。"""
            app.state.integrity_selfcheck = {
                "checked": True,
                "total": result.get("total", 0),
                "passed": result.get("passed", 0),
                "failed": result.get("failed", 0),
                "skipped": result.get("skipped", 0),
                "failed_files": result.get("failed_files", []),
                "manifest_signed": bool(result.get("manifest_signed", False)),
            }

        security_cfg = config.get("runtime", {}).get("security", {})
        enforce = bool(security_cfg.get("integrity_enforce", False))
        selfcheck = run_startup_selfcheck(enforce=enforce)
        _store_integrity_result(selfcheck)
        if selfcheck["failed"] > 0:
            logger.error(
                "=" * 60 + "\n"
                "[SECURITY] ⚠️  启动时核心模块完整性自检失败！\n"
                f"    失败文件: {', '.join(selfcheck['failed_files'])}\n"
                "    请检查代码是否被篡改或重新生成清单。\n" + "=" * 60
            )
        recheck_interval = int(security_cfg.get("integrity_recheck_interval_seconds", 1800) or 0)
        if recheck_interval > 0:
            app.state.integrity_recheck_task = app.state.task_scheduler.task(
                "integrity-recheck",
                periodic_selfcheck_loop(recheck_interval, on_result=_store_integrity_result),
            )
            logger.info(f"运行时完整性周期重检已启用（间隔 {recheck_interval}s）")
    except RuntimeError as e:
        # enforce 模式下校验失败：阻断启动，禁止带病运行
        logger.error(f"[SECURITY] 完整性自检强制模式失败，拒绝启动: {e}")
        raise
    except Exception as e:
        logger.debug(f"核心模块完整性自检跳过: {e}")

    # 启动预检（桌面端迁移 B-3）：GPU / FFmpeg 可用性。终端时代由
    # clean_launch.py 在启动时打印警告；桌面端终端不可见，结果挂到
    # app.state.startup_preflight，经 /api/system/health 暴露给壳/前端展示。
    try:
        import torch as _torch

        _cuda_available = bool(_torch.cuda.is_available())
        _cuda_device = _torch.cuda.get_device_name(0) if _cuda_available else ""
        _mps_available = bool(
            hasattr(_torch.backends, "mps") and _torch.backends.mps.is_available() and _torch.backends.mps.is_built()
        )
        if not _cuda_available and _mps_available:
            _cuda_device = "Apple Silicon (MPS)"
    except Exception as e:  # noqa: BLE001 — 预检失败不阻断启动
        logger.debug(f"[PREFLIGHT] GPU 探测失败: {e}")
        _cuda_available = False
        _cuda_device = ""
        _mps_available = False
    try:
        from app.integrated_app.video_processor import FFmpegWrapper

        _ffmpeg_available = bool(FFmpegWrapper().is_available())
    except Exception as e:  # noqa: BLE001
        logger.debug(f"[PREFLIGHT] FFmpeg 探测失败: {e}")
        _ffmpeg_available = False

    app.state.startup_preflight = {
        "cuda_available": _cuda_available,
        "cuda_device": _cuda_device,
        "mps_available": _mps_available,
        "ffmpeg_available": _ffmpeg_available,
    }
    if not _cuda_available and not _mps_available:
        logger.warning(
            "[PREFLIGHT] GPU 不可用：SeedVR2 模型需要 NVIDIA CUDA / AMD ROCm / "
            "Apple Silicon MPS 推理，任务将无法执行"
        )
    if not _ffmpeg_available:
        logger.warning("[PREFLIGHT] FFmpeg 不可用：视频修复的解码/合成将失败（安装指引见 NOTICE 第 4 条）")

    history_db: HistoryDB = app.state.history_db
    await history_db.initialize()
    logger.info("历史数据库已初始化")

    task_queue: TaskQueue = app.state.task_queue
    await task_queue.start()
    logger.info("任务队列已启动")

    model_registry.add_listener(_bridge_model_status_to_sse)
    app.state._bridge_model_status_to_sse = _bridge_model_status_to_sse
    logger.info("已注册模型状态 SSE 桥接监听器")

    # P2-11：任务进度事件接线——task_state_store 的每次状态更新经节流后发布到
    # task_event_bus（按 task_id 分片），SSE /progress 端点由 0.5s 轮询转事件驱动
    from app.integrated_app.services.task_events import task_event_bus
    from app.integrated_app.services.task_state import task_state_store

    _last_progress_publish: dict[str, float] = {}

    def _publish_task_progress(task_id: str, state: dict) -> None:
        status = state.get("status")
        if status in ("completed", "failed", "cancelled"):
            _last_progress_publish.pop(task_id, None)
            task_event_bus.publish_final(
                task_id,
                {
                    "task_id": task_id,
                    "status": status,
                    "progress": state.get("progress", 0),
                    "output_path": state.get("output_path"),
                    "error": state.get("error"),
                    "processing_time": state.get("processing_time", 0),
                    "task_type": state.get("task_type", "single"),
                    "message": state.get("message", ""),
                },
            )
            return
        now = time.monotonic()
        if now - _last_progress_publish.get(task_id, 0.0) < 1.0:
            return  # 进度事件按任务节流到 1s，避免逐帧刷爆订阅者队列
        _last_progress_publish[task_id] = now
        task_event_bus.publish(
            task_id,
            {
                "task_id": task_id,
                "status": status,
                "progress": state.get("progress", 0),
                "current_frame": state.get("current_frame", 0),
                "total_frames": state.get("total_frames", 0),
                "task_type": state.get("task_type", "single"),
                "message": state.get("message", ""),
                "processing_time": state.get("processing_time", 0),
            },
        )

    task_state_store.set_progress_notifier(_publish_task_progress)
    logger.info("任务进度事件总线已接线（SSE 进度推送化，P2-11）")

    try:
        from app.integrated_app.routes.restore import unified as unified_routes

        # 先清理卡死的 processing 任务，再恢复可恢复的任务
        _task_cfg = config.get("runtime", {}).get("task", {})
        stale_threshold = int(_task_cfg.get("stale_threshold_minutes", 30) or 0)
        cleaned_count = await unified_routes.cleanup_stale_tasks(
            history_db, threshold_minutes=stale_threshold if stale_threshold > 0 else 10**9
        )
        if cleaned_count:
            logger.info(f"已清理 {cleaned_count} 个卡死的 processing 任务")

        auto_recover = config.get("runtime", {}).get("task", {}).get("auto_recover", False)
        if auto_recover:
            recovered_count = await unified_routes.recover_tasks(history_db, task_queue, config)
            if recovered_count:
                logger.info(f"已从数据库恢复 {recovered_count} 个未完成任务")
        else:
            logger.info("启动任务自动恢复已关闭 (runtime.task.auto_recover=false)")
    except Exception as e:
        logger.warning(f"恢复未完成任务失败: {e}")

    # 初始化断点续跑管理器并扫描待恢复的 checkpoint
    try:
        from app.integrated_app.checkpoint import TaskCheckpoint

        task_cfg = config.get("runtime", {}).get("task", {})
        ckpt_dir = task_cfg.get("checkpoint_dir", "data/checkpoints")
        project_root_for_ckpt = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        checkpoint_mgr = TaskCheckpoint(os.path.join(project_root_for_ckpt, ckpt_dir))
        # 启动孤儿扫描（数据治理 P2-1）：失败/中断任务残留的 checkpoint JSON
        # 超过 TTL 即清理；仅处理 *.json，不触碰同目录下训练子系统的 .pt 快照
        ckpt_ttl_minutes = int(task_cfg.get("checkpoint_ttl_minutes", 1440) or 0)
        if ckpt_ttl_minutes > 0:
            stale_removed = checkpoint_mgr.remove_stale_checkpoints(ckpt_ttl_minutes * 60)
            if stale_removed:
                logger.info(f"启动孤儿 checkpoint 扫描: 清理 {stale_removed} 个超过 {ckpt_ttl_minutes} 分钟的残留 JSON")
        pending_checkpoints = checkpoint_mgr.list_checkpoints()
        if pending_checkpoints:
            logger.info(f"发现 {len(pending_checkpoints)} 个待恢复的批量任务 checkpoint")
        app.state.checkpoint_mgr = checkpoint_mgr
    except Exception as e:
        logger.warning(f"初始化断点续跑管理器失败: {e}")
        app.state.checkpoint_mgr = None

    file_cache: FileCache = app.state.file_cache
    file_cache.start_cleanup_task(interval=3600)

    # 周期性后台循环体收敛在 lifecycle/background_tasks.py（依赖注入，可单测）；
    # 本处只保留装配职责：解析配置阈值 + create_task + 挂载 app.state
    from app.integrated_app.lifecycle.background_tasks import (
        periodic_model_idle_unload,
        periodic_stale_cleanup,
        progress_stall_watchdog,
    )

    # 启动定期清理卡死任务的后台任务（每5分钟检查一次，阈值 runtime.task.stale_threshold_minutes）
    # 后续建议 R2：同循环周期执行孤儿 checkpoint 清扫（启动扫描的长驻进程补位）
    stale_cleanup_task = app.state.task_scheduler.task(
        "stale-cleanup",
        periodic_stale_cleanup(
            history_db,
            get_queue=lambda: app.state.task_queue,
            last_progress_publish=_last_progress_publish,
            threshold_minutes=int(config.get("runtime", {}).get("task", {}).get("stale_threshold_minutes", 30) or 0),
            get_checkpoint_mgr=lambda: getattr(app.state, "checkpoint_mgr", None),
            checkpoint_ttl_minutes=int(
                config.get("runtime", {}).get("task", {}).get("checkpoint_ttl_minutes", 1440) or 0
            ),
        ),
    )
    app.state.stale_cleanup_task = stale_cleanup_task

    # 进度停滞看门狗（P1-8）：唯一 worker 被单个挂死的推理任务无限占用时，
    # 依据任务状态缓存签名 (progress, message, current_frame/current_index/current_file)
    # 是否变化判定停滞，超过阈值自动 request_cancel（引擎在阶段检查点协作退出）。
    stall_minutes = int(config.get("runtime", {}).get("task", {}).get("progress_stall_timeout_minutes", 30) or 0)
    if stall_minutes > 0:
        app.state.progress_watchdog_task = app.state.task_scheduler.task(
            "progress-watchdog",
            progress_stall_watchdog(get_queue=lambda: app.state.task_queue, stall_minutes=stall_minutes),
        )
        logger.info(f"进度停滞看门狗已启用（阈值 {stall_minutes} 分钟）")

    # outputs/ 保留策略清理（P0-1）：启动先执行一次回收残留，再挂周期任务。
    # 推理任务运行期间跳过，避免与活动任务的临时帧写入竞争
    try:
        from app.integrated_app.services.output_retention import (
            cleanup_outputs_once,
            cleanup_watermark_files,
            periodic_output_cleanup,
        )

        retention_cfg = config.get("retention", {}) or {}
        outputs_dir = os.path.join(os.getcwd(), "outputs")
        max_age_days = int(retention_cfg.get("outputs_max_age_days", 14) or 0)
        max_files = int(retention_cfg.get("outputs_max_files", 0) or 0)
        # 水位清理（成本治理 P1-1）：默认输出模板可能把成品写到 outputs/ 之外
        # （如 {input_dir}/restored/），磁盘剩余低于 disk_min_free_gb 时对历史
        # 任务实际输出目录按同样年龄规则触发清理，删除前经全局 SSE 广播通知
        watermark_min_free = float(retention_cfg.get("disk_min_free_gb", 5.0) or 0)

        # pinned 豁免清单（数据治理 P1-5）：用户「标记保留」的输出文件被
        # 年龄/数量/水位清理共同豁免
        async def _pinned_keep_paths() -> set[str]:
            return await app.state.history_db.get_pinned_output_paths()

        pinned_paths: set[str] | None = None
        try:
            pinned_paths = await _pinned_keep_paths()
        except Exception as e:
            logger.warning(f"启动时获取 pinned 豁免清单失败（本轮不豁免）: {e}")

        if max_age_days > 0 or max_files > 0:
            removed, freed = await asyncio.to_thread(
                cleanup_outputs_once, outputs_dir, max_age_days, max_files, pinned_paths
            )
            if removed:
                logger.info(f"启动 outputs 清理: 删除 {removed} 个过期文件，释放 {freed / (1024 * 1024):.1f}MB")

            def _outputs_busy() -> bool:
                current = app.state.task_queue.current_task_id
                return (current() if callable(current) else current) is not None

            # SSE 广播通道（水位通知 + 清理计划广播共用；线程安全 publish）
            from app.integrated_app.routes.system.sse import event_bus as sse_event_bus

            watermark_notify = None
            list_output_files = None
            if watermark_min_free > 0 and max_age_days > 0:

                def _notify_watermark(dir_path: str, info: dict) -> None:
                    """水位清理删除前广播系统通知（SSE event_bus 线程安全发布）。"""
                    sse_event_bus.publish(
                        "system_notice",
                        {
                            "level": "warning",
                            "kind": "retention_disk_floor",
                            "message": (
                                f"磁盘剩余 {info.get('free_gb', 0):.1f}GB 低于水位 "
                                f"{info.get('min_free_gb', 0):.1f}GB，将按保留策略清理输出目录 "
                                f"{dir_path} 中超过 {max_age_days} 天的旧文件"
                            ),
                            "dir": dir_path,
                            **info,
                        },
                    )

                watermark_notify = _notify_watermark

                async def _list_output_files() -> list[str]:
                    # P2-16：候选集是历史库登记的产物文件本身（不按目录递归，防误删同目录素材）
                    return await app.state.history_db.distinct_output_files()

                list_output_files = _list_output_files

                # 启动时先做一次水位清理，避免带压接受新任务
                try:
                    wm_files = await _list_output_files()
                    if wm_files:
                        wm_removed, wm_freed = await asyncio.to_thread(
                            cleanup_watermark_files, wm_files, watermark_min_free, max_age_days, _notify_watermark
                        )
                        if wm_removed:
                            logger.info(
                                f"启动水位清理: 删除 {wm_removed} 个超龄输出文件，"
                                f"释放 {wm_freed / (1024 * 1024):.1f}MB（水位 {watermark_min_free:.1f}GB）"
                            )
                except Exception as e:
                    logger.warning(f"启动水位清理失败（不影响服务启动）: {e}")

            cleanup_interval = int(retention_cfg.get("outputs_cleanup_interval_seconds", 3600) or 0)

            def _notify_cleanup_plan(victims: list[str]) -> None:
                """outputs 周期清理删除前广播「即将清理清单」（数据治理 P1-5，SSE 线程安全发布）。"""
                sse_event_bus.publish(
                    "system_notice",
                    {
                        "level": "warning",
                        "kind": "retention_cleanup_plan",
                        "message": f"保留策略即将清理 {len(victims)} 个过期输出文件（可在历史页标记保留以免除）",
                        "total": len(victims),
                        "files": victims[:50],
                    },
                )

            output_cleanup_task = app.state.task_scheduler.task(
                "outputs-cleanup",
                periodic_output_cleanup(
                    outputs_dir,
                    max_age_days,
                    max_files,
                    cleanup_interval,
                    is_busy=_outputs_busy,
                    watermark_min_free_gb=watermark_min_free,
                    list_output_files=list_output_files,
                    notify=watermark_notify,
                    keep_paths_provider=_pinned_keep_paths,
                    notify_plan=_notify_cleanup_plan,
                ),
            )
            app.state.output_cleanup_task = output_cleanup_task
            logger.info(
                # 磁盘「水位」刻意写成 disk_floor：与数字水印同名会让「日志无水印字样」无法字面判定
                f"outputs 保留策略已启用: max_age_days={max_age_days}, max_files={max_files}, "
                f"interval={cleanup_interval}s, disk_floor_gb={watermark_min_free:.1f}"
            )
    except Exception as e:
        logger.warning(f"outputs 保留策略清理初始化失败（不影响服务启动）: {e}")

    # uploads/ 留存策略清理（数据治理 P0-1）：原始上传按 uploads_max_age_days
    # （默认 7 天，隐私敏感面比产物更短），restored/ 成品子树与 outputs 同策略；
    # 启动先补清一次（覆盖服务关闭期间的漏清），再挂周期任务（与 outputs 共用
    # 清理间隔与忙碌跳过，避免与活动任务的文件写入竞争）。
    try:
        from app.integrated_app.services.output_retention import cleanup_uploads_once, periodic_uploads_cleanup

        retention_cfg = config.get("retention", {}) or {}
        uploads_age_days = int(retention_cfg.get("uploads_max_age_days", 7) or 0)
        restored_age_days = int(retention_cfg.get("outputs_max_age_days", 14) or 0)
        if uploads_age_days > 0 or restored_age_days > 0:
            uploads_dir = os.path.join(os.getcwd(), "data", "uploads")
            removed, freed = await asyncio.to_thread(
                cleanup_uploads_once, uploads_dir, uploads_age_days, restored_age_days
            )
            if removed:
                logger.info(f"启动 uploads 清理: 删除 {removed} 个过期文件，释放 {freed / (1024 * 1024):.1f}MB")

            def _uploads_busy() -> bool:
                current = app.state.task_queue.current_task_id
                return (current() if callable(current) else current) is not None

            uploads_cleanup_task = app.state.task_scheduler.task(
                "uploads-cleanup",
                periodic_uploads_cleanup(
                    uploads_dir,
                    uploads_age_days,
                    restored_age_days,
                    int(retention_cfg.get("outputs_cleanup_interval_seconds", 3600) or 0),
                    is_busy=_uploads_busy,
                ),
            )
            app.state.uploads_cleanup_task = uploads_cleanup_task
            logger.info(
                f"uploads 保留策略已启用: uploads_max_age_days={uploads_age_days}, "
                f"restored_max_age_days={restored_age_days}"
            )
    except Exception as e:
        logger.warning(f"uploads 保留策略清理初始化失败（不影响服务启动）: {e}")

    # B19：修复前低码率代理（data/proxies/）单独按 outputs_max_age_days 判龄清理，
    # 与原始 uploads 7 天清理解耦；启动补清一次并挂周期任务。
    try:
        from app.integrated_app.services.input_proxy import cleanup_expired_proxies

        proxy_age_days = int(retention_cfg.get("outputs_max_age_days", 14) or 0)
        if proxy_age_days > 0:
            removed, freed = await asyncio.to_thread(cleanup_expired_proxies, proxy_age_days)
            if removed:
                logger.info(f"启动 input proxy 清理: 删除 {removed} 个过期代理，释放 {freed / (1024 * 1024):.1f}MB")

            async def _periodic_proxy_cleanup():
                while True:
                    await asyncio.sleep(int(retention_cfg.get("outputs_cleanup_interval_seconds", 3600) or 3600))
                    await asyncio.to_thread(cleanup_expired_proxies, proxy_age_days)

            app.state.proxy_cleanup_task = app.state.task_scheduler.task(
                "input-proxy-cleanup", _periodic_proxy_cleanup()
            )
    except Exception as e:
        logger.warning(f"input proxy 清理初始化失败（不影响服务启动）: {e}")

    # 模型空闲超时自动卸载（P1-2）：cache_model 驻留模型时，
    # 空闲超过阈值自动卸载释放 GPU/CPU 资源，兼顾跨任务复用与资源可用性
    idle_unload_minutes = int(config.get("model", {}).get("idle_unload_minutes", 15) or 0)
    if idle_unload_minutes > 0:
        app.state.model_idle_unload_task = app.state.task_scheduler.task(
            "model-idle-unload",
            periodic_model_idle_unload(
                get_queue=lambda: app.state.task_queue,
                model_manager=app.state.model_manager,
                idle_minutes=idle_unload_minutes,
            ),
        )
        logger.info(f"模型空闲自动卸载已启用: {idle_unload_minutes} 分钟无任务即卸载")

    # 输出质量劣化自动回滚钩子（评估 A3 整改）：质量熔断打开时卸载当前模型权重——
    # 下次任务重新走哈希白名单校验加载，坏权重/坏采样状态不跨劣化复用。
    # 与空闲卸载同纪律：队列有任务运行中不卸载，轮询等待（上限=熔断冷却期）。
    quality_cfg = config.get("runtime", {}).get("quality", {}) or {}
    if quality_cfg.get("enabled", True):
        _model_manager = app.state.model_manager

        async def _rollback_unload_when_idle(max_wait_seconds: float) -> None:
            waited = 0.0
            poll_interval = 2.0
            while waited < max_wait_seconds:
                queue = getattr(app.state, "task_queue", None)
                current = getattr(queue, "current_task_id", None) if queue is not None else None
                task_running = (current() if callable(current) else current) is not None
                if not task_running:
                    if _model_manager is not None:
                        logger.warning("质量劣化自动回滚：卸载当前模型权重（下次任务重新走哈希白名单校验加载）")
                        await _model_manager.unload_model()
                    else:
                        logger.warning("质量劣化自动回滚：模型管理器不可用，跳过卸载")
                    return
                await asyncio.sleep(poll_interval)
                waited += poll_interval
            logger.warning("质量劣化自动回滚：等待队列空闲超时，本次跳过卸载（熔断保持打开）")

        def _quality_rollback_hook(reason: dict) -> None:
            # 熔断打开瞬间调度回滚协程；等待上限=冷却期。
            # 须在运行中的事件循环里才可 create_task（同步上下文/测试环境无 loop
            # 时跳过并告警——熔断与 503 提交闸仍然生效，回滚由下次触发补做）。
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                logger.warning("质量劣化自动回滚：当前无运行中的事件循环，跳过调度（熔断保持打开）")
                return
            cooldown = max(float(reason.get("remaining_seconds") or 600.0), 60.0)
            app.state.task_scheduler.task(
                f"quality-rollback-{int(time.time() * 1000)}",
                _rollback_unload_when_idle(max_wait_seconds=cooldown),
            )

        try:
            # restore_service 会链式导入 engines/*，引擎顶层 import torch/common。
            # 瘦包（bootstrap，无 torch 或未随包带 common）下缺依赖不能让 lifespan
            # 失败：跳过质量熔断回滚钩子，应用仍在引导态可启动、可进下载管理。
            from app.integrated_app.services.restore_service import quality_breaker
        except ImportError as exc:
            logger.warning(f"输出质量劣化熔断不可用（推理引擎依赖缺失）: {exc}")
        else:
            quality_breaker.register_rollback_hook(_quality_rollback_hook)
            logger.info("输出质量劣化熔断已启用（阈值告警 + 自动回滚钩子已挂载）")

    backend_value = gpu_manager.backend.value if gpu_manager.backend else "unavailable"
    logger.info(f"GPU 后端: {backend_value}, 设备: {gpu_manager.device_name}")

    if gpu_manager.is_gpu_available and config.get("model", {}).get("auto_load", True):
        try:
            model_manager = app.state.model_manager
            if model_manager is None:
                logger.warning("模型管理器不可用（引导态），跳过模型自动加载")
                raise RuntimeError("model manager unavailable")
            await model_manager.load_model()
            logger.info("模型自动加载完成")
        except Exception as e:
            logger.warning(f"自动加载模型失败: {e}")
    elif not gpu_manager.is_gpu_available:
        logger.warning("未检测到 NVIDIA GPU，跳过模型自动加载（降级模式）")

    host = config.get("server", {}).get("host", "127.0.0.1")
    port = config.get("server", {}).get("port", 7870)
    # pytest 的 TestClient 会为每个用例进入一次 lifespan；测试期间绝不能真的开浏览器，
    # 否则每个 >1.5s 的用例都会新增一个 127.0.0.1 标签页。
    if config.get("server", {}).get("auto_open_browser", True) and not os.environ.get("PYTEST_CURRENT_TEST"):
        url = f"http://{host}:{port}"
        asyncio.get_running_loop().call_later(1.5, lambda: webbrowser.open(url))
        logger.info(f"将在浏览器中打开: {url}")

    logger.info(f"SeedVR2已启动: http://{host}:{port}")

    yield

    # 关闭逻辑统一走 shutdown_components（桌面端 B-5：本机 shutdown 端点共用）
    await shutdown_components(app)
