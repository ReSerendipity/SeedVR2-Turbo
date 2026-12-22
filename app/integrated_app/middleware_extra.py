# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""额外 ASGI/静态文件中间件（SVR-03 从 app_server.py 拆出）。"""

from __future__ import annotations

from fastapi.staticfiles import StaticFiles
from starlette.responses import Response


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
    - CSS/JS 文件：不缓存，每次刷新获取最新版本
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
        if args:
            file_path = str(args[0])
            if file_path.endswith((".css", ".js")):
                response.headers["Cache-Control"] = "no-cache, must-revalidate"
                response.headers["Pragma"] = "no-cache"
            elif file_path.endswith((".woff2", ".woff", ".ttf", ".eot", ".otf")):
                response.headers["Cache-Control"] = "public, max-age=2592000"
            elif file_path.endswith((".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp")):
                response.headers["Cache-Control"] = "public, max-age=86400"
        return response
