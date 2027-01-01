"""P2 资源/并发加固回归：SSE 有界队列、幂等并发竞态、shutdown 监听器、下载校验与安全解压。

背景（2026-12-25 后端审查 P2-12/13/15/17）。
"""

from __future__ import annotations

import asyncio
import io
import threading
import zipfile
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from PIL import Image

from tests.conftest import allow_tmp_in_whitelist, csrf_post

PNG_BYTES = io.BytesIO()
Image.new("RGB", (8, 8)).save(PNG_BYTES, format="PNG")
PNG_DATA = PNG_BYTES.getvalue()
MP4_HEADER = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 64


def _bypass_upload_side_effects(monkeypatch, tmp_path):
    """屏蔽上传链路的 GPU/模型/磁盘/代理副作用，聚焦幂等竞态分支。"""
    import app.integrated_app.routes.restore.batch as batch_module
    import app.integrated_app.routes.restore.common as common_module
    import app.integrated_app.routes.restore.upload as upload_module
    from app.integrated_app.services import input_proxy

    monkeypatch.setattr(upload_module, "gpu_manager", SimpleNamespace(is_gpu_available=True))
    monkeypatch.setattr(batch_module, "gpu_manager", SimpleNamespace(is_gpu_available=True))
    monkeypatch.setattr(common_module, "ensure_model_loaded", AsyncMock())
    monkeypatch.setattr(common_module, "ensure_disk_space", lambda *a, **k: None)
    monkeypatch.setattr(input_proxy, "ensure_input_proxy", lambda *a, **k: None)


class TestSseEventBusBounded:
    @pytest.mark.asyncio
    async def test_subscribe_queue_is_bounded(self):
        from app.integrated_app.routes.system.sse import EventBus

        bus = EventBus()
        q = await bus.subscribe()
        assert q.maxsize == EventBus._QUEUE_MAXSIZE

    @pytest.mark.asyncio
    async def test_publish_drops_when_full_without_raising(self):
        from app.integrated_app.routes.system.sse import EventBus

        bus = EventBus()
        q = await bus.subscribe()
        for i in range(EventBus._QUEUE_MAXSIZE + 10):
            bus.publish("tick", {"i": i})
        assert q.qsize() == EventBus._QUEUE_MAXSIZE
        first = q.get_nowait()
        assert first["data"]["i"] == 0
        assert bus.subscriber_count == 1

    @pytest.mark.asyncio
    async def test_publish_from_thread_delivers(self):
        from app.integrated_app.routes.system.sse import EventBus

        bus = EventBus()
        q = await bus.subscribe()
        t = threading.Thread(target=lambda: bus.publish("from_thread", {"ok": True}))
        t.start()
        t.join(timeout=2)
        event = await asyncio.wait_for(q.get(), timeout=1.0)
        assert event["event"] == "from_thread"


