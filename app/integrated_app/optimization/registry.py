"""优化模块分层注册表（SVR-07）。

将 `optimization` 下的竞技分析模块分为稳定层与实验层：

- 稳定层：现有主流程可用、接口已冻结的模块（核心显存/BlockSwap、WebUI 辅助、许可与路线图文档）。
- 实验层：从竞品分析引入、尚未经过默认流程回归的模块。默认不加载，需显式设置
  `SEEDVR2_EXPERIMENTAL_OPTIMIZATION=1`（或 true/on/yes）后才会由 ``__getattr__`` 惰性导入。

该注册表只做“可见性与加载门禁”，不改变模块内部实现；主流程不应在未显式 opt-in 时
依赖实验层，避免实验代码影响默认出片路径。
"""

from __future__ import annotations

import os
from collections.abc import Iterable, Mapping
from dataclasses import dataclass

ENV_FLAG = "SEEDVR2_EXPERIMENTAL_OPTIMIZATION"
TRUTHY = {"1", "true", "on", "yes"}

# 稳定层：核心模块与已接入默认 UI/文档的模块。
STABLE_MODULES: dict[str, str] = {
    "vram_monitor": "app.integrated_app.optimization.gpu.vram_monitor",
    "webui_enhancement": "app.integrated_app.optimization.webui_enhancement",
    "license_compliance": "app.integrated_app.optimization.license_compliance",
    "roadmap": "app.integrated_app.optimization.roadmap",
}

# 实验层：默认关闭，需显式 opt-in。
EXPERIMENTAL_MODULES: dict[str, str] = {
    "vae_tiled_enhance": "app.integrated_app.optimization.inference.vae_tiled_enhance",
    "temporal_processing": "app.integrated_app.optimization.inference.temporal_processing",
    "engine_scheduler": "app.integrated_app.optimization.engine.engine_scheduler",
    "diffusion_sampling": "app.integrated_app.optimization.inference.diffusion_sampling",
    "post_processing": "app.integrated_app.optimization.inference.post_processing",
    "dit_optimization": "app.integrated_app.optimization.inference.dit_optimization",
    "video_processing_enhance": "app.integrated_app.optimization.video.video_processing_enhance",
    "gpu_compatibility": "app.integrated_app.optimization.gpu.gpu_compatibility",
    "vram_toolchain": "app.integrated_app.optimization.gpu.vram_toolchain",
    "framework_engineering": "app.integrated_app.optimization.engine.framework_engineering",
    "specialized_engines": "app.integrated_app.optimization.engine.specialized_engines",
}

ALL_MODULES: dict[str, str] = {**STABLE_MODULES, **EXPERIMENTAL_MODULES}


def experimental_enabled() -> bool:
    """实验层是否已通过环境变量显式开启。"""
    return os.environ.get(ENV_FLAG, "").strip().lower() in TRUTHY


def is_enabled(name: str) -> bool:
    """模块是否允许加载；未知名称返回 False。"""
    if name in STABLE_MODULES:
        return True
    if name in EXPERIMENTAL_MODULES:
        return experimental_enabled()
    return False


def module_path(name: str) -> str | None:
    return ALL_MODULES.get(name)


def tier_of(name: str) -> str | None:
    if name in STABLE_MODULES:
        return "stable"
    if name in EXPERIMENTAL_MODULES:
        return "experimental"
    return None


@dataclass(frozen=True)
class ModuleStatus:
    name: str
    tier: str
    enabled: bool
    reason: str = ""


def _status(name: str, path: str, tier: str) -> ModuleStatus:
    enabled = tier == "stable" or experimental_enabled()
    if tier == "stable":
        reason = "stable"
    elif enabled:
        reason = f"experimental opt-in via {ENV_FLAG}=1"
    else:
        reason = f"experimental disabled by default; set {ENV_FLAG}=1 to enable"
    return ModuleStatus(name=name, tier=tier, enabled=enabled, reason=reason)


def snapshot() -> Mapping[str, object]:
    """返回给 API/诊断用的只读快照。"""
    stable: list[ModuleStatus] = [_status(name, path, "stable") for name, path in STABLE_MODULES.items()]
    experimental: list[ModuleStatus] = [
        _status(name, path, "experimental") for name, path in EXPERIMENTAL_MODULES.items()
    ]
    return {
        "schema_version": "1.0",
        "experimental_enabled": experimental_enabled(),
        "env_flag": ENV_FLAG,
        "stable": [status.__dict__ for status in stable],
        "experimental": [status.__dict__ for status in experimental],
    }


def require_enabled(name: str) -> None:
    """在导入实验模块前调用；未开启时给出可操作错误。"""
    if name in EXPERIMENTAL_MODULES and not experimental_enabled():
        raise RuntimeError(f"实验优化模块 '{name}' 默认关闭；如确需使用，请设置 {ENV_FLAG}=1 后重启服务。")


def module_names(tier: str | None = None) -> Iterable[str]:
    if tier == "stable":
        return STABLE_MODULES.keys()
    if tier == "experimental":
        return EXPERIMENTAL_MODULES.keys()
    return ALL_MODULES.keys()
