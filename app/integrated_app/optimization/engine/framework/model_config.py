"""model_config：framework_engineering.py 拆分出的子模块（P3-b）。"""

import logging
from dataclasses import dataclass, field
from typing import Any

logger = logging.getLogger(__name__)


@dataclass
class ModelConfig:
    """模型配置描述

    参考 DiffBIR 的 OmegaConf + instantiate_from_config 模式:
    使用配置字典描述模型的类路径和初始化参数，
    运行时根据配置动态实例化模型。

    DiffBIR 的配置格式:
    model:
      target: models.ir_model.IRModel
      params:
        inp_size: 512
        encoder: ...
        decoder: ...

    instantiate_from_config(config.model) -> IRModel(inp_size=512, ...)
    """

    # 模型类的完整导入路径
    target: str
    # 模型初始化参数
    params: dict[str, Any] = field(default_factory=dict)
    # 可选的描述信息
    description: str = ""


class ConfigDrivenInstantiator:
    """配置驱动模型实例化

    参考 DiffBIR 的 OmegaConf + instantiate_from_config:
    根据配置字典中的 target 路径和 params 参数，
    动态导入并实例化模型类。

    Usage:
        instantiator = ConfigDrivenInstantiator()

        # 从配置字典实例化
        config = {
            "target": "app.integrated_app.engines.seedvr2_engine.SeedVR2Engine",
            "params": {"model_path": "/path/to/model"},
        }
        model = instantiator.instantiate(config)

        # 从 YAML 配置实例化
        config = yaml_config["model"]
        model = instantiator.instantiate(config)
    """

    # 已解析的类缓存
    _class_cache: dict[str, type] = {}

    def instantiate(self, config: dict[str, Any] | ModelConfig, **extra_params) -> Any:
        """根据配置实例化对象

        参考 DiffBIR 的 instantiate_from_config:
        1. 从 config["target"] 获取类路径
        2. 动态导入该类
        3. 使用 config["params"] 初始化

        Args:
            config: 配置字典或 ModelConfig 对象
            **extra_params: 额外的初始化参数 (覆盖 config.params)

        Returns:
            实例化的对象

        Raises:
            ValueError: 配置中缺少 target
            ImportError: 类路径无法导入
        """
        # 统一为字典
        if isinstance(config, ModelConfig):
            config_dict = {"target": config.target, "params": config.params}
        else:
            config_dict = config

        target = config_dict.get("target")
        if not target:
            raise ValueError("配置中缺少 'target' 字段 (类导入路径)")

        params = config_dict.get("params", {})
        params.update(extra_params)

        # 查找或导入类
        cls = self._resolve_class(target)

        # 实例化
        try:
            instance = cls(**params)
            logger.info(f"配置驱动实例化成功: {target}")
            return instance
        except Exception as e:
            logger.error(f"实例化失败: {target} - {e}")
            raise

    def _resolve_class(self, class_path: str) -> type:
        """解析类路径为类对象

        Args:
            class_path: 完整的类导入路径 (e.g., "module.submodule.ClassName")

        Returns:
            类对象
        """
        # 检查缓存
        if class_path in self._class_cache:
            return self._class_cache[class_path]

        # 拆分模块路径和类名
        parts = class_path.rsplit(".", 1)
        if len(parts) != 2:
            raise ImportError(f"无效的类路径: {class_path}")

        module_path, class_name = parts

        try:
            import importlib

            module = importlib.import_module(module_path)
            cls = getattr(module, class_name)
        except (ImportError, AttributeError) as e:
            raise ImportError(f"无法导入类 {class_path}: {e}") from e

        # 缓存
        self._class_cache[class_path] = cls
        return cls

    def describe_config(self, instance: Any) -> ModelConfig:
        """从实例反向生成配置描述

        Args:
            instance: 要描述的实例

        Returns:
            ModelConfig 描述
        """
        cls = type(instance)
        target = f"{cls.__module__}.{cls.__name__}"

        # 尝试提取初始化参数
        params = {}
        if hasattr(instance, "__init__"):
            import inspect

            sig = inspect.signature(instance.__init__)
            for name, _param in sig.parameters.items():
                if name == "self":
                    continue
                if hasattr(instance, name):
                    value = getattr(instance, name)
                    # 只序列化基本类型
                    if isinstance(value, (int, float, str, bool, type(None))):
                        params[name] = value

        return ModelConfig(target=target, params=params)
