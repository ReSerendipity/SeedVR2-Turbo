# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""历史记录读写 mixin（SVR-03）。方法由 HistoryDB 继承，行为不变。"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Sequence
from datetime import datetime, timedelta
from typing import TYPE_CHECKING

import aiosqlite

from .history_models import HistoryRecord, TaskRecord
from .utils.fts import escape_fts_query

logger = logging.getLogger(__name__)


class HistoryRecordsMixin:
    # 宿主 HistoryDB 提供的方法；mixin 单独类型检查时需要声明（运行时无影响）。
    if TYPE_CHECKING:
        max_records: int

        async def _execute_write(
            self, sql: str, params: tuple | list = (), *, many: bool = False, want_rowcount: bool = False
        ) -> int: ...
        async def _fetch_one(self, sql: str, params: tuple | list = ()) -> sqlite3.Row | None: ...
        async def _fetch_all(self, sql: str, params: tuple | list = ()) -> list[sqlite3.Row]: ...

    async def add_record(self, record: HistoryRecord) -> int:
        """添加历史记录，返回记录 ID"""
        if not record.created_at:
            record.created_at = datetime.now().isoformat()

        record_id = await self._execute_write(
            """INSERT INTO history (task_type, input_file, output_file, model_size, status, parameters, processing_time, created_at, error_message, output_size_bytes, vram_peak_mb, input_sha256, input_width, input_height, input_duration_sec)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                record.task_type,
                record.input_file,
                record.output_file,
                record.model_size,
                record.status,
                record.parameters,
                record.processing_time,
                record.created_at,
                record.error_message,
                record.output_size_bytes,
                record.vram_peak_mb,
                record.input_sha256,
                record.input_width,
                record.input_height,
                record.input_duration_sec,
            ),
        )
        await self._maybe_prune()
        return record_id

    async def add_records(self, records: list[HistoryRecord]) -> list[int]:
        """批量添加历史记录，通过 _execute_write 统一入口写入，失败回退到逐条插入"""
        if not records:
            return []

        now = datetime.now().isoformat()
        rows = []
        for record in records:
            if not record.created_at:
                record.created_at = now
            rows.append(
                (
                    record.task_type,
                    record.input_file,
                    record.output_file,
                    record.model_size,
                    record.status,
                    record.parameters,
                    record.processing_time,
                    record.created_at,
                    record.error_message,
                    record.output_size_bytes,
                    record.vram_peak_mb,
                    record.input_sha256,
                    record.input_width,
                    record.input_height,
                    record.input_duration_sec,
                )
            )

        sql = """INSERT INTO history (task_type, input_file, output_file, model_size, status, parameters, processing_time, created_at, error_message, output_size_bytes, vram_peak_mb, input_sha256, input_width, input_height, input_duration_sec)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"""

        try:
            # P1-7：先取当前最大 id 作为基线，插入后按基线推算整批 id。
            # 旧实现依赖 last_insert_rowid() 反推，语义脆弱（DELETE 后 rowcount 残留等）；
            # 本类为单连接串行写，MAX(id) 基线在单事务内是确定性的。
            base_row = await self._fetch_one("SELECT COALESCE(MAX(id), 0) FROM history")
            base_id = int(base_row[0]) if base_row else 0
            await self._execute_write(sql, rows, many=True)
            await self._maybe_prune()
            return list(range(base_id + 1, base_id + len(rows) + 1))
        except (aiosqlite.Error, sqlite3.Error, OSError) as e:
            # ROBUSTNESS: 批量插入失败时降级为逐条插入；仅捕获 DB/IO 异常，
            # 不吞掉 KeyboardInterrupt 等系统级异常 (E2)。逐条路径无法可靠
            # 还原每行 id（调用方不消费该返回值），返回空列表。
            logger.warning(f"批量插入失败，回退到逐条插入: {type(e).__name__}: {e}")
            inserted = 0
            for row in rows:
                try:
                    await self._execute_write(sql, row)
                    inserted += 1
                except (aiosqlite.Error, sqlite3.Error, OSError) as row_err:
                    logger.error(f"单条插入失败，跳过: {row_err}")
                    continue
            if inserted:
                await self._maybe_prune()
            return []

    async def update_record(self, record_id: int, **kwargs) -> bool:
        """更新历史记录"""
        if not kwargs:
            return False

        # 列名白名单验证，防止 SQL 注入；SET 子句中的列名来自白名单，不存在注入风险
        allowed_columns = {
            "status",
            "output_file",
            "processing_time",
            "error_message",
            "parameters",
            "output_size_bytes",
            "vram_peak_mb",
            "input_sha256",
            "input_width",
            "input_height",
            "input_duration_sec",
            "pinned",
        }
        invalid_keys = set(kwargs.keys()) - allowed_columns
        if invalid_keys:
            raise ValueError(f"不允许更新的列: {invalid_keys}，允许的列: {allowed_columns}")

        set_clause = ", ".join(f"{k} = ?" for k in kwargs)
        values = list(kwargs.values()) + [record_id]

        await self._execute_write(f"UPDATE history SET {set_clause} WHERE id = ?", values)
        return True

    async def get_record(self, record_id: int) -> HistoryRecord | None:
        """获取单条记录"""
        row = await self._fetch_one("SELECT * FROM history WHERE id = ?", (record_id,))
        if row:
            return self._row_to_record(row)
        return None

    async def get_records_by_ids(self, record_ids: Sequence[int]) -> list[HistoryRecord]:
        """根据多个 ID 批量查询历史记录。

        Args:
            record_ids: 历史记录 ID 序列（允许重复与空）

        Returns:
            命中的 HistoryRecord 列表（顺序以数据库返回为准，不保证与输入顺序一致）。
            空输入返回空列表，避免在 SQL 中构造空 IN() 子句。
        """
        ids = [int(rid) for rid in record_ids if rid is not None]
        if not ids:
            return []
        placeholders = ", ".join("?" for _ in ids)
        rows = await self._fetch_all(
            f"SELECT * FROM history WHERE id IN ({placeholders})",
            tuple(ids),
        )
        return [self._row_to_record(row) for row in rows]

    async def get_records(
        self,
        task_type: str | None = None,
        status: str | None = None,
        limit: int = 50,
        offset: int = 0,
        order_by: str = "created_at",
        order_dir: str = "DESC",
    ) -> tuple[list[HistoryRecord], int]:
        """获取记录列表（分页）"""
        conditions = []
        params: list = []

        if task_type:
            conditions.append("task_type = ?")
            params.append(task_type)
        if status:
            conditions.append("status = ?")
            params.append(status)
        # 回收站隔离：正常列表永远排除已软删除的记录
        conditions.append("deleted_at IS NULL")

        where_clause = " AND ".join(conditions) if conditions else "1=1"

        # 排序白名单（SQL 注入防护）：用户传入的 order_by / order_dir 只用于条件判断，
        # 拼进 SQL 的一律是本函数内的字面量常量（非法值回落默认排序），
        # 不把请求原值直接写入语句（py/sql-injection）。
        if order_by == "id":
            order_column_sql = "id"
        elif order_by == "task_type":
            order_column_sql = "task_type"
        elif order_by == "status":
            order_column_sql = "status"
        elif order_by == "processing_time":
            order_column_sql = "processing_time"
        else:
            order_column_sql = "created_at"
        order_dir_sql = "ASC" if order_dir == "ASC" else "DESC"

        # 获取总数
        count_row = await self._fetch_one(f"SELECT COUNT(*) FROM history WHERE {where_clause}", params)
        total = count_row[0] if count_row else 0

        rows = await self._fetch_all(
            f"SELECT * FROM history WHERE {where_clause} ORDER BY {order_column_sql} {order_dir_sql} LIMIT ? OFFSET ?",
            params + [limit, offset],
        )
        records = [self._row_to_record(row) for row in rows]
        return records, total

    async def search_records(self, query: str, limit: int = 50, offset: int = 0) -> tuple[list[HistoryRecord], int]:
        """全文搜索记录"""
        if not query.strip():
            return await self.get_records(limit=limit, offset=offset)

        # SECURITY: FTS5 查询转义，防止用户输入注入 FTS5 操作符（*, OR, AND, NOT, "", (), :, ^, -）
        # 原实现直接把 query 传给 MATCH，可被构造恶意查询导致语法错误或绕过预期行为
        safe_query = escape_fts_query(query)

        # 使用 FTS5 搜索
        rows = await self._fetch_all(
            """SELECT h.* FROM history h
               JOIN history_fts fts ON h.id = fts.id
               WHERE history_fts MATCH ?
               ORDER BY h.created_at DESC
               LIMIT ? OFFSET ?""",
            (safe_query, limit, offset),
        )
        records = [self._row_to_record(row) for row in rows]

        # 获取搜索结果总数
        count_row = await self._fetch_one("SELECT COUNT(*) FROM history_fts WHERE history_fts MATCH ?", (safe_query,))
        total = count_row[0] if count_row else 0

        return records, total

    async def find_by_output_file(self, output_file: str) -> HistoryRecord | None:
        """按输出文件路径反查历史记录（数据治理 P3-1 输出溯源）。

        Args:
            output_file: 输出文件路径（精确匹配）。

        Returns:
            命中的最新一条 HistoryRecord；未找到或空路径返回 None。
        """
        if not output_file:
            return None
        row = await self._fetch_one(
            "SELECT * FROM history WHERE output_file = ? ORDER BY id DESC LIMIT 1",
            (output_file,),
        )
        return self._row_to_record(row) if row else None

    async def distinct_output_files(self, limit: int = 500) -> list[str]:
        """最近任务登记的输出文件路径（水位清理候选集，P2-16）。

        默认输出模板（如 ``{input_dir}/restored/``）会把成品写到 outputs/ 之外，
        时间清理覆盖不到；水位清理以本方法返回的**登记产物文件**为候选集——
        只删这些文件本身，不再按父目录递归（避免误删同目录下的用户原始素材）。

        Args:
            limit: 返回文件数上限（新记录优先）。

        Returns:
            去重后的输出文件路径列表（最新记录优先，最多 limit 个）。
        """
        rows = await self._fetch_all(
            "SELECT output_file, MAX(id) AS max_id FROM history WHERE output_file != '' "
            "GROUP BY output_file ORDER BY max_id DESC LIMIT ?",
            (int(limit),),
        )
        return [row["output_file"] for row in rows if row["output_file"]]

    async def delete_record(self, record_id: int, soft: bool = True) -> bool:
        """删除记录。

        默认软删除（回收站）：仅标记 deleted_at，记录与输出文件均保留，可恢复。
        ``soft=False`` 时物理删除。

        Returns:
            记录存在且更新/删除成功返回 True。
        """
        if soft:
            ts = datetime.now().isoformat()
            rowcount = await self._execute_write(
                "UPDATE history SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL",
                (ts, record_id),
                want_rowcount=True,
            )
            return rowcount > 0
        await self._execute_write("DELETE FROM history WHERE id = ?", (record_id,))
        return True

    async def get_task_ids_by_record_id(self, record_id: int) -> list[str]:
        """查询历史记录关联的全部任务 ID（数据治理 P1-1 删除连带清理用）。

        一个记录可能因重试/断点续跑存在多个任务行，删除记录时需要
        逐一回收其断点续跑 JSON。

        Args:
            record_id: 历史记录主键 ID。

        Returns:
            关联的 task_id 列表（按更新时间降序）；无关联任务返回空列表。
        """
        rows = await self._fetch_all(
            "SELECT task_id FROM tasks WHERE record_id = ? ORDER BY updated_at DESC",
            (record_id,),
        )
        return [str(row["task_id"]) for row in rows]

    async def set_record_pinned(self, record_id: int, pinned: bool) -> bool:
        """设置/取消记录的「标记保留」（数据治理 P1-5）。

        pinned 记录的输出文件被 retention 年龄/数量清理豁免。

        Args:
            record_id: 历史记录主键 ID。
            pinned: True 标记保留，False 取消标记。

        Returns:
            记录存在且更新成功返回 True；记录不存在返回 False。
        """
        rowcount = await self._execute_write(
            "UPDATE history SET pinned = ? WHERE id = ?",
            (1 if pinned else 0, record_id),
            want_rowcount=True,
        )
        return rowcount > 0

    async def get_pinned_output_paths(self) -> set[str]:
        """查询全部 pinned 记录的输出文件路径（retention 清理豁免清单）。

        Returns:
            去重后的输出文件路径集合（空 output_file 不计入）；无 pinned 记录返回空集合。
        """
        rows = await self._fetch_all("SELECT DISTINCT output_file FROM history WHERE pinned = 1 AND output_file != ''")
        return {str(row["output_file"]) for row in rows}

    async def get_records_filtered(
        self, before_date: str | None = None, status: str | None = None
    ) -> list[HistoryRecord]:
        """按 clear_records 相同条件查询记录（删除连带产物前先取落盘路径）。

        Args:
            before_date: 仅匹配该日期之前的记录，None 不限。
            status: 仅匹配指定状态，None 不限。

        Returns:
            命中的 HistoryRecord 列表。
        """
        conditions = []
        params: list = []
        if before_date:
            conditions.append("created_at < ?")
            params.append(before_date)
        if status:
            conditions.append("status = ?")
            params.append(status)
        where = " WHERE " + " AND ".join(conditions) if conditions else ""
        rows = await self._fetch_all(f"SELECT * FROM history{where}", params)
        return [self._row_to_record(row) for row in rows]

    async def clear_records(self, before_date: str | None = None, status: str | None = None, soft: bool = True) -> int:
        """清除记录。

        默认软删除（回收站）：标记 deleted_at，记录与文件保留，可经回收站恢复。
        ``soft=False`` 时物理删除（供彻底清空 / 数据治理清理使用）。

        Args:
            before_date: 仅清除此日期之前的记录，为 None 则不限日期。
            status: 仅清除指定状态的记录，为 None 则清除所有状态。
            soft: True=软删除（默认），False=物理删除。
        """
        conditions = []
        params: list = []
        if before_date:
            conditions.append("created_at < ?")
            params.append(before_date)
        if status:
            conditions.append("status = ?")
            params.append(status)
        where = " WHERE " + " AND ".join(conditions) if conditions else ""
        if soft:
            ts = datetime.now().isoformat()
            # 仅标记未删除的；已软删的不重复更新时间戳
            soft_where = where + (" AND deleted_at IS NULL" if where else " WHERE deleted_at IS NULL")
            return await self._execute_write(
                f"UPDATE history SET deleted_at = ?{soft_where}", [ts, *params], want_rowcount=True
            )
        return await self._execute_write(f"DELETE FROM history{where}", params, want_rowcount=True)

    async def restore_records(self, record_ids: list[int]) -> int:
        """从回收站恢复记录（清除 deleted_at）。"""
        if not record_ids:
            return 0
        placeholders = ", ".join("?" for _ in record_ids)
        return await self._execute_write(
            f"UPDATE history SET deleted_at = NULL WHERE id IN ({placeholders})",
            list(record_ids),
            want_rowcount=True,
        )

    async def soft_delete_records(self, record_ids: list[int]) -> int:
        """批量软删除（进回收站）：一次 UPDATE 标记 deleted_at。

        与 ``restore_records`` 对称，供历史页「删除所选」使用；已删除的记录不重复计数。
        """
        if not record_ids:
            return 0
        placeholders = ", ".join("?" for _ in record_ids)
        ts = datetime.now().isoformat()
        return await self._execute_write(
            f"UPDATE history SET deleted_at = ? WHERE id IN ({placeholders}) AND deleted_at IS NULL",
            [ts, *record_ids],
            want_rowcount=True,
        )

    async def list_deleted_records(self, limit: int = 50, offset: int = 0) -> tuple[list[HistoryRecord], int]:
        """列出回收站中的记录（已软删除）。"""
        total_row = await self._fetch_one("SELECT COUNT(*) FROM history WHERE deleted_at IS NOT NULL")
        total = total_row[0] if total_row else 0
        rows = await self._fetch_all(
            "SELECT * FROM history WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT ? OFFSET ?",
            [limit, offset],
        )
        return [self._row_to_record(row) for row in rows], total

    async def purge_deleted_records(self, keep_days: int = 30) -> int:
        """彻底清理回收站中超过 keep_days 天的记录（删除 DB 行；输出文件由 retention 负责）。

        超过保留期的软删除记录才物理删除，既防误删又避免回收站无限膨胀。
        """
        cutoff = (datetime.now() - timedelta(days=keep_days)).isoformat()
        # 用 ISO 字符串字典序比较（datetime.isoformat 为定长、可排序）
        row = await self._fetch_one(
            "SELECT COUNT(*) FROM history WHERE deleted_at IS NOT NULL AND deleted_at < ?", (cutoff,)
        )
        count = row[0] if row else 0
        if count:
            await self._execute_write("DELETE FROM history WHERE deleted_at IS NOT NULL AND deleted_at < ?", (cutoff,))
        return count

    async def count_records(self) -> int:
        """统计当前历史记录总数。"""
        row = await self._fetch_one("SELECT COUNT(*) FROM history")
        return int(row[0]) if row else 0

    async def prune_old_records(self, max_records: int | None = None) -> int:
        """按保留上限裁剪最旧的历史记录。

        落实 config.yaml history.max_records 的"超出自动清理旧记录"语义：
        保留最新 max_records 条（按自增 id 降序），删除其余。
        DELETE 会触发 history_ad 触发器，FTS 全文索引自动同步。

        Args:
            max_records: 保留上限。None 时使用构造时传入的 self.max_records。

        Returns:
            实际删除的记录数（0 表示无需裁剪）。
        """
        limit = self.max_records if max_records is None else max_records
        if not limit or limit <= 0:
            return 0
        count = await self.count_records()
        if count <= limit:
            return 0
        # 两步确定式裁剪：先取「保留边界」的最新第 limit 条记录 id，
        # 再删除该 id 之前的所有记录。避免 SQLite 中 DELETE 的 WHERE
        # 含同表子查询时会看到删除中途表状态的歧义行为
        row = await self._fetch_one(
            "SELECT id FROM history ORDER BY id DESC LIMIT 1 OFFSET ?",
            (limit - 1,),
        )
        if row is None:
            return 0
        cutoff_id = int(row[0])
        deleted = await self._execute_write(
            "DELETE FROM history WHERE id < ?",
            (cutoff_id,),
            want_rowcount=True,
        )
        if deleted:
            logger.info(f"历史记录超出上限 {limit}，已自动裁剪最旧 {deleted} 条")
        return deleted or 0

    async def _maybe_prune(self) -> None:
        """写入后按上限裁剪（best-effort，不影响插入主流程）。"""
        try:
            if self.max_records and self.max_records > 0:
                await self.prune_old_records()
        except Exception as e:
            logger.warning(f"历史记录自动裁剪失败: {e}")

    def _row_to_record(self, row: sqlite3.Row) -> HistoryRecord:
        """将数据库行转换为 HistoryRecord"""
        # 老库迁移前列可能不存在：用 keys() 集合兜底（Row 的 in 比较的是值，不能用）
        cols = set(row.keys())
        return HistoryRecord(
            id=row["id"],
            task_type=row["task_type"],
            input_file=row["input_file"],
            output_file=row["output_file"],
            model_size=row["model_size"],
            status=row["status"],
            parameters=row["parameters"],
            processing_time=row["processing_time"],
            created_at=row["created_at"],
            error_message=row["error_message"],
            output_size_bytes=row["output_size_bytes"] if "output_size_bytes" in cols else 0,
            vram_peak_mb=row["vram_peak_mb"] if "vram_peak_mb" in cols else 0.0,
            input_sha256=row["input_sha256"] if "input_sha256" in cols else "",
            input_width=int(row["input_width"]) if "input_width" in cols else 0,
            input_height=int(row["input_height"]) if "input_height" in cols else 0,
            input_duration_sec=float(row["input_duration_sec"]) if "input_duration_sec" in cols else 0.0,
            pinned=bool(row["pinned"]) if "pinned" in cols else False,
        )

    def _row_to_task_record(self, row: sqlite3.Row) -> TaskRecord:
        """将数据库行转换为 TaskRecord"""
        return TaskRecord(
            task_id=row["task_id"],
            record_id=row["record_id"],
            status=row["status"],
            progress=row["progress"],
            output_path=row["output_path"],
            error_message=row["error_message"],
            updated_at=row["updated_at"],
        )
