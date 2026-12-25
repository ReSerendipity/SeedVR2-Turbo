"""frame_analysis：video_processing_enhance.py 拆分出的子模块（P3-b）。"""

import logging
from dataclasses import dataclass

import torch
import torch.nn.functional as F

logger = logging.getLogger(__name__)


@dataclass
class FrameAnalysisConfig:
    """视频帧分析配置

    参考 Waifu2x-Extension-GUI 的帧分析功能:
    检测重复帧和场景变化，避免对冗余帧进行不必要的处理。

    核心思想:
    - 动画/游戏视频存在大量重复帧 (低帧率素材)
    - 重复帧不需要重复处理，可以复用之前的结果
    - 场景切换点需要特殊处理 (不能跨场景做时序对齐)
    """

    # 是否启用帧分析
    enabled: bool = True
    # 重复帧检测阈值: 帧间 MSE 低于此值视为重复帧
    duplicate_threshold: float = 0.001
    # 场景变化检测阈值: 帧间 MSE 高于此值视为场景切换
    scene_change_threshold: float = 0.3
    # 是否使用结构相似性 (SSIM) 代替 MSE
    use_ssim: bool = False
    # SSIM 场景变化阈值
    ssim_scene_threshold: float = 0.85
    # 是否缓存分析结果
    cache_results: bool = True


@dataclass
class FrameAnalysisResult:
    """帧分析结果"""

    # 帧索引
    frame_idx: int
    # 是否为重复帧
    is_duplicate: bool
    # 参考帧索引 (如果是重复帧，指向原始帧)
    reference_frame_idx: int | None
    # 是否为场景切换点
    is_scene_change: bool
    # 与前一帧的相似度分数
    similarity_score: float