@pytest.mark.integration
class TestIdempotencyRace:
    def test_upload_concurrent_same_key_returns_duplicate_not_500(self, test_app, tmp_path, monkeypatch):
        """模拟竞态：幂等预检放行后，另一请求抢先插入同 task_id → 应回退为 duplicate 而非 500。"""
        from app.integrated_app.history_db import HistoryRecord, TaskRecord
        from app.integrated_app.routes.restore import common as common_module

        _bypass_upload_side_effects(monkeypatch, tmp_path)
        db = test_app.app.state.history_db
        rid = asyncio.run(db.add_record(HistoryRecord(task_type="image", input_file="x.png", status="processing")))
        asyncio.run(db.create_task(TaskRecord(task_id="race-key-1", record_id=rid, status="processing")))

        real_lookup = common_module.lookup_existing_task
        calls = {"n": 0}

        async def racing_lookup(task_id, history_db):
            calls["n"] += 1
            if calls["n"] == 1:
                return None  # 预检时任务尚不存在（另一请求随后抢先创建）
            return await real_lookup(task_id, history_db)

        monkeypatch.setattr(common_module, "lookup_existing_task", racing_lookup)

        resp = csrf_post(
            test_app,
            "/api/restore/",
            files={"file": ("in.png", PNG_DATA, "image/png")},
            headers={"Idempotency-Key": "race-key-1"},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["success"] is True
        assert body["data"]["duplicate"] is True
        assert body["data"]["task_id"] == "race-key-1"
        assert body["data"]["record_id"] == rid

        # 竞态失败方写入的孤儿 history 记录应被回滚（只剩预置的那一条）
        records, total = asyncio.run(db.get_records(limit=50))
        assert total == 1, f"应回滚竞态失败方新建的 history 记录，实际 total={total}"
        assert records[0].id == rid

    def test_batch_concurrent_same_key_returns_duplicate_not_500(self, test_app, tmp_path, monkeypatch):
        from app.integrated_app.history_db import TaskRecord

        _bypass_upload_side_effects(monkeypatch, tmp_path)
        allow_tmp_in_whitelist(test_app, tmp_path)
        folder = tmp_path / "race_vids"
        folder.mkdir()
        (folder / "clip.mp4").write_bytes(MP4_HEADER)

        db = test_app.app.state.history_db
        asyncio.run(db.create_task(TaskRecord(task_id="race-batch-1", record_id=0, status="processing")))

        real_get_task = db.get_task
        calls = {"n": 0}

        async def racing_get_task(task_id):
            calls["n"] += 1
            if calls["n"] == 1:
                return None  # 预检放行
            return await real_get_task(task_id)

        monkeypatch.setattr(db, "get_task", racing_get_task)

        resp = csrf_post(
            test_app,
            "/api/restore/batch",
            data={"folder_path": str(folder), "task_type": "video"},
            headers={"Idempotency-Key": "race-batch-1"},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["success"] is True
        assert body["data"]["duplicate"] is True
        assert body["data"]["batch_id"] == "race-batch-1"


@pytest.mark.asyncio
class TestShutdownRemovesBridgeListener:
    async def test_shutdown_components_removes_listener_from_global_registry(self):
        from app.integrated_app.lifecycle_shutdown import shutdown_components
        from app.integrated_app.model_registry import model_registry

        bridge = MagicMock(name="bridge")
        model_registry.add_listener(bridge)
        assert bridge in model_registry._listeners

        fake_app = SimpleNamespace(state=SimpleNamespace(_bridge_model_status_to_sse=bridge))
        await shutdown_components(fake_app)  # type: ignore[arg-type]
        assert bridge not in model_registry._listeners


class TestDownloadIntegrity:
    def test_install_runtime_rejects_volume_without_sha256(self, tmp_path, monkeypatch):
        from app.integrated_app import download_service

        monkeypatch.setattr(download_service, "PROJECT_ROOT", str(tmp_path))
        monkeypatch.setattr(
            download_service,
            "runtime_catalog",
            lambda: {"volumes": [{"name": "runtime.zip.001", "sha256": ""}], "tag": "runtime-v1"},
        )
        download_mock = MagicMock(side_effect=AssertionError("缺 sha256 时不应触发下载"))
        monkeypatch.setattr(download_service, "_download_file", download_mock)

        with pytest.raises(RuntimeError, match="sha256"):
            download_service.install_runtime()
        download_mock.assert_not_called()

    def test_safe_extract_zip_blocks_traversal(self, tmp_path):
        from app.integrated_app.download_service import _safe_extract_zip

        evil_zip = tmp_path / "evil.zip"
        with zipfile.ZipFile(evil_zip, "w") as zf:
            zf.writestr("../escape.txt", "evil")
        dest = tmp_path / "wheels"
        dest.mkdir()
        with pytest.raises(RuntimeError, match="越界"):
            _safe_extract_zip(str(evil_zip), str(dest))
        assert not (tmp_path / "escape.txt").exists()

    def test_safe_extract_zip_extracts_normal_members(self, tmp_path):
        from app.integrated_app.download_service import _safe_extract_zip

        ok_zip = tmp_path / "ok.zip"
        with zipfile.ZipFile(ok_zip, "w") as zf:
            zf.writestr("pkg/__init__.py", "x = 1")
            zf.writestr("pkg/sub/mod.py", "y = 2")
        dest = tmp_path / "wheels"
        dest.mkdir()
        _safe_extract_zip(str(ok_zip), str(dest))
        assert (dest / "pkg" / "__init__.py").read_text() == "x = 1"
        assert (dest / "pkg" / "sub" / "mod.py").read_text() == "y = 2"
