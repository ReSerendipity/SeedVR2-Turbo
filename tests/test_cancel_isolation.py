"""P0-2 / P0-3 回归：任务取消按任务隔离、取消排空推理线程、超时不再误记为用户取消。

背景（2026-12-25 后端审查）：
- P0-2：TaskQueue.request_cancel 对**排队中**任务也会调用 on_cancel（引擎级全局
  request_cancel），取消 B 会误杀正在运行的 A；取消运行中任务后 worker 立刻启动
  下一任务，新任务 _reset_cancel_token() 清掉共享取消事件，旧推理线程感知不到取消，
  与新任务并发抢同一张 GPU。
- P0-3：wait_for 超时先取消内层任务，run_task_with_state 把 CancelledError 一律
  记成 cancelled/「用户取消」。
"""

from __future__ import annotations

import asyncio
import threading
import time
from unittest.mock import MagicMock

import pytest

from app.integrated_app.task_queue import TaskQueue


class _FakeEngine:
    """最小引擎桩：线程内推理 + 共享取消事件（与 SeedVR2Engine 同语义）。"""

    def __init__(self) -> None:
        self._cancel_event = threading.Event()
        self._thread_lock = threading.Lock()
        self._cancel_drain_timeout = 5.0
        self.cancel_calls = 0
        self.active = 0
        self.max_active = 0
        self.lock = threading.Lock()
        self.saw_cancel: list[tuple[str, bool]] = []

    def request_cancel(self) -> None:
        self.cancel_calls += 1
        self._cancel_event.set()

    def _reset_cancel_token(self) -> None:
        with self._thread_lock:
            self._cancel_event.clear()

    def _work(self, name: str, dur: float) -> str:
        with self.lock:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
        time.sleep(dur)  # 模拟不可中断的推理阶段
        saw = self._cancel_event.is_set()
        with self.lock:
            self.active -= 1
            self.saw_cancel.append((name, saw))
        return name

    async def infer(self, name: str, dur: float) -> str:
        """与 infer_image / infer_video 同构：开头重置令牌 + shield 排空执行。"""
        from app.integrated_app.engines.seedvr2_engine import SeedVR2Engine

        self._reset_cancel_token()
        return await SeedVR2Engine._run_in_thread_with_cancel_drain(self, self._work, name, dur)


@pytest.mark.asyncio
class TestCancelIsolation:
    async def test_cancel_pending_task_does_not_touch_running_task_engine_cancel(self):
        """P0-2a：取消排队中的 B，不得调用引擎级 on_cancel（A 不受影响）。"""
        q = TaskQueue(maxsize=10, task_timeout_seconds=30)
        eng = _FakeEngine()
        await q.start()
        try:
            started = asyncio.Event()
            a_finished = asyncio.Event()
            b_executed = asyncio.Event()

            async def task_a():
                started.set()
                await asyncio.sleep(0.3)
                a_finished.set()

            async def task_b():
                b_executed.set()

            await q.submit("A", task_a, on_cancel=eng.request_cancel)
            await q.submit("B", task_b, on_cancel=eng.request_cancel)
            await asyncio.wait_for(started.wait(), timeout=2.0)

            assert q.request_cancel("B") is True
            assert eng.cancel_calls == 0, "取消排队任务不得触发引擎级取消回调（会误杀运行中的 A）"

            await asyncio.wait_for(a_finished.wait(), timeout=2.0)
            await asyncio.sleep(0.1)
            assert b_executed.is_set() is False, "被取消的排队任务不应执行"
        finally:
            await q.stop()

    async def test_cancel_running_task_still_invokes_engine_cancel(self):
        q = TaskQueue(maxsize=10, task_timeout_seconds=30)
        eng = _FakeEngine()
        await q.start()
        try:
            started = asyncio.Event()

            async def task_a():
                started.set()
                await asyncio.sleep(10)

            await q.submit("A", task_a, on_cancel=eng.request_cancel)
            await asyncio.wait_for(started.wait(), timeout=2.0)
            assert q.request_cancel("A") is True
            assert eng.cancel_calls == 1
        finally:
            await q.stop()

    async def test_cancel_running_task_drains_thread_before_next_task(self):
        """P0-2b：取消运行中任务后，旧推理线程必须已退出，worker 才能启动下一任务。"""
        q = TaskQueue(maxsize=10, task_timeout_seconds=30)
        eng = _FakeEngine()
        await q.start()
        try:
            await q.submit("A", lambda: eng.infer("A", 0.4), on_cancel=eng.request_cancel)
            await q.submit("B", lambda: eng.infer("B", 0.05), on_cancel=eng.request_cancel)
            await asyncio.sleep(0.1)  # 等 A 进入线程
            q.request_cancel("A")

            # 等两个任务都跑完
            for _ in range(60):
                if len(eng.saw_cancel) >= 2:
                    break
                await asyncio.sleep(0.05)

            assert eng.max_active == 1, f"取消后出现并发推理线程: max_active={eng.max_active}"
            by_name = dict(eng.saw_cancel)
            assert by_name.get("A") is True, "旧线程必须感知到取消并退出"
            assert by_name.get("B") is False, "新任务不应被上一任务的取消信号污染"
            # 顺序：A 的线程先结束，B 才开始
            assert [name for name, _ in eng.saw_cancel] == ["A", "B"]
        finally:
            await q.stop()


