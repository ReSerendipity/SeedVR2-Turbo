#!/usr/bin/env python3
"""输出保留策略水位清理测试（成本治理 P1-1 / P2-16 收敛为精确文件清理）。

覆盖验收标准：
- cleanup_watermark_files：低于水位才清理；仅删「登记产物」中超过年龄阈值的文件
  （最旧优先）；新文件 / 占位文件 / 未登记的同目录文件永不删除；参数 <=0 直接跳过；
  删除前 notify 回调按目录触发；水位回升即停。
- HistoryDB.distinct_output_files：从最近输出去重文件路径（最新优先）。
- periodic_output_cleanup：周期任务中水位清理生效（旧登记产物被删）。
- system_notice 通知链路：notify 回调经全局 SSE event_bus 广播可达订阅者。

所属项目：SeedVR2 (SeedVR2 视频/图像修复工具)
"""

import asyncio
import os
import time
from collections import namedtuple

import pytest

from app.integrated_app.history_db import HistoryDB, HistoryRecord
from app.integrated_app.services import output_retention
from app.integrated_app.services.output_retention import (
    cleanup_outputs_once,
    cleanup_watermark_files,
    periodic_output_cleanup,
)

_Usage = namedtuple("usage", ["total", "used", "free"])


def _make_file(path: str, size: int = 1024, age_days: float | None = None) -> int:
    with open(path, "wb") as f:
        f.write(b"0" * size)
    if age_days is not None:
        old = time.time() - age_days * 86400
        os.utime(path, (old, old))
    return size


