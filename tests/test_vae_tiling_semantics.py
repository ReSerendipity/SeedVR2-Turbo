#!/usr/bin/env python3
"""VAE tiling 语义统一测试（成本治理 P1-3）。

覆盖评估报告改进建议 #4 的验收标准：
- 偏好默认与引擎对齐：UserPreferences.vae_tiling_enabled 默认 True
  （引擎 tiled VAE 默认开启 + OOM 自动回退），且旧配置显式 false 仍被尊重；
- config.yaml 的 user_preferences.vae_tiling_enabled 与代码默认一致；
- 模板哨兵：sv-param-check label 全部正确闭合（历史上 6 处缺 `>` 导致
  checkbox 被 HTML 解析器吞进属性，锁定/偏好链路实际由 hidden input 承担）；
- 死字段复活哨兵：legacy 偏好迁移包含 vae_tiling_enabled → encode_tiled；
- i18n：档位提示 key 在五语言 locales/*.json 中齐备。

所属项目：SeedVR2 (SeedVR2 视频/图像修复工具)
"""

from pathlib import Path

import yaml

PROJECT_ROOT = Path(__file__).resolve().parents[1]
RESTORE_HTML = PROJECT_ROOT / "app" / "integrated_app" / "templates" / "restore.html"
RESTORE_PARTIALS = PROJECT_ROOT / "app" / "integrated_app" / "templates" / "partials"
RESTORE_JS = PROJECT_ROOT / "app" / "integrated_app" / "static" / "js" / "pages" / "restore-page.js"
APP_JS = PROJECT_ROOT / "app" / "integrated_app" / "static" / "js" / "app.js"
CONFIG_YAML = PROJECT_ROOT / "config.yaml"


def _restore_markup() -> str:
    """E4 后 restore.html 拆为 partials/restore-*.html；DOM 哨兵需扫描拼接后的完整标记。"""
    parts = [RESTORE_HTML, *sorted(RESTORE_PARTIALS.glob("restore-*.html"))]
    return "\n".join(p.read_text(encoding="utf-8") for p in parts)


class TestPreferenceEngineAlignment:
    def test_default_prefers_tiling_true(self):
        from app.integrated_app.optimization.webui_enhancement import UserPreferences

        assert (
            UserPreferences().vae_tiling_enabled is True
        ), "偏好默认应与引擎一致（引擎 tiled VAE 默认开启 + OOM 回退）"

    def test_from_dict_respects_explicit_false(self):
        from app.integrated_app.optimization.webui_enhancement import UserPreferences

        prefs = UserPreferences.from_dict({"vae_tiling_enabled": False})
        assert prefs.vae_tiling_enabled is False, "旧配置显式关闭仍应生效（用户选择优先）"

    def test_config_yaml_matches_default(self):
        cfg = yaml.safe_load(CONFIG_YAML.read_text(encoding="utf-8"))
        assert cfg["user_preferences"]["vae_tiling_enabled"] is True


class TestTemplateSentinels:
    def test_param_check_labels_are_closed(self):
        """回归哨兵：label 缺 '>' 会让 HTML 解析器把 checkbox 吞进属性（E4 后扫描 restore.html + partials）。"""
        unclosed = [
            lineno
            for lineno, line in enumerate(_restore_markup().splitlines(), start=1)
            if 'sv-param-check" data-tooltip' in line and not line.rstrip().endswith(">")
        ]
        assert unclosed == [], f"以下行的 sv-param-check label 未闭合: {unclosed}"

    def test_legacy_vae_tiling_pref_migrated(self):
        js = RESTORE_JS.read_text(encoding="utf-8")
        assert "legacy.vae_tiling_enabled" in js, "死偏好字段必须在 legacy 迁移中映射到表单 encode_tiled"

    def test_tier_hint_element_and_loader_exist(self):
        html = RESTORE_HTML.read_text(encoding="utf-8")
        markup = _restore_markup()
        js = RESTORE_JS.read_text(encoding="utf-8")
        assert "/static/js/pages/restore-page.js" in html, "模板必须加载外置工作台脚本"
        assert 'id="vaeTilingTierHint"' in markup
        assert "_showVaeTilingTierHint" in js


class TestI18nSentinels:
    def test_tier_hint_key_present_in_all_locales(self):
        """B7 单源化后提示词只在 locales/*.json；五语（含 zh-TW）均须解析为非空文案。"""
        import json

        locales_dir = PROJECT_ROOT / "app" / "integrated_app" / "locales"
        for lang in ("zh", "zh-TW", "en", "ja", "fr"):
            data = json.loads((locales_dir / f"{lang}.json").read_text(encoding="utf-8"))
            value = data.get("restore", {}).get("vae_tiling_tier_hint")
            assert isinstance(value, str) and value.strip(), f"{lang}.json 缺少 restore.vae_tiling_tier_hint"
