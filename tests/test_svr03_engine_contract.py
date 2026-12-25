# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""SVR-03：engine plugin contract 契约测试。"""

from __future__ import annotations

import asyncio

import pytest

from app.integrated_app.engines.engine_contract import (
    CONTRACT_VERSION,
    EnginePlugin,
    EngineValidation,
    validate_engine_plugin,
)


class _FakePlugin:
    name = "fake"

    def validate(self, config=None):
        return EngineValidation(ok=True)

    async def load(self, model_size="3b", device="auto", precision=None):
        return True

    async def infer(self, task, **kwargs):
        return {"task": task, **kwargs}

    async def unload(self):
        return True

    def capabilities(self):
        return {"tasks": ["image"]}


def test_fake_plugin_satisfies_contract():
    result = validate_engine_plugin(_FakePlugin())
    assert result.ok is True
    assert result.errors == ()
    assert isinstance(_FakePlugin(), EnginePlugin)


def test_missing_method_is_reported_not_raised():
    class Broken:
        name = "broken"

        def validate(self, config=None):
            return EngineValidation(ok=True)

    result = validate_engine_plugin(Broken())
    assert result.ok is False
    assert "missing method: load" in result.errors
    assert "missing method: infer" in result.errors


def test_seedvr2_engine_exposes_contract_and_dispatches_tasks(monkeypatch):
    from app.integrated_app.engines.seedvr2_engine import SeedVR2Engine

    engine = SeedVR2Engine.__new__(SeedVR2Engine)
    engine.config = {"model": {"models": {"3b": {}}, "default_model": "3b", "default_precision": "fp16"}}

    assert validate_engine_plugin(engine).ok is True
    assert engine.capabilities()["contract_version"] == CONTRACT_VERSION

    calls = []

    async def fake_image(**kwargs):
        calls.append(("image", kwargs))
        return "image-result"

    async def fake_video(**kwargs):
        calls.append(("video", kwargs))
        return "video-result"

    engine.infer_image = fake_image
    engine.infer_video = fake_video
    assert asyncio.run(engine.infer("image", path="a.png")) == "image-result"
    assert asyncio.run(engine.infer("video", path="a.mp4")) == "video-result"
    assert [c[0] for c in calls] == ["image", "video"]

    with pytest.raises(ValueError, match="unsupported task"):
        asyncio.run(engine.infer("audio"))


def test_seedvr2_validate_reports_empty_model_table():
    from app.integrated_app.engines.seedvr2_engine import SeedVR2Engine

    engine = SeedVR2Engine.__new__(SeedVR2Engine)
    engine.config = {}
    result = engine.validate()
    assert result.ok is False
    assert "model.models is empty" in result.errors
