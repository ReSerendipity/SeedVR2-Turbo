"""SVR-07：优化模块稳定/实验分层与默认门禁。"""

from __future__ import annotations

import importlib

import pytest

from app.integrated_app.optimization import registry


def test_stable_modules_are_always_available(monkeypatch):
    monkeypatch.delenv(registry.ENV_FLAG, raising=False)
    assert registry.tier_of("webui_enhancement") == "stable"
    assert registry.is_enabled("webui_enhancement") is True
    assert registry.is_enabled("roadmap") is True


def test_experimental_modules_are_disabled_by_default(monkeypatch):
    monkeypatch.delenv(registry.ENV_FLAG, raising=False)
    assert registry.tier_of("dit_optimization") == "experimental"
    assert registry.is_enabled("dit_optimization") is False
    assert registry.experimental_enabled() is False

    opt = importlib.import_module("app.integrated_app.optimization")
    with pytest.raises(AttributeError, match="默认关闭"):
        _ = opt.dit_optimization

    snap = registry.snapshot()
    assert snap["experimental_enabled"] is False
    locked = [item for item in snap["experimental"] if not item["enabled"]]
    assert {item["name"] for item in locked} == set(registry.EXPERIMENTAL_MODULES)


def test_experimental_modules_unlock_with_env_and_require_enabled(monkeypatch):
    monkeypatch.setenv(registry.ENV_FLAG, "1")
    assert registry.experimental_enabled() is True
    assert registry.is_enabled("dit_optimization") is True
    assert registry.is_enabled("unknown") is False
    registry.require_enabled("dit_optimization")

    monkeypatch.setenv(registry.ENV_FLAG, "0")
    with pytest.raises(RuntimeError, match="默认关闭"):
        registry.require_enabled("dit_optimization")


def test_module_names_filter_by_tier():
    assert set(registry.module_names("stable")) == set(registry.STABLE_MODULES)
    assert set(registry.module_names("experimental")) == set(registry.EXPERIMENTAL_MODULES)
    assert set(registry.module_names()) == set(registry.ALL_MODULES)
