#!/usr/bin/env python3
"""SVR-04：后台任务调度器。

把 lifespan 中分散的 ``asyncio.create_task`` 收敛为可枚举、可观测、可统一取消的
命名任务集合；任务异常写入结构化日志并记录在 ``snapshot()`` 中，不再静默丢失。
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Coroutine
from typing import Any

logger = logging.getLogger(__name__)


class TaskScheduler:
    def __init__(self) -> None:
        self._tasks: dict[str, asyncio.Task[Any]] = {}
        self._failures: dict[str, str] = {}
        self._started_at: dict[str, float] = {}

    def task(self, name: str, coro: Coroutine[Any, Any, Any]) -> asyncio.Task[Any]:
        if name in self._tasks and not self._tasks[name].done():
            raise RuntimeError(f"后台任务已存在：{name}")
        started = time.monotonic()

        async def runner() -> Any:
            try:
                return await coro
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - 记录后按原样抛出给 Task
                self._failures[name] = f"{type(exc).__name__}: {exc}"
                logger.exception("后台任务异常退出: %s", name)
                raise

        task = asyncio.create_task(runner(), name=name)
        self._tasks[name] = task
        self._started_at[name] = started
        task.add_done_callback(lambda done: self._on_done(name, done))
        return task

    def _on_done(self, name: str, task: asyncio.Task[Any]) -> None:
        if task.cancelled():
            return
        if task.exception() is not None:
            logger.error("后台任务 %s 已终止: %s", name, task.exception())

    def snapshot(self) -> list[dict[str, Any]]:
        now = time.monotonic()
        return [
            {
                "name": name,
                "done": task.done(),
                "cancelled": task.cancelled(),
                "error": self._failures.get(name, ""),
                "uptime_seconds": round(now - self._started_at.get(name, now), 2),
            }
            for name, task in self._tasks.items()
        ]

    async def cancel_all(self, timeout: float = 5.0) -> None:
        pending = [task for task in self._tasks.values() if not task.done()]
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.wait(pending, timeout=timeout)
        self._tasks.clear()


scheduler = TaskScheduler()
