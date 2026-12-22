# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""历史库 schema 版本与迁移登记（SVR-03 从 history_db.py 拆出）。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

import aiosqlite

SCHEMA_VERSION = 5


async def _migrate_v2_to_v3(db: aiosqlite.Connection) -> None:
    """v2 → v3：history 表新增 pinned 列（数据治理 P1-5 用户「标记保留」）。

    pinned=1 的记录，其输出文件被 retention 年龄/数量清理豁免。
    必须幂等：列已存在时 no-op。

    Args:
        db: aiosqlite 连接。
    """
    cursor = await db.execute("PRAGMA table_info(history)")
    existing_cols = {row[1] for row in await cursor.fetchall()}
    if existing_cols and "pinned" not in existing_cols:
        await db.execute("ALTER TABLE history ADD COLUMN pinned INTEGER DEFAULT 0")


async def _migrate_v1_to_v2(db: aiosqlite.Connection) -> None:
    """v1 → v2：history 表新增 input_sha256 列（数据治理 P1-1 内容寻址血缘）。

    必须幂等：列已存在时 no-op。

    Args:
        db: aiosqlite 连接。
    """
    cursor = await db.execute("PRAGMA table_info(history)")
    existing_cols = {row[1] for row in await cursor.fetchall()}
    if existing_cols and "input_sha256" not in existing_cols:
        await db.execute("ALTER TABLE history ADD COLUMN input_sha256 TEXT DEFAULT ''")


async def _migrate_v3_to_v4(db: aiosqlite.Connection) -> None:
    """v3 → v4：history 表新增 deleted_at 列（回收站 / 防误删）。

    必须幂等：列已存在时 no-op。
    """
    cursor = await db.execute("PRAGMA table_info(history)")
    existing_cols = {row[1] for row in await cursor.fetchall()}
    if existing_cols and "deleted_at" not in existing_cols:
        await db.execute("ALTER TABLE history ADD COLUMN deleted_at TEXT DEFAULT NULL")


async def _migrate_v4_to_v5(db: aiosqlite.Connection) -> None:
    """v4 → v5：history 表新增输入分布列（输入分辨率/时长，评估 P2-4a 漂移台账）。

    ``input_width`` / ``input_height`` 为输入媒体像素宽高（图片与视频均适用），
    ``input_duration_sec`` 为视频时长（秒），图片恒为 0。缺探测数据时保持 0
    （fail-open，不阻塞任务主流程）。必须幂等：列已存在时 no-op。
    """
    cursor = await db.execute("PRAGMA table_info(history)")
    existing_cols = {row[1] for row in await cursor.fetchall()}
    if existing_cols and "input_width" not in existing_cols:
        await db.execute("ALTER TABLE history ADD COLUMN input_width INTEGER DEFAULT 0")
    if existing_cols and "input_height" not in existing_cols:
        await db.execute("ALTER TABLE history ADD COLUMN input_height INTEGER DEFAULT 0")
    if existing_cols and "input_duration_sec" not in existing_cols:
        await db.execute("ALTER TABLE history ADD COLUMN input_duration_sec REAL DEFAULT 0.0")


async def _migrate_v0_to_v1(db: aiosqlite.Connection) -> None:
    """v0（未打版本标记的旧库）→ v1：补列 output_size_bytes / vram_peak_mb。

    兼容在本迁移框架引入之前创建的历史库（成本治理 P1-1 存储可见性 +
    P2-1 VRAM 峰值落库两批增量列）。必须幂等：新库 CREATE TABLE 已含全部列，
    重复执行为 no-op。

    Args:
        db: aiosqlite 连接。
    """
    cursor = await db.execute("PRAGMA table_info(history)")
    existing_cols = {row[1] for row in await cursor.fetchall()}
    if existing_cols and "output_size_bytes" not in existing_cols:
        await db.execute("ALTER TABLE history ADD COLUMN output_size_bytes INTEGER DEFAULT 0")
    if existing_cols and "vram_peak_mb" not in existing_cols:
        await db.execute("ALTER TABLE history ADD COLUMN vram_peak_mb REAL DEFAULT 0.0")


# 迁移登记表：(目标版本, 描述, 迁移函数)。按目标版本升序排列，逐版本顺序执行。
# 新增迁移时：SCHEMA_VERSION += 1，并在此追加一项；迁移函数必须幂等。
_MIGRATIONS: tuple[tuple[int, str, Callable[[aiosqlite.Connection], Awaitable[None]]], ...] = (
    (1, "补列 output_size_bytes / vram_peak_mb（旧库兼容）", _migrate_v0_to_v1),
    (2, "补列 input_sha256（源文件内容寻址血缘，P1-1）", _migrate_v1_to_v2),
    (3, "补列 pinned（用户标记保留，retention 清理豁免，数据治理 P1-5）", _migrate_v2_to_v3),
    (4, "补列 deleted_at（软删除 / 回收站，防误删）", _migrate_v3_to_v4),
    (5, "补列 input_width / input_height / input_duration_sec（输入分布台账，评估 P2-4a）", _migrate_v4_to_v5),
)
