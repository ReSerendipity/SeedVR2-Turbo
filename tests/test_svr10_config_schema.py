"""SVR-10：非法配置启动前报错、预设档位可用。"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.integrated_app.config import load_config

ROOT = Path(__file__).resolve().parents[1]


def test_invalid_config_raises_instead_of_silent_fallback(tmp_path):
    bad = tmp_path / "bad.yaml"
    bad.write_text("server:\n  port: 99999\n", encoding="utf-8")
    with pytest.raises(ValidationError):
        load_config(str(bad))
    # 显式 strict=False 才允许旧诊断行为
    assert load_config(str(bad), strict=False)["server"]["port"] == 99999


def test_each_preset_validates():
    presets = sorted((ROOT / "configs" / "presets").glob("*.yaml"))
    assert {p.stem for p in presets} >= {"balanced-12gb", "low-vram-8gb", "quality-24gb"}
    for preset in presets:
        completed = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "config_tool.py"), "--preset", preset.stem],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        assert completed.returncode == 0, completed.stderr
