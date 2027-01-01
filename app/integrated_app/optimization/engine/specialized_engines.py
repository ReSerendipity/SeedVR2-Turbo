"""specialized_engines.py — 兼容门面（P3-b 拆分后仅做再导出）。

实现已按类簇拆分到同目录子包 ``specialized/``（每个子模块 <= 400 行），本文件保留原导入路径：
``from ...specialized_engines import X`` 与 ``EngineRegistry``/``optimization.registry`` 的模块路径均不变。
"""

from .specialized import (  # noqa: F401 — 兼容再导出
    AnimeEngine,
    AnimeEngineConfig,
    ColorizationConfig,
    ColorizationEngine,
    CompressedVideoConfig,
    CompressedVideoEngine,
    CPULightweightConfig,
    CPULightweightEngine,
    DiffBIRConfig,
    DiffBIREngine,
    FaceRestorationConfig,
    FaceRestorationEngine,
    VideoInpaintingConfig,
    VideoInpaintingEngine,
    experimental_placeholder,
    get_all_specialized_engines,
    get_specialized_engine_preferences,
)

__all__ = [
    "experimental_placeholder",
    "FaceRestorationConfig",
    "FaceRestorationEngine",
    "AnimeEngineConfig",
    "AnimeEngine",
    "CPULightweightConfig",
    "CPULightweightEngine",
    "ColorizationConfig",
    "ColorizationEngine",
    "CompressedVideoConfig",
    "CompressedVideoEngine",
    "DiffBIRConfig",
    "DiffBIREngine",
    "VideoInpaintingConfig",
    "VideoInpaintingEngine",
    "get_specialized_engine_preferences",
    "get_all_specialized_engines",
]
