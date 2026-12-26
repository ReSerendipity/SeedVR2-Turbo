"""factories：webui_enhancement.py 拆分出的子模块（P3-b）。"""

from .configs import WebUIDesignReference
from .file_list import FileListManager
from .parameter_panel import ParameterComboRule, ParameterDefinition, ParameterPanelOptimizer


def create_default_webui_reference() -> WebUIDesignReference:
    """创建默认 WebUI 设计参考"""
    return WebUIDesignReference()


def create_default_file_list_manager() -> FileListManager:
    """创建默认文件列表管理器"""
    return FileListManager()


def create_default_parameter_panel() -> ParameterPanelOptimizer:
    """创建默认参数面板优化器 (含 SeedVR2 预设)"""
    optimizer = ParameterPanelOptimizer()

    # 注册 SeedVR2 核心参数
    optimizer.add_param(
        ParameterDefinition(
            id="cfg_scale",
            name="CFG Scale",
            param_type="slider",
            default=3.0,
            min_value=1.0,
            max_value=10.0,
            step=0.5,
            description="Classifier-Free Guidance 缩放系数",
            group="condition",
        )
    )
    optimizer.add_param(
        ParameterDefinition(
            id="denoising_strength",
            name="去噪强度",
            param_type="slider",
            default=0.6,
            min_value=0.1,
            max_value=1.0,
            step=0.05,
            description="去噪强度，越高修复越激进",
            group="sampler",
        )
    )
    optimizer.add_param(
        ParameterDefinition(
            id="steps",
            name="采样步数",
            param_type="slider",
            default=20,
            min_value=5,
            max_value=100,
            step=1,
            description="扩散采样步数",
            group="sampler",
        )
    )
    optimizer.add_param(
        ParameterDefinition(
            id="resolution",
            name="目标分辨率",
            param_type="number",
            default=2048,
            min_value=512,
            max_value=8192,
            step=256,
            description="输出目标分辨率 (长边)",
            group="basic",
        )
    )
    optimizer.add_param(
        ParameterDefinition(
            id="seed",
            name="随机种子",
            param_type="number",
            default=-1,
            description="-1 为随机种子",
            group="basic",
        )
    )

    # 添加预设组合
    optimizer.add_preset(
        ParameterComboRule(
            name="照片修复",
            description="适合真实照片修复，保留细节",
            preset_values={"cfg_scale": 3.0, "denoising_strength": 0.6, "steps": 20},
            recommended_ranges={"cfg_scale": (2.0, 5.0), "denoising_strength": (0.4, 0.8)},
            use_case="真实照片修复",
        )
    )
    optimizer.add_preset(
        ParameterComboRule(
            name="艺术增强",
            description="更强的创造力，适合艺术化处理",
            preset_values={"cfg_scale": 5.0, "denoising_strength": 0.8, "steps": 30},
            recommended_ranges={"cfg_scale": (4.0, 8.0), "denoising_strength": (0.6, 1.0)},
            use_case="艺术化增强",
        )
    )
    optimizer.add_preset(
        ParameterComboRule(
            name="轻度去噪",
            description="最小干预，保持原始风格",
            preset_values={"cfg_scale": 2.0, "denoising_strength": 0.3, "steps": 15},
            recommended_ranges={"cfg_scale": (1.5, 3.0), "denoising_strength": (0.1, 0.4)},
            use_case="轻度去噪/风格保留",
        )
    )

    return optimizer