class TestCleanupWatermarkFiles:
    """cleanup_watermark_files 单元测试（只删登记产物本身）。"""

    def test_skip_when_params_disabled(self, tmp_path):
        p = tmp_path / "a.txt"
        _make_file(str(p), age_days=30)
        assert cleanup_watermark_files([str(p)], min_free_gb=0, max_age_days=14) == (0, 0)
        assert cleanup_watermark_files([str(p)], min_free_gb=5, max_age_days=0) == (0, 0)
        assert p.exists()

    def test_noop_when_disk_above_watermark(self, tmp_path, monkeypatch):
        old = tmp_path / "old.txt"
        _make_file(str(old), age_days=30)
        monkeypatch.setattr(
            output_retention.shutil, "disk_usage", lambda _p: _Usage(total=100, used=1, free=10 * 1024**3)
        )
        removed, _freed = cleanup_watermark_files([str(old)], min_free_gb=5.0, max_age_days=14)
        assert removed == 0
        assert old.exists()

    def test_deletes_only_expired_files_oldest_first(self, tmp_path, monkeypatch):
        notified: list[tuple[str, dict]] = []
        old1 = tmp_path / "old1.bin"
        old2 = tmp_path / "old2.bin"
        fresh = tmp_path / "fresh.bin"
        keep = tmp_path / ".gitkeep"
        _make_file(str(old1), size=10 * 1024**2, age_days=30)
        _make_file(str(old2), size=10 * 1024**2, age_days=20)
        _make_file(str(fresh), size=1, age_days=1)
        _make_file(str(keep), age_days=30)

        # 水位始终未达标 → 候选全部删完为止
        monkeypatch.setattr(
            output_retention.shutil, "disk_usage", lambda _p: _Usage(total=100, used=99, free=1 * 1024**3)
        )
        removed, freed = cleanup_watermark_files(
            [str(old1), str(old2), str(fresh), str(keep)],
            min_free_gb=5.0,
            max_age_days=14,
            notify=lambda d, i: notified.append((d, i)),
        )
        assert removed == 2
        assert freed == 20 * 1024**2
        assert not old1.exists() and not old2.exists(), "超龄文件应被删除（最旧优先）"
        assert fresh.exists(), "新文件绝不能删"
        assert keep.exists(), "占位文件永不清理"
        assert tmp_path.exists(), "目录本身绝不删除"
        assert len(notified) == 1 and notified[0][0] == str(tmp_path)
        assert notified[0][1]["candidate_files"] == 2
        assert notified[0][1]["min_free_gb"] == 5.0

    def test_unregistered_sibling_files_never_touched(self, tmp_path, monkeypatch):
        """P2-16 核心：只删登记过的产物文件，同目录未登记文件（如用户原始素材）绝不动。"""
        registered = tmp_path / "restored_out.png"
        original_input = tmp_path / "original_input.png"
        _make_file(str(registered), size=2048, age_days=30)
        _make_file(str(original_input), size=2048, age_days=30)
        monkeypatch.setattr(
            output_retention.shutil, "disk_usage", lambda _p: _Usage(total=100, used=99, free=1 * 1024**3)
        )
        removed, _freed = cleanup_watermark_files([str(registered)], min_free_gb=5.0, max_age_days=14)
        assert removed == 1
        assert not registered.exists()
        assert original_input.exists(), "同目录未登记文件（原始素材）绝不能被递归删除"

    def test_pinned_keep_paths_exempt(self, tmp_path, monkeypatch):
        pinned = tmp_path / "pinned.bin"
        other = tmp_path / "other.bin"
        _make_file(str(pinned), age_days=30)
        _make_file(str(other), age_days=30)
        monkeypatch.setattr(
            output_retention.shutil, "disk_usage", lambda _p: _Usage(total=100, used=99, free=1 * 1024**3)
        )
        removed, _freed = cleanup_watermark_files(
            [str(pinned), str(other)], min_free_gb=5.0, max_age_days=14, keep_paths={str(pinned)}
        )
        assert removed == 1
        assert pinned.exists()
        assert not other.exists()

    def test_stops_when_watermark_recovered(self, tmp_path, monkeypatch):
        """删除部分文件后水位回升 → 停止删除（少删一个是一个）。"""
        old1 = tmp_path / "old1.bin"
        old2 = tmp_path / "old2.bin"
        _make_file(str(old1), size=1024, age_days=30)
        _make_file(str(old2), size=1024, age_days=29)

        # 低磁盘环境模拟：起始剩余 4GB，每删一个文件模拟释放 3GB
        state = {"free": 4 * 1024**3}
        real_remove = os.remove  # 先捕获原函数，避免 fake 内递归
        monkeypatch.setattr(
            output_retention.shutil,
            "disk_usage",
            lambda _p: _Usage(total=20 * 1024**3, used=0, free=state["free"]),
        )

        def _fake_remove(path):
            real_remove(path)
            state["free"] += 3 * 1024**3

        monkeypatch.setattr(output_retention.os, "remove", _fake_remove)
        removed, _freed = cleanup_watermark_files([str(old1), str(old2)], min_free_gb=5.0, max_age_days=14)
        assert removed == 1, "第一个文件删掉后水位已回升，第二个不应被删"
        assert not old1.exists() and old2.exists()

    def test_nonexistent_file_skipped(self, tmp_path):
        assert cleanup_watermark_files([str(tmp_path / "nope.bin")], min_free_gb=5.0, max_age_days=14) == (0, 0)

    def test_duplicate_paths_deduped(self, tmp_path, monkeypatch):
        old = tmp_path / "old.bin"
        _make_file(str(old), age_days=30)
        monkeypatch.setattr(
            output_retention.shutil, "disk_usage", lambda _p: _Usage(total=100, used=99, free=1 * 1024**3)
        )
        removed, _freed = cleanup_watermark_files([str(old), str(old)], min_free_gb=5.0, max_age_days=14)
        assert removed == 1, "重复路径只应清理一次"

    def test_notify_exception_swallowed(self, tmp_path, monkeypatch):
        old = tmp_path / "old.bin"
        _make_file(str(old), age_days=30)
        monkeypatch.setattr(
            output_retention.shutil, "disk_usage", lambda _p: _Usage(total=100, used=99, free=1 * 1024**3)
        )

        def _boom(_d, _i):
            raise RuntimeError("通知爆炸")

        removed, _freed = cleanup_watermark_files([str(old)], min_free_gb=5.0, max_age_days=14, notify=_boom)
        assert removed == 1, "通知异常不影响清理主流程"


class TestHistoryDistinctOutputFiles:
    """HistoryDB.distinct_output_files 查询（最新优先、去重）。"""

    @pytest.mark.asyncio
    async def test_dedup_output_files_newest_first(self, tmp_path):
        db = HistoryDB(str(tmp_path / "history.db"))
        async with db:
            await db.initialize()
            for name in ("a.png", "b.png"):
                await db.add_record(
                    HistoryRecord(
                        task_type="image",
                        input_file="x",
                        output_file=f"D:/media/restored/{name}",
                        status="completed",
                    )
                )
            await db.add_record(
                HistoryRecord(task_type="image", input_file="y", output_file="E:/elsewhere/out.png", status="completed")
            )
            await db.add_record(
                HistoryRecord(task_type="image", input_file="y", output_file="E:/elsewhere/out.png", status="completed")
            )
            files = await db.distinct_output_files()
        assert files[0] == "E:/elsewhere/out.png", "最新登记的文件应排在最前"
        assert set(files) == {"D:/media/restored/a.png", "D:/media/restored/b.png", "E:/elsewhere/out.png"}
        assert len(files) == 3, "重复登记的输出路径应去重"

    @pytest.mark.asyncio
    async def test_empty_db_returns_empty(self, tmp_path):
        db = HistoryDB(str(tmp_path / "history.db"))
        async with db:
            await db.initialize()
            assert await db.distinct_output_files() == []


