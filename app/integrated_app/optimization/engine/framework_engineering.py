"""framework_engineering.py — 兼容门面（P3-b 拆分后仅做再导出）。

实现已按类簇拆分到同目录子包 ``framework/``（每个子模块 <= 400 行），本文件保留原导入路径：
``from ...framework_engineering import X`` 与 ``EngineRegistry``/``optimization.registry`` 的模块路径均不变。
"""

from .framework import (  # noqa: F401 — 兼容再导出
    AutoResumeConfig,
    AutoResumeManager,
    CheckpointInfo,
    ConfigDrivenInstantiator,
    CPUPrefetcher,
    CUDAPrefetcher,
    HydraConfig,
    HydraStyleConfigManager,
    ModelConfig,
    ModelMetadata,
    ModelSelfDescriptor,
    MultiGPUConfig,
    MultiGPUInference,
    ParallelStrategy,
    PrefetcherConfig,
    PyBindConfig,
    PyBindInterface,
    YAMLConfigManager,
    YAMLConfigOptions,
    create_auto_resume_manager,
    create_default_config_manager,
    create_model_descriptor,
)

__all__ = [
    "YAMLConfigOptions",
    "YAMLConfigManager",
    "create_default_config_manager",
    "ModelConfig",
    "ConfigDrivenInstantiator",
    "CheckpointInfo",
    "AutoResumeConfig",
    "AutoResumeManager",
    "create_auto_resume_manager",
    "ParallelStrategy",
    "MultiGPUConfig",
    "MultiGPUInference",
    "PrefetcherConfig",
    "CUDAPrefetcher",
    "CPUPrefetcher",
    "ModelMetadata",
    "ModelSelfDescriptor",
    "create_model_descriptor",
    "PyBindConfig",
    "PyBindInterface",
    "HydraConfig",
    "HydraStyleConfigManager",
]
