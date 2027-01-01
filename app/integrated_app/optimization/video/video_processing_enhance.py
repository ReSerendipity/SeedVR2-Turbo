"""video_processing_enhance.py — 兼容门面（P3-b 拆分后仅做再导出）。

实现已按类簇拆分到同目录子包 ``video_enhance/``（每个子模块 <= 400 行），本文件保留原导入路径：
``from ...video_processing_enhance import X`` 与 ``EngineRegistry``/``optimization.registry`` 的模块路径均不变。
"""

from .video_enhance import (  # noqa: F401 — 兼容再导出
    STAR_DEGRADATION_PRESETS,
    CausalInferenceConfig,
    CausalInferenceEngine,
    DegradationLevel,
    DegradationParams,
    DepthAwareInterpConfig,
    DepthAwareInterpolator,
    FrameAnalysisConfig,
    FrameAnalysisResult,
    FrameAnalyzer,
    HierarchicalDegradationConfig,
    HierarchicalDegradationProcessor,
    InterpolationStage,
    RAFTFlowConfig,
    RAFTFlowEstimator,
    RIFEInterpConfig,
    RIFEInterpolator,
    VEnhancerConfig,
    VEnhancerPipeline,
    get_video_processing_summary,
)

__all__ = [
    "InterpolationStage",
    "VEnhancerConfig",
    "VEnhancerPipeline",
    "RAFTFlowConfig",
    "RAFTFlowEstimator",
    "DepthAwareInterpConfig",
    "DepthAwareInterpolator",
    "CausalInferenceConfig",
    "CausalInferenceEngine",
    "FrameAnalysisConfig",
    "FrameAnalysisResult",
    "FrameAnalyzer",
    "RIFEInterpConfig",
    "RIFEInterpolator",
    "DegradationLevel",
    "DegradationParams",
    "STAR_DEGRADATION_PRESETS",
    "HierarchicalDegradationConfig",
    "HierarchicalDegradationProcessor",
    "get_video_processing_summary",
]
