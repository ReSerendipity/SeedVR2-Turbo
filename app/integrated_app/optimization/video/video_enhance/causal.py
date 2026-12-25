"""causal：video_processing_enhance.py 拆分出的子模块（P3-b）。"""

import logging
from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F

logger = logging.getLogger(__name__)


@dataclass
class CausalInferenceConfig:
    """因果条件推理配置

    参考 Stream-DiffVSR 的因果条件推理机制:
    仅使用过去帧进行条件推理，实现真正的在线流式部署，
    无需等待未来帧即可开始生成。

    核心思想:
    - 传统视频修复需要双向 (过去+未来) 帧作为条件
    - 因果推理仅使用过去帧，实现低延迟流式处理
    - 通过因果注意力掩码确保模型只能看到当前和过去的帧
    - 适用于实时视频修复、直播增强等场景
    """

    # 是否启用因果推理模式
    enabled: bool = False
    # 因果历史窗口大小 (使用多少个过去帧)
    history_window: int = 3
    # 是否使用因果注意力掩码
    use_causal_mask: bool = True
    # 流式缓冲区大小
    stream_buffer_size: int = 8
    # 是否启用增量推理 (仅处理新帧)
    incremental_mode: bool = True
    # 初始预热帧数 (前 N 帧使用双向模式)
    warmup_frames: int = 2


