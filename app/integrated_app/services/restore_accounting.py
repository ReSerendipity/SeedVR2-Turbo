# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""修复结果统一记账 helpers（P3-a：单任务与批量编排共用）。

背景（2026-12-25 后端审查 P3-a）：
``restore_tasks.run_task_with_state`` 与 ``restore_batch.process_batch_background``
各自维护一套「输出体积 / 平均亮度 / 推理指标 / 质量劣化熔断 / 显存泄漏检测 / OOM 熔断」
记账代码，两份实现已出现语义分叉（批量链路只把 RAM 耗尽计入 OOM 熔断、GPU OOM 不计）。
本模块把成功/失败记账收敛为单一实现，两条链路只负责调用与状态落库。
"""

from __future__ import annotations

import logging
import os

from app.integrated_app.bad_case_retry import FailureType, classify_failure
from app.integrated_app.metrics import compute_output_mean_luma, metrics_collector
from app.integrated_app.optimization.gpu.vram_leak_detector import vram_leak_detector

from .restore_state import oom_breaker, quality_breaker

logger = logging.getLogger(__name__)


def record_success_outcome(result, *, model_size: str, input_type: str, task_id: str = "") -> dict:
    """成功结果统一记账（同步函数；异步上下文请经 ``asyncio.to_thread`` 调用）。

    统计输出体积、计算输出平均亮度（MLOps P-2 质量信号），并喂入推理指标、
    质量劣化熔断（评估 A3）、显存泄漏检测（P2-4），最后复位 OOM 熔断器（P2-12）。
    观测面失败一律 best-effort，不影响主流程。

    Args:
        result: 推理结果对象（需有 output_path / processing_time / metadata 属性）。
        model_size: 模型档位标识（指标归因）。
        input_type: 输入类型（"image"/"video"）。
        task_id: 任务 ID（日志/泄漏检测归因）。

    Returns:
        dict: ``{"output_size_bytes": int, "output_mean_luma": float | None, "vram_peak_mb": float}``。
    """
    output_path = getattr(result, "output_path", None) or ""
    output_size = 0
    try:
        if output_path and os.path.exists(output_path):
            output_size = os.path.getsize(output_path)
    except OSError:
        output_size = 0
    # MLOps P-2：输出侧轻量质量信号（视频产出由 helper 判扩展名后返回 None）
    output_mean_luma = compute_output_mean_luma(output_path)
    metadata = getattr(result, "metadata", None) or {}
    vram_peak_mb = float(metadata.get("vram_peak_mb") or 0.0)
    processing_time = float(getattr(result, "processing_time", 0.0) or 0.0)

    # 推理指标记账（成本治理 P1-1）：/api/system/metrics 的推理计数由此点亮
    metrics_collector.record_inference(
        success=True,
        duration=processing_time,
        model_size=model_size,
        input_type=input_type,
        output_mean_luma=output_mean_luma,
    )
    # 评估 A3 整改：输出亮度喂入质量劣化熔断（阈值判定 + 告警 + 自动回滚钩子）
    try:
        quality_breaker.record_output_luma(output_mean_luma)
    except Exception as qb_err:  # noqa: BLE001 — 观测面失败不影响主流程
        logger.warning(f"[{task_id}] 质量劣化熔断记录失败（忽略）: {qb_err}")
    # P2-4：显存泄漏自动告警（峰值落库后喂给趋势检测器）
    if vram_peak_mb > 0:
        try:
            vram_leak_detector.record(
                peak_mb=vram_peak_mb,
                model_size=model_size,
                input_type=input_type,
                task_id=task_id,
            )
        except Exception as leak_err:  # noqa: BLE001 — 检测失败不影响主流程
            logger.warning(f"[{task_id}] 显存泄漏检测失败: {leak_err}")
    # P2-12：成功推理复位 OOM 熔断器
    oom_breaker.record_success()
    return {
        "output_size_bytes": output_size,
        "output_mean_luma": output_mean_luma,
        "vram_peak_mb": vram_peak_mb,
    }


def record_failure_outcome(
    error: str | None,
    *,
    model_size: str,
    input_type: str,
    duration: float = 0.0,
    task_id: str = "",
) -> str:
    """失败结果统一记账：推理失败指标 + OOM/RAM 熔断计数（P2-12 / 评估 P2-2）。

    OOM 与系统内存守卫（RAM）同属资源耗尽，均计入熔断；非资源类失败重置连续计数。
    批量链路历史实现只在 RAM 耗尽时计数、GPU OOM 漏计，统一后与单任务语义一致。

    Args:
        error: 失败原因文本。
        model_size: 模型档位标识。
        input_type: 输入类型。
        duration: 已耗时（秒）。
        task_id: 任务 ID（日志归因）。

    Returns:
        str: 失败类型值（``FailureType.value``），调用方可用于后续分流。
    """
    _has_failure, failure_type, _reason = classify_failure(message=error or "")
    metrics_collector.record_inference(
        success=False,
        duration=float(duration or 0.0),
        model_size=model_size,
        input_type=input_type,
    )
    oom_breaker.record_failure(is_oom=(failure_type in (FailureType.OOM, FailureType.RAM)))
    return failure_type.value
