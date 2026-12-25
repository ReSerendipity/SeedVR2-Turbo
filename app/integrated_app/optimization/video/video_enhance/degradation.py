"""degradation：video_processing_enhance.py 拆分出的子模块（P3-b）。"""

import logging
from dataclasses import dataclass, field
from enum import Enum

import torch
import torch.nn.functional as F

logger = logging.getLogger(__name__)


class DegradationLevel(Enum):
    """退化级别"""

    LIGHT = "light_deg"  # 轻度退化: 适合质量较好的输入
    HEAVY = "heavy_deg"  # 重度退化: 适合严重退化的输入


@dataclass
class DegradationParams:
    """退化处理参数

    参考 STAR 的分层退化处理:
    根据输入视频的退化程度选择不同的预处理参数，
    light_deg 适用于轻微退化的视频，heavy_deg 适用于严重退化的视频。
    """

    # 退化级别
    level: DegradationLevel = DegradationLevel.LIGHT
    # 降采样倍数 (用于退化模拟)
    downsample_scale: float = 1.0
    # 高斯噪声标准差
    noise_std: float = 0.0
    # JPEG 压缩质量 (1-100)
    jpeg_quality: int = 100
    # 高斯模糊核大小
    blur_kernel_size: int = 1
    # 高斯模糊标准差
    blur_sigma: float = 0.0
    # 运动模糊强度
    motion_blur_strength: float = 0.0
    # 色彩偏移强度
    color_shift: float = 0.0
    # 压缩伪影强度
    compression_artifact: float = 0.0


STAR_DEGRADATION_PRESETS: dict[DegradationLevel, DegradationParams] = {
    DegradationLevel.LIGHT: DegradationParams(
        level=DegradationLevel.LIGHT,
        downsample_scale=2.0,
        noise_std=5.0 / 255.0,
        jpeg_quality=80,
        blur_kernel_size=3,
        blur_sigma=0.5,
        motion_blur_strength=0.0,
        color_shift=0.02,
        compression_artifact=0.1,
    ),
    DegradationLevel.HEAVY: DegradationParams(
        level=DegradationLevel.HEAVY,
        downsample_scale=4.0,
        noise_std=25.0 / 255.0,
        jpeg_quality=30,
        blur_kernel_size=7,
        blur_sigma=2.0,
        motion_blur_strength=0.5,
        color_shift=0.1,
        compression_artifact=0.5,
    ),
}


@dataclass
class HierarchicalDegradationConfig:
    """分层退化处理配置

    参考 STAR 的 light_deg / heavy_deg 退化预设:
    根据输入质量自动或手动选择退化级别，
    对应不同的模型配置和参数设置。
    """

    # 是否启用分层退化处理
    enabled: bool = True
    # 默认退化级别
    default_level: DegradationLevel = DegradationLevel.LIGHT
    # 是否自动检测退化级别
    auto_detect: bool = False
    # 自动检测阈值: MSE 低于此值使用 light_deg
    auto_detect_mse_threshold: float = 0.05
    # 退化预设参数
    presets: dict[DegradationLevel, DegradationParams] = field(default_factory=lambda: dict(STAR_DEGRADATION_PRESETS))


class HierarchicalDegradationProcessor:
    """分层退化处理器

    参考 STAR 的 light_deg / heavy_deg 分层退化处理:
    根据输入视频的退化程度选择不同的处理策略和参数。
    """

    def __init__(self, config: HierarchicalDegradationConfig):
        self.config = config

    def detect_degradation_level(
        self,
        frame: torch.Tensor,
    ) -> DegradationLevel:
        """自动检测帧的退化级别

        通过分析帧的质量指标 (噪声水平、模糊程度等)
        判断应使用 light_deg 还是 heavy_deg 级别。

        Args:
            frame: 输入帧 [C, H, W]

        Returns:
            检测到的退化级别
        """
        cfg = self.config

        if not cfg.auto_detect:
            return cfg.default_level

        # 估计噪声水平: 使用局部方差法
        # 将帧转为灰度
        if frame.shape[0] == 3:
            gray = 0.299 * frame[0] + 0.587 * frame[1] + 0.114 * frame[2]
        else:
            gray = frame.mean(dim=0)

        gray = gray.unsqueeze(0).unsqueeze(0)

        # 局部均值和方差
        kernel_size = 7
        local_mean = F.avg_pool2d(gray, kernel_size, stride=1, padding=kernel_size // 2)
        local_var = F.avg_pool2d(gray**2, kernel_size, stride=1, padding=kernel_size // 2) - local_mean**2
        noise_estimate = local_var.mean().sqrt().item()

        # 根据噪声水平判断退化级别
        if noise_estimate < cfg.auto_detect_mse_threshold:
            logger.debug(f"检测到轻度退化 (噪声: {noise_estimate:.4f})")
            return DegradationLevel.LIGHT
        else:
            logger.debug(f"检测到重度退化 (噪声: {noise_estimate:.4f})")
            return DegradationLevel.HEAVY

    def get_params(self, level: DegradationLevel | None = None) -> DegradationParams:
        """获取指定退化级别的参数

        Args:
            level: 退化级别 (None 使用默认级别)

        Returns:
            退化参数
        """
        if level is None:
            level = self.config.default_level
        return self.config.presets.get(level, STAR_DEGRADATION_PRESETS[level])

    def apply_degradation(
        self,
        frame: torch.Tensor,
        params: DegradationParams | None = None,
    ) -> torch.Tensor:
        """对帧应用退化处理 (用于训练数据增强或退化模拟)

        Args:
            frame: 输入帧 [C, H, W]
            params: 退化参数 (None 使用默认)

        Returns:
            退化后的帧
        """
        if params is None:
            params = self.get_params()

        result = frame.clone()

        # 1. 降采样 + 上采样 (模拟分辨率退化)
        if params.downsample_scale > 1.0:
            C, H, W = result.shape
            result = result.unsqueeze(0)
            result = F.interpolate(
                result,
                scale_factor=1.0 / params.downsample_scale,
                mode="bilinear",
                align_corners=False,
            )
            result = F.interpolate(
                result,
                size=(H, W),
                mode="bilinear",
                align_corners=False,
            )
            result = result.squeeze(0)

        # 2. 高斯噪声
        if params.noise_std > 0:
            noise = torch.randn_like(result) * params.noise_std
            result = result + noise

        # 3. 高斯模糊
        if params.blur_sigma > 0 and params.blur_kernel_size > 1:
            kernel = self._make_gaussian_kernel(params.blur_kernel_size, params.blur_sigma)
            kernel = kernel.to(result.device)
            C = result.shape[0]
            result = result.unsqueeze(0)
            for c in range(C):
                result[:, c : c + 1] = F.conv2d(
                    result[:, c : c + 1],
                    kernel.unsqueeze(0).unsqueeze(0),
                    padding=params.blur_kernel_size // 2,
                )
            result = result.squeeze(0)

        # 4. 色彩偏移
        if params.color_shift > 0:
            shift = torch.randn(3, 1, 1, device=result.device) * params.color_shift
            if result.shape[0] == 3:
                result = result + shift

        # 裁剪到 [0, 1]
        result = result.clamp(0, 1)

        return result

    @staticmethod
    def _make_gaussian_kernel(size: int, sigma: float) -> torch.Tensor:
        """创建高斯模糊核"""
        coords = torch.arange(size, dtype=torch.float32) - size // 2
        g = torch.exp(-(coords**2) / (2 * sigma**2))
        kernel = g.outer(g)
        kernel = kernel / kernel.sum()
        return kernel
