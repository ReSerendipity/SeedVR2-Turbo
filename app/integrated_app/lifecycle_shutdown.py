# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""关闭流程与模型状态 SSE 桥接（SVR-03）。"""

from __future__ import annotations

import asyncio
import logging
from contextlib import suppress

from fastapi import FastAPI

from app.integrated_app.routes.system.sse import event_bus

logger = logging.getLogger(__name__)


def _bridge_model_status_to_sse(event_name: str, payload: dict) -> None:
    """将 model_registry 状态变更桥接到 SSE 事件总线。

    作为 model_registry 的观察者监听器，在模型状态变更时通过 event_bus 广播，
    使 SSE 客户端能实时收到 model_status 事件。
    使用观察者模式解耦 model_registry 与 event_bus 的直接依赖。

    Args:
        event_name: 事件名称，如 'model_loading'、'model_loaded'、'model_unloaded'。
        payload: 事件数据字典，包含模型状态详情。
    """
    event_bus.publish(event_name, payload)


async def shutdown_components(app: FastAPI) -> None:
    """优雅关闭全部后台组件（桌面端 B-5 抽出的共享关闭逻辑）。

    lifespan 关闭阶段与本机 shutdown 端点共用同一清理路径：
    停止各周期任务 -> 优雅停止任务队列（30s 超时）-> 卸载模型 -> 关闭历史库。

    Args:
        app: 正在运行的应用实例（组件挂载在 app.state）。
    """
    # P2-15：model_registry 是模块级单例（app.state 上从未挂过），历史实现
    # getattr(app.state, "model_registry", None) 恒为 None → SSE 桥接监听器永不摘除
    # （多 app 实例/测试下监听器累积）。这里直接取全局单例作为兜底。
    from app.integrated_app.model_registry import model_registry as _global_model_registry

    model_registry = getattr(app.state, "model_registry", None) or _global_model_registry
    _bridge = getattr(app.state, "_bridge_model_status_to_sse", None)
    if _bridge is not None:
        model_registry.remove_listener(_bridge)

    file_cache = getattr(app.state, "file_cache", None)
    if file_cache is not None:
        try:
            file_cache.stop_cleanup_task()
        except Exception as e:  # noqa: BLE001
            logger.debug(f"停止文件缓存清理任务失败: {e}")

    # SVR-04：统一收敛所有命名后台任务；下面逐项清理保留给兼容旧测试/外部挂载。
    task_scheduler = getattr(app.state, "task_scheduler", None)
    if task_scheduler is not None:
        await task_scheduler.cancel_all(timeout=5.0)

    # 停止定期清理卡死任务的后台任务
    stale_cleanup = getattr(app.state, "stale_cleanup_task", None)
    if stale_cleanup:
        stale_cleanup.cancel()
        with suppress(asyncio.CancelledError):
            await stale_cleanup

    # 停止 outputs 保留策略周期清理任务
    output_cleanup = getattr(app.state, "output_cleanup_task", None)
    if output_cleanup:
        output_cleanup.cancel()
        with suppress(asyncio.CancelledError):
            await output_cleanup

    # 停止 uploads 保留策略周期清理任务（数据治理 P0-1）
    uploads_cleanup = getattr(app.state, "uploads_cleanup_task", None)
    if uploads_cleanup:
        uploads_cleanup.cancel()
        with suppress(asyncio.CancelledError):
            await uploads_cleanup

    # 停止进度停滞看门狗
    progress_watchdog = getattr(app.state, "progress_watchdog_task", None)
    if progress_watchdog:
        progress_watchdog.cancel()
        with suppress(asyncio.CancelledError):
            await progress_watchdog

    # 停止模型空闲卸载任务
    idle_unload_task = getattr(app.state, "model_idle_unload_task", None)
    if idle_unload_task:
        idle_unload_task.cancel()
        with suppress(asyncio.CancelledError):
            await idle_unload_task

    # 停止运行时完整性周期重检任务
    integrity_recheck = getattr(app.state, "integrity_recheck_task", None)
    if integrity_recheck:
        integrity_recheck.cancel()
        with suppress(asyncio.CancelledError):
            await integrity_recheck

    task_queue = getattr(app.state, "task_queue", None)
    if task_queue is not None:
        try:
            await asyncio.wait_for(task_queue.stop(), timeout=30.0)
            logger.info("任务队列已优雅停止")
        except TimeoutError:
            logger.warning("任务队列停止超时（30s），强制退出")

    model_manager = getattr(app.state, "model_manager", None)
    if model_manager is not None:
        await model_manager.unload_model()

    history_db = getattr(app.state, "history_db", None)
    if history_db is not None:
        await history_db.close()

    logger.info("SeedVR2已关闭")
