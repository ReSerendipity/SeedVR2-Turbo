"""SeedVR2 - 修复任务编排服务层（SVR-03 门面）。

实现按职责拆分为：

- ``restore_preflight``：磁盘/显存预检、重试配置、进度落库器、批项构造
- ``restore_tasks``：单文件任务状态机、图像/视频推理编排
- ``restore_degradation``：OOM 降级事件与参数血缘
- ``restore_batch``：批量任务编排（481 行）
- ``restore_state``：进程级 OOM/质量熔断器单例

本模块保留原有公共导入路径；外部代码 ``from ...restore_service import X`` 不变。
"""

from __future__ import annotations

import logging
import shutil

from app.integrated_app.bad_case_retry import retry_with_bad_case_detection
from app.integrated_app.gpu_utils import estimate_vram_requirements, get_gpu_memory_info, recommend_params
from app.integrated_app.metrics import compute_output_mean_luma, metrics_collector
from app.integrated_app.model_registry import model_registry
from app.integrated_app.optimization.gpu.vram_leak_detector import vram_leak_detector
from app.integrated_app.services.task_state import task_state_store

from .restore_batch import process_batch_background
from .restore_degradation import (
    apply_ffmpeg_lineage,
    apply_oom_degradation,
    build_degradation_metadata,
    merge_degradation_into_parameters,
    merge_provenance_into_parameters,
)
from .restore_preflight import (
    _checkpoint_output_exists,
    _list_owned_precisions,
    _load_app_config_dict,
    _max_degraded_fit,
    _probe_media_geometry,
    _resolve_effective_precision,
    build_retry_config,
    create_batch_item,
    create_db_progress_persister,
    ensure_disk_space,
    is_ram_exhaustion,
    model_size_from_dit_model,
    oom_breaker_remaining,
    quality_breaker_remaining,
    resolve_retry_config,
    vram_preflight_gate,
)
from .restore_state import oom_breaker, quality_breaker
from .restore_tasks import process_image_task, process_video_task, run_task_with_state

__all__ = [
    "oom_breaker",
    "quality_breaker",
    "oom_breaker_remaining",
    "quality_breaker_remaining",
    "is_ram_exhaustion",
    "_checkpoint_output_exists",
    "_probe_media_geometry",
    "vram_preflight_gate",
    "ensure_disk_space",
    "build_retry_config",
    "resolve_retry_config",
    "model_size_from_dit_model",
    "create_db_progress_persister",
    "create_batch_item",
    "run_task_with_state",
    "process_image_task",
    "process_video_task",
    "apply_oom_degradation",
    "build_degradation_metadata",
    "merge_degradation_into_parameters",
    "merge_provenance_into_parameters",
    "apply_ffmpeg_lineage",
    "process_batch_background",
    # SVR-03 门面兼容：外部测试/插件 monkeypatch 这些符号（见文件末尾兼容层）。
    "get_gpu_memory_info",
    "_load_app_config_dict",
    "compute_output_mean_luma",
    "estimate_vram_requirements",
    "task_state_store",
    "retry_with_bad_case_detection",
    "_max_degraded_fit",
    "_list_owned_precisions",
    "_resolve_effective_precision",
    "recommend_params",
    "shutil",
    "model_registry",
    "metrics_collector",
    "vram_leak_detector",
]

logger = logging.getLogger(__name__)

# P3-d（2026-12-25 审查）：已移除历史 `_RestoreServiceModule.__setattr__` 兼容层。
# 该 shim 让 `monkeypatch.setattr(restore_service, "X", mock)` 被静默广播到所有含同名全局的
# 实现模块——既是脆弱的黑魔法，也让「补丁到底打在哪」不可见。现在本模块只是纯再导出门面：
# 需要替换实现依赖的测试/插件请直接 patch 定义处模块：
#   - restore_preflight：vram_preflight_gate / _probe_media_geometry / _load_app_config_dict 等
#   - restore_tasks：process_image_task / process_video_task / run_task_with_state / task_state_store 等
#   - restore_batch：process_batch_background / compute_output_mean_luma 等
#   - restore_degradation：apply_oom_degradation / build_degradation_metadata 等
