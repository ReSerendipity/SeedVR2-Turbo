"""accordion：webui_enhancement.py 拆分出的子模块（P3-b）。"""

import logging
from dataclasses import dataclass, field

logger = logging.getLogger(__name__)


@dataclass
class AccordionGroup:
    """折叠面板分组

    参考 DiffBIR 的三组折叠面板设计:
    - Basic: 基础参数 (分辨率、种子、采样器等)
    - Condition: 条件控制参数 (CFG Scale、引导、提示词等)
    - Sampler: 采样器参数 (步数、调度器、去噪强度等)

    每组可独立展开/折叠，减少界面信息过载。
    """

    id: str
    name: str
    description: str = ""
    default_expanded: bool = True
    priority: int = 0  # 显示顺序，数字越小越靠前
    param_ids: list[str] = field(default_factory=list)


class AccordionLayoutManager:
    """折叠面板布局管理器

    参考 DiffBIR 的 Accordion 分组设计模式:
    将参数按功能分组，每组可折叠，减少界面复杂度。
    默认三组: Basic / Condition / Sampler。

    Usage:
        manager = AccordionLayoutManager()

        # 使用默认分组
        groups = manager.get_layout()

        # 自定义分组
        manager.add_group(AccordionGroup(
            id="custom", name="自定义参数", default_expanded=False, priority=10,
        ))

        # 按布局顺序获取所有分组
        layout = manager.get_layout()
    """

    def __init__(self):
        self._groups: dict[str, AccordionGroup] = {}
        self._setup_default_groups()

    def _setup_default_groups(self):
        """设置默认三组折叠面板 (DiffBIR 风格)"""
        self.add_group(
            AccordionGroup(
                id="basic",
                name="基本设置",
                description="分辨率、种子等基础参数",
                default_expanded=True,
                priority=0,
            )
        )
        self.add_group(
            AccordionGroup(
                id="condition",
                name="条件控制",
                description="CFG Scale、引导强度、提示词等条件参数",
                default_expanded=True,
                priority=1,
            )
        )
        self.add_group(
            AccordionGroup(
                id="sampler",
                name="采样器",
                description="采样步数、调度器、去噪强度等采样参数",
                default_expanded=False,
                priority=2,
            )
        )

    def add_group(self, group: AccordionGroup):
        """添加折叠面板分组"""
        self._groups[group.id] = group
        logger.debug(f"折叠面板分组已添加: {group.name} (优先级={group.priority})")

    def remove_group(self, group_id: str) -> bool:
        """移除折叠面板分组"""
        if group_id in self._groups:
            del self._groups[group_id]
            return True
        return False

    def get_group(self, group_id: str) -> AccordionGroup | None:
        """获取指定分组"""
        return self._groups.get(group_id)

    def get_layout(self) -> list[AccordionGroup]:
        """获取按优先级排序的布局"""
        return sorted(self._groups.values(), key=lambda g: g.priority)

    def assign_param(self, group_id: str, param_id: str) -> bool:
        """将参数分配到指定分组

        Args:
            group_id: 分组ID
            param_id: 参数ID

        Returns:
            是否成功分配
        """
        group = self._groups.get(group_id)
        if group is None:
            logger.warning(f"分组不存在: {group_id}")
            return False
        if param_id not in group.param_ids:
            group.param_ids.append(param_id)
        return True
