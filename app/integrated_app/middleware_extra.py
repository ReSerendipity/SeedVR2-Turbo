# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""额外 ASGI/静态文件中间件（SVR-03 从 app_server.py 拆出）。"""

from __future__ import annotations

import asyncio
import gzip
import hashlib
from urllib.parse import parse_qs

from fastapi.staticfiles import StaticFiles
from starlette.responses import Response


class StaticGZipMiddleware:
    """仅对 ``/static/`` 下的文本资源做 gzip 压缩（CSS / JS / JSON / SVG）。

    不使用 Starlette 自带的 GZipMiddleware：它会压缩所有响应（含 ``text/event-stream``
    的 SSE），可能破坏事件流的即时刷新语义。这里显式限定路径 + 内容类型 + 体积上限，
    其余响应（HTML、API、SSE、字体、图片）一律原样透传。
    """

    COMPRESSIBLE = (
        "text/css",
        "text/javascript",
        "application/javascript",
        "application/json",
        "image/svg+xml",
    )
    MAX_BYTES = 5 * 1024 * 1024
    _CACHE_MAX_ITEMS = 64

    def __init__(self, app):
        self._gzip_cache: dict[str, bytes] = {}
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http" or scope.get("method") != "GET":
            await self.app(scope, receive, send)
            return
        if not (scope.get("path") or "").startswith("/static/"):
            await self.app(scope, receive, send)
            return
        accept = ""
        for key, value in scope.get("headers", []):
            if key == b"accept-encoding":
                accept = value.decode("latin-1")
                break
        if "gzip" not in accept:
            await self.app(scope, receive, send)
            return

        start_message: dict | None = None
        chunks: list[bytes] = []

        async def send_wrapper(message):
            nonlocal start_message
            if message["type"] == "http.response.start":
                start_message = message
                return
            if message["type"] != "http.response.body":
                await send(message)
                return
            chunks.append(message.get("body", b""))
            if message.get("more_body"):
                return

            assert start_message is not None
            headers = [(k.lower(), v) for k, v in start_message.get("headers", [])]
            content_type = next((v.decode("latin-1") for k, v in headers if k == b"content-type"), "")
            body = b"".join(chunks)
            already_encoded = any(k == b"content-encoding" for k, _ in headers)
            has_range = any(k == b"content-range" for k, _ in headers)
            status_code = start_message.get("status", 200)
            compressible = status_code == 200 and not has_range and any(t in content_type for t in self.COMPRESSIBLE)

            if compressible and not already_encoded and 0 < len(body) <= self.MAX_BYTES:
                cache_key = hashlib.sha256(body).hexdigest()
                cached = self._gzip_cache.get(cache_key)
                if cached is None:
                    cached = await asyncio.to_thread(gzip.compress, body, 6)
                    if len(self._gzip_cache) >= self._CACHE_MAX_ITEMS:
                        self._gzip_cache.pop(next(iter(self._gzip_cache)))
                    self._gzip_cache[cache_key] = cached
                body = cached
                new_headers = [(k, v) for k, v in headers if k.lower() != b"content-length" and k.lower() != b"vary"]
                new_headers.append((b"content-encoding", b"gzip"))
                new_headers.append((b"vary", b"Accept-Encoding"))
                new_headers.append((b"content-length", str(len(body)).encode("latin-1")))
                await send({**start_message, "headers": new_headers})
            else:
                await send(start_message)
            await send({"type": "http.response.body", "body": body, "more_body": False})

        await self.app(scope, receive, send_wrapper)


class V1AliasMiddleware:
    """``/api/v1/*`` → ``/api/*`` 路径别名重写（P2-9 API 版本化入口）。

    为未来破坏性变更预留 ``/api/v1`` 版本前缀：新客户端可从 /api/v1/... 访问，
    现有 /api/... 路径永久保持兼容。以纯 ASGI 中间件在最外层重写 scope["path"]，
    零路由重复注册；CSRF/Auth 等下游中间件与路由看到的是重写后的规范路径。
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") in ("http", "websocket"):
            path = scope.get("path") or ""
            if path == "/api/v1":
                scope["path"] = "/api"
            elif path.startswith("/api/v1/"):
                scope["path"] = "/api/" + path[len("/api/v1/") :]
        await self.app(scope, receive, send)


class VersionedStaticFiles(StaticFiles):
    """带版本控制的静态文件处理类。

    继承自 FastAPI StaticFiles，为不同类型的静态资源设置差异化的 Cache-Control 头：
    - CSS/JS 文件：**带 `?v=` 版本号** → 长期强缓存（immutable）；未带版本号 → 不缓存
    - 字体文件（woff2/woff/ttf/eot/otf）：中期缓存（30天）
    - 图片资源（png/jpg/jpeg/gif/svg/ico/webp）：短期缓存（1天）
    """

    def file_response(self, *args, **kwargs) -> Response:
        """重写 file_response 方法，为不同文件类型添加缓存头。

        Args:
            *args: 位置参数，第一个参数为文件路径。
            **kwargs: 关键字参数。

        Returns:
            Response: 添加了 Cache-Control 头的 HTTP 响应。
        """
        response = super().file_response(*args, **kwargs)
        # 取出 scope 判断 URL 是否带 ?v= 版本号：带版本的 CSS/JS 可长期强缓存（immutable），
        # 未带版本的保持 no-cache（避免改动后拿到旧文件）。Starlette 1.x 的位置参数依次为
        # full_path / stat_result / scope / status_code。
        scope = None
        for a in args:
            if isinstance(a, dict) and a.get("type") == "http":
                scope = a
        versioned = False
        if scope is not None:
            query = scope.get("query_string", b"")
            if isinstance(query, bytes):
                query = query.decode("latin-1")
            versioned = any(v.strip() for v in parse_qs(query).get("v", []))

        if args:
            file_path = str(args[0])
            if file_path.endswith((".css", ".js")):
                if versioned:
                    response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
                else:
                    response.headers["Cache-Control"] = "no-cache, must-revalidate"
                    response.headers["Pragma"] = "no-cache"
            elif file_path.endswith((".woff2", ".woff", ".ttf", ".eot", ".otf")):
                response.headers["Cache-Control"] = "public, max-age=2592000"
            elif file_path.endswith((".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp")):
                response.headers["Cache-Control"] = "public, max-age=86400"
        return response


class HtmlNoCacheMiddleware:
    """对 text/html 页面响应设置 Cache-Control: no-cache（纯 ASGI 透传 body，不影响 SSE/文件流）。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        async def send_wrap(message):
            if message["type"] == "http.response.start":
                hdrs = message.get("headers", [])
                ct = next((v.decode("latin-1").lower() for k, v in hdrs if k.lower() == b"content-type"), "")
                if "text/html" in ct:
                    cleaned = [(k, v) for k, v in hdrs if k.lower() not in (b"cache-control", b"pragma")]
                    cleaned.append((b"cache-control", b"no-cache"))
                    message = {**message, "headers": cleaned}
            await send(message)

        await self.app(scope, receive, send_wrap)
