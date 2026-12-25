"""depth_interp：video_processing_enhance.py 拆分出的子模块（P3-b）。"""

from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F


@dataclass
class DepthAwareInterpConfig:
    """深度感知帧插值配置

    参考 DAIN (Depth-Aware Video Frame Interpolation) 的深度感知流投影:
    利用深度信息指导帧插值中的流投影，在遮挡区域和深度不连续处
    产生更准确的插帧结果。

    核心思想:
    - 传统帧插值在遮挡区域会产生伪影
    - 深度信息可以帮助判断前景/后景关系
    - 在深度不连续处 (遮挡边界) 使用深度感知的流融合权重
    - 前景物体的光流优先级高于后景
    """

    # 是否启用深度感知插帧
    enabled: bool = False
    # 深度估计模型类型: 'midas', 'zoedepth', 'depth_anything'
    depth_model: str = "midas"
    # 深度图分辨率 (与光流对齐)
    depth_resolution: tuple[int, int] = (256, 256)
    # 深度边缘阈值 (检测遮挡边界)
    depth_edge_threshold: float = 0.1
    # 前景流融合权重
    foreground_weight: float = 0.8
    # 后景流融合权重
    background_weight: float = 0.2


class DepthAwareInterpolator:
    """深度感知帧插值器

    参考 DAIN 的深度感知流投影方法:
    利用深度图指导光流融合，在遮挡区域产生更准确的插帧结果。

    注意: 本实现为参考框架，需要集成深度估计模型。
    """

    def __init__(self, config: DepthAwareInterpConfig):
        self.config = config
        self._depth_model: nn.Module | None = None

    def estimate_depth(self, frame: torch.Tensor) -> torch.Tensor:
        """估计单帧深度图

        Args:
            frame: 输入帧 [B, C, H, W]

        Returns:
            深度图 [B, 1, H, W]，值越大表示距离越近
        """
        if self._depth_model is None:
            # 无模型时返回均匀深度
            B, _, H, W = frame.shape
            return torch.ones(B, 1, H, W, device=frame.device) * 0.5

        with torch.no_grad():
            depth = self._depth_model(frame)

        # 归一化到 [0, 1]
        depth = (depth - depth.min()) / (depth.max() - depth.min() + 1e-8)
        return depth

    def detect_depth_edges(self, depth: torch.Tensor) -> torch.Tensor:
        """检测深度图中的边缘 (遮挡边界)

        Args:
            depth: 深度图 [B, 1, H, W]

        Returns:
            边缘掩码 [B, 1, H, W]，1.0 = 边缘
        """
        cfg = self.config

        # Sobel 边缘检测
        sobel_x = torch.tensor(
            [[-1, 0, 1], [-2, 0, 2], [-1, 0, 1]],
            dtype=torch.float32,
            device=depth.device,
        ).reshape(1, 1, 3, 3)
        sobel_y = sobel_x.permute(0, 1, 3, 2)

        grad_x = F.conv2d(depth, sobel_x, padding=1)
        grad_y = F.conv2d(depth, sobel_y, padding=1)
        grad_mag = (grad_x**2 + grad_y**2).sqrt()

        edges = (grad_mag > cfg.depth_edge_threshold).float()
        return edges

    def compute_depth_aware_weights(
        self,
        depth0: torch.Tensor,
        depth1: torch.Tensor,
    ) -> torch.Tensor:
        """计算深度感知的融合权重

        在遮挡边界处，前景物体的光流应获得更高权重。

        Args:
            depth0: 前帧深度图 [B, 1, H, W]
            depth1: 后帧深度图 [B, 1, H, W]

        Returns:
            融合权重 [B, 1, H, W]，值越大表示前帧权重越高
        """
        cfg = self.config

        # 深度值越大 = 距离越近 = 前景
        # 前景区域使用更高的前帧权重
        foreground_mask = (depth0 > 0.5).float()

        # 在遮挡边界处使用混合权重
        edges = self.detect_depth_edges(depth0)

        weights = foreground_mask * cfg.foreground_weight + (1 - foreground_mask) * cfg.background_weight

        # 在边缘区域平滑过渡
        weights = weights * (1 - edges) + 0.5 * edges

        return weights

    def _depth_flow_projection(
        self,
        frame0: torch.Tensor,
        frame1: torch.Tensor,
        flow_forward: torch.Tensor,
        flow_backward: torch.Tensor,
        depth0: torch.Tensor,
        depth1: torch.Tensor,
        t_mid: float = 0.5,
    ) -> torch.Tensor:
        """深度感知流投影 (DAIN 核心逻辑)

        参考 DAIN (Depth-Aware Video Frame Interpolation) 的流投影方法:
        利用深度信息解决帧插值中的遮挡 (occlusion) 问题。

        核心流程:
        1. 深度边缘检测 — 识别深度不连续区域 (前景/后景分界)
        2. 遮挡区域识别 — 结合光流前向-后向一致性与深度边缘，
           判断哪些像素在前向 warp 后被遮挡
        3. 流投影 — 非遮挡区域使用前向流 warp，遮挡区域使用反向流
           (即从后帧向中间时刻投影，绕过遮挡)

        设计说明:
        - 旧版 DAIN 使用 CUDA 扩展 (depth_awre_flow_projection) 实现流投影，
          该 CUDA 扩展已过时，仅参考设计模式。
        - 本实现用纯 PyTorch 操作模拟同等逻辑，标注 TODO 处待接入
          真实深度估计模型以获得更精确的深度图。

        Args:
            frame0: 前帧 [B, C, H, W]
            frame1: 后帧 [B, C, H, W]
            flow_forward: 前向光流 (frame0→frame1) [B, 2, H, W]
            flow_backward: 反向光流 (frame1→frame0) [B, 2, H, W]
            depth0: 前帧深度图 [B, 1, H, W]，值越大距离越近
            depth1: 后帧深度图 [B, 1, H, W]，值越大距离越近
            t_mid: 中间时刻 (0=前帧, 1=后帧)

        Returns:
            插值帧 [B, C, H, W]
        """
        B, C, H, W = frame0.shape
        device = frame0.device

        # ---- 步骤 1: 深度边缘检测 ----
        # 深度不连续处 = 遮挡边界候选区域
        depth_edges0 = self.detect_depth_edges(depth0)  # [B, 1, H, W]
        depth_edges1 = self.detect_depth_edges(depth1)  # [B, 1, H, W]

        # ---- 步骤 2: 遮挡区域识别 ----
        # 前向遮挡: frame0 中的像素经 flow_forward 投影到中间时刻时，
        # 如果目标位置已有更近 (depth 更大) 的像素，则该像素被遮挡。
        # 用前向-后向一致性近似判断遮挡:
        #   warp(flow_backward, flow_forward) ≈ -flow_forward 时一致，
        #   否则存在遮挡。
        grid_y, grid_x = torch.meshgrid(
            torch.arange(H, device=device, dtype=torch.float32),
            torch.arange(W, device=device, dtype=torch.float32),
            indexing="ij",
        )
        grid = torch.stack([grid_x, grid_y], dim=-1)  # [H, W, 2]
        grid = grid.unsqueeze(0).expand(B, -1, -1, -1)  # [B, H, W, 2]

        # 缩放光流到中间时刻
        flow_fwd_scaled = flow_forward * t_mid  # [B, 2, H, W]
        flow_bwd_scaled = flow_backward * (1 - t_mid)  # [B, 2, H, W]

        # 构造采样网格 (归一化到 [-1, 1] 以配合 grid_sample)
        def _make_sample_grid(base_grid: torch.Tensor, flow: torch.Tensor) -> torch.Tensor:
            """将像素坐标 + 光流转换为 grid_sample 所需的归一化坐标"""
            coords = base_grid + flow.permute(0, 2, 3, 1)  # [B, H, W, 2]
            norm_coords = coords.clone()
            norm_coords[..., 0] = norm_coords[..., 0] / (W - 1) * 2 - 1
            norm_coords[..., 1] = norm_coords[..., 1] / (H - 1) * 2 - 1
            return norm_coords

        # 从 frame0 warp 到中间时刻 (前向投影)
        grid_fwd = _make_sample_grid(grid, flow_fwd_scaled)
        warped0 = F.grid_sample(frame0, grid_fwd, mode="bilinear", align_corners=True)

        # 从 frame1 warp 到中间时刻 (反向投影)
        grid_bwd = _make_sample_grid(grid, flow_bwd_scaled)
        warped1 = F.grid_sample(frame1, grid_bwd, mode="bilinear", align_corners=True)

        # 同样 warp 深度图到中间时刻，用于判断遮挡
        warped_depth0 = F.grid_sample(depth0, grid_fwd, mode="bilinear", align_corners=True)
        warped_depth1 = F.grid_sample(depth1, grid_bwd, mode="bilinear", align_corners=True)

        # 遮挡掩码: 在中间时刻，如果 warped_depth0 < warped_depth1，
        # 说明 frame0 的投影被 frame1 的投影遮挡 (frame1 更近)
        # occlusion0 = 1 表示 frame0 的该像素被遮挡，应使用反向投影
        # TODO: 接入真实深度估计模型后，此遮挡判断将更精确
        occlusion0 = (warped_depth0 < warped_depth1).float()  # [B, 1, H, W]
        occlusion1 = (warped_depth1 <= warped_depth0).float()  # [B, 1, H, W]

        # 在深度边缘区域，增强遮挡掩码的权重
        # (深度不连续处更可能出现遮挡误判，需更保守地混合)
        edge_mask = torch.clamp(depth_edges0 + depth_edges1, 0, 1)  # [B, 1, H, W]

        # ---- 步骤 3: 深度感知流投影融合 ----
        # 非遮挡区域: 正常加权融合
        # 遮挡区域: 仅使用非遮挡方向的投影
        # 深度边缘区域: 使用深度感知权重平滑过渡

        depth_aware_weights = self.compute_depth_aware_weights(depth0, depth1)  # [B, 1, H, W]

        # 基础融合权重: 前帧权重 = depth_aware_weights, 后帧权重 = 1 - depth_aware_weights
        w0 = depth_aware_weights  # [B, 1, H, W]
        w1 = 1 - depth_aware_weights  # [B, 1, H, W]

        # 在遮挡区域修正权重:
        # 若 frame0 被遮挡 → 降低 w0，提高 w1
        # 若 frame1 被遮挡 → 降低 w1，提高 w0
        w0 = w0 * (1 - occlusion0) + 0.0 * occlusion0
        w1 = w1 * (1 - occlusion1) + 0.0 * occlusion1

        # 在深度边缘区域使用更保守的 0.5 权重平滑过渡
        w0 = w0 * (1 - edge_mask) + 0.5 * edge_mask
        w1 = w1 * (1 - edge_mask) + 0.5 * edge_mask

        # 归一化权重
        weight_sum = w0 + w1 + 1e-8
        w0 = w0 / weight_sum
        w1 = w1 / weight_sum

        # 加权融合两方向的投影结果
        mid_frame = w0 * warped0 + w1 * warped1  # [B, C, H, W]

        # 处理 warp 后可能超出边界的像素 (用原始帧线性插值填充)
        # 检测有效区域: warp 后坐标在画面内
        valid_fwd = (
            ((grid_fwd[..., 0] >= -1) & (grid_fwd[..., 0] <= 1) & (grid_fwd[..., 1] >= -1) & (grid_fwd[..., 1] <= 1))
            .unsqueeze(1)
            .float()
        )  # [B, 1, H, W]
        valid_bwd = (
            ((grid_bwd[..., 0] >= -1) & (grid_bwd[..., 0] <= 1) & (grid_bwd[..., 1] >= -1) & (grid_bwd[..., 1] <= 1))
            .float()
            .unsqueeze(1)
        )  # [B, 1, H, W]
        valid_mask = torch.clamp(valid_fwd + valid_bwd, 0, 1)

        # 对无效区域用简单线性插值兜底
        fallback = (1 - t_mid) * frame0 + t_mid * frame1
        mid_frame = valid_mask * mid_frame + (1 - valid_mask) * fallback

        return mid_frame

    def interpolate(
        self,
        frame0: torch.Tensor,
        frame1: torch.Tensor,
        flow_forward: torch.Tensor,
        flow_backward: torch.Tensor,
        t_mid: float = 0.5,
    ) -> torch.Tensor:
        """深度感知帧插值

        Args:
            frame0: 前帧 [B, C, H, W]
            frame1: 后帧 [B, C, H, W]
            flow_forward: 前向光流 [B, 2, H, W]
            flow_backward: 反向光流 [B, 2, H, W]
            t_mid: 中间时刻

        Returns:
            插值帧 [B, C, H, W]
        """
        depth0 = self.estimate_depth(frame0)
        depth1 = self.estimate_depth(frame1)

        # 使用深度感知流投影替代简单加权混合
        mid_frame = self._depth_flow_projection(
            frame0,
            frame1,
            flow_forward,
            flow_backward,
            depth0,
            depth1,
            t_mid,
        )

        return mid_frame
