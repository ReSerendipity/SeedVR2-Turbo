# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""SQLite 历史记录与任务状态持久化模块

使用 aiosqlite 提供异步 SQLite 数据库访问，管理两类数据:
1. HistoryRecord: 修复任务历史记录（视频/图像），支持全文搜索（FTS5）
2. TaskRecord: 后台运行任务的实时状态持久化，用于崩溃恢复

数据库特性:
- WAL 模式: 启用 Write-Ahead Logging 提升并发读写性能
- FTS5 全文搜索: 对输入/输出文件名、模型大小、状态建立全文索引
- 自动触发器: INSERT/UPDATE/DELETE 时自动同步 FTS 索引
- Schema 版本化迁移: 通过 ``PRAGMA user_version`` 标记结构版本（数据治理 P0-2），
  增量结构变更登记在 ``_MIGRATIONS`` 迁移表中按序执行，每步迁移必须幂等
- 异步上下文管理器: 支持 async with 语法，确保连接正确释放
- 白名单列验证: UPDATE 操作验证列名，防止 SQL 注入
- 批量插入降级: 批量插入失败时自动回退到逐条插入，保证鲁棒性
"""

from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
from dataclasses import dataclass

import aiosqlite

from .history_models import HistoryRecord, TaskRecord  # re-export：保持既有导入路径兼容
from .history_records import HistoryRecordsMixin
from .history_schema import _MIGRATIONS, SCHEMA_VERSION
from .history_tasks import HistoryTasksMixin

__all__ = ["HistoryDB", "HistoryRecord", "TaskRecord"]

logger = logging.getLogger(__name__)

# 历史库 schema 版本与迁移步骤统一在 history_schema 定义并从此导入（见上方 import）。


@dataclass
class HistoryDB(HistoryRecordsMixin, HistoryTasksMixin):
    """历史记录与任务状态异步数据库管理器。

    提供历史记录 CRUD、全文搜索、统计，以及任务状态持久化接口。
    支持异步上下文管理器协议（async with），确保异常路径下数据库连接也能正确释放。

    Attributes:
        db_path: SQLite 数据库文件路径。
        _initialized: 数据库是否已初始化（表结构已创建）。
        _db: aiosqlite 持久连接对象，None 表示未连接。
    """

    def __init__(self, db_path: str = "data/history.db", timeout: float = 30.0, max_records: int = 10000):
        """初始化历史数据库管理器。

        Args:
            db_path: SQLite 数据库文件路径，默认 "data/history.db"。
                路径所在目录不存在时会在 initialize() 中自动创建。
            timeout: 获取数据库锁的最长等待时间（秒），默认 30.0。
                传递给底层 sqlite3.connect，避免高并发写入时因锁竞争
                立即抛出 "database is locked"，而是在超时窗口内重试等待。
            max_records: 历史记录保留上限，超出时自动裁剪最旧记录（落实
                config.yaml history.max_records 的"超出自动清理"承诺），0 表示不限制。
        """
        self.db_path = db_path
        self.timeout = timeout
        self.max_records = max_records
        self._initialized = False
        self._db: aiosqlite.Connection | None = None
        # P2-20：初始化互斥锁（惰性创建，避免并发首调各开一条连接、泄漏其中一条）
        self._init_lock: asyncio.Lock | None = None

    # REFACTOR: 支持异步上下文管理器协议，确保异常路径下连接也能被释放 (E7)
    async def __aenter__(self) -> HistoryDB:
        await self.initialize()
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        await self.close()

    async def initialize(self):
        """初始化数据库，创建表结构（并发安全：P2-20）。

        多个协程同时首调时（lifespan 启动与首个请求的惰性初始化），只允许一个执行
        建表/迁移，其余等待后直接返回，避免打开两条连接并泄漏其中一条。
        """
        if self._initialized:
            return
        if self._init_lock is None:
            self._init_lock = asyncio.Lock()
        async with self._init_lock:
            if self._initialized:
                return
            await self._initialize_locked()

    async def _initialize_locked(self):
        """实际初始化流程（调用方须持有 _init_lock 或确认单协程执行）。"""
        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)

        self._db = await aiosqlite.connect(self.db_path, timeout=self.timeout)
        db = self._db

        # 启用 WAL 模式以提升并发读写性能
        await db.execute("PRAGMA journal_mode=WAL")
        await db.execute("PRAGMA synchronous=NORMAL")
        # 与连接 timeout 对齐：锁竞争时在超时窗口内忙等重试（毫秒）
        # nosemgrep: python.lang.security.audit.formatted-sql-query.formatted-sql-query, python.sqlalchemy.security.sqlalchemy-execute-raw-query.sqlalchemy-execute-raw-query - int 转型的配置常量（timeout 恒为默认值），无注入面
        await db.execute(f"PRAGMA busy_timeout={int(self.timeout * 1000)}")

        # 数据治理 P2-4：建表前先探测是否为已存在数据的旧库——
        # CREATE TABLE IF NOT EXISTS 之后探测会把全新空库误判为旧库
        cursor_probe = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='history'")
        history_table_existed = await cursor_probe.fetchone() is not None

        await db.execute("""
            CREATE TABLE IF NOT EXISTS history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_type TEXT NOT NULL,
                input_file TEXT NOT NULL,
                output_file TEXT DEFAULT '',
                model_size TEXT DEFAULT '',
                status TEXT NOT NULL DEFAULT 'pending',
                parameters TEXT DEFAULT '{}',
                processing_time REAL DEFAULT 0.0,
                created_at TEXT NOT NULL,
                error_message TEXT DEFAULT '',
                output_size_bytes INTEGER DEFAULT 0,
                vram_peak_mb REAL DEFAULT 0.0,
                input_sha256 TEXT DEFAULT '',
                pinned INTEGER DEFAULT 0,
                deleted_at TEXT DEFAULT NULL
            )
        """)

        # ---- 版本化迁移（数据治理 P0-2）：按 _MIGRATIONS 顺序推进 user_version ----
        current_version = await self._get_schema_version(db)
        if current_version > SCHEMA_VERSION:
            logger.warning(
                f"历史数据库 schema 版本 ({current_version}) 高于代码版本 ({SCHEMA_VERSION})，"
                f"可能是程序回滚，跳过迁移"
            )
        else:
            # 数据治理 P2-4：升级前自动备份（空库/同版本不备份，失败不阻断迁移）
            await self._backup_before_migration(db, current_version, history_table_existed)
            initial_version = current_version
            for target, desc, migrate in _MIGRATIONS:
                if current_version < target:
                    logger.info(f"应用 history schema 迁移 v{current_version} → v{target}: {desc}")
                    await migrate(db)
                    current_version = target
            # 版本落盘：迁移函数只负责结构变更，user_version 标记统一在此收口。
            # 判据用"落库前版本"而非循环推进后的变量——新库从 v0 一步推进到最新版
            # 时推进后变量已等于 SCHEMA_VERSION，旧写法（<）与同值比较均会漏写。
            if initial_version != SCHEMA_VERSION:
                await self._set_schema_version(db, SCHEMA_VERSION)
                logger.info(f"历史数据库 schema 版本已标记为 v{SCHEMA_VERSION}")

        await db.execute("""
            CREATE TABLE IF NOT EXISTS tasks (
                task_id TEXT PRIMARY KEY,
                record_id INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                progress REAL DEFAULT 0.0,
                output_path TEXT DEFAULT '',
                error_message TEXT DEFAULT '',
                updated_at TEXT NOT NULL
            )
        """)
        await db.execute("CREATE INDEX IF NOT EXISTS idx_tasks_record_id ON tasks(record_id)")
        await db.execute("CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)")

        # 创建全文搜索虚拟表
        await db.execute("""
            CREATE VIRTUAL TABLE IF NOT EXISTS history_fts
            USING fts5(id, input_file, output_file, model_size, status, content=history, content_rowid=id)
        """)

        # 创建触发器保持 FTS 索引同步
        await db.execute("""
            CREATE TRIGGER IF NOT EXISTS history_ai AFTER INSERT ON history BEGIN
                INSERT INTO history_fts(rowid, id, input_file, output_file, model_size, status)
                VALUES (new.id, new.id, new.input_file, new.output_file, new.model_size, new.status);
            END
        """)

        await db.execute("""
            CREATE TRIGGER IF NOT EXISTS history_ad AFTER DELETE ON history BEGIN
                INSERT INTO history_fts(history_fts, rowid, id, input_file, output_file, model_size, status)
                VALUES ('delete', old.id, old.id, old.input_file, old.output_file, old.model_size, old.status);
            END
        """)

        await db.execute("""
            CREATE TRIGGER IF NOT EXISTS history_au AFTER UPDATE ON history BEGIN
                INSERT INTO history_fts(history_fts, rowid, id, input_file, output_file, model_size, status)
                VALUES ('delete', old.id, old.id, old.input_file, old.output_file, old.model_size, old.status);
                INSERT INTO history_fts(rowid, id, input_file, output_file, model_size, status)
                VALUES (new.id, new.id, new.input_file, new.output_file, new.model_size, new.status);
            END
        """)

        # 创建索引
        await db.execute("CREATE INDEX IF NOT EXISTS idx_history_type ON history(task_type)")
        await db.execute("CREATE INDEX IF NOT EXISTS idx_history_status ON history(status)")
        await db.execute("CREATE INDEX IF NOT EXISTS idx_history_created ON history(created_at)")

        await db.commit()

        self._initialized = True
        logger.info(f"历史数据库已初始化: {self.db_path}")

    # ==================== 私有辅助方法 ====================

    async def _backup_before_migration(
        self, db: aiosqlite.Connection, current_version: int, history_table_existed: bool
    ) -> None:
        """结构升级前把当前库快照到 ``{db_path}.bak-v{current_version}``（数据治理 P2-4）。

        仅当调用方确认建表前已存在 history 表（真实旧库，而非首次启动的空库）
        且版本低于代码版本时执行；``VACUUM INTO`` 生成含 WAL 已提交内容的
        一致性快照。目标文件已存在时跳过（保留最早一次该版本的备份，避免
        覆盖）；备份失败只告警不阻断迁移（迁移函数本身幂等）。

        Args:
            db: aiosqlite 连接。
            current_version: 迁移前的 schema 版本（0 表示未打标记的旧库）。
            history_table_existed: 建表前是否已存在 history 表。
        """
        if current_version >= SCHEMA_VERSION:
            return
        if not history_table_existed:
            return  # 全新空库，无需备份
        backup_path = f"{self.db_path}.bak-v{current_version}"
        if os.path.exists(backup_path):
            logger.info(f"迁移前备份已存在，跳过: {backup_path}")
            return
        try:
            await db.execute("VACUUM INTO ?", (backup_path,))
            logger.info(f"迁移前自动备份完成: {backup_path}")
        except Exception as e:  # noqa: BLE001 — 备份失败不阻断迁移主流程
            logger.warning(f"迁移前自动备份失败（继续迁移）: {e}")

    async def _get_schema_version(self, db: aiosqlite.Connection) -> int:
        """读取数据库 schema 版本标记（PRAGMA user_version），无标记返回 0。

        Args:
            db: aiosqlite 连接。

        Returns:
            当前 schema 版本号；未打过标记的历史旧库为 0。
        """
        cursor = await db.execute("PRAGMA user_version")
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    async def _set_schema_version(self, db: aiosqlite.Connection, version: int) -> None:
        """写入 schema 版本标记（PRAGMA user_version）。version 为代码内常量，无注入面。

        Args:
            db: aiosqlite 连接。
            version: 要写入的版本号（来自 SCHEMA_VERSION 常量）。
        """
        # nosemgrep: python.lang.security.audit.formatted-sql-query.formatted-sql-query, python.sqlalchemy.security.sqlalchemy-execute-raw-query.sqlalchemy-execute-raw-query - version 为代码常量 SCHEMA_VERSION，无注入面
        await db.execute(f"PRAGMA user_version={int(version)}")

    async def get_schema_version(self) -> int:
        """查询当前数据库的 schema 版本（公开接口，供运维/测试自检）。

        Returns:
            当前 schema 版本号；未初始化时返回 0。
        """
        if not self._initialized or self._db is None:
            return 0
        return await self._get_schema_version(self._db)

    async def _execute_write(
        self,
        sql: str,
        params: tuple | list = (),
        *,
        many: bool = False,
        want_rowcount: bool = False,
    ) -> int:
        """统一写入入口（INSERT/UPDATE/DELETE），自动提交。
        使用持久连接；若未初始化则先初始化。

        Args:
            sql: SQL 语句
            params: 单条参数 tuple 或批量参数 list[tuple]（需配合 many=True）
            many: True 时使用 executemany 批量执行
            want_rowcount: True 时返回受影响行数（DELETE/UPDATE 计数用）。
                False（默认）时返回 lastrowid（INSERT 主键用）。注意部分
                sqlite3 版本在 DELETE 后 lastrowid 仍非 None（残留上次
                INSERT 的 rowid），因此需要行数时必须显式传 True。

        Returns:
            want_rowcount=True 时为 rowcount；否则为 lastrowid（INSERT）或 rowcount。
        """
        if not self._initialized:
            await self.initialize()
        assert self._db is not None
        if many:
            cursor = await self._db.executemany(sql, params)
        else:
            cursor = await self._db.execute(sql, params)
        await self._db.commit()
        if want_rowcount:
            return cursor.rowcount if cursor.rowcount is not None else 0
        return cursor.lastrowid if cursor.lastrowid is not None else cursor.rowcount

    async def _fetch_one(self, sql: str, params: tuple | list = ()) -> sqlite3.Row | None:
        """执行查询并返回单行结果，行以 sqlite3.Row 形式返回。
        使用持久连接；若未初始化则先初始化。"""
        if not self._initialized:
            await self.initialize()
        assert self._db is not None
        self._db.row_factory = sqlite3.Row
        cursor = await self._db.execute(sql, params)
        return await cursor.fetchone()

    async def _fetch_all(self, sql: str, params: tuple | list = ()) -> list[sqlite3.Row]:
        """执行查询并返回所有结果行，行以 sqlite3.Row 形式返回。
        使用持久连接；若未初始化则先初始化。"""
        if not self._initialized:
            await self.initialize()
        assert self._db is not None
        self._db.row_factory = sqlite3.Row
        cursor = await self._db.execute(sql, params)
        return list(await cursor.fetchall())

    # ==================== 历史记录管理 ====================

    # OPTIMIZE: 批量查询接口，修复 recover_tasks 中的 N+1 查询 (C3)
    # 原实现循环调用 get_record(record_id)，N 条任务产生 N 次 DB 查询

    # ==================== 任务状态持久化 ====================

    async def close(self):
        """关闭持久数据库连接"""
        if self._db is not None:
            # ROBUSTNESS: 即使 close() 抛异常，也要确保内部状态被重置 (E7)
            try:
                await self._db.close()
            except (aiosqlite.Error, sqlite3.Error) as e:
                logger.warning(f"关闭数据库连接时出现异常（已忽略）: {e}")
            finally:
                self._db = None
                self._initialized = False
                logger.info(f"历史数据库连接已关闭: {self.db_path}")
