"""metadata：framework_engineering.py 拆分出的子模块（P3-b）。"""

import logging
import os
from dataclasses import dataclass, field
from typing import Any

import torch

from ._common import _safe_torch_load

logger = logging.getLogger(__name__)


@dataclass
class ModelMetadata:
    """模型自描述元数据

    参考 waifu2x 的 w2nn* 属性模式:
    在模型文件中嵌入自描述属性，推理时自动读取并适配。

    waifu2x 的 w2nn 属性:
    - w2nn_model_arch: 模型架构标识 (e.g., "upconv_7", "vgg_7")
    - w2nn_offset: 输出偏移量
    - w2nn_scale: 放大倍率
    - w2nn_channels: 通道数

    推理时的自动适配:
    1. 加载模型时检查 w2nn 属性
    2. 根据 arch 选择对应的推理路径
    3. 根据 scale/channels 自动配置前后处理
    """

    # 模型架构标识
    architecture: str = ""
    # 模型版本
    version: str = ""
    # 支持的放大倍率
    scale_factor: float = 1.0
    # 输入通道数
    input_channels: int = 3
    # 输出通道数
    output_channels: int = 3
    # 输入偏移 (waifu2x offset 概念)
    offset: int = 0
    # 最大输入分辨率 (0 = 无限制)
    max_input_resolution: int = 0
    # 模型描述
    description: str = ""
    # 自定义扩展属性
    extra: dict[str, Any] = field(default_factory=dict)

    # 属性前缀 (参考 waifu2x 的 w2nn 命名)
    ATTRIBUTE_PREFIX = "seedvr2_"

    def to_state_dict_extras(self) -> dict[str, Any]:
        """将元数据导出为 state_dict 附加项

        在保存模型时，将元数据作为顶层键嵌入 state_dict:
        {
            "seedvr2_architecture": "dit",
            "seedvr2_version": "1.0",
            "seedvr2_scale_factor": 1.0,
            ...
        }
        """
        extras = {}
        prefix = self.ATTRIBUTE_PREFIX

        extras[f"{prefix}architecture"] = self.architecture
        extras[f"{prefix}version"] = self.version
        extras[f"{prefix}scale_factor"] = self.scale_factor
        extras[f"{prefix}input_channels"] = self.input_channels
        extras[f"{prefix}output_channels"] = self.output_channels
        extras[f"{prefix}offset"] = self.offset
        extras[f"{prefix}max_input_resolution"] = self.max_input_resolution
        extras[f"{prefix}description"] = self.description

        for key, value in self.extra.items():
            extras[f"{prefix}{key}"] = value

        return extras

    @classmethod
    def from_state_dict(cls, state_dict: dict[str, Any]) -> "ModelMetadata":
        """从 state_dict 中提取元数据

        Args:
            state_dict: 模型的 state_dict

        Returns:
            ModelMetadata 实例
        """
        prefix = cls.ATTRIBUTE_PREFIX
        metadata = cls()

        for key, value in state_dict.items():
            if key.startswith(prefix):
                attr_name = key[len(prefix) :]
                if hasattr(metadata, attr_name):
                    try:
                        setattr(metadata, attr_name, value)
                    except (TypeError, AttributeError):
                        metadata.extra[attr_name] = value
                else:
                    metadata.extra[attr_name] = value

        return metadata


class ModelSelfDescriptor:
    """模型自描述管理器

    参考 waifu2x 的 w2nn* 模式:
    在模型保存时嵌入自描述属性，加载时自动读取并适配。

    Usage:
        descriptor = ModelSelfDescriptor()

        # 保存时嵌入元数据
        metadata = ModelMetadata(
            architecture="dit",
            version="1.0",
            scale_factor=1.0,
            input_channels=3,
        )
        descriptor.save_with_metadata(model, metadata, "model.pth")

        # 加载时自动读取
        model, metadata = descriptor.load_with_metadata(model, "model.pth")

        # 根据 metadata 自动适配
        if metadata.architecture == "dit":
            # 使用 DiT 推理路径
            pass
    """

    def save_with_metadata(
        self,
        model: torch.nn.Module,
        metadata: ModelMetadata,
        path: str,
    ) -> bool:
        """保存模型并嵌入自描述元数据

        Args:
            model: 要保存的模型
            metadata: 模型元数据
            path: 保存路径

        Returns:
            是否保存成功
        """
        try:
            state_dict = model.state_dict()
            extras = metadata.to_state_dict_extras()
            state_dict.update(extras)

            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            torch.save(state_dict, path)

            logger.info(f"模型已保存 (含 {len(extras)} 项自描述属性): {path}")
            return True

        except Exception as e:
            logger.error(f"模型保存失败: {e}")
            return False

    def load_with_metadata(
        self,
        model: torch.nn.Module,
        path: str,
        strict: bool = False,
    ) -> tuple[torch.nn.Module, ModelMetadata | None]:
        """加载模型并提取自描述元数据

        Args:
            model: 目标模型
            path: 检查点路径
            strict: 是否严格匹配 state_dict 键

        Returns:
            (模型, 元数据) 元组
        """
        try:
            state_dict = _safe_torch_load(
                path,
                map_location="cpu",
                allow_pickle_fallback=True,
                purpose="model-self-descriptor-metadata",
            )

            # 提取元数据
            metadata = ModelMetadata.from_state_dict(state_dict)

            # 从 state_dict 中移除元数据键，避免加载到模型参数
            prefix = ModelMetadata.ATTRIBUTE_PREFIX
            clean_state_dict = {k: v for k, v in state_dict.items() if not k.startswith(prefix)}

            # 加载模型权重
            missing, unexpected = model.load_state_dict(clean_state_dict, strict=strict)

            if metadata.architecture:
                logger.info(
                    f"模型自描述: arch={metadata.architecture}, "
                    f"version={metadata.version}, "
                    f"scale={metadata.scale_factor}"
                )

            return model, metadata

        except Exception as e:
            logger.error(f"模型加载失败: {e}")
            return model, None

    def inspect_metadata(self, path: str) -> ModelMetadata | None:
        """检查模型文件的元数据 (不加载模型权重)

        Args:
            path: 模型文件路径

        Returns:
            ModelMetadata 或 None
        """
        try:
            state_dict = _safe_torch_load(
                path,
                map_location="cpu",
                allow_pickle_fallback=True,
                purpose="metadata-inspection",
            )
            return ModelMetadata.from_state_dict(state_dict)
        except Exception as e:
            logger.error(f"元数据检查失败: {e}")
            return None


def create_model_descriptor() -> ModelSelfDescriptor:
    """创建模型自描述管理器"""
    return ModelSelfDescriptor()
