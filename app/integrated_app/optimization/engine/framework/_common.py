"""_common：framework_engineering.py 拆分出的子模块（P3-b）。"""

import logging
from typing import Any

import torch

logger = logging.getLogger(__name__)


def _safe_torch_load(
    path: str,
    map_location: str = "cpu",
    *,
    allow_pickle_fallback: bool = False,
    purpose: str = "model",
) -> Any:
    """安全的 torch.load 包装器，优先使用 weights_only=True 防御 pickle RCE。

    安全策略:
        1. 首选 weights_only=True (只允许 Tensor/基本类型容器，无任意 Python 对象反序列化)
        2. 若加载失败且 allow_pickle_fallback=True，回退到 weights_only=False 并记录
           严重安全警告 - 仅当加载包含非 Tensor 元数据的遗留 checkpoint 时才需要回退
        3. 回退前记录告警日志，提醒用户模型文件来源不受信时存在 RCE 风险

    Args:
        path: 模型/checkpoint 文件路径
        map_location: 设备映射，默认 "cpu"
        allow_pickle_fallback: 是否允许在 weights_only 失败后回退到 pickle 模式
        purpose: 用于告警消息的描述性标签 ("checkpoint" / "metadata" / etc.)

    Returns:
        加载后的 state_dict / checkpoint 对象

    Security Note:
        CWE-502: pickle 反序列化可能导致任意代码执行。weights_only=True 强制
        torch 使用受限 unpickler，仅允许 Tensor、基本数值类型、字符串、list/dict/tuple
        等安全容器。仅当确定模型文件来源 100% 可信时才启用 pickle 回退。
    """
    # Step 1: 安全模式优先
    try:
        # nosemgrep: trailofbits.python.pickles-in-pytorch.pickles-in-pytorch - 安全包装器 Step1：weights_only=True 受限 unpickler
        return torch.load(path, map_location=map_location, weights_only=True)
    except Exception as safe_err:
        if not allow_pickle_fallback:
            logger.error(
                f"[SECURITY] {purpose} 安全加载(weights_only=True)失败: {safe_err}. "
                f"拒绝回退到 pickle 模式。请将模型转换为 safetensors 格式或使用可信来源的 weights_only 兼容格式。"
            )
            raise

    # Step 2: 仅显式允许时才回退，记录严重安全告警
    logger.warning(
        f"[SECURITY CRITICAL] {purpose} 正在使用 pickle 模式 (weights_only=False) 加载: {path}\n"
        f"    这可能导致任意代码执行 (CWE-502)。请确保该文件来源 100% 可信。\n"
        f"    建议: 迁移到 safetensors 格式以彻底消除 pickle 风险。"
    )
    # nosemgrep: trailofbits.python.pickles-in-pytorch.pickles-in-pytorch - allow_pickle_fallback 门控回退（默认 False），回退前已打 [SECURITY CRITICAL] 日志
    return torch.load(path, map_location=map_location, weights_only=False)
