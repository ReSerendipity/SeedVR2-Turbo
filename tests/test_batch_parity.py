"""P1 批量链路回归：视频参数透传 / 重试计数续算 / double_res 上限对齐。

背景（2026-12-25 后端审查）：
- P1-4：批量视频只透传 seed/resolution/max_resolution/cache_model，
  blocks_to_swap / batch_size / force_reload_dit 被静默丢弃；
- P1-5：批量重试时 completed/failed 从 0 重新计数并覆盖缓存进度；
- P1-7：批量 double_res 直接 short_edge×2，绕过 8MP 像素上限与 max_output_side 钳位。
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from PIL import Image

from app.integrated_app.services import restore_batch as rb
from app.integrated_app.services.task_state import task_state_store
from app.integrated_app.spec import capped_double_res_target, double_res_tile_params
from tests.conftest import allow_tmp_in_whitelist, csrf_post

MP4_HEADER = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 64


class _FakeEngine:
    """记录 infer_image/infer_video 实参的最小引擎桩。"""

    def __init__(self) -> None:
        self.video_calls: list[dict] = []
        self.image_calls: list[dict] = []

    def set_progress_callback(self, cb):
        return None

    async def infer_video(self, **kwargs):
        self.video_calls.append(kwargs)
        return MagicMock(success=True, output_path="", processing_time=0.1, metadata={})

    async def infer_image(self, **kwargs):
        self.image_calls.append(kwargs)
        return MagicMock(success=True, output_path="", processing_time=0.1, metadata={})


class _FakeQueue:
    def is_cancelled(self, _tid: str) -> bool:
        return False

    def is_timed_out(self, _tid: str) -> bool:
        return False


def _app_config(tmp_path) -> dict:
    return {
        "runtime": {
            "task": {"checkpoint_dir": str(tmp_path / "ckpt"), "checkpoint_every": 1},
            "batch": {"max_retries": 0, "retry_base_delay_seconds": 0.0, "retry_max_delay_seconds": 0.0},
        },
        "retention": {"disk_min_free_gb": 0},
        "user_preferences": {},
    }


def _make_png(path, size=(16, 16)):
    Image.new("RGB", size).save(path)
    return str(path)


@pytest.mark.asyncio
class TestBatchVideoParamPassthrough:
    async def test_video_batch_forwards_blockswap_batchsize_force_reload_and_tiles(self, tmp_path, monkeypatch):
        media = _make_png(tmp_path / "v.png")
        eng = _FakeEngine()
        monkeypatch.setattr(rb.model_registry, "get_engine", lambda: eng)
        monkeypatch.setattr(rb, "quality_breaker", MagicMock(record_output_luma=MagicMock()))
        monkeypatch.setattr(rb, "vram_leak_detector", MagicMock(record=MagicMock()))
        monkeypatch.setattr(rb, "metrics_collector", MagicMock(record_inference=MagicMock()))

        batch_id = "batch-video-params"
        task_state_store.get_cached_or_create(
            batch_id,
            template={"task_id": batch_id, "status": "processing", "results": [], "total": 1},
        )
        try:
            config = {
                "resolution": 512,
                "max_resolution": 0,
                "cache_model": False,
                "seed": 7,
                "blocks_to_swap": 12,
                "batch_size": 9,
                "force_reload_dit": True,
                "encode_tile_size": 1024,
                "encode_tile_overlap": 128,
                "decode_tile_size": 1024,
                "decode_tile_overlap": 128,
            }
            await rb.process_batch_background(
                batch_id,
                [media],
                "video",
                config,
                "3b",
                AsyncMock(),
                _FakeQueue(),
                _app_config(tmp_path),
            )
            assert len(eng.video_calls) == 1
            call = eng.video_calls[0]
            assert call["blocks_to_swap"] == 12
            assert call["batch_size"] == 9
            assert call["force_reload_dit"] is True
            assert call["encode_tile_size"] == 1024
            assert call["decode_tile_size"] == 1024
        finally:
            task_state_store.remove(batch_id)


@pytest.mark.integration
class TestBatchEndpointVideoParams:
    def test_batch_endpoint_keeps_video_fields_in_task_config(self, test_app, tmp_path, monkeypatch):
        import app.integrated_app.routes.restore.batch as batch_module
        import app.integrated_app.routes.restore.common as common_module

        monkeypatch.setattr(batch_module, "gpu_manager", SimpleNamespace(is_gpu_available=True))
        monkeypatch.setattr(common_module, "ensure_disk_space", lambda *a, **k: None)
        allow_tmp_in_whitelist(test_app, tmp_path)
        folder = tmp_path / "vids"
        folder.mkdir()
        (folder / "clip.mp4").write_bytes(MP4_HEADER)

        resp = csrf_post(
            test_app,
            "/api/restore/batch",
            data={
                "folder_path": str(folder),
                "task_type": "video",
                "blocks_to_swap": "12",
                "batch_size": "9",
                "force_reload_dit": "true",
            },
        )
        assert resp.status_code == 200, resp.text
        batch_id = resp.json()["data"]["batch_id"]
        try:
            cached = task_state_store.get_cached(batch_id)
            assert cached is not None
            cfg = cached["config"]
            assert cfg["blocks_to_swap"] == 12
            assert cfg["batch_size"] == 9
            assert cfg["force_reload_dit"] is True
            assert "encode_tile_size" in cfg and "decode_tile_overlap" in cfg
        finally:
            task_state_store.remove(batch_id)


@pytest.mark.asyncio
class TestBatchRetryCounters:
    async def test_retry_keeps_previous_completed_count(self, tmp_path, monkeypatch):
        media = _make_png(tmp_path / "retry.png")
        eng = _FakeEngine()
        monkeypatch.setattr(rb.model_registry, "get_engine", lambda: eng)
        monkeypatch.setattr(rb, "quality_breaker", MagicMock(record_output_luma=MagicMock()))
        monkeypatch.setattr(rb, "vram_leak_detector", MagicMock(record=MagicMock()))
        monkeypatch.setattr(rb, "metrics_collector", MagicMock(record_inference=MagicMock()))

        batch_id = "batch-retry-counters"
        item_ok1 = {"path": "a.png", "name": "a.png", "status": "completed", "output_path": "a_out.png"}
        item_ok2 = {"path": "b.png", "name": "b.png", "status": "completed", "output_path": "b_out.png"}
        item_retry = {"path": media, "name": "retry.png", "status": "pending", "output_path": None}
        results = [item_ok1, item_ok2, item_retry]
        task_state_store.get_cached_or_create(
            batch_id,
            template={
                "task_id": batch_id,
                "status": "processing",
                "results": results,
                "total": 3,
                "completed": 2,
                "failed": 1,
                "progress": 66.7,
            },
        )
        try:
            config = {"resolution": 512, "max_resolution": 0, "cache_model": False, "seed": 7}
            await rb.process_batch_background(
                batch_id,
                [media],
                "image",
                config,
                "3b",
                AsyncMock(),
                _FakeQueue(),
                _app_config(tmp_path),
                results_to_update=[item_retry],
            )
            final = task_state_store.get_cached(batch_id)
            assert final["status"] == "completed"
            assert final["completed"] == 3, f"重试后 completed 应续算为 3，实际 {final['completed']}"
            assert final["failed"] == 0
        finally:
            task_state_store.remove(batch_id)


class TestDoubleResCap:
    def test_capped_target_enforces_8mp_limit(self):
        # 3000x2000 → 短边×2=4000 会产出 24MP > 8MP，按比例回缩到 8 的倍数
        target = capped_double_res_target(3000, 2000)
        assert target == 2304
        assert target < 4000
        # 小图不受影响
        assert capped_double_res_target(941, 1672) == 1882
        # 单边硬上限钳位
        assert capped_double_res_target(1000, 1000, max_output_side=1500) == 1500
        # 非法尺寸
        assert capped_double_res_target(0, 100) == 0

    def test_tile_params_match_single_task(self):
        assert double_res_tile_params(1080) == (1080, 540)
        assert double_res_tile_params(32) == (64, 16)

    @pytest.mark.asyncio
    async def test_batch_double_res_applies_cap_and_tiles(self, tmp_path, monkeypatch):
        media = _make_png(tmp_path / "big.png", size=(2400, 1600))
        eng = _FakeEngine()
        monkeypatch.setattr(rb.model_registry, "get_engine", lambda: eng)
        monkeypatch.setattr(rb, "quality_breaker", MagicMock(record_output_luma=MagicMock()))
        monkeypatch.setattr(rb, "vram_leak_detector", MagicMock(record=MagicMock()))
        monkeypatch.setattr(rb, "metrics_collector", MagicMock(record_inference=MagicMock()))

        batch_id = "batch-double-res-cap"
        task_state_store.get_cached_or_create(
            batch_id, template={"task_id": batch_id, "status": "processing", "results": [], "total": 1}
        )
        try:
            config = {"resolution": 512, "max_resolution": 0, "cache_model": False, "seed": 7}
            await rb.process_batch_background(
                batch_id,
                [media],
                "image",
                config,
                "3b",
                AsyncMock(),
                _FakeQueue(),
                _app_config(tmp_path),
                double_res=True,
            )
            assert len(eng.image_calls) == 1
            cfg = eng.image_calls[0]["config"]
            expected = capped_double_res_target(2400, 1600)
            assert cfg.resolution == expected == 2304
            assert cfg.encode_tile_size == 1600
            assert cfg.decode_tile_overlap == 800
        finally:
            task_state_store.remove(batch_id)
