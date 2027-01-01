"""configs：webui_enhancement.py 拆分出的子模块（P3-b）。"""

import logging
from dataclasses import dataclass, field
from typing import Any

logger = logging.getLogger(__name__)


@dataclass
class StepExecutionConfig:
    """逐步执行配置

    参考 SUPIR 的 step-by-step 执行模式:
    将复杂推理流程拆分为可独立触发、可中断的步骤，
    用户可在每步之间检查中间结果并调整参数。

    SUPIR 的核心设计:
    - Step 1: Load Image (加载输入)
    - Step 2: Stage 1 - Restoration (粗修复)
    - Step 3: Stage 2 - Enhancement (精细增强)
    - 每步可独立执行，支持"执行到此步"的交互模式

    SeedVR2 对应步骤:
    - Step 1: Load/Input (加载输入图片/视频)
    - Step 2: Preprocess (预处理: 分帧/缩放/颜色空间转换)
    - Step 3: Restore (DiT 推理修复)
    - Step 4: Postprocess (后处理: 合帧/颜色校正)
    - Step 5: Output (输出保存)
    """

    enabled: bool = True
    # 步骤定义列表
    steps: list[dict[str, Any]] = field(
        default_factory=lambda: [
            {"id": "load", "name": "加载输入", "description": "加载图片或视频文件"},
            {"id": "preprocess", "name": "预处理", "description": "分帧、缩放、颜色空间转换"},
            {"id": "restore", "name": "推理修复", "description": "DiT 模型推理"},
            {"id": "postprocess", "name": "后处理", "description": "合帧、颜色校正"},
            {"id": "output", "name": "输出保存", "description": "保存修复结果"},
        ]
    )
    # 是否允许从任意步骤重新开始
    allow_restart_from_any_step: bool = True
    # 是否在每步完成后自动暂停等待用户确认
    pause_between_steps: bool = False


@dataclass
class ParameterPanelConfig:
    """参数面板配置

    参考 SUPIR 的参数面板设计:
    - 主要参数突出显示，次要参数折叠
    - 参数分组排列，逻辑清晰
    - 实时参数预览/提示
    - 参数间的联动与约束 (如 resolution 限制 denoising_strength)

    SUPIR 的面板结构:
    - Sampling Settings: 采样步数、CFG Scale、sampler
    - Stage 2 Settings: edition/starting/ending 控制图像风格
    - Restoration Settings: restoration fix 控制修复程度
    """

    # 参数分组定义
    groups: list[dict[str, Any]] = field(
        default_factory=lambda: [
            {
                "id": "basic",
                "name": "基本设置",
                "priority": 0,
                "default_expanded": True,
                "params": ["resolution", "seed", "sampler"],
            },
            {
                "id": "sampling",
                "name": "采样设置",
                "priority": 1,
                "default_expanded": True,
                "params": ["cfg_scale", "steps", "denoising_strength"],
            },
            {
                "id": "advanced",
                "name": "高级设置",
                "priority": 2,
                "default_expanded": False,
                "params": ["restoration_guidance", "blockswap", "vae_tiling"],
            },
        ]
    )
    # 参数间的联动约束 (参数A变化时影响参数B的范围)
    constraints: list[dict[str, Any]] = field(
        default_factory=lambda: [
            {
                "source": "resolution",
                "target": "denoising_strength",
                "rule": "resolution > 2048 时建议 denoising_strength >= 0.5",
            },
            {
                "source": "blockswap",
                "target": "steps",
                "rule": "blockswap 启用时建议 steps <= 30 以避免超时",
            },
        ]
    )


@dataclass
class SliderComparisonConfig:
    """滑块对比 UI 配置

    参考 SUPIR 的 Before/After 滑块对比设计:
    - 同一视图中拖动滑块对比修复前后
    - 支持水平/垂直分割线
    - 支持缩放查看细节
    - 适配图片和视频帧

    典型实现: Gradio ImageSlider / ImageComparison 组件
    """

    enabled: bool = True
    # 分割线方向: "horizontal" | "vertical"
    direction: str = "horizontal"
    # 默认分割位置 (0.0-1.0)
    default_position: float = 0.5
    # 是否支持缩放
    zoom_enabled: bool = True
    # 标签
    before_label: str = "修复前"
    after_label: str = "修复后"


class WebUIDesignReference:
    """Gradio WebUI 设计参考集合

    整合 SUPIR 风格的 WebUI 设计模式，作为前端实现的参考。

    Usage:
        ref = WebUIDesignReference()
        step_config = ref.step_execution
        panel_config = ref.parameter_panel
        slider_config = ref.slider_comparison
    """

    def __init__(
        self,
        step_execution: StepExecutionConfig | None = None,
        parameter_panel: ParameterPanelConfig | None = None,
        slider_comparison: SliderComparisonConfig | None = None,
    ):
        self.step_execution = step_execution or StepExecutionConfig()
        self.parameter_panel = parameter_panel or ParameterPanelConfig()
        self.slider_comparison = slider_comparison or SliderComparisonConfig()
        logger.debug("WebUI 设计参考已初始化")
