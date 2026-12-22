"""SVR-04/05：后台任务调度器与版本单一事实源。"""

from __future__ import annotations

import asyncio
import subprocess
import sys
from pathlib import Path

from app.integrated_app.lifecycle.task_scheduler import TaskScheduler

ROOT = Path(__file__).resolve().parents[1]


def test_scheduler_enumerates_and_cancels_tasks():
    async def run():
        scheduler = TaskScheduler()

        async def sleeper():
            await asyncio.sleep(30)

        async def boom():
            raise RuntimeError("boom")

        scheduler.task("sleeper", sleeper())
        failed = scheduler.task("boom", boom())
        await asyncio.sleep(0.05)
        names = {item["name"] for item in scheduler.snapshot()}
        assert names == {"sleeper", "boom"}
        assert any(item["error"].startswith("RuntimeError") for item in scheduler.snapshot())
        await scheduler.cancel_all(timeout=1)
        assert failed.done()
        assert scheduler.snapshot() == []

    asyncio.run(run())


def test_version_single_source_matches_desktop_shells():
    completed = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "sync_version.py"), "--check"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