class FrameAnalyzer:
    """视频帧分析器

    参考 Waifu2x-Extension-GUI 的帧分析功能:
    检测重复帧和场景变化，优化视频处理流水线。
    """

    def __init__(self, config: FrameAnalysisConfig):
        self.config = config
        self._results: dict[int, FrameAnalysisResult] = {}

    def compute_mse(self, frame0: torch.Tensor, frame1: torch.Tensor) -> float:
        """计算两帧之间的 MSE

        Args:
            frame0: 帧 [C, H, W]
            frame1: 帧 [C, H, W]

        Returns:
            MSE 值
        """
        mse = F.mse_loss(frame0.float(), frame1.float()).item()
        return mse

    def compute_ssim(
        self,
        frame0: torch.Tensor,
        frame1: torch.Tensor,
        window_size: int = 11,
    ) -> float:
        """计算两帧之间的 SSIM

        简化版 SSIM 计算，用于场景变化检测。

        Args:
            frame0: 帧 [C, H, W]
            frame1: 帧 [C, H, W]
            window_size: 窗口大小

        Returns:
            SSIM 值 (0~1)
        """
        C = frame0.shape[0]

        # 转为灰度简化计算
        if C == 3:
            gray0 = 0.299 * frame0[0] + 0.587 * frame0[1] + 0.114 * frame0[2]
            gray1 = 0.299 * frame1[0] + 0.587 * frame1[1] + 0.114 * frame1[2]
        else:
            gray0 = frame0.mean(dim=0)
            gray1 = frame1.mean(dim=0)

        gray0 = gray0.unsqueeze(0).unsqueeze(0)
        gray1 = gray1.unsqueeze(0).unsqueeze(0)

        # 均值
        mu0 = F.avg_pool2d(gray0, window_size, stride=1, padding=window_size // 2)
        mu1 = F.avg_pool2d(gray1, window_size, stride=1, padding=window_size // 2)

        mu0_sq = mu0**2
        mu1_sq = mu1**2
        mu01 = mu0 * mu1

        # 方差和协方差
        sigma0_sq = F.avg_pool2d(gray0**2, window_size, stride=1, padding=window_size // 2) - mu0_sq
        sigma1_sq = F.avg_pool2d(gray1**2, window_size, stride=1, padding=window_size // 2) - mu1_sq
        sigma01 = F.avg_pool2d(gray0 * gray1, window_size, stride=1, padding=window_size // 2) - mu01

        C1 = 0.01**2
        C2 = 0.03**2

        ssim_map = ((2 * mu01 + C1) * (2 * sigma01 + C2)) / ((mu0_sq + mu1_sq + C1) * (sigma0_sq + sigma1_sq + C2))

        return ssim_map.mean().item()

    def analyze_frame(
        self,
        current_frame: torch.Tensor,
        previous_frame: torch.Tensor | None,
        frame_idx: int,
    ) -> FrameAnalysisResult:
        """分析单帧

        Args:
            current_frame: 当前帧 [C, H, W]
            previous_frame: 前一帧 [C, H, W] (第一帧为 None)
            frame_idx: 帧索引

        Returns:
            帧分析结果
        """
        cfg = self.config

        if previous_frame is None:
            # 第一帧
            result = FrameAnalysisResult(
                frame_idx=frame_idx,
                is_duplicate=False,
                reference_frame_idx=None,
                is_scene_change=True,  # 第一帧视为场景开始
                similarity_score=1.0,
            )
            self._results[frame_idx] = result
            return result

        # 计算相似度
        if cfg.use_ssim:
            similarity = self.compute_ssim(current_frame, previous_frame)
            # SSIM 越高越相似
            is_duplicate = similarity > cfg.ssim_scene_threshold
            is_scene_change = similarity < (1 - cfg.ssim_scene_threshold)
        else:
            mse = self.compute_mse(current_frame, previous_frame)
            similarity = 1.0 - min(mse, 1.0)  # 转为相似度
            is_duplicate = mse < cfg.duplicate_threshold
            is_scene_change = mse > cfg.scene_change_threshold

        # 查找参考帧
        reference_idx = None
        if is_duplicate:
            # 找到最近的非重复帧
            for prev_idx in range(frame_idx - 1, -1, -1):
                if prev_idx in self._results and not self._results[prev_idx].is_duplicate:
                    reference_idx = prev_idx
                    break

        result = FrameAnalysisResult(
            frame_idx=frame_idx,
            is_duplicate=is_duplicate,
            reference_frame_idx=reference_idx,
            is_scene_change=is_scene_change,
            similarity_score=similarity,
        )
        self._results[frame_idx] = result
        return result

    def analyze_video(
        self,
        frames: list[torch.Tensor],
    ) -> list[FrameAnalysisResult]:
        """分析整个视频的帧序列

        Args:
            frames: 帧列表，每帧 [C, H, W]

        Returns:
            分析结果列表
        """
        self._results.clear()
        results = []

        for i, frame in enumerate(frames):
            prev_frame = frames[i - 1] if i > 0 else None
            result = self.analyze_frame(frame, prev_frame, i)
            results.append(result)

        # 统计
        num_duplicates = sum(1 for r in results if r.is_duplicate)
        num_scene_changes = sum(1 for r in results if r.is_scene_change)
        logger.info(
            f"帧分析完成: {len(frames)} 帧, "
            f"{num_duplicates} 重复帧 ({num_duplicates / len(frames) * 100:.1f}%), "
            f"{num_scene_changes} 场景切换"
        )

        return results

    def get_duplicate_groups(self) -> dict[int, list[int]]:
        """获取重复帧分组

        Returns:
            字典: key = 参考帧索引, value = 重复帧索引列表
        """
        groups: dict[int, list[int]] = {}
        for idx, result in self._results.items():
            if result.is_duplicate and result.reference_frame_idx is not None:
                ref = result.reference_frame_idx
                if ref not in groups:
                    groups[ref] = []
                groups[ref].append(idx)
        return groups

    def clear_cache(self) -> None:
        """清除分析缓存"""
        self._results.clear()
