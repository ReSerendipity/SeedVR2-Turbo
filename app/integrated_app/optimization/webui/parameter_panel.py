"""parameter_panel：webui_enhancement.py 拆分出的子模块（P3-b）。"""

import logging
from dataclasses import dataclass, field
from typing import Any

logger = logging.getLogger(__name__)


@dataclass
class ParameterDefinition:
    """参数定义

    参考 clarity-upscaler 的参数面板设计:
    每个参数有明确的类型、范围、默认值和联动关系。
    """

    id: str
    name: str
    param_type: str  # "slider" | "number" | "select" | "checkbox" | "text"
    default: Any = None
    min_value: float | None = None
    max_value: float | None = None
    step: float | None = None
    choices: list[str] | None = None
    description: str = ""
    group: str = "basic"
    # 是否为高级参数 (默认折叠)
    advanced: bool = False


@dataclass
class ParameterComboRule:
    """参数组合规则

    参考 clarity-upscaler 的 CFG Scale / Randomness / Denoising Strength 组合设计:
    - 三者之间存在最优组合区间
    - 不同任务类型推荐不同参数组合
    - 参数变化时实时提示推荐值

    典型组合:
    - 照片修复: CFG=3.0, Randomness=0.3, Denoising=0.6
    - 艺术增强: CFG=5.0, Randomness=0.7, Denoising=0.8
    - 轻度去噪: CFG=2.0, Randomness=0.1, Denoising=0.3
    """

    name: str
    description: str
    preset_values: dict[str, Any]
    # 推荐的参数范围约束
    recommended_ranges: dict[str, tuple[float, float]] = field(default_factory=dict)
    # 适用场景描述
    use_case: str = ""


class ParameterPanelOptimizer:
    """参数面板优化器

    参考 clarity-upscaler 的参数面板组合设计:
    - 定义参数间的联动规则
    - 提供预设组合 (Preset)
    - 根据参数值实时推荐最优组合

    Usage:
        optimizer = ParameterPanelOptimizer()

        # 添加参数定义
        optimizer.add_param(ParameterDefinition(
            id="cfg_scale", name="CFG Scale", param_type="slider",
            default=3.0, min_value=1.0, max_value=10.0, step=0.5,
        ))

        # 添加预设组合
        optimizer.add_preset(ParameterComboRule(
            name="照片修复", description="适合真实照片修复",
            preset_values={"cfg_scale": 3.0, "denoising_strength": 0.6},
            recommended_ranges={"cfg_scale": (2.0, 5.0), "denoising_strength": (0.4, 0.8)},
            use_case="真实照片修复",
        ))

        # 获取推荐组合
        recommendations = optimizer.get_recommendations(cfg_scale=3.0)
    """

    def __init__(self):
        self._params: dict[str, ParameterDefinition] = {}
        self._presets: list[ParameterComboRule] = []

    def add_param(self, param: ParameterDefinition):
        """添加参数定义"""
        self._params[param.id] = param
        logger.debug(f"参数已注册: {param.id} ({param.name})")

    def add_preset(self, preset: ParameterComboRule):
        """添加预设组合"""
        self._presets.append(preset)
        logger.debug(f"预设已添加: {preset.name}")

    def get_param(self, param_id: str) -> ParameterDefinition | None:
        """获取参数定义"""
        return self._params.get(param_id)

    def get_all_params(self) -> list[ParameterDefinition]:
        """获取所有参数定义"""
        return list(self._params.values())

    def get_presets(self) -> list[ParameterComboRule]:
        """获取所有预设组合"""
        return list(self._presets)

    def get_recommendations(self, **current_values) -> list[dict[str, Any]]:
        """根据当前参数值获取推荐预设

        Args:
            **current_values: 当前参数值

        Returns:
            匹配度排序的推荐列表
        """
        recommendations = []
        for preset in self._presets:
            # 计算当前值与预设值的匹配度
            match_score = 0.0
            total_params = 0
            for key, preset_val in preset.preset_values.items():
                if key in current_values:
                    current_val = current_values[key]
                    if isinstance(current_val, (int, float)) and isinstance(preset_val, (int, float)):
                        # 数值参数: 距离越近匹配度越高
                        param_def = self._params.get(key)
                        if param_def and param_def.min_value is not None and param_def.max_value is not None:
                            range_size = param_def.max_value - param_def.min_value
                            if range_size > 0:
                                distance = abs(current_val - preset_val) / range_size
                                match_score += 1.0 - min(distance, 1.0)
                                total_params += 1
                    elif current_val == preset_val:
                        match_score += 1.0
                        total_params += 1

            if total_params > 0:
                match_ratio = match_score / total_params
            else:
                match_ratio = 0.0

            recommendations.append(
                {
                    "preset": preset,
                    "match_score": round(match_ratio, 3),
                    "use_case": preset.use_case,
                }
            )

        recommendations.sort(key=lambda x: x["match_score"], reverse=True)
        return recommendations

    def validate_values(self, values: dict[str, Any]) -> dict[str, list[str]]:
        """验证参数值是否在合法范围内

        Args:
            values: 参数值字典

        Returns:
            参数ID到错误信息列表的映射
        """
        errors: dict[str, list[str]] = {}
        for key, value in values.items():
            param = self._params.get(key)
            if param is None:
                continue
            param_errors = []
            if param.min_value is not None and isinstance(value, (int, float)) and value < param.min_value:
                param_errors.append(f"值 {value} 小于最小值 {param.min_value}")
            if param.max_value is not None and isinstance(value, (int, float)) and value > param.max_value:
                param_errors.append(f"值 {value} 大于最大值 {param.max_value}")
            if param.choices is not None and value not in param.choices:
                param_errors.append(f"值 '{value}' 不在可选范围 {param.choices} 中")
            if param_errors:
                errors[key] = param_errors
        return errors
