"""P2 加固回归：失败分类收紧、错误不回显、设置校验、模型加载清理、DB 并发初始化。

背景（2026-12-25 后端审查 P2-9/10/11/19/20）。
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from starlette.requests import Request

from tests.conftest import csrf_post


class TestClassifyFailureTightened:
    @pytest.mark.parametrize(
        "msg",
        [
            "CUDA error: device-side assert triggered",
            "RuntimeError: CUDA error: invalid device function",
            "Failed to allocate pinned buffer",
            "file read timeout after 5s",
        ],
    )
    def test_non_oom_non_network_errors_stay_unknown(self, msg):
        from app.integrated_app.bad_case_retry import FailureType, classify_failure

        _has_failure, ftype, _reason = classify_failure(message=msg)
        assert ftype == FailureType.UNKNOWN, f"{msg!r} 不应被误判为 {ftype}"

    def test_real_oom_still_detected(self):
        from app.integrated_app.bad_case_retry import FailureType, classify_failure

        assert classify_failure(message="CUDA out of memory")[1] == FailureType.OOM
        assert classify_failure(message="torch.OutOfMemoryError: HIP out of memory")[1] == FailureType.OOM
        assert classify_failure(error=MemoryError("alloc failed"))[1] == FailureType.OOM
        assert classify_failure(message="Connection timed out")[1] == FailureType.NETWORK


def _fake_request(path: str = "/api/x") -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "headers": [],
        "query_string": b"",
        "scheme": "http",
        "server": ("testserver", 80),
        "client": ("127.0.0.1", 1234),
    }
    return Request(scope)


@pytest.mark.asyncio
class TestErrorHandlerNoInternalEcho:
    async def test_value_error_message_not_echoed(self):
        from app.integrated_app.middleware.error_handler import _value_error_handler

        resp = await _value_error_handler(_fake_request(), ValueError("secret-internal-detail-42"))
        body = json.loads(resp.body)
        assert resp.status_code == 422
        assert body["error"]["code"] == "VALUE_ERROR"
        assert "secret-internal-detail-42" not in body["error"]["message"]

    async def test_file_not_found_path_not_echoed(self):
        from app.integrated_app.middleware.error_handler import _file_not_found_error_handler

        exc = FileNotFoundError(2, "No such file or directory", "C:/secret/private/file.txt")
        resp = await _file_not_found_error_handler(_fake_request(), exc)
        body = json.loads(resp.body)
        assert resp.status_code == 404
        assert body["error"]["code"] == "FILE_NOT_FOUND"
        assert "secret" not in body["error"]["message"]


@pytest.mark.integration
class TestSettingsValidation:
    @pytest.mark.parametrize(
        "payload",
        [
            {"allowed_base_dirs": ["/"]},
            {"default_precision": "bogus_precision"},
            {"default_model_size": "99b"},
            {"default_resolution_h": 999999},
            {"default_resolution_w": -5},
        ],
    )
    def test_invalid_settings_rejected_400(self, test_app, payload):
        resp = csrf_post(test_app, "/api/system/settings", json=payload)
        assert resp.status_code == 400, f"{payload} 应被拒绝: {resp.text}"
        body = resp.json()
        assert body["success"] is False
        assert body["error"]["code"] == "BAD_REQUEST"

    def test_valid_settings_still_accepted(self, test_app):
        resp = csrf_post(
            test_app,
            "/api/system/settings",
            json={"default_resolution_h": 1080, "default_resolution_w": 1920, "default_precision": "fp8"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "ok"


@pytest.mark.integration
class TestModelRouteErrorEnvelope:
    def test_unexpected_error_hidden_in_unified_envelope(self, test_app):
        test_app.app.state.model_manager.load_model = AsyncMock(side_effect=OSError("disk boom /secret/path"))
        resp = csrf_post(test_app, "/api/system/model/load", json={"size": "3b"})
        assert resp.status_code == 500
        body = resp.json()
        assert body["success"] is False
        assert body["error"]["code"] == "MODEL_LOAD_FAILED"
        assert "secret" not in body["error"]["message"]

    def test_known_domain_error_message_kept(self, test_app):
        test_app.app.state.model_manager.load_model = AsyncMock(
            side_effect=FileNotFoundError("模型加载失败: 缺少权重 seedvr2_ema_3b_fp16.safetensors")
        )
        resp = csrf_post(test_app, "/api/system/model/load", json={"size": "3b"})
        assert resp.status_code == 500
        body = resp.json()
        assert body["success"] is False
        assert body["error"]["code"] == "MODEL_LOAD_FAILED"
        assert "缺少权重" in body["error"]["message"]


@pytest.mark.asyncio
class TestModelManagerCleanupOnFailure:
    async def test_failed_load_unloads_partial_engine(self, monkeypatch):
        import app.integrated_app.gpu_backend as gpu_backend_module
        import app.integrated_app.model_manager as mm
        from app.integrated_app.model_registry import model_registry

        fake_engine = MagicMock()
        fake_engine.load_model = AsyncMock(side_effect=RuntimeError("boom"))
        fake_engine.unload_model = AsyncMock(return_value=True)

        monkeypatch.setattr(gpu_backend_module, "gpu_manager", SimpleNamespace(is_gpu_available=True))
        monkeypatch.setattr(mm, "SeedVR2Engine", lambda _cfg: fake_engine)
        monkeypatch.setattr(mm, "estimate_model_vram", lambda *a, **k: 100)
        monkeypatch.setattr(mm, "check_vram_available_for_load", lambda *a, **k: (True, 1000))
        monkeypatch.setattr(mm, "get_gpu_memory_info", lambda: {"total_mb": 16000, "available_mb": 15000})
        monkeypatch.setattr(mm, "clear_gpu_cache", lambda: None)

        config = {
            "model": {
                "default_size": "3b",
                "default_precision": "fp16",
                "pretrained_dir": "model",
                "models": {
                    "3b": {
                        "checkpoint_fp16": "x.safetensors",
                        "num_blocks": 32,
                        "min_vram_fp16_gb": 16,
                    }
                },
            }
        }
        mgr = mm.ModelManager(config)
        monkeypatch.setattr(mgr, "check_model_exists", lambda *a, **k: True)
        monkeypatch.setattr(mgr, "verify_weight_hashes", AsyncMock(return_value=None))

        prev_engine = model_registry.get_engine()
        model_registry.clear_engine()
        try:
            with pytest.raises(RuntimeError, match="boom"):
                await mgr.load_model(model_size="3b", precision="fp16")
            fake_engine.unload_model.assert_awaited_once()
            assert model_registry.model_loaded is False
            assert model_registry.get_status().get("load_in_progress") in (False, None)
        finally:
            if prev_engine is not None:
                model_registry.set_engine(prev_engine)


@pytest.mark.asyncio
class TestHistoryDbConcurrentInitialize:
    async def test_concurrent_initialize_runs_once(self, tmp_path):
        from app.integrated_app.history_db import HistoryDB

        db = HistoryDB(str(tmp_path / "concurrent.db"))
        calls = 0
        orig = db._initialize_locked

        async def counting():
            nonlocal calls
            calls += 1
            await orig()

        db._initialize_locked = counting  # type: ignore[method-assign]
        await asyncio.gather(db.initialize(), db.initialize(), db.initialize(), db.initialize())
        assert db._initialized is True
        assert calls == 1
        await db.close()


@pytest.mark.integration
class TestUploadValidatesBeforeModelLoad:
    def test_invalid_folder_does_not_trigger_model_load(self, test_app, monkeypatch):
        import app.integrated_app.routes.restore.common as common_module
        import app.integrated_app.routes.restore.upload as upload_module

        load_mock = AsyncMock()
        monkeypatch.setattr(upload_module, "gpu_manager", SimpleNamespace(is_gpu_available=True))
        monkeypatch.setattr(common_module, "ensure_model_loaded", load_mock)

        resp = csrf_post(test_app, "/api/restore/", data={"folder_path": "/definitely-outside-whitelist"})
        assert resp.status_code == 403
        assert load_mock.await_count == 0, "非法输入不应触发模型加载"
