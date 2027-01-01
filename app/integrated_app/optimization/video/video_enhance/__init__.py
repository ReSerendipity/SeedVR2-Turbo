"""视频处理 / 帧插值增强模块

本模块属于 SeedVR2 视频修复项目的 AI 推理优化层，提供多种视频处理增强技术，
包括帧插值、光流对齐、深度感知处理、因果条件推理、帧分析和分层退化处理，
用于提升视频修复的整体质量和流畅度。

核心技术栈:
- PyTorch: 神经网络推理与张量计算
- NumPy: 数值计算
- RAFT/PyFlow: 光流估计与运动补偿
- RIFE/DAIN/IFRNet: 帧插值模型
- OpenCV: 基础图像处理与视频I/O

竞品来源:
- VEnhancer: 空间+时间+精炼一体化帧插值 (P1)
- Upscale-A-Video: RAFT 光流集成 (P2)
- DAIN: 深度感知帧插值 (P3)
- Stream-DiffVSR: 因果条件推理 (P3)
- Waifu2x-Extension-GUI: 视频帧分析 (P2)
- CogVideo: RIFE 帧插值参考 (P2)
- STAR: 分层退化处理 (P2)

Key Features:
- 空间+时间+精炼一体化处理: VEnhancer 风格的帧插值框架
- RAFT 光流估计: Upscale-A-Video 风格的帧运动估计与对齐
- 深度感知帧插值: DAIN 风格的深度感知流投影
- 因果条件推理: Stream-DiffVSR 风格的在线流式部署框架
- 重复帧检测与场景变化识别: Waifu2x-Extension-GUI 风格的帧分析
- RIFE 帧插值: CogVideo 风格的帧率增强参考
- 分层退化处理: STAR 风格的 light_deg/heavy_deg 退化预设

注意: 外部依赖 (rife, raft) 为可选导入，模块缺失时优雅降级
"""

from .causal import CausalInferenceConfig, CausalInferenceEngine
from .degradation import (
    STAR_DEGRADATION_PRESETS,
    DegradationLevel,
    DegradationParams,
    HierarchicalDegradationConfig,
    HierarchicalDegradationProcessor,
)
from .depth_interp import DepthAwareInterpConfig, DepthAwareInterpolator
from .frame_analysis import FrameAnalysisConfig, FrameAnalysisResult, FrameAnalyzer
from .raft import RAFTFlowConfig, RAFTFlowEstimator
from .rife import RIFEInterpConfig, RIFEInterpolator
from .summary import get_video_processing_summary
from .venhancer import InterpolationStage, VEnhancerConfig, VEnhancerPipeline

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
