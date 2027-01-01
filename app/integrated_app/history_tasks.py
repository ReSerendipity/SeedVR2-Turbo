# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""后台任务状态 mixin（SVR-03）。方法由 HistoryDB 继承，行为不变。"""

from __future__ import annotations

import logging
import sqlite3
from datetime import datetime
from typing import TYPE_CHECKING

from .history_models import TaskRecord

logger = logging.getLogger(__name__)


class HistoryTasksMixin:
    # 宿主 HistoryDB / HistoryRecordsMixin 提供的方法；mixin 单独类型检查时需要声明。
    if TYPE_CHECKING:
        max_records: int

        async def _execute_write(
            self, sql: str, params: tuple | list = (), *, many: bool = False, want_rowcount: bool = False
        ) -> int: ...
        async def _fetch_one(self, sql: str, params: tuple | list = ()) -> sqlite3.Row | None: ...
        async def _fetch_all(self, sql: str, params: tuple | list = ()) -> list[sqlite3.Row]: ...
        def _row_to_task_record(self, row: sqlite3.Row) -> TaskRecord: ...

    async def create_task(self, record: TaskRecord) -> bool:
        """创建任务记录"""
        if not record.updated_at:
            record.updated_at = datetime.now().isoformat()

        await self._execute_write(
            """INSERT INTO tasks (task_id, record_id, status, progress, output_path, error_message, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (
                record.task_id,
                record.record_id,
                record.status,
                record.progress,
                record.output_path,
                record.error_message,
                record.updated_at,
            ),
        )
        return True

    async def update_task(self, task_id: str, **kwargs) -> bool:
        """更新任务记录"""
        if not kwargs:
            return False

        # 列名白名单验证，防止 SQL 注入；SET 子句中的列名来自白名单，不存在注入风险
        allowed_columns = {"record_id", "status", "progress", "output_path", "error_message"}
        invalid_keys = set(kwargs.keys()) - allowed_columns
        if invalid_keys:
            raise ValueError(f"不允许更新的列: {invalid_keys}，允许的列: {allowed_columns}")

        set_clause = ", ".join(f"{k} = ?" for k in kwargs)

        await self._execute_write(
            f"UPDATE tasks SET {set_clause}, updated_at = ? WHERE task_id = ?",
            list(kwargs.values()) + [datetime.now().isoformat(), task_id],
        )
        return True

    async def get_task(self, task_id: str) -> TaskRecord | None:
        """获取单条任务记录"""
        row = await self._fetch_one("SELECT * FROM tasks WHERE task_id = ?", (task_id,))
        if row:
            return self._row_to_task_record(row)
        return None

    async def get_task_by_record_id(self, record_id: int) -> TaskRecord | None:
        """通过历史记录 ID 获取关联任务"""
        row = await self._fetch_one(
            "SELECT * FROM tasks WHERE record_id = ? ORDER BY updated_at DESC LIMIT 1", (record_id,)
        )
        if row:
            return self._row_to_task_record(row)
        return None

    async def get_tasks_by_status(self, status) -> list[TaskRecord]:
        """根据状态获取任务列表；status 可以是单个状态字符串或状态集合"""
        statuses = {status} if isinstance(status, str) else set(status)
        placeholders = ", ".join("?" for _ in statuses)
        params = list(statuses)

        rows = await self._fetch_all(
            f"SELECT * FROM tasks WHERE status IN ({placeholders}) ORDER BY updated_at DESC", params
        )
        return [self._row_to_task_record(row) for row in rows]

    async def delete_task(self, task_id: str) -> bool:
        """删除任务记录"""
        await self._execute_write("DELETE FROM tasks WHERE task_id = ?", (task_id,))
        return True

    async def get_incomplete_tasks(self) -> list[TaskRecord]:
        """获取未完成的任务（pending / processing）"""
        return await self.get_tasks_by_status({"pending", "processing"})

    async def get_statistics(self) -> dict:
        """获取统计信息。

        全部聚合排除软删除（回收站）记录——统计卡描述的是列表页可见的记录集；
        回收站中的记录恢复（清 deleted_at）后自动回到统计，彻底清除后自然消失。
        """
        # 总记录数
        total_row = await self._fetch_one("SELECT COUNT(*) FROM history WHERE deleted_at IS NULL")
        total = total_row[0] if total_row else 0

        # 按类型统计
        type_rows = await self._fetch_all(
            "SELECT task_type, COUNT(*) as cnt FROM history WHERE deleted_at IS NULL GROUP BY task_type"
        )
        by_type: dict[str, int] = {row[0]: row[1] for row in type_rows}

        # 按状态统计
        status_rows = await self._fetch_all(
            "SELECT status, COUNT(*) as cnt FROM history WHERE deleted_at IS NULL GROUP BY status"
        )
        by_status: dict[str, int] = {row[0]: row[1] for row in status_rows}

        # 平均处理时间
        avg_row = await self._fetch_one(
            "SELECT AVG(processing_time) FROM history WHERE status = 'completed' AND deleted_at IS NULL"
        )
        avg_time = avg_row[0] if avg_row and avg_row[0] else 0

        # 成本可见性聚合（P1-1）：总耗时 / 总输出体积
        agg_row = await self._fetch_one("""SELECT COALESCE(SUM(processing_time), 0), COALESCE(SUM(output_size_bytes), 0)
               FROM history WHERE status = 'completed' AND deleted_at IS NULL""")
        total_time = agg_row[0] if agg_row and agg_row[0] else 0
        total_output_bytes = agg_row[1] if agg_row and agg_row[1] else 0

        return {
            "total_records": total,
            "by_type": by_type,
            "by_status": by_status,
            "avg_processing_time": round(avg_time, 2),
            "total_processing_time": round(total_time, 2),
            "total_output_bytes": int(total_output_bytes),
        }