class TestPeriodicWatermarkWiring:
    """periodic_output_cleanup 中水位清理生效（候选为登记文件）。"""

    @pytest.mark.asyncio
    async def test_periodic_watermark_deletes_expired(self, tmp_path, monkeypatch):
        out_dir = tmp_path / "outputs"
        out_dir.mkdir()
        target = tmp_path / "restored"
        target.mkdir()
        old_file = target / "old.mp4"
        _make_file(str(old_file), size=2048, age_days=30)
        _make_file(str(target / "unregistered.mp4"), size=2048, age_days=30)
        # 模拟低于水位的磁盘（避免依赖测试机真实剩余空间）
        monkeypatch.setattr(
            output_retention.shutil, "disk_usage", lambda _p: _Usage(total=100, used=99, free=1 * 1024**3)
        )

        async def _files() -> list[str]:
            return [str(old_file)]

        task = asyncio.create_task(
            periodic_output_cleanup(
                str(out_dir),
                max_age_days=14,
                max_files=0,
                interval_seconds=0.05,
                watermark_min_free_gb=5.0,
                list_output_files=_files,
            )
        )
        # 轮询等待而非固定 0.3s，避免全量套件负载下后台任务调度延迟造成假失败
        for _ in range(30):
            if not (target / "old.mp4").exists():
                break
            await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not old_file.exists()
        assert (target / "unregistered.mp4").exists(), "未登记文件不应被水位清理触碰"

    @pytest.mark.asyncio
    async def test_busy_skips_watermark_round(self, tmp_path):
        out_dir = tmp_path / "outputs"
        out_dir.mkdir()
        target = tmp_path / "restored"
        target.mkdir()
        old_file = target / "old.mp4"
        _make_file(str(old_file), size=2048, age_days=30)

        async def _files() -> list[str]:
            return [str(old_file)]

        task = asyncio.create_task(
            periodic_output_cleanup(
                str(out_dir),
                max_age_days=14,
                max_files=0,
                interval_seconds=0.05,
                is_busy=lambda: True,
                watermark_min_free_gb=5.0,
                list_output_files=_files,
            )
        )
        await asyncio.sleep(0.2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert old_file.exists(), "推理忙碌期间应跳过整轮清理"


class TestSystemNoticeBroadcast:
    """system_notice 通知链路：水位清理 notify → 全局 SSE event_bus → 订阅者。"""

    @pytest.mark.asyncio
    async def test_notify_reaches_subscriber(self, tmp_path, monkeypatch):
        from app.integrated_app.routes.system.sse import event_bus

        queue = await event_bus.subscribe()
        try:
            old = tmp_path / "old.bin"
            _make_file(str(old), age_days=30)
            monkeypatch.setattr(
                output_retention.shutil,
                "disk_usage",
                lambda _p: _Usage(total=100, used=99, free=1 * 1024**3),
            )

            def _notify(dir_path: str, info: dict) -> None:
                event_bus.publish(
                    "system_notice",
                    {"level": "warning", "kind": "retention_disk_floor", "dir": dir_path, **info},
                )

            removed, _freed = cleanup_watermark_files([str(old)], min_free_gb=5.0, max_age_days=14, notify=_notify)
            assert removed == 1
            event = await asyncio.wait_for(queue.get(), timeout=1.0)
            assert event["event"] == "system_notice"
            assert event["data"]["kind"] == "retention_disk_floor"
            assert event["data"]["level"] == "warning"
            assert event["data"]["dir"] == str(tmp_path)
        finally:
            await event_bus.unsubscribe(queue)


class TestOutputsTimeCleanupUnchanged:
    """回归守护：时间清理原有语义不受水位扩展影响。"""

    def test_outputs_age_cleanup_still_works(self, tmp_path):
        sub = tmp_path / "image"
        sub.mkdir()
        _make_file(str(sub / "old.png"), size=512, age_days=30)
        _make_file(str(sub / "fresh.png"), size=512, age_days=1)
        removed, _freed = cleanup_outputs_once(str(tmp_path), max_age_days=14, max_files=0)
        assert removed == 1
        assert (sub / "fresh.png").exists()
