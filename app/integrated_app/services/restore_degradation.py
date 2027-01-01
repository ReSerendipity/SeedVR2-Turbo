# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""SeedVR2 修复编排子模块（SVR-03 从 restore_service.py 拆出）。"""

from __future__ import annotations

import dataclasses
import json
import logging

from app.integrated_app.bad_case_retry import (
    FailureType,
    adjust_params_for_retry,
    classify_failure,
)

from .restore_preflight import build_retry_config

logger = logging.getLogger(__name__)


def apply_oom_degradation(
    current_config: dict,
    batch_config: dict,
    error: str,
    attempt: int,
    app_config: dict,
) -> bool:
    """批量重试前的 OOM 分类与参数降级（成本治理 P0-2）。

    按 bad_case_retry 阶梯降级（blocks_to_swap↑ → resolution↓ → 种子轮换），
    调整结果同时写回当前文件配置与批量级配置——OOM 在批内通常是持续性
    显存约束，后续文件复用降级参数可避免逐文件重复 OOM 白烧 GPU 时间。

    Args:
        current_config: 当前文件的推理配置副本（就地更新）。
        batch_config: 批量级推理配置（就地更新，影响后续文件）。
        error: 失败错误信息。
        attempt: 即将进行的重试序号（1-based）。
        app_config: 应用全局配置（读取 runtime.retry）。

    Returns:
        是否发生了参数降级。
    """
    has_failure, failure_type, _reason = classify_failure(message=error)
    if not has_failure or failure_type != FailureType.OOM:
        return False
    adjusted = adjust_params_for_retry(current_config, failure_type, attempt, build_retry_config(app_config))
    merged = {k: v for k, v in adjusted.items() if k in current_config and v != current_config[k]}
    if not merged:
        return False
    current_config.update(merged)
    batch_config.update(merged)
    logger.warning(f"批量任务 OOM，参数已自动降级并应用于后续文件: {merged}")
    return True


# ---------------------------------------------------------------------------
# OOM 降级血缘（数据治理 P0-3）：降级事件写入历史 parameters，
# 使"低质量但成功"的输出在血缘中可解释（用户可识别该结果经历过自动降级）
# ---------------------------------------------------------------------------

# 降级阶梯可能触及的参数键，写入血缘时逐键对比 from → to
_DEGRADATION_TRACKED_KEYS = (
    "blocks_to_swap",
    "resolution",
    "max_resolution",
    "dit_model",
    "seed",
    "encode_tile_size",
    "encode_tile_overlap",
    "decode_tile_size",
    "decode_tile_overlap",
)


def _param_value(params: dict | None, key: str):
    """从参数字典取值：优先嵌套 config dataclass，回退顶层键。"""
    if not params:
        return None
    cfg = params.get("config")
    if cfg is not None and dataclasses.is_dataclass(cfg) and hasattr(cfg, key):
        return getattr(cfg, key)
    return params.get(key)


def build_degradation_metadata(
    original_params: dict | None,
    final_params: dict | None,
    retry_result,
) -> dict | None:
    """根据重试结果构造降级血缘元数据。

    Args:
        original_params: 首次推理使用的参数字典（{"config": ...} 或扁平 dict）。
        final_params: 重试结束后实际生效的参数字典。
        retry_result: bad_case_retry.RetryResult（或具有 degraded/attempts/
            failure_reason 属性的等价对象）。

    Returns:
        降级元数据 dict；未发生降级时返回 None。
    """
    if retry_result is None or not getattr(retry_result, "degraded", False):
        return None
    adjusted: dict[str, dict] = {}
    for key in _DEGRADATION_TRACKED_KEYS:
        old_value = _param_value(original_params, key)
        new_value = _param_value(final_params, key)
        if new_value != old_value:
            adjusted[key] = {"from": old_value, "to": new_value}
    return {
        "degraded": True,
        "attempts": int(getattr(retry_result, "attempts", 0) or 0),
        "adjusted": adjusted,
        "failure_reason": (getattr(retry_result, "failure_reason", "") or "")[:500],
        "note": "推理失败自动重试，参数已按降级阶梯调整",
    }


def merge_degradation_into_parameters(parameters_json: str, metadata: dict | None) -> str:
    """把降级元数据合并进历史记录的 parameters JSON 字符串。

    parameters 本就是 JSON 字符串列，合并策略：反序列化 → 写入 "degradation"
    键 → 重新序列化。原参数反序列化失败时把原文挂到 "raw" 键兜底，不丢数据。

    Args:
        parameters_json: 原始 parameters JSON 字符串（可能为空）。
        metadata: build_degradation_metadata 的返回值，None 时原样返回。

    Returns:
        合并后的 parameters JSON 字符串。
    """
    if not metadata:
        return parameters_json or ""
    try:
        data = json.loads(parameters_json) if parameters_json else {}
    except (ValueError, TypeError):
        data = {"raw": parameters_json}
    if not isinstance(data, dict):
        data = {"raw": parameters_json}
    data["degradation"] = metadata
    return json.dumps(data, ensure_ascii=False)


def merge_provenance_into_parameters(parameters_json: str, provenance: dict) -> str:
    """把运行期血缘字段（顶层键）合并进 parameters JSON（MLOps 报告 P1-1）。

    与 merge_degradation_into_parameters 同构：反序列化 → dict.update → 重序列化；
    非法 / 非 dict JSON 时把原文挂到 "raw" 键兜底，不丢数据。
    provenance 为空时原样返回。典型字段：seed_effective。

    Args:
        parameters_json: 原始 parameters JSON 字符串（可能为空）。
        provenance: 要合并进顶层的键值字典。

    Returns:
        合并后的 parameters JSON 字符串。
    """
    if not provenance:
        return parameters_json or ""
    try:
        data = json.loads(parameters_json) if parameters_json else {}
    except (ValueError, TypeError):
        data = {"raw": parameters_json}
    if not isinstance(data, dict):
        data = {"raw": parameters_json}
    data.update(provenance)
    return json.dumps(data, ensure_ascii=False)


def apply_ffmpeg_lineage(parameters_json: str, media_type: str) -> str:
    """视频任务把 ffmpeg 版本写入 parameters JSON（数据治理 P1-2 编码器血缘）。

    同一输出在多年后仍能回答「当时用什么编码器编码」。仅视频链路注入
    （图像链路不经过 ffmpeg）；版本探测失败或 JSON 异常时原样返回——
    血缘缺失可接受，绝不影响批量主流程。

    Args:
        parameters_json: 原始 parameters JSON 字符串（可能为空串）。
        media_type: 媒体类型（"image"/"video"）。

    Returns:
        注入 ffmpeg_version 后的 JSON 字符串（或原串）。
    """
    if media_type != "video":
        return parameters_json
    try:
        from app.integrated_app.video_processor import get_ffmpeg_version

        version = get_ffmpeg_version()
        if not version:
            return parameters_json
        data = json.loads(parameters_json) if parameters_json else {}
        if not isinstance(data, dict):
            data = {"raw": parameters_json}
        data["ffmpeg_version"] = version
        return json.dumps(data, ensure_ascii=False)
    except (ValueError, TypeError, ImportError) as e:
        logger.debug(f"ffmpeg 版本血缘注入跳过: {e}")
        return parameters_json
