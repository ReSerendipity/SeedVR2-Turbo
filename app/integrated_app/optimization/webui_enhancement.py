"""webui_enhancement.py — 兼容门面（P3-b 拆分后仅做再导出）。

实现已按类簇拆分到同目录子包 ``webui/``（每个子模块 <= 400 行），本文件保留原导入路径：
``from ...webui_enhancement import X`` 与 ``EngineRegistry``/``optimization.registry`` 的模块路径均不变。
"""

from .webui import (  # noqa: F401 — 兼容再导出
    AccordionGroup,
    AccordionLayoutManager,
    DropResult,
    DropTarget,
    FileDropHandler,
    FileItem,
    FileItemStatus,
    FileListManager,
    FileListProgress,
    ParameterComboRule,
    ParameterDefinition,
    ParameterPanelConfig,
    ParameterPanelOptimizer,
    SettingsPersistence,
    SliderComparisonConfig,
    StepExecutionConfig,
    UserPreferences,
    WebUIDesignReference,
    create_default_file_list_manager,
    create_default_parameter_panel,
    create_default_webui_reference,
)

__all__ = [
    "StepExecutionConfig",
    "ParameterPanelConfig",
    "SliderComparisonConfig",
    "WebUIDesignReference",
    "FileItemStatus",
    "FileItem",
    "FileListProgress",
    "FileListManager",
    "ParameterDefinition",
    "ParameterComboRule",
    "ParameterPanelOptimizer",
    "AccordionGroup",
    "AccordionLayoutManager",
    "UserPreferences",
    "SettingsPersistence",
    "DropTarget",
    "DropResult",
    "FileDropHandler",
    "create_default_webui_reference",
    "create_default_file_list_manager",
    "create_default_parameter_panel",
]
