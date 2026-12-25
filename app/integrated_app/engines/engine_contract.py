# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""SVR-03：SeedVR2 引擎插件契约。

契约把“可插拔引擎”的最小面固定为五项：

``validate``
    静态校验配置/环境，不加载权重、不分配显存。返回结构化结果。
``load``
    异步加载（或仅登记）模型；成功返回 True。
``infer``
    按任务类型分派推理；图像/视频/批量由实现方决定。
``unload``
    释放模型与显存，幂等。
``capabilities``
    声明支持的设备、精度、任务与可选特性，供路由/UI 做能力发现。

该契约故意不依赖具体引擎类型，内置 ``SeedVR2Engine`` 与第三方插件均按同一
方式被 ``validate_engine_plugin`` 检查。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable

CONTRACT_VERSION = "engine-plugin/1"
REQUIRED_METHODS = ("validate", "load", "infer", "unload", "capabilities")


@dataclass(frozen=True)
class EngineValidation:
    """``validate`` 的结构化结果。"""

    ok: bool
    errors: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()
    normalized: dict[str, Any] = field(default_factory=dict)
    contract_version: str = CONTRACT_VERSION

    def as_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "errors": list(self.errors),
            "warnings": list(self.warnings),
            "normalized": dict(self.normalized),
            "contract_version": self.contract_version,
        }


@runtime_checkable
class EnginePlugin(Protocol):
    """引擎插件最小协议（结构类型，无需继承）。"""

    name: str

    def validate(self, config: dict[str, Any] | None = None) -> EngineValidation: ...

    async def load(self, model_size: str = "3b", device: str = "auto", precision: str | None = None) -> bool: ...

    async def infer(self, task: str, **kwargs: Any) -> Any: ...

    async def unload(self) -> bool: ...

    def capabilities(self) -> dict[str, Any]: ...


def validate_engine_plugin(candidate: Any) -> EngineValidation:
    """检查对象是否满足契约；不调用其方法，不触发加载。"""

    errors: list[str] = []
    warnings: list[str] = []
    for method in REQUIRED_METHODS:
        if not callable(getattr(candidate, method, None)):
            errors.append(f"missing method: {method}")
    if not getattr(candidate, "name", None):
        errors.append("missing attribute: name")
    if errors:
        return EngineValidation(ok=False, errors=tuple(errors), warnings=tuple(warnings))

    # Protocol 的 runtime_checkable 只校验属性存在，这里额外确认 infer 为协程函数，
    # 避免同步实现被误注册后在事件循环里阻塞。
    import inspect

    if not inspect.iscoroutinefunction(candidate.infer):
        warnings.append("infer is not async; it may block the event loop")
    return EngineValidation(ok=True, errors=(), warnings=tuple(warnings))


__all__ = [
    "CONTRACT_VERSION",
    "REQUIRED_METHODS",
    "EnginePlugin",
    "EngineValidation",
    "validate_engine_plugin",
]
