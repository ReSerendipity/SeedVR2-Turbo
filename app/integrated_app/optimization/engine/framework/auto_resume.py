"""auto_resume：framework_engineering.py 拆分出的子模块（P3-b）。"""

import logging
import os
import time
from dataclasses import dataclass
from typing import Any

import torch

from ._common import _safe_torch_load

logger = logging.getLogger(__name__)


@dataclass
class CheckpointInfo:
    """检查点信息"""

    path: str
    epoch: int = 0
    step: int = 0
    file_size_mb: float = 0.0
    modified_time: float = 0.0


@dataclass
class AutoResumeConfig:
    """自动检查点恢复配置

    参考 BasicSR 的 auto_resume 机制:
    - 启动时自动检测最新的检查点
    - 支持按 epoch/step/时间排序
    - 恢复模型权重 + 优化器状态 + 训练步数
    - 可配置检查点搜索路径和匹配模式

    BasicSR 的 auto_resume 流程:
    1. 在 experiment_dir/models/ 下搜索 checkpoint_*.pth
    2. 按修改时间排序，取最新的
    3. 加载 model_state_dict + training_state
    4. 继续训练或推理
    """

    enabled: bool = True
    # 检查点搜索路径
    search_path: str = ""
    # 检查点文件匹配模式 (glob)
    pattern: str = "*.pth"
    # 排序方式: "time" | "epoch" | "step" | "name"
    sort_by: str = "time"
    # 是否恢复优化器状态 (训练时)
    restore_optimizer: bool = False
    # 是否恢复调度器状态
    restore_scheduler: bool = False
    # 最大保留检查点数量 (0 = 不限制)
    max_keep: int = 5
    # 检查点文件名前缀
    prefix: str = "checkpoint"


