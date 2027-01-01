"""hydra：framework_engineering.py 拆分出的子模块（P3-b）。"""

import logging
import os
from dataclasses import dataclass, field
from typing import Any

from .yaml_config import YAMLConfigManager

logger = logging.getLogger(__name__)


@dataclass
class HydraConfig:
    """Hydra 配置管理选项

    参考 Fast-SRGAN 的 Hydra 集成:
    - YAML 配置文件定义所有参数
    - CLI 覆盖支持 (key=value 格式)
    - 配置组 (config groups) 和默认组合
    - 多运行 (multirun) 扫描参数空间

    Hydra 的核心概念:
    - config_path: 配置文件目录
    - config_name: 主配置文件名
    - overrides: CLI 覆盖参数

    与 BasicSR YAML 配置的区别:
    - BasicSR: 手写 YAML 解析 + CLI
    - Hydra: 框架级配置管理，支持组合和多运行
    """

    # 配置文件目录
    config_path: str = "configs"
    # 主配置文件名 (不含 .yaml)
    config_name: str = "config"
    # CLI 覆盖参数
    overrides: list[str] = field(default_factory=list)
    # 是否使用 Hydra 的多运行模式
    multirun: bool = False
    # 多运行参数 (参数扫描范围)
    sweep_params: dict[str, list[Any]] = field(default_factory=dict)


class HydraStyleConfigManager:
    """Hydra 风格配置管理器

    参考 Fast-SRGAN 的 Hydra 配置管理:
    提供类似 Hydra 的配置管理能力，但不引入 Hydra 依赖。

    支持特性:
    - YAML 配置文件加载
    - CLI key=value 覆盖
    - 配置组合 (base + override)
    - 参数验证

    注意: 此为 Hydra 风格的轻量实现。
    完整的 Hydra 功能 (multirun, config groups, instantiate)
    请直接使用 hydra-core 包。

    Usage:
        manager = HydraStyleConfigManager(HydraConfig(
            config_path="configs",
            config_name="default",
            overrides=["model.cfg_scale=5.0", "model.steps=30"],
        ))

        config = manager.load()
    """

    def __init__(self, config: HydraConfig | None = None):
        self.config = config or HydraConfig()
        self._yaml_config = YAMLConfigManager()

    def load(self) -> dict[str, Any]:
        """加载并合并配置

        流程:
        1. 加载主配置文件
        2. 应用 CLI 覆盖 (key=value 格式)
        3. 返回合并后的配置

        Returns:
            合并后的配置字典
        """
        # 加载主配置
        main_config_path = os.path.join(
            self.config.config_path,
            f"{self.config.config_name}.yaml",
        )

        config: dict[str, Any] = {}
        if os.path.exists(main_config_path):
            config = self._yaml_config._load_yaml(main_config_path)
            logger.debug(f"主配置已加载: {main_config_path}")

        # 应用覆盖
        for override in self.config.overrides:
            config = self._apply_override(config, override)

        if self.config.overrides:
            logger.info(f"已应用 {len(self.config.overrides)} 项覆盖")

        return config

    def _apply_override(self, config: dict, override: str) -> dict:
        """应用单条覆盖 (key=value 格式)

        Hydra 的覆盖格式:
        - key=value: 设置值
        - key=null: 设置为 None
        - key=[1,2,3]: 设置为列表
        - +key=value: 添加新键
        - ~key: 删除键

        Args:
            config: 当前配置
            override: 覆盖字符串

        Returns:
            更新后的配置
        """
        # 解析覆盖
        add_new = override.startswith("+")
        delete = override.startswith("~")

        if add_new:
            override = override[1:]
        if delete:
            override = override[1:]

        if "=" in override:
            key_path, value_str = override.split("=", 1)
            value = self._parse_override_value(value_str)

            if delete:
                self._delete_nested(config, key_path)
            else:
                self._yaml_config._set_nested(config, key_path, value)
                logger.debug(f"覆盖: {key_path} = {value}")
        elif delete:
            self._delete_nested(config, override)

        return config

    def _parse_override_value(self, value_str: str) -> Any:
        """解析覆盖值"""
        if value_str == "null":
            return None
        if value_str == "true":
            return True
        if value_str == "false":
            return False
        # 列表格式: [1,2,3]
        if value_str.startswith("[") and value_str.endswith("]"):
            try:
                import ast

                return ast.literal_eval(value_str)
            except (ValueError, SyntaxError):
                pass
        # 尝试数值
        try:
            return int(value_str)
        except ValueError:
            pass
        try:
            return float(value_str)
        except ValueError:
            pass
        return value_str

    def _delete_nested(self, config: dict, key_path: str):
        """删除嵌套键"""
        keys = key_path.split(".")
        current = config
        for key in keys[:-1]:
            if key in current and isinstance(current[key], dict):
                current = current[key]
            else:
                return
        current.pop(keys[-1], None)

    def generate_multirun_configs(self) -> list[dict[str, Any]]:
        """生成多运行配置 (参数扫描)

        参考 Hydra 的 multirun 模式:
        对 sweep_params 中的参数进行笛卡尔积扫描，
        生成多个配置实例。

        Returns:
            配置字典列表
        """
        if not self.config.sweep_params:
            return [self.load()]

        import itertools

        # 构建参数组合
        keys = list(self.config.sweep_params.keys())
        values = list(self.config.sweep_params.values())
        combinations = list(itertools.product(*values))

        configs = []
        for combo in combinations:
            config = self.load()
            for key, value in zip(keys, combo, strict=False):
                self._yaml_config._set_nested(config, key, value)
            configs.append(config)

        logger.info(f"多运行: {len(configs)} 个配置组合")
        return configs
