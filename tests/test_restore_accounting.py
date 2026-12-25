"""P3-a 回归：成功/失败结果记账单一实现（restore_accounting）。

背景（2026-12-25 后端审查 P3-a）：单任务与批量编排各自维护一套记账代码且已语义分叉
（批量链路只把 RAM 耗尽计入 OOM 熔断、GPU OOM 漏计）；收敛到 restore_accounting 后
两条链路共用同一实现。
"""

from __future__ import annotations

from unittest.mock import MagicMock

from app.integrated_app.services import restore_accounting as ra


class _Result:
    def __init__(self, output_path=None, processing_time=1.0, metadata=None, error=None, success=True):
        self.success = success
        self.output_path = output_path
        self.processing_time = processing_time
        self.metadata = metadata or {}
        self.error = error


def test_record_success_outcome_records_all_surfaces(tmp_path, monkeypatch):
    out = tmp_path / "out.png"
    out.write_bytes(b"x" * 123)
    metrics = MagicMock()
    qb = MagicMock()
    leak = MagicMock()
    oom = MagicMock()
    monkeypatch.setattr(ra, "metrics_collector", metrics)
    monkeypatch.setattr(ra, "quality_breaker", qb)
    monkeypatch.setattr(ra, "vram_leak_detector", leak)
    monkeypatch.setattr(ra, "oom_breaker", oom)
    monkeypatch.setattr(ra, "compute_output_mean_luma", lambda _p: 42.5)

    stats = ra.record_success_outcome(
        _Result(output_path=str(out), processing_time=2.0, metadata={"vram_peak_mb": 1024.0}),
        model_size="3b",
        input_type="image",
        task_id="t-1",
    )
    assert stats == {"output_size_bytes": 123, "output_mean_luma": 42.5, "vram_peak_mb": 1024.0}
    metrics.record_inference.assert_called_once_with(
        success=True,
        duration=2.0,
        model_size="3b",
        input_type="image",
        output_mean_luma=42.5,
    )
    qb.record_output_luma.assert_called_once_with(42.5)
    leak.record.assert_called_once_with(peak_mb=1024.0, model_size="3b", input_type="image", task_id="t-1")
    oom.record_success.assert_called_once()


def test_record_success_outcome_best_effort_when_breaker_raises(tmp_path, monkeypatch):
    out = tmp_path / "o.png"
    out.write_bytes(b"z")
    monkeypatch.setattr(ra, "metrics_collector", MagicMock())
    monkeypatch.setattr(
        ra, "quality_breaker", MagicMock(record_output_luma=MagicMock(side_effect=RuntimeError("boom")))
    )
    monkeypatch.setattr(ra, "vram_leak_detector", MagicMock())
    monkeypatch.setattr(ra, "oom_breaker", MagicMock())
    monkeypatch.setattr(ra, "compute_output_mean_luma", lambda _p: 10.0)
    stats = ra.record_success_outcome(_Result(output_path=str(out)), model_size="3b", input_type="image", task_id="t")
    assert stats["output_size_bytes"] == 1, "观测面异常不得阻断成功记账"


def test_record_failure_outcome_counts_oom_and_ram_and_resets_on_other(monkeypatch):
    metrics = MagicMock()
    oom = MagicMock()
    monkeypatch.setattr(ra, "metrics_collector", metrics)
    monkeypatch.setattr(ra, "oom_breaker", oom)

    assert (
        ra.record_failure_outcome("CUDA out of memory", model_size="3b", input_type="video", duration=3.0, task_id="t")
        == "oom"
    )
    oom.record_failure.assert_called_with(is_oom=True)

    assert (
        ra.record_failure_outcome("内存使用率 96% 已超过阈值，必须立即终止模型", model_size="3b", input_type="image")
        == "ram"
    )
    oom.record_failure.assert_called_with(is_oom=True)

    assert ra.record_failure_outcome("disk full error", model_size="3b", input_type="image") == "unknown"
    oom.record_failure.assert_called_with(is_oom=False)
    assert metrics.record_inference.call_count == 3
