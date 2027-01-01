"""专用引擎 / 场景扩展模块

所属项目: SeedVR2 (SeedVR2 视频/图像修复应用)
核心技术栈: Python, PyTorch, 人脸修复, 视频修复, 图像上色, Transformer

本模块提供面向特定场景的专用修复引擎实现，扩展SeedVR2的多引擎调度体系。
所有引擎均继承Upscaler抽象基类，通过@EngineRegistry.register()装饰器
自动注册到引擎注册表，可被EngineScheduler统一调度。

包含的专用引擎:
- FaceRestorationEngine: CodeFormer风格VQ码本+Transformer三阶段人脸修复
- AnimeEngine: Real-CUGAN风格级联U-Net+SEBlock通道注意力动漫专用引擎
- CPULightweightEngine: Anime4KCPP风格ACNet极轻量CNN+多架构SIMD CPU回退引擎
- ColorizationEngine: DeOldify风格NoGAN+YUV空间旧视频/图像上色引擎
- CompressedVideoEngine: FTVSR风格频域注意力压缩伪影修复引擎
- DiffBIREngine: SwiNIR+ControlNet+小波重建图像修复引擎
- VideoInpaintingEngine: ProPainter风格双向传播+Temporal Sparse Transformer视频修复引擎

参考竞品与设计来源:
- CodeFormer: VQ codebook + Transformer 三阶段人脸修复 (P2)
- Real-CUGAN: 级联 U-Net + SEBlock 通道注意力动漫专用 (P2)
- Anime4KCPP: ACNet 极轻量 CNN + 多架构 SIMD CPU 回退 (P1)
- DeOldify: NoGAN + YUV 空间旧视频上色 (P3)
- FTVSR: 频域注意力压缩伪影修复 (P3)
- DiffBIR: SwiNIR + ControlNet + 小波重建图像修复 (P1)
- ProPainter: 双向传播 + Temporal Sparse Transformer 视频修复 (P3)
"""

import logging

from ._common import experimental_placeholder
from .anime import AnimeEngine, AnimeEngineConfig
from .catalog import get_all_specialized_engines, get_specialized_engine_preferences
from .colorization import ColorizationConfig, ColorizationEngine
from .compressed_video import CompressedVideoConfig, CompressedVideoEngine
from .cpu_lightweight import CPULightweightConfig, CPULightweightEngine
from .diffbir import DiffBIRConfig, DiffBIREngine
from .face_restoration import FaceRestorationConfig, FaceRestorationEngine
from .video_inpainting import VideoInpaintingConfig, VideoInpaintingEngine

logger = logging.getLogger(__name__)


logger.info(
    "专用引擎模块已加载: "
    "codeformer(P2), real_cugan(P2), anime4kcpp(P1), "
    "deoldify(P3), ftvsr(P3), diffbir(P1), propainter(P3)"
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
