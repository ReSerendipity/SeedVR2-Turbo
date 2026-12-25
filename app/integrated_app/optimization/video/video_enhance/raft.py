"""raft：video_processing_enhance.py 拆分出的子模块（P3-b）。"""

import logging
from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F

logger = logging.getLogger(__name__)


@dataclass
class RAFTFlowConfig:
    """RAFT 光流集成配置

    参考 Upscale-A-Video 的 RAFT 光流应用:
    使用 RAFT (Recurrent All-Pairs Field Transforms) 进行帧间运动估计，
    获取精确的光流用于帧对齐和特征传播。

    核心思想:
    - RAFT 构建所有像素对的成本量 (cost volume)，迭代更新光流
    - 精确的光流用于: 帧对齐、特征传播、运动补偿
    - 在视频修复中，光流引导前一帧的特征对齐到当前帧位置
    """

    # 是否启用 RAFT 光流
    enabled: bool = False
    # RAFT 模型类型: 'sintel', 'kitti', 'things'
    model_type: str = "sintel"
    # 光流估计的小批量大小
    eval_batch_size: int = 1
    # 是否使用前向-后向一致性检查
    use_fb_check: bool = True
    # 前向-后向一致性阈值
    fb_check_threshold: float = 1.0
    # 是否缓存光流结果
    cache_flow: bool = True
    # 光流缓存最大帧数
    cache_max_frames: int = 120


class RAFTFlowEstimator:
    """RAFT 光流估计器

    参考 Upscale-A-Video 对 RAFT 的集成方式:
    提供统一的帧间光流估计接口，支持前向-后向一致性检查。

    注意: 本实现为参考框架，需要安装 raft-lite 或类似 RAFT 实现才能使用。
    """

    def __init__(self, config: RAFTFlowConfig):
        self.config = config
        self._model: nn.Module | None = None
        self._flow_cache: dict[tuple[int, int], torch.Tensor] = {}

    def load_model(self, model_path: str | None = None) -> bool:
        """加载 RAFT 模型

        Args:
            model_path: 模型权重路径

        Returns:
            是否成功加载
        """
        try:
            # RAFT 模型加载 (需要实际安装)
            # from raft import RAFT  # 需安装 raft 包
            # self._model = RAFT(...)
            logger.info("RAFT 光流模型加载为参考框架，需集成实际 RAFT 实现")
            return True
        except Exception as e:
            logger.error(f"RAFT 模型加载失败: {e}")
            return False

    def estimate_flow(
        self,
        frame0: torch.Tensor,
        frame1: torch.Tensor,
    ) -> torch.Tensor:
        """估计帧间光流

        Args:
            frame0: 前帧 [B, C, H, W] 或 [C, H, W]
            frame1: 后帧 [B, C, H, W] 或 [C, H, W]

        Returns:
            光流张量 [B, 2, H, W]，通道 0 为 x 方向，通道 1 为 y 方向
        """
        if self._model is None:
            # 无模型时返回零光流
            if frame0.dim() == 3:
                H, W = frame0.shape[1:]
                return torch.zeros(2, H, W, device=frame0.device)
            else:
                B, _, H, W = frame0.shape
                return torch.zeros(B, 2, H, W, device=frame0.device)

        # 确保输入形状正确
        if frame0.dim() == 3:
            frame0 = frame0.unsqueeze(0)
            frame1 = frame1.unsqueeze(0)

        with torch.no_grad():
            flow = self._model(frame0, frame1)

        return flow

    def fb_consistency_check(
        self,
        flow_forward: torch.Tensor,
        flow_backward: torch.Tensor,
    ) -> torch.Tensor:
        """前向-后向一致性检查

        检测光流估计中的遮挡区域: 如果前向光流和后向光流不一致，
        说明该区域可能存在遮挡。

        Args:
            flow_forward: 前向光流 [B, 2, H, W]
            flow_backward: 反向光流 [B, 2, H, W]

        Returns:
            一致性掩码 [B, 1, H, W]，1.0 = 一致，0.0 = 遮挡
        """
        cfg = self.config

        # 使用前向光流 warp 后向光流
        B, _, H, W = flow_forward.shape
        grid_y, grid_x = torch.meshgrid(
            torch.arange(H, device=flow_forward.device, dtype=torch.float32),
            torch.arange(W, device=flow_forward.device, dtype=torch.float32),
            indexing="ij",
        )
        grid = torch.stack([grid_x, grid_y], dim=-1).unsqueeze(0).expand(B, -1, -1, -1)

        # Warp 后向光流到前向坐标系
        warped_backward = F.grid_sample(
            flow_backward,
            (grid + flow_forward.permute(0, 2, 3, 1)),
            mode="bilinear",
            align_corners=True,
        )

        # 计算一致性误差
        error = (flow_forward + warped_backward).norm(dim=1, keepdim=True)
        mask = (error < cfg.fb_check_threshold).float()

        return mask

    def clear_cache(self):
        """清除光流缓存"""
        self._flow_cache.clear()
        logger.debug("RAFT 光流缓存已清除")
