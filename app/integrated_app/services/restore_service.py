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


# SVR-03 兼容层：拆分前外部测试/插件常用
# ``monkeypatch.setattr(restore_service, "recommend_params", fake)`` 的方式替换依赖。
# 拆分后实现模块已各自持有同名全局；这里在门面被赋值时同步到所有含该名字的
# 实现模块，保持既有补丁语义（只影响本次进程，不改持久状态）。
import sys as _sys
import types as _types

from . import restore_batch as _restore_batch
from . import restore_degradation as _restore_degradation
from . import restore_preflight as _restore_preflight
from . import restore_tasks as _restore_tasks

logger = logging.getLogger(__name__)

_IMPLEMENTATIONS = (_restore_preflight, _restore_tasks, _restore_degradation, _restore_batch)


class _RestoreServiceModule(_types.ModuleType):
    def __setattr__(self, name, value):  # noqa: D105 - module-level patch shim
        super().__setattr__(name, value)
        for module in _IMPLEMENTATIONS:
            if name in module.__dict__:
                setattr(module, name, value)


_sys.modules[__name__].__class__ = _RestoreServiceModule