@pytest.mark.asyncio
class TestTimeoutClassification:
    """P0-3：超时记 failed + 超时原因；用户取消仍记 cancelled/用户取消。"""

    async def _run(self, tmp_path, task_id: str, *, cancel: bool):
        from app.integrated_app.history_db import HistoryDB, HistoryRecord, TaskRecord
        from app.integrated_app.model_registry import model_registry
        from app.integrated_app.services.restore_tasks import run_task_with_state

        db = HistoryDB(str(tmp_path / f"{task_id}.db"))
        await db.initialize()
        record_id = await db.add_record(HistoryRecord(task_type="image", input_file="x.png", status="pending"))
        await db.create_task(TaskRecord(task_id=task_id, record_id=record_id, status="pending"))

        q = TaskQueue(maxsize=5, task_timeout_seconds=1)
        await q.start()
        prev_engine = model_registry.get_engine()
        model_registry.set_engine(MagicMock())

        async def hang(_engine):
            await asyncio.sleep(30)

        try:
            await q.submit(task_id, lambda: run_task_with_state(task_id, record_id, hang, db, q))
            await asyncio.sleep(0.2)
            if cancel:
                q.request_cancel(task_id)
            for _ in range(60):
                task = await db.get_task(task_id)
                if task.status in ("failed", "cancelled"):
                    break
                await asyncio.sleep(0.1)
            return await db.get_task(task_id), await db.get_record(record_id)
        finally:
            await q.stop()
            if prev_engine is None:
                model_registry.clear_engine()
            else:
                model_registry.set_engine(prev_engine)
            await db.close()

    async def test_timeout_recorded_as_failed_with_timeout_reason(self, tmp_path):
        task, record = await self._run(tmp_path, "t-timeout", cancel=False)
        assert task.status == "failed"
        assert "超时" in (task.error_message or "")
        assert "用户取消" not in (task.error_message or "")
        assert record.status == "failed"

    async def test_user_cancel_still_recorded_as_cancelled(self, tmp_path):
        task, record = await self._run(tmp_path, "t-cancel", cancel=True)
        assert task.status == "cancelled"
        assert task.error_message == "用户取消"
        assert record.status == "cancelled"


def test_timeout_marked_before_cancel():
    """worker 在取消内层任务前先打 _timed_out_ids 标记（顺序不变量）。"""
    q = TaskQueue()
    assert q.is_timed_out("x") is False
    q._timed_out_ids.add("x")
    assert q.is_timed_out("x") is True
    assert q.task_timeout_seconds >= 1
    # 重新提交同 ID 时清理旧标记
    asyncio.run(q.submit("x", lambda: asyncio.sleep(0)))
    assert q.is_timed_out("x") is False