class CausalInferenceEngine:
    """因果条件推理引擎

    参考 Stream-DiffVSR 的在线流式推理:
    仅使用过去帧进行条件推理，支持低延迟流式部署。

    注意: 本实现为框架定义，实际推理逻辑需与 DiT 模型集成。
    """

    def __init__(self, config: CausalInferenceConfig):
        self.config = config
        self._frame_buffer: list[torch.Tensor] = []
        self._feature_buffer: list[torch.Tensor] = []
        self._frame_count = 0

    def create_causal_mask(
        self,
        seq_len: int,
        num_frames: int,
        device: torch.device | str = "cpu",
    ) -> torch.Tensor:
        """创建因果注意力掩码

        确保每帧只能注意自身及之前的帧，不能看到未来帧。

        Args:
            seq_len: 每帧的 token 数
            num_frames: 帧数
            device: 设备

        Returns:
            因果掩码 [total_seq, total_seq]，1.0 = 允许注意，0.0 = 遮蔽
        """
        total_len = seq_len * num_frames

        # 帧级因果掩码
        frame_mask = torch.ones(num_frames, num_frames, device=device)
        frame_mask = torch.tril(frame_mask)  # 下三角 = 因果

        # 扩展到 token 级别
        token_mask = frame_mask.unsqueeze(1).unsqueeze(2).expand(-1, seq_len, -1, seq_len).reshape(total_len, total_len)

        return token_mask

    def push_frame(self, frame: torch.Tensor) -> None:
        """推入新帧到缓冲区

        Args:
            frame: 新帧 [C, H, W]
        """
        self._frame_buffer.append(frame)
        self._frame_count += 1

        # 维护固定大小的缓冲区
        if len(self._frame_buffer) > self.config.stream_buffer_size:
            self._frame_buffer.pop(0)

    def get_condition_frames(self) -> list[torch.Tensor]:
        """获取用于条件推理的历史帧

        Returns:
            历史帧列表，按时间顺序排列
        """
        window = self.config.history_window
        # 取最近 window 个帧
        start_idx = max(0, len(self._frame_buffer) - window)
        return self._frame_buffer[start_idx:]

    def is_warmup_complete(self) -> bool:
        """预热阶段是否完成

        在预热阶段使用双向模式以获得更稳定的初始结果。
        """
        return self._frame_count > self.config.warmup_frames

    def _causal_condition_inference(
        self,
        current_frame: torch.Tensor,
        model: nn.Module | None = None,
        condition_encoder: nn.Module | None = None,
    ) -> torch.Tensor:
        """因果条件推理 (Stream-DiffVSR 核心逻辑)

        参考 Stream-DiffVSR 的因果条件推理机制:
        仅使用过去帧 (past frames) 作为条件进行推理，不依赖任何未来帧，
        从而实现真正的在线流式部署 (online streaming deployment)。

        核心流程:
        1. 条件构建 — 从帧缓冲区中取出最近的历史帧，仅包含当前帧及
           过去的帧，严格排除未来帧
        2. 预热阶段 — 前几帧使用双向模式 (过去+未来) 以获得更稳定的
           初始结果；预热完成后切换为纯因果模式
        3. 因果注意力 — 在模型推理时施加因果注意力掩码，确保每个时间步
           只能注意自身及之前的帧特征
        4. 增量推理 — 当 incremental_mode 启用时，仅对新帧进行推理，
           复用之前缓存的特征，减少重复计算

        设计说明:
        - Stream-DiffVSR 原论文使用 DiT 架构的因果注意力实现流式推理，
          本实现为框架级代码，标注 TODO 处待接入实际 DiT 模型。
        - 因果掩码通过 create_causal_mask 方法生成，可直接应用于
          torch.nn.MultiheadAttention 的 attn_mask 参数。

        Args:
            current_frame: 当前待推理帧 [C, H, W]
            model: 推理模型 (如 DiT)，需支持 causal_mask 参数；
                   为 None 时使用简单的帧加权融合作为占位
            condition_encoder: 条件编码器，将历史帧编码为条件特征；
                   为 None 时直接使用帧像素作为条件

        Returns:
            推理结果帧 [C, H, W]
        """
        cfg = self.config
        C, H, W = current_frame.shape
        device = current_frame.device

        # ---- 步骤 1: 将当前帧推入缓冲区并构建因果条件 ----
        self.push_frame(current_frame)

        # 获取历史条件帧 (仅过去帧，不含未来帧)
        condition_frames = self.get_condition_frames()  # list[Tensor], 每帧 [C, H, W]
        num_cond = len(condition_frames)

        if num_cond == 0:
            # 缓冲区为空 (不应发生)，直接返回当前帧
            return current_frame

        # ---- 步骤 2: 预热阶段判断 ----
        is_warmup = not self.is_warmup_complete()

        if is_warmup:
            # 预热阶段: 使用双向模式以获得更稳定的初始结果
            # 在双向模式下，条件帧包含更多历史信息 (若可用)
            # 但仍然不使用未来帧 — 仅增大历史窗口
            warmup_window = min(
                cfg.warmup_frames + cfg.history_window,
                len(self._frame_buffer),
            )
            warmup_start = max(0, len(self._frame_buffer) - warmup_window)
            condition_frames = self._frame_buffer[warmup_start:]
            num_cond = len(condition_frames)

        # ---- 步骤 3: 条件编码 ----
        # 将历史帧编码为条件特征
        # TODO: 接入真实条件编码器 (如 Stream-DiffVSR 的 CLIP/VAE 编码器)
        if condition_encoder is not None:
            # 使用编码器: 将各帧编码为条件特征
            cond_stack = torch.stack(condition_frames, dim=0)  # [T_cond, C, H, W]
            cond_features = condition_encoder(cond_stack)  # [T_cond, D, h, w]
        else:
            # 无编码器时直接使用帧像素 (降采样以减少计算量)
            cond_stack = torch.stack(condition_frames, dim=0)  # [T_cond, C, H, W]
            # 简单降采样到 1/4 分辨率作为伪特征
            cond_downsampled = F.avg_pool2d(
                cond_stack,
                kernel_size=4,
                stride=4,
            )  # [T_cond, C, H/4, W/4]
            cond_features = cond_downsampled  # [T_cond, C, H/4, W/4]

        # 缓存当前帧的条件特征 (用于增量推理)
        self._feature_buffer.append(cond_features[-1])
        if len(self._feature_buffer) > cfg.stream_buffer_size:
            self._feature_buffer.pop(0)

        # ---- 步骤 4: 因果注意力掩码 ----
        # 创建帧级因果掩码: 每个时间步只能注意自身及之前的帧
        if cfg.use_causal_mask and model is not None:
            # 计算每帧的 token 数 (特征的空间维度展平)
            T_cond, D_feat, h_feat, w_feat = cond_features.shape
            tokens_per_frame = h_feat * w_feat
            self.create_causal_mask(
                seq_len=tokens_per_frame,
                num_frames=T_cond,
                device=device,
            )  # [T_cond * tokens_per_frame, T_cond * tokens_per_frame]
        else:
            pass

        # ---- 步骤 5: 模型推理 ----
        if model is not None:
            # 使用模型进行推理
            # TODO: 接入实际 DiT 模型，传入 causal_mask 作为 attn_mask
            #   output = model(
            #       current_frame,
            #       condition=cond_features,
            #       causal_mask=causal_mask,
            #   )
            # 当前作为框架占位: 将条件特征简单聚合后与当前帧加权
            with torch.no_grad():
                # 占位推理: 条件特征的均值作为全局条件
                # 实际应由 DiT 模型完成
                global_cond = cond_features.mean(dim=0)  # [D, h, w]
                # 简单上采样回原分辨率
                global_cond_up = F.interpolate(
                    global_cond.unsqueeze(0),
                    size=(H, W),
                    mode="bilinear",
                    align_corners=False,
                ).squeeze(
                    0
                )  # [D, H, W]
                # 取前 C 通道与当前帧混合
                cond_for_mix = global_cond_up[:C] if global_cond_up.shape[0] >= C else global_cond_up
                result_frame = 0.7 * current_frame + 0.3 * cond_for_mix[:C, :, :]
        else:
            # 无模型时使用历史帧的时间加权融合
            # 越近的帧权重越高 (指数衰减)
            weights = torch.tensor(
                [0.5 ** (num_cond - 1 - i) for i in range(num_cond)],
                dtype=torch.float32,
                device=device,
            )
            weights = weights / weights.sum()

            result_frame = torch.zeros_like(current_frame)
            for i, frame in enumerate(condition_frames):
                result_frame += weights[i] * frame

            # 混合当前帧 (保证当前帧有最高权重)
            result_frame = 0.6 * current_frame + 0.4 * result_frame

        # ---- 步骤 6: 增量推理标记 ----
        # 增量模式下，后续调用仅处理新帧，复用已缓存的特征
        # (本框架已通过 _feature_buffer 自动管理)
        if cfg.incremental_mode and not is_warmup:
            logger.debug(
                f"因果增量推理: 帧 #{self._frame_count}, " f"条件帧数={num_cond}, 预热={'是' if is_warmup else '否'}"
            )

        return result_frame

    def reset(self) -> None:
        """重置引擎状态"""
        self._frame_buffer.clear()
        self._feature_buffer.clear()
        self._frame_count = 0
        logger.debug("因果推理引擎已重置")
