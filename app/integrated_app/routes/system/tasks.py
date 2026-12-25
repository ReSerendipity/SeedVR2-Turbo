#!/usr/bin/env python3
"""任务中心契约（D8）：跨页可见的进行中/排队/批量/最近完成任务汇总。

API 端点：GET /api/system/tasks/center

返回（统一包装）：
{
    "success": true,
    "data": {
        "active_count": int,      // 导航栏角标：进行中任务数（含批量）
        "active": [ {...}, ... ], // 进行中/排队中的任务快照
        "recent": [ {...}, ... ], // 最近 10 条已完成任务（来自历史 DB）
    }
}
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, Query

from app.integrated_app.dependencies import get_history_db, get_task_queue
from app.integrated_app.history_db import HistoryDB
from app.integrated_app.services.task_state import task_state_store
from app.integrated_app.task_queue import TaskQueue
from app.integrated_app.utils.response import respond_success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/system", tags=["任务中心"])

_TERMINAL = {"completed", "failed", "cancelled"}


@router.get("/tasks/center")
async def get_task_center(
    history_db: HistoryDB = Depends(get_history_db),
    task_queue: TaskQueue = Depends(get_task_queue),
    summary: bool = Query(False, description="轻量角标模式：跳过 recent 历史 DB 聚合查询"),
):
    """返回跨页任务中心快照（当前任务 + 队列 + 最近完成）。"""
    snap = task_state_store.snapshot()
    active = []
    for task_id, state in snap.items():
        status = state.get("status", "unknown")
        if status in _TERMINAL:
            continue
        active.append(
            {
                "task_id": task_id,
                "type": state.get("type", "single"),
                "task_type": state.get("task_type") or state.get("media_type", "image"),
                "status": status,
                "progress": state.get("progress", 0),
                "current_file": state.get("current_file", ""),
                "total": state.get("total", 0),
                "completed": state.get("completed", 0),
            }
        )
    active.sort(key=lambda t: str(t["task_id"]))

    recent = []
    if not summary:
        try:
            records, _ = await history_db.get_records(limit=10, status="completed", order_dir="DESC")
            for rec in records or []:
                recent.append(
                    {
                        "record_id": rec.id,
                        "task_type": rec.task_type,
                        "status": rec.status,
                        "output_file": rec.output_file,
                        "created_at": rec.created_at,
                        "processing_time": rec.processing_time,
                    }
                )
        except Exception as e:  # noqa: BLE001
            logger.debug("任务中心读取最近完成记录失败: %s", e)

    queue_size = 0
    try:
        queue_size = int(task_queue.queue_size)
    except Exception:  # noqa: BLE001
        queue_size = 0

    return respond_success(
        {
            "active_count": len(active),
            "queue_size": queue_size,
            "active": active,
            "recent": recent,
        }
    )
