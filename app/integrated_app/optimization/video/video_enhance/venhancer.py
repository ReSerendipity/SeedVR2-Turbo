"""venhancer：video_processing_enhance.py 拆分出的子模块（P3-b）。"""

from dataclasses import dataclass, field
from enum import Enum

import torch
import torch.nn as nn
import torch.nn.functional as F


class InterpolationStage(Enum):
    """帧插值处理阶段"""

    SPATIAL = "spatial"  # 空间超分辨率
    TEMPORAL = "temporal"  # 时间插帧
    REFINE = "refine"  # 精炼后处理


@dataclass
class VEnhancerConfig:
    """VEnhancer 一体化帧插值配置

    参考 VEnhancer 的 All-in-One 处理框架:
    将空间超分辨率、时间插帧和精炼后处理组合为统一流水线，
    一次处理即可同时完成空间增强和时间插帧。

    核心思想:
    - 空间阶段: 对输入帧进行超分辨率处理，提升空间细节
    - 时间阶段: 在超分辨率帧之间进行插帧，提升时间流畅度
    - 精炼阶段: 对插帧结果进行后处理，消除伪影和时序不连续
    - 三阶段共享特征提取器，避免重复计算
    """

    # 是否启用一体化帧插值
    enabled: bool = False
    # 空间放大倍数
    spatial_scale: float = 2.0
    # 时间插帧倍数 (帧率提升倍数)
    temporal_scale: int = 2
    # 是否启用精炼阶段
    use_refine: bool = True
    # 精炼迭代次数
    refine_iterations: int = 1
    # 处理阶段顺序
    stage_order: list[InterpolationStage] = field(
        default_factory=lambda: [
            InterpolationStage.SPATIAL,
            InterpolationStage.TEMPORAL,
            InterpolationStage.REFINE,
        ]
    )
    # 是否使用共享特征提取器
    shared_feature_extractor: bool = True
    # 中间特征缓存大小 (帧数)
    feature_cache_size: int = 4


