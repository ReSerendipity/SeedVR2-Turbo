"""P3-c 响应契约：业务 JSON 成功响应统一带 success 布尔；错误统一信封；协议例外显式登记。

背景（2026-12-25 后端审查 P3-c）：
历史实现里部分路由返回 ``{success, data}`` 信封，部分直接返回裸 dict（history/settings/gpu 等）。
前端按裸字段消费（如 ``data.records``），直接改成信封会破坏既有契约；因此采用**增量收敛**：
所有业务 JSON 成功响应顶层统一带 ``success: true``（不改动既有字段），错误一律走统一信封。
探针（/ping、/health、/ready）、Prometheus /metrics、SSE 属协议特例，本测试显式锁定其形态。
"""

from __future__ import annotations

import pytest

from tests.conftest import csrf_post

# 业务 JSON 成功端点（GET）：200 响应顶层必须带 success=true
_BUSINESS_GET_ENDPOINTS = [
    "/api/system/settings",
    "/api/system/history",
    "/api/system/history/statistics",
    "/api/system/history/recycle",
    "/api/system/locales",
    "/api/system/model/status",
    "/api/system/gpu",
    "/api/system/gpu/recommend-params",
    "/api/system/metrics",
    "/api/system/tasks/center",
    "/api/ui/parameters",
    "/api/ui/preferences",
    "/api/ui/layout",
    "/api/ui/restore-preferences",
    "/api/downloads/status",
    "/api/downloads/catalog",
    "/api/downloads/progress",
    "/api/engine/list",
]


@pytest.mark.integration
class TestSuccessFlagContract:
    @pytest.mark.parametrize("path", _BUSINESS_GET_ENDPOINTS)
    def test_business_json_success_carries_success_true(self, test_app, path):
        resp = test_app.get(path)
        assert resp.status_code == 200, f"{path} 应返回 200，实际 {resp.status_code}: {resp.text[:200]}"
        body = resp.json()
        assert isinstance(body, dict)
        assert body.get("success") is True, f"{path} 成功响应缺少 success=true: keys={sorted(body)[:10]}"

    def test_post_success_responses_carry_success_true(self, test_app):
        from unittest.mock import AsyncMock

        # conftest 夹具只给 load/unload 配了返回值，switch 在用例内补一个同形 mock
        test_app.app.state.model_manager.switch_model = AsyncMock(return_value={"status": "ok", "message": "ok"})
        for path, payload in (
            ("/api/system/settings", {"seed": 42}),
            ("/api/system/model/load", {"size": "3b"}),
            ("/api/system/model/unload", {}),
            ("/api/system/model/switch", {"size": "3b"}),
        ):
            resp = csrf_post(test_app, path, json=payload)
            assert resp.status_code == 200, f"{path}: {resp.text[:200]}"
            assert resp.json().get("success") is True, f"{path} 成功响应缺少 success=true"


@pytest.mark.integration
class TestErrorEnvelopeContract:
    def test_unknown_api_route_uses_error_envelope(self, test_app):
        resp = test_app.get("/api/definitely-not-a-route")
        assert resp.status_code == 404
        body = resp.json()
        assert body["success"] is False
        assert set(body["error"]) >= {"code", "message", "detail"}
        assert body["error"]["code"] == "NOT_FOUND"

    def test_business_404_uses_error_envelope(self, test_app):
        resp = test_app.get("/api/restore/no-such-task-id/result")
        assert resp.status_code == 404
        body = resp.json()
        assert body["success"] is False
        assert body["error"]["code"] == "NOT_FOUND"
        assert body["error"]["message"]

    def test_validation_error_uses_error_envelope_without_echoing_input(self, test_app):
        resp = csrf_post(test_app, "/api/restore/batch", data={"task_type": "auto"})
        assert resp.status_code == 422
        body = resp.json()
        assert body["success"] is False
        assert body["error"]["code"] == "VALIDATION_ERROR"
        errors = body["error"]["detail"]["errors"]
        assert errors and all("input" not in item for item in errors)


class TestProtocolExceptions:
    """协议特例：探针 / Prometheus 指标 / SSE 不走业务 success 标识（显式锁定形态）。"""

    def test_ping_probe_keeps_response_model_shape(self, test_app):
        resp = test_app.get("/api/system/ping")
        assert resp.status_code == 200
        body = resp.json()
        assert set(body) == {"status", "version", "gpu_available"}

    def test_prometheus_metrics_is_text_exposition(self, test_app):
        resp = test_app.get("/metrics")
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith("text/plain")
        assert "seedvr2_uptime_seconds" in resp.text
