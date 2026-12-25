"""P1-6 / P1-8 回归：CORS 最外层、BasicAuth 预检放行、可信代理 IP、回环白名单一致。

背景（2026-12-25 后端审查）：
- P1-6：CORS 中间件注册最早 = 最内层 → CSRF/BasicAuth/RateLimit 直接产生的错误
  响应无 CORS 头；开启 BasicAuth 时浏览器 OPTIONS 预检被 401 拦截；
- P1-8：BasicAuth 在反代后只认代理 IP（封禁连坐），shutdown 回环白名单缺
  ``::ffff:127.0.0.1``。
"""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.testclient import TestClient

from app.integrated_app.middleware.basic_auth import BasicAuthMiddleware
from app.integrated_app.middleware.rate_limit import resolve_client_ip
from app.integrated_app.middleware.security_headers import SecurityHeadersMiddleware

ORIGIN = "http://localhost:3000"


def _build_app(*, auth: bool) -> FastAPI:
    """按生产顺序装配最小中间件栈：CORS 最后注册（最外层），BasicAuth 在内层。"""
    app = FastAPI()

    @app.get("/api/x")
    async def x():  # noqa: ANN202
        return {"ok": True}

    if auth:
        app.add_middleware(BasicAuthMiddleware, username="u", password="p")
    app.add_middleware(SecurityHeadersMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[ORIGIN],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    return app


class TestCorsOutermost:
    def test_create_app_registers_cors_as_outermost(self, test_app):
        """create_app 的中间件栈里 CORS 必须是最后注册（user_middleware[0] = 最外层）。"""
        classes = [m.cls.__name__ for m in test_app.app.user_middleware]
        # Starlette add_middleware 每次 insert(0)：列表首项 = 最后注册 = 最外层
        assert classes[0] == "CORSMiddleware", f"CORS 应位于最外层，实际栈（外→内）: {classes}"

    def test_preflight_passes_through_basic_auth(self):
        client = TestClient(_build_app(auth=True))
        resp = client.options(
            "/api/x",
            headers={
                "Origin": ORIGIN,
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "authorization",
            },
        )
        assert resp.status_code == 200, resp.text
        assert resp.headers.get("access-control-allow-origin") == ORIGIN

    def test_auth_401_still_carries_cors_headers(self):
        """内层中间件直接产生的 401 也必须带 CORS 头（CORS 在最外层才成立）。"""
        client = TestClient(_build_app(auth=True))
        resp = client.get("/api/x", headers={"Origin": ORIGIN})
        assert resp.status_code == 401
        assert resp.headers.get("access-control-allow-origin") == ORIGIN
        assert resp.headers.get("www-authenticate", "").startswith("Basic")


class TestBasicAuthOptionsPassThrough:
    def test_options_skips_credential_check(self):
        seen = {}

        async def inner(scope, receive, send):
            seen["method"] = scope["method"]
            await send({"type": "http.response.start", "status": 204, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        app = BasicAuthMiddleware(inner, username="u", password="p")
        client = TestClient(app)
        resp = client.options("/api/x")
        assert resp.status_code == 204
        assert seen["method"] == "OPTIONS"


class TestResolveClientIp:
    @staticmethod
    def _req(xff: str | None):
        headers = []
        if xff is not None:
            headers.append((b"x-forwarded-for", xff.encode()))
        scope = {
            "type": "http",
            "method": "GET",
            "path": "/",
            "headers": headers,
            "client": ("10.0.0.1", 12345),
            "scheme": "http",
            "server": ("testserver", 80),
            "query_string": b"",
        }
        return Request(scope)

    def test_untrusted_proxy_uses_direct_ip(self):
        req = self._req("203.0.113.9, 10.0.0.1")
        assert resolve_client_ip(req, trust_proxy=False) == "10.0.0.1"

    def test_trusted_proxy_uses_first_forwarded_ip(self):
        req = self._req("203.0.113.9, 10.0.0.1")
        assert resolve_client_ip(req, trust_proxy=True) == "203.0.113.9"

    def test_trusted_proxy_without_header_falls_back(self):
        req = self._req(None)
        assert resolve_client_ip(req, trust_proxy=True) == "10.0.0.1"

    def test_basic_auth_honors_trust_proxy_env(self, monkeypatch):
        """SEEDVR2_TRUST_PROXY=1 时 BasicAuth 的封禁计数按 XFF 最左地址隔离。"""
        monkeypatch.setenv("SEEDVR2_TRUST_PROXY", "1")
        app = BasicAuthMiddleware(
            FastAPI(),
            username="u",
            password="p",
            max_auth_failures=2,
            auth_failure_window_seconds=300,
            auth_ban_seconds=600,
        )
        req = self._req("198.51.100.7, 10.0.0.1")
        assert app._client_ip(req) == "198.51.100.7"
        assert app._trust_proxy is True


class TestShutdownLoopbackWhitelist:
    @pytest.mark.parametrize("host", ["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"])
    def test_loopback_hosts_allowed(self, host):
        from app.integrated_app.routes.system.health import _is_loopback_client

        assert _is_loopback_client(host) is True

    @pytest.mark.parametrize("host", ["192.168.1.10", "10.0.0.5", "0.0.0.0", ""])
    def test_remote_hosts_rejected(self, host):
        from app.integrated_app.routes.system.health import _is_loopback_client

        assert _is_loopback_client(host) is False