class AutoResumeManager:
    """自动检查点恢复管理器

    参考 BasicSR 的 auto_resume 机制:
    在启动时自动检测并恢复最新的检查点，实现断点续训/续推。

    对于 SeedVR2:
    - 推理场景: 恢复模型权重以继续中断的批量任务
    - 不涉及训练优化器恢复

    Usage:
        config = AutoResumeConfig(
            enabled=True,
            search_path="checkpoints/",
            pattern="seedvr2_*.pth",
        )
        manager = AutoResumeManager(config)

        # 查找最新检查点
        latest = manager.find_latest_checkpoint()

        # 恢复模型
        if latest:
            model = manager.resume(model, latest.path)
    """

    def __init__(self, config: AutoResumeConfig | None = None):
        self.config = config or AutoResumeConfig()

    def find_latest_checkpoint(self) -> CheckpointInfo | None:
        """查找最新的检查点

        参考 BasicSR 的搜索流程:
        1. 在搜索路径下匹配文件模式
        2. 按指定方式排序
        3. 返回最新的检查点信息

        Returns:
            CheckpointInfo 或 None (无检查点时)
        """
        if not self.config.enabled:
            logger.debug("auto_resume 已禁用")
            return None

        search_path = self.config.search_path
        if not search_path:
            logger.debug("未配置搜索路径，跳过检查点查找")
            return None

        if not os.path.isdir(search_path):
            logger.debug(f"搜索路径不存在: {search_path}")
            return None

        # 搜索匹配的文件
        import glob

        pattern = os.path.join(search_path, self.config.pattern)
        matches = glob.glob(pattern)

        if not matches:
            logger.debug(f"未找到检查点: {pattern}")
            return None

        # 排序
        checkpoints = [self._parse_checkpoint_info(p) for p in matches]
        checkpoints = [c for c in checkpoints if c is not None]

        if not checkpoints:
            return None

        sort_key = {
            "time": lambda c: c.modified_time,
            "epoch": lambda c: c.epoch,
            "step": lambda c: c.step,
            "name": lambda c: c.path,
        }.get(self.config.sort_by, lambda c: c.modified_time)

        checkpoints.sort(key=sort_key, reverse=True)
        latest = checkpoints[0]

        logger.info(f"找到最新检查点: {os.path.basename(latest.path)} " f"({latest.file_size_mb:.1f}MB)")
        return latest

    def resume(self, model: torch.nn.Module, checkpoint_path: str) -> torch.nn.Module:
        """从检查点恢复模型

        参考 BasicSR 的恢复流程:
        1. 加载 checkpoint 文件
        2. 提取 model_state_dict
        3. 加载到模型

        Args:
            model: 目标模型
            checkpoint_path: 检查点文件路径

        Returns:
            恢复后的模型
        """
        if not os.path.exists(checkpoint_path):
            logger.error(f"检查点不存在: {checkpoint_path}")
            return model

        logger.info(f"从检查点恢复: {checkpoint_path}")

        try:
            checkpoint = _safe_torch_load(
                checkpoint_path,
                map_location="cpu",
                allow_pickle_fallback=True,
                purpose="checkpoint-resume",
            )

            # 提取 state_dict
            if isinstance(checkpoint, dict):
                state_dict = checkpoint.get("state_dict", checkpoint.get("model_state_dict", checkpoint))
            else:
                state_dict = checkpoint

            # 加载到模型
            missing, unexpected = model.load_state_dict(state_dict, strict=False)

            if missing:
                logger.warning(f"缺失的键: {len(missing)} 个")
            if unexpected:
                logger.warning(f"意外的键: {len(unexpected)} 个")

            logger.info("检查点恢复成功")

        except Exception as e:
            logger.error(f"检查点恢复失败: {e}")

        return model

    def save_checkpoint(
        self,
        model: torch.nn.Module,
        save_path: str,
        metadata: dict[str, Any] | None = None,
    ) -> bool:
        """保存检查点

        Args:
            model: 模型
            save_path: 保存路径
            metadata: 额外的元数据

        Returns:
            是否保存成功
        """
        os.makedirs(os.path.dirname(save_path) or ".", exist_ok=True)

        checkpoint = {
            "state_dict": model.state_dict(),
            "timestamp": time.time(),
        }
        if metadata:
            checkpoint["metadata"] = metadata

        try:
            # nosemgrep: trailofbits.python.pickles-in-pytorch.pickles-in-pytorch - torch.save 为序列化（非反序列化），非 RCE 向量
            torch.save(checkpoint, save_path)
            logger.info(f"检查点已保存: {save_path}")
            return True
        except Exception as e:
            logger.error(f"检查点保存失败: {e}")
            return False

    def cleanup_old_checkpoints(self) -> int:
        """清理旧检查点 (保留最新 max_keep 个)

        Returns:
            删除的检查点数量
        """
        if self.config.max_keep <= 0:
            return 0

        import glob

        pattern = os.path.join(self.config.search_path, self.config.pattern)
        matches = glob.glob(pattern)

        if len(matches) <= self.config.max_keep:
            return 0

        # 按时间排序
        matches.sort(key=os.path.getmtime, reverse=True)
        to_delete = matches[self.config.max_keep :]

        deleted = 0
        for path in to_delete:
            try:
                os.remove(path)
                deleted += 1
                logger.debug(f"已删除旧检查点: {path}")
            except OSError as e:
                logger.warning(f"删除检查点失败: {path} - {e}")

        logger.info(f"已清理 {deleted} 个旧检查点")
        return deleted

    def _parse_checkpoint_info(self, path: str) -> CheckpointInfo | None:
        """解析检查点文件信息"""
        try:
            stat = os.stat(path)
            name = os.path.basename(path)

            # 尝试从文件名解析 epoch/step
            epoch = 0
            step = 0
            # 格式: checkpoint_epoch100_step5000.pth
            import re

            epoch_match = re.search(r"epoch(\d+)", name)
            step_match = re.search(r"step(\d+)", name)
            if epoch_match:
                epoch = int(epoch_match.group(1))
            if step_match:
                step = int(step_match.group(1))

            return CheckpointInfo(
                path=path,
                epoch=epoch,
                step=step,
                file_size_mb=stat.st_size / (1024 * 1024),
                modified_time=stat.st_mtime,
            )
        except OSError:
            return None


def create_auto_resume_manager(
    search_path: str = "checkpoints/",
    pattern: str = "*.pth",
) -> AutoResumeManager:
    """创建自动检查点恢复管理器"""
    return AutoResumeManager(
        AutoResumeConfig(
            search_path=search_path,
            pattern=pattern,
        )
    )