class VEnhancerPipeline:
    """VEnhancer 一体化帧插值流水线

    参考 VEnhancer 的 All-in-One 处理流程:
    空间+时间+精炼三阶段协同处理。

    注意: 本实现为框架定义，核心推理逻辑需与实际模型集成。
    """

    def __init__(self, config: VEnhancerConfig):
        self.config = config
        self._feature_cache: dict[str, torch.Tensor] = {}

    def process_spatial(
        self,
        frames: torch.Tensor,
        model: nn.Module | None = None,
    ) -> torch.Tensor:
        """空间超分辨率阶段

        Args:
            frames: 输入帧 [B, T, C, H, W]
            model: 可选的超分辨率模型

        Returns:
            超分辨率帧 [B, T, C, H*scale, W*scale]
        """
        cfg = self.config
        if model is not None:
            # 使用模型进行超分辨率
            B, T, C, H, W = frames.shape
            flat_frames = frames.reshape(B * T, C, H, W)
            sr_frames = model(flat_frames)
            _, C_out, H_out, W_out = sr_frames.shape
            return sr_frames.reshape(B, T, C_out, H_out, W_out)

        # 无模型时使用双线性上采样
        B, T, C, H, W = frames.shape
        flat_frames = frames.reshape(B * T, C, H, W)
        up_frames = F.interpolate(
            flat_frames,
            scale_factor=cfg.spatial_scale,
            mode="bilinear",
            align_corners=False,
        )
        _, C_out, H_out, W_out = up_frames.shape
        return up_frames.reshape(B, T, C_out, H_out, W_out)

    def process_temporal(
        self,
        frames: torch.Tensor,
        flow_estimator: nn.Module | None = None,
    ) -> torch.Tensor:
        """时间插帧阶段

        Args:
            frames: 输入帧 [B, T, C, H, W]
            flow_estimator: 可选的光流估计模型

        Returns:
            插帧后的帧序列 [B, T*temporal_scale - (temporal_scale-1), C, H, W]
        """
        cfg = self.config
        B, T, C, H, W = frames.shape
        scale = cfg.temporal_scale

        # 在每对相邻帧之间插入 (scale-1) 个中间帧
        result_frames = []

        for t in range(T - 1):
            frame0 = frames[:, t]  # [B, C, H, W]
            frame1 = frames[:, t + 1]  # [B, C, H, W]
            result_frames.append(frame0)

            for i in range(1, scale):
                # 计算中间时刻
                t_mid = i / scale

                if flow_estimator is not None:
                    # 使用光流进行精确插帧
                    # 实际实现需要调用 flow_estimator 并进行双向 warp
                    mid_frame = self._flow_interpolate(frame0, frame1, t_mid, flow_estimator)
                else:
                    # 简单线性插值
                    mid_frame = (1 - t_mid) * frame0 + t_mid * frame1

                result_frames.append(mid_frame)

        # 添加最后一帧
        result_frames.append(frames[:, -1])

        return torch.stack(result_frames, dim=1)

    def _flow_interpolate(
        self,
        frame0: torch.Tensor,
        frame1: torch.Tensor,
        t_mid: float,
        flow_estimator: nn.Module,
    ) -> torch.Tensor:
        """基于光流的帧插值

        Args:
            frame0: 前帧 [B, C, H, W]
            frame1: 后帧 [B, C, H, W]
            t_mid: 中间时刻 (0~1)
            flow_estimator: 光流估计模型

        Returns:
            中间帧 [B, C, H, W]
        """
        # 前向光流: frame0 → frame1
        flow_forward = flow_estimator(frame0, frame1)
        # 反向光流: frame1 → frame0
        flow_backward = flow_estimator(frame1, frame0)

        # 根据中间时刻缩放光流
        flow_mid_fwd = flow_forward * t_mid
        flow_mid_bwd = flow_backward * (1 - t_mid)

        # 双向 warp
        B, C, H, W = frame0.shape
        grid_y, grid_x = torch.meshgrid(
            torch.arange(H, device=frame0.device, dtype=torch.float32),
            torch.arange(W, device=frame0.device, dtype=torch.float32),
            indexing="ij",
        )
        grid = torch.stack([grid_x, grid_y], dim=-1)  # [H, W, 2]
        grid = grid.unsqueeze(0).expand(B, -1, -1, -1)  # [B, H, W, 2]

        # 归一化到 [-1, 1]
        norm_grid_fwd = (grid + flow_mid_fwd.permute(0, 2, 3, 1)) * 2
        norm_grid_fwd[..., 0] = norm_grid_fwd[..., 0] / (W - 1) - 1
        norm_grid_fwd[..., 1] = norm_grid_fwd[..., 1] / (H - 1) - 1

        norm_grid_bwd = (grid + flow_mid_bwd.permute(0, 2, 3, 1)) * 2
        norm_grid_bwd[..., 0] = norm_grid_bwd[..., 0] / (W - 1) - 1
        norm_grid_bwd[..., 1] = norm_grid_bwd[..., 1] / (H - 1) - 1

        warped_fwd = F.grid_sample(frame0, norm_grid_fwd, mode="bilinear", align_corners=True)
        warped_bwd = F.grid_sample(frame1, norm_grid_bwd, mode="bilinear", align_corners=True)

        # 加权混合
        mid_frame = (1 - t_mid) * warped_fwd + t_mid * warped_bwd
        return mid_frame

    def process_refine(
        self,
        frames: torch.Tensor,
        refine_model: nn.Module | None = None,
    ) -> torch.Tensor:
        """精炼后处理阶段

        Args:
            frames: 插帧结果 [B, T, C, H, W]
            refine_model: 可选的精炼模型

        Returns:
            精炼后的帧序列
        """
        if refine_model is None:
            return frames

        B, T, C, H, W = frames.shape
        flat_frames = frames.reshape(B * T, C, H, W)
        refined = refine_model(flat_frames)
        _, C_out, H_out, W_out = refined.shape
        return refined.reshape(B, T, C_out, H_out, W_out)

    def __call__(
        self,
        frames: torch.Tensor,
        spatial_model: nn.Module | None = None,
        flow_estimator: nn.Module | None = None,
        refine_model: nn.Module | None = None,
    ) -> torch.Tensor:
        """执行完整的一体化帧插值流水线

        Args:
            frames: 输入帧 [B, T, C, H, W]
            spatial_model: 空间超分模型
            flow_estimator: 光流估计模型
            refine_model: 精炼模型

        Returns:
            处理后的帧序列
        """
        result = frames
        for stage in self.config.stage_order:
            if stage == InterpolationStage.SPATIAL:
                result = self.process_spatial(result, spatial_model)
            elif stage == InterpolationStage.TEMPORAL:
                result = self.process_temporal(result, flow_estimator)
            elif stage == InterpolationStage.REFINE and self.config.use_refine:
                result = self.process_refine(result, refine_model)
        return result
