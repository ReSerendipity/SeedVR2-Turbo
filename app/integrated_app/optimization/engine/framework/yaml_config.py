"""yaml_config：framework_engineering.py 拆分出的子模块（P3-b）。"""

import copy
import logging
import os
from dataclasses import dataclass
from typing import Any

import yaml

logger = logging.getLogger(__name__)


@dataclass
class YAMLConfigOptions:
    """YAML 配置选项

    参考 BasicSR 的配置系统设计:
    - YAML 文件定义所有配置项
    - CLI 参数可覆盖 YAML 中的值
    - 支持嵌套键路径 (e.g., "model.cfg_scale=5.0")
    - 支持配置继承 (base_config + override)

    BasicSR 的配置层次:
    1. 默认值 (代码中定义)
    2. base YAML (通用基础配置)
    3. override YAML (任务特定配置)
    4. CLI 参数 (运行时覆盖)

    优先级: CLI > override YAML > base YAML > 代码默认值
    """

    # 基础配置文件路径
    base_config_path: str = ""
    # 覆盖配置文件路径
    override_config_path: str = ""
    # CLI 参数列表 (None 表示从 sys.argv 解析)
    cli_args: list[str] | None = None
    # 是否允许未知 CLI 参数 (与其他 argparse 结合时需要)
    allow_unknown_args: bool = True
    # 嵌套键分隔符
    key_separator: str = "."


class YAMLConfigManager:
    """YAML 配置管理器

    参考 BasicSR 的 YAML 配置驱动 + CLI 覆盖:
    支持多层级配置合并，CLI 参数可覆盖 YAML 中的任意值。

    Usage:
        manager = YAMLConfigManager(YAMLConfigOptions(
            base_config_path="configs/default.yaml",
            override_config_path="configs/override.yaml",
        ))

        config = manager.load()
        # config = {"model": {"cfg_scale": 3.0, "steps": 20}, ...}

        # CLI 覆盖: --model.cfg_scale 5.0 --model.steps 30
        config = manager.load_with_cli_overrides()
    """

    def __init__(self, options: YAMLConfigOptions | None = None):
        self.options = options or YAMLConfigOptions()
        self._config: dict[str, Any] = {}

    def load(self) -> dict[str, Any]:
        """加载并合并配置

        合并顺序: base YAML -> override YAML -> 代码默认值

        Returns:
            合并后的配置字典
        """
        config: dict[str, Any] = {}

        # 1. 加载基础配置
        if self.options.base_config_path and os.path.exists(self.options.base_config_path):
            base = self._load_yaml(self.options.base_config_path)
            config = self._deep_merge(config, base)
            logger.debug(f"基础配置已加载: {self.options.base_config_path}")

        # 2. 加载覆盖配置
        if self.options.override_config_path and os.path.exists(self.options.override_config_path):
            override = self._load_yaml(self.options.override_config_path)
            config = self._deep_merge(config, override)
            logger.debug(f"覆盖配置已加载: {self.options.override_config_path}")

        self._config = config
        return copy.deepcopy(config)

    def load_with_cli_overrides(self) -> dict[str, Any]:
        """加载配置并应用 CLI 覆盖

        CLI 覆盖格式 (参考 BasicSR):
        --key.subkey value
        例如: --model.cfg_scale 5.0 --model.steps 30

        Returns:
            合并后的配置字典
        """
        config = self.load()

        # 解析 CLI 参数
        cli_overrides = self._parse_cli_overrides()
        if cli_overrides:
            config = self._apply_overrides(config, cli_overrides)
            logger.info(f"CLI 覆盖已应用: {len(cli_overrides)} 项")

        self._config = config
        return copy.deepcopy(config)

    def get(self, key_path: str, default: Any = None) -> Any:
        """获取配置值 (支持嵌套键路径)

        Args:
            key_path: 点分隔的键路径 (e.g., "model.cfg_scale")
            default: 键不存在时的默认值

        Returns:
            配置值
        """
        keys = key_path.split(self.options.key_separator)
        value = self._config
        for key in keys:
            if isinstance(value, dict) and key in value:
                value = value[key]
            else:
                return default
        return value

    def set(self, key_path: str, value: Any):
        """设置配置值 (支持嵌套键路径)

        Args:
            key_path: 点分隔的键路径
            value: 要设置的值
        """
        keys = key_path.split(self.options.key_separator)
        config = self._config
        for key in keys[:-1]:
            if key not in config or not isinstance(config[key], dict):
                config[key] = {}
            config = config[key]
        config[keys[-1]] = value

    def save(self, path: str):
        """保存配置到 YAML 文件

        Args:
            path: 目标文件路径
        """
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            yaml.dump(self._config, f, default_flow_style=False, allow_unicode=True)
        logger.info(f"配置已保存: {path}")

    def _load_yaml(self, path: str) -> dict[str, Any]:
        """加载 YAML 文件"""
        with open(path, encoding="utf-8") as f:
            data = yaml.safe_load(f)
        return data if isinstance(data, dict) else {}

    def _deep_merge(self, base: dict, override: dict) -> dict:
        """深度合并两个字典 (override 覆盖 base)"""
        result = copy.deepcopy(base)
        for key, value in override.items():
            if key in result and isinstance(result[key], dict) and isinstance(value, dict):
                result[key] = self._deep_merge(result[key], value)
            else:
                result[key] = copy.deepcopy(value)
        return result

    def _parse_cli_overrides(self) -> dict[str, str]:
        """解析 CLI 覆盖参数

        格式: --key.path value
        以 -- 开头的参数被视为覆盖项，下一个参数为其值。

        Returns:
            键路径到值的映射
        """
        overrides: dict[str, str] = {}

        # 获取参数列表
        args = self.options.cli_args
        if args is None:
            import sys

            args = sys.argv[1:]

        i = 0
        while i < len(args):
            arg = args[i]
            if arg.startswith("--"):
                key = arg[2:]  # 去掉 "--"
                if i + 1 < len(args) and not args[i + 1].startswith("--"):
                    overrides[key] = args[i + 1]
                    i += 2
                else:
                    # 布尔标志
                    overrides[key] = "true"
                    i += 1
            else:
                i += 1

        return overrides

    def _apply_overrides(self, config: dict, overrides: dict[str, str]) -> dict:
        """将 CLI 覆盖应用到配置"""
        for key_path, value_str in overrides.items():
            # 尝试推断值的类型
            value = self._infer_type(value_str)
            self._set_nested(config, key_path, value)
            logger.debug(f"CLI 覆盖: {key_path} = {value}")
        return config

    def _set_nested(self, config: dict, key_path: str, value: Any):
        """设置嵌套字典值"""
        keys = key_path.split(self.options.key_separator)
        current = config
        for key in keys[:-1]:
            if key not in current or not isinstance(current[key], dict):
                current[key] = {}
            current = current[key]
        current[keys[-1]] = value

    @staticmethod
    def _infer_type(value_str: str) -> Any:
        """推断字符串值的类型"""
        if value_str.lower() == "true":
            return True
        if value_str.lower() == "false":
            return False
        if value_str.lower() == "none":
            return None
        try:
            return int(value_str)
        except ValueError:
            pass
        try:
            return float(value_str)
        except ValueError:
            pass
        return value_str

    @property
    def config(self) -> dict[str, Any]:
        """获取当前配置"""
        return copy.deepcopy(self._config)


def create_default_config_manager(
    config_path: str = "config.yaml",
) -> YAMLConfigManager:
    """创建默认 YAML 配置管理器"""
    return YAMLConfigManager(YAMLConfigOptions(base_config_path=config_path))
