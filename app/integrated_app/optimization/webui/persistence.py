"""persistence：webui_enhancement.py 拆分出的子模块（P3-b）。"""

import logging
import os
from dataclasses import dataclass, field
from typing import Any

import yaml

logger = logging.getLogger(__name__)


@dataclass
class UserPreferences:
    """用户偏好设置

    参考 Waifu2x-Extension-GUI 的设置持久化:
    将用户在 WebUI 中调整的参数偏好保存到 config.yaml，
    下次启动时自动恢复。

    持久化的设置包括:
    - 推理参数默认值 (分辨率、CFG Scale、步数等)
    - UI 偏好 (折叠面板状态、主题等)
    - 输出偏好 (格式、路径模板等)
    - 性能偏好 (BlockSwap 开关、VAE 分块大小等)
    """

    # 推理参数默认值
    default_resolution: int = 2048
    default_cfg_scale: float = 3.0
    default_steps: int = 20
    default_denoising_strength: float = 0.6
    default_sampler: str = "dpmpp_2m_sde"
    default_seed: int = -1  # -1 表示随机

    # UI 偏好
    accordion_expanded_groups: list[str] = field(default_factory=lambda: ["basic", "condition"])
    slider_comparison_enabled: bool = True
    step_execution_enabled: bool = False

    # 输出偏好
    output_format: str = "png"  # "png" | "jpg" | "webp"
    output_quality: int = 95  # jpg/webp 质量
    output_path_template: str = "{input_dir}/restored/{input_name}{ext}"

    # 性能偏好
    blockswap_enabled: bool = False
    blocks_to_swap: int = 0
    # VAE 分块编码偏好：作为修复页 encode_tiled 的默认值（解锁该参数组后可改）。
    # 语义与引擎侧对齐（成本治理 P1-3）：引擎 tiled VAE 默认开启且带
    # OOM 自动降档回退（_vae_pipeline.py），因此本偏好默认 True；
    # 历史 False 默认只是面板展示值、从未接入链路（死字段），2026-09-06 复活。
    vae_tiling_enabled: bool = True
    vae_tile_size: int = 512

    # 最近使用的模型路径
    recent_model_path: str = ""

    # 前端持久化字段（从修复页参数面板保存）
    default_model: str = "3b_fp16"
    default_vae: str = "ema_vae_fp16"
    default_color_correction: str = "lab"
    default_batch_size: int = 5
    default_max_resolution: int = 0

    # 修复页面：用户最后一次填写/修改的表单值（键为表单 name，值保留前端类型）
    # 前向兼容：from_dict/to_dict 会自然读写 unknown key 之外的已知字段；
    # 新增字段只需要在这里 + dataclass 里加即可，老配置自动缺省为默认空 dict。
    restore_form_values: dict[str, Any] = field(default_factory=dict)

    # 修复页面：上锁参数的解锁状态
    # 键 = 参数 name（例如 "swap_io_components"、"encode_tiled"），
    # 值 = True 表示用户已经解锁了这组参数，checkbox 允许勾选、不强制推荐值。
    restore_unlock_state: dict[str, bool] = field(default_factory=dict)

    # D7：修复页参数方案预设（单源迁到后端 restore-preferences），
    # 每个元素形如 {"name": str, "values": {<form_name>: value}}，上限 50 条。
    restore_presets: list[dict[str, Any]] = field(default_factory=list)

    # D7：用户「保存为默认设置」的整套表单值（与 restore_form_values 分离，
    # 默认设置用于重置/新会话基线；dict 浅 merge 语义同 restore_form_values）。
    restore_defaults: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        """转换为字典 (用于序列化)"""
        return {
            "default_resolution": self.default_resolution,
            "default_cfg_scale": self.default_cfg_scale,
            "default_steps": self.default_steps,
            "default_denoising_strength": self.default_denoising_strength,
            "default_sampler": self.default_sampler,
            "default_seed": self.default_seed,
            "accordion_expanded_groups": self.accordion_expanded_groups,
            "slider_comparison_enabled": self.slider_comparison_enabled,
            "step_execution_enabled": self.step_execution_enabled,
            "output_format": self.output_format,
            "output_quality": self.output_quality,
            "output_path_template": self.output_path_template,
            "blockswap_enabled": self.blockswap_enabled,
            "blocks_to_swap": self.blocks_to_swap,
            "vae_tiling_enabled": self.vae_tiling_enabled,
            "vae_tile_size": self.vae_tile_size,
            "recent_model_path": self.recent_model_path,
            "default_model": self.default_model,
            "default_vae": self.default_vae,
            "default_color_correction": self.default_color_correction,
            "default_batch_size": self.default_batch_size,
            "default_max_resolution": self.default_max_resolution,
            "restore_form_values": dict(self.restore_form_values or {}),
            "restore_unlock_state": dict(self.restore_unlock_state or {}),
            "restore_presets": [dict(p) for p in (self.restore_presets or []) if isinstance(p, dict)],
            "restore_defaults": dict(self.restore_defaults or {}),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "UserPreferences":
        """从字典创建 (用于反序列化)，未知字段安全忽略。"""
        prefs = cls()
        for key, value in data.items():
            if hasattr(prefs, key):
                # 对 dict 字段做一次拷贝 + 类型规范化 (保留 bool/int/str/None，过滤不可 JSON 序列化对象)
                if key in ("restore_form_values", "restore_unlock_state", "restore_defaults") and isinstance(
                    value, dict
                ):
                    setattr(prefs, key, dict(value))
                elif key == "restore_presets" and isinstance(value, list):
                    setattr(prefs, key, [dict(p) for p in value if isinstance(p, dict)])
                else:
                    setattr(prefs, key, value)
        # 兜底：老配置没有这些字段时，保证它们是可变空容器不是 None
        if not isinstance(prefs.restore_form_values, dict):
            prefs.restore_form_values = {}
        if not isinstance(prefs.restore_unlock_state, dict):
            prefs.restore_unlock_state = {}
        if not isinstance(prefs.restore_presets, list):
            prefs.restore_presets = []
        if not isinstance(prefs.restore_defaults, dict):
            prefs.restore_defaults = {}
        return prefs


class SettingsPersistence:
    """设置持久化管理器

    参考 Waifu2x-Extension-GUI 的设置保存/加载:
    将用户偏好保存到 config.yaml 的 user_preferences 段，
    支持读取、保存和重置操作。

    约束: 与项目现有 config.yaml 集成，不覆盖其他配置段。

    Usage:
        persistence = SettingsPersistence(config_path="config.yaml")

        # 加载用户偏好
        prefs = persistence.load()

        # 修改并保存
        prefs.default_cfg_scale = 5.0
        persistence.save(prefs)

        # 重置为默认
        persistence.reset()
    """

    # config.yaml 中的偏好设置段键名
    PREFERENCES_KEY = "user_preferences"

    def __init__(self, config_path: str | None = None):
        """初始化设置持久化管理器

        Args:
            config_path: config.yaml 路径，None 则使用项目默认路径
        """
        if config_path is None:
            # 默认路径: 项目根目录/config.yaml
            project_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
            config_path = os.path.join(project_root, "config.yaml")

        self._config_path = config_path
        self._prefs: UserPreferences | None = None
        logger.debug(f"设置持久化管理器已初始化: {config_path}")

    def load(self) -> UserPreferences:
        """从 config.yaml 加载用户偏好

        Returns:
            UserPreferences 实例 (加载失败时返回默认值)
        """
        if not os.path.exists(self._config_path):
            logger.debug(f"配置文件不存在，使用默认偏好: {self._config_path}")
            self._prefs = UserPreferences()
            return self._prefs

        try:
            with open(self._config_path, encoding="utf-8") as f:
                config = yaml.safe_load(f) or {}

            prefs_data = config.get(self.PREFERENCES_KEY, {})
            if prefs_data:
                self._prefs = UserPreferences.from_dict(prefs_data)
                logger.info(f"用户偏好已加载: {len(prefs_data)} 项设置")
            else:
                self._prefs = UserPreferences()
                logger.debug("配置文件中无用户偏好段，使用默认值")

        except Exception as e:
            logger.warning(f"加载用户偏好失败: {e}，使用默认值")
            self._prefs = UserPreferences()

        return self._prefs

    def save(self, prefs: UserPreferences) -> bool:
        """保存用户偏好到 config.yaml

        只更新 user_preferences 段，不影响其他配置。

        Args:
            prefs: 要保存的用户偏好

        Returns:
            是否保存成功
        """
        try:
            # 读取现有配置
            config: dict[str, Any] = {}
            if os.path.exists(self._config_path):
                with open(self._config_path, encoding="utf-8") as f:
                    config = yaml.safe_load(f) or {}

            # 更新偏好段
            config[self.PREFERENCES_KEY] = prefs.to_dict()

            # 写回文件
            with open(self._config_path, "w", encoding="utf-8") as f:
                yaml.dump(config, f, default_flow_style=False, allow_unicode=True)

            self._prefs = prefs
            logger.info(f"用户偏好已保存: {self._config_path}")
            return True

        except Exception as e:
            logger.error(f"保存用户偏好失败: {e}")
            return False

    def reset(self) -> UserPreferences:
        """重置用户偏好为默认值

        Returns:
            重置后的默认偏好
        """
        self._prefs = UserPreferences()
        self.save(self._prefs)
        logger.info("用户偏好已重置为默认值")
        return self._prefs

    @property
    def current(self) -> UserPreferences:
        """获取当前偏好 (未加载则自动加载)"""
        if self._prefs is None:
            return self.load()
        return self._prefs

    # ------------------------------------------------------------------
    # Restore 页面参数快速存取（深 merge，保证前向兼容）
    # ------------------------------------------------------------------
    def get_restore_form_values(self) -> tuple[dict[str, Any], dict[str, bool]]:
        """加载修复页的用户自定义表单值和解锁状态。

        Returns:
            (form_values: dict, unlock_state: dict) 两个字典的元组。
            加载失败时返回两个空 dict，不会抛异常。
        """
        try:
            prefs = self.load()
        except Exception as e:  # noqa: BLE001
            logger.debug(f"加载修复页偏好失败，回退空值: {e}")
            return {}, {}
        values = dict(prefs.restore_form_values) if isinstance(prefs.restore_form_values, dict) else {}
        unlocks = dict(prefs.restore_unlock_state) if isinstance(prefs.restore_unlock_state, dict) else {}
        return values, unlocks

    def patch_restore_form_values(
        self,
        values: dict[str, Any] | None = None,
        unlock_state: dict[str, bool] | None = None,
    ) -> tuple[dict[str, Any], dict[str, bool]]:
        """增量合并保存修复页表单值 + 解锁状态。

        与直接 setattr 再 save 不同：对两个 dict 做浅 merge，
        保证前端一次只传"变更了的字段"时不会把其它字段清空。

        Args:
            values: 要合并进 restore_form_values 的 {name: value} 字典；None 表示不更新。
            unlock_state: 要合并进 restore_unlock_state 的 {name: bool} 字典；None 表示不更新。

        Returns:
            保存后 (form_values, unlock_state) 的当前完整快照。
            失败时返回 (加载到的原值或空dict, 加载到的原值或空dict)。
        """
        try:
            prefs = self.load()
        except Exception as e:  # noqa: BLE001
            logger.debug(f"patch 前加载偏好失败: {e}")
            return {}, {}

        if not isinstance(prefs.restore_form_values, dict):
            prefs.restore_form_values = {}
        if not isinstance(prefs.restore_unlock_state, dict):
            prefs.restore_unlock_state = {}

        if isinstance(values, dict):
            # 过滤明显不可能合法的 name（含路径/超短/超长），纵深防御：
            cleaned: dict[str, Any] = {}
            for k, v in values.items():
                if not isinstance(k, str) or not k or len(k) > 64:
                    continue
                # 值只保留 JSON 可序列化的基础类型，禁止嵌套 dict 写入
                if v is None or isinstance(v, (bool, int, float, str)):
                    cleaned[k] = v
            prefs.restore_form_values.update(cleaned)

        if isinstance(unlock_state, dict):
            cleaned_unlocks: dict[str, bool] = {}
            for k, v in unlock_state.items():
                if not isinstance(k, str) or not k or len(k) > 64:
                    continue
                cleaned_unlocks[k] = bool(v)
            prefs.restore_unlock_state.update(cleaned_unlocks)

        ok = self.save(prefs)
        if not ok:
            logger.warning("patch_restore_form_values 保存失败，返回未写入的内存快照")
        return (
            dict(prefs.restore_form_values),
            dict(prefs.restore_unlock_state),
        )

    # ------------------------------------------------------------------
    # D7：参数方案预设与默认设置的后端单源存取
    # ------------------------------------------------------------------
    def get_restore_presets(self) -> list[dict[str, Any]]:
        """返回已保存的参数方案预设列表（每项 {"name", "values"}）。"""
        try:
            prefs = self.load()
            return [dict(p) for p in (prefs.restore_presets or []) if isinstance(p, dict)]
        except Exception as e:  # noqa: BLE001
            logger.debug("加载参数预设失败: %s", e)
            return []

    def set_restore_presets(self, presets: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """整体替换参数方案预设列表（上限 50 条，清洗 name/values）。"""
        cleaned: list[dict[str, Any]] = []
        for item in (presets or [])[:50]:
            if not isinstance(item, dict):
                continue
            name = item.get("name")
            values = item.get("values")
            if not isinstance(name, str) or not name.strip() or len(name) > 80:
                continue
            if not isinstance(values, dict):
                continue
            safe_vals = {
                k: v
                for k, v in values.items()
                if isinstance(k, str) and k and len(k) <= 64 and (v is None or isinstance(v, (bool, int, float, str)))
            }
            cleaned.append({"name": name.strip(), "values": safe_vals})
        prefs = self.load()
        prefs.restore_presets = cleaned
        if not self.save(prefs):
            logger.warning("保存参数预设失败")
        return [dict(p) for p in cleaned]

    def get_restore_defaults(self) -> dict[str, Any]:
        """返回「保存为默认设置」的表单值快照。"""
        try:
            return dict(self.load().restore_defaults or {})
        except Exception as e:  # noqa: BLE001
            logger.debug("加载默认设置失败: %s", e)
            return {}

    def patch_restore_defaults(self, values: dict[str, Any] | None = None, replace: bool = False) -> dict[str, Any]:
        """增量合并或整体替换默认设置（浅 merge，键/值白名单同表单值）。"""
        prefs = self.load()
        cleaned = {
            k: v
            for k, v in (values or {}).items()
            if isinstance(k, str) and k and len(k) <= 64 and (v is None or isinstance(v, (bool, int, float, str)))
        }
        if replace:
            prefs.restore_defaults = cleaned
        else:
            if not isinstance(prefs.restore_defaults, dict):
                prefs.restore_defaults = {}
            prefs.restore_defaults.update(cleaned)
        if not self.save(prefs):
            logger.warning("保存默认设置失败")
        return dict(prefs.restore_defaults)
