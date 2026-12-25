#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""
SeedVR2 - 应用服务器入口模块

所属项目：SeedVR2 (AI-powered video & image super-resolution toolkit)
核心功能：
    - FastAPI 应用创建与配置
    - 应用生命周期管理（启动初始化、优雅关闭）
    - 核心组件初始化与依赖注入
    - 中间件注册（CORS、CSRF、Basic Auth、速率限制、错误处理）
    - 静态文件服务与模板引擎配置
    - 路由自动发现与注册
    - 端口冲突自动处理与服务器启动

核心技术栈：
    - FastAPI 0.100+ 作为 Web 框架
    - Uvicorn 作为 ASGI 服务器
    - Pydantic 用于配置验证
    - Jinja2 用于模板渲染
    - 观察者模式实现模型状态到 SSE 的桥接
"""

import asyncio
import logging
import logging.handlers
import os
import sys

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, PROJECT_ROOT)
os.chdir(PROJECT_ROOT)

# 统一日志格式：时间戳 + 级别 + 进程/线程 + 模块位置 + 请求ID + 追踪ID + 消息
# 日志初始化已拆到 logging_setup.py（SVR-03）。


from fastapi import FastAPI  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402

from app.integrated_app.cache import FileCache  # noqa: E402
from app.integrated_app.config import load_config  # noqa: E402
from app.integrated_app.family_health import install_healthz  # noqa: E402
from app.integrated_app.gpu_backend import gpu_manager  # noqa: E402
from app.integrated_app.history_db import HistoryDB  # noqa: E402
from app.integrated_app.i18n import I18n  # noqa: E402
from app.integrated_app.lifecycle_app import (  # noqa: E402
    lifespan,
)
from app.integrated_app.logging_setup import (  # noqa: E402, F401
    JSONLogFormatter,
    setup_logging,
)

# JSONLogFormatter 在此 re-export：既有测试从 app_server 导入（SVR-03 拆分保留的兼容路径）。
_ = JSONLogFormatter
from app.integrated_app.middleware.csrf import CSRFMiddleware  # noqa: E402
from app.integrated_app.middleware.request_id import RequestIDLogFilter, RequestIDMiddleware  # noqa: E402
from app.integrated_app.middleware.security_headers import SecurityHeadersMiddleware  # noqa: E402
from app.integrated_app.middleware.tracing import TraceLogFilter, TracingMiddleware  # noqa: E402
from app.integrated_app.middleware_extra import (  # noqa: E402
    HtmlNoCacheMiddleware,
    StaticGZipMiddleware,
    V1AliasMiddleware,
    VersionedStaticFiles,
)

# 引导态（瘦包：只有 Web 依赖、没有 torch）必须能起后端——否则下载管理页打不开，
# 用户永远装不上环境。模型管理器背后是推理引擎，引擎顶层 `import torch`，所以这里
# 用可选导入：失败时降级为 None，引擎类路由会在路由发现阶段被跳过（routes/__init__
# 对每个路由模块单独 try/except），下载管理页与静态资源照常工作。
_MODEL_MANAGER_UNAVAILABLE: Exception | None
try:  # noqa: SIM105 - 需要保留异常对象用于日志
    from app.integrated_app.model_manager import ModelManager  # noqa: E402
except Exception as _model_manager_exc:  # noqa: BLE001
    ModelManager = None  # type: ignore[assignment,misc]
    _MODEL_MANAGER_UNAVAILABLE = _model_manager_exc
else:
    _MODEL_MANAGER_UNAVAILABLE = None

from app.integrated_app.routes.system.sse import event_bus  # noqa: E402
from app.integrated_app.task_queue import TaskQueue  # noqa: E402
from app.integrated_app.utils.response import respond_error, respond_success  # noqa: E402
from app.integrated_app.version import get_app_version  # noqa: E402

logger = logging.getLogger(__name__)


def _compute_asset_version(static_dir: str) -> str:
    """计算自研 JS/CSS 文件内容哈希指纹（启动时一次）。"""
    import hashlib
    from pathlib import Path

    h = hashlib.sha256()
    root = Path(static_dir)
    files = sorted(
        list((root / "js").rglob("*.js")) + list((root / "css").glob("*.css")),
        key=lambda p: str(p),
    )
    for fp in files:
        if "vendor" in fp.parts or fp.name == "style.css":
            continue
        try:
            h.update(str(fp.relative_to(root)).replace("\\", "/").encode("utf-8"))
            h.update(fp.read_bytes())
        except OSError:
            continue
    return h.hexdigest()[:12]


def create_app(config: dict | None = None) -> FastAPI:
    """创建并配置 FastAPI 应用实例。

    完整的应用构建流程：
    1. 加载配置（未提供时从 config.yaml 加载）
    2. 创建 FastAPI 实例，配置标题、描述、版本和生命周期
    3. 注册中间件（CORS、CSRF、全局错误处理）
    4. 初始化所有核心组件并挂载到 app.state：
       - config: 应用配置字典
       - model_manager: 模型加载/卸载/切换管理器
       - gpu_backend: GPU 后端管理器
       - history_db: SQLite 历史记录数据库
       - task_queue: 单 worker 异步任务队列
       - event_bus: SSE 事件总线
       - i18n: 国际化支持
       - file_cache: 上传文件缓存
       - jinja_env: Jinja2 模板环境
    5. 挂载版本化静态文件目录
    6. 自动发现并注册所有 API 路由和页面路由
    7. 可选初始化多引擎调度器和专用引擎

    Args:
        config: 应用配置字典，为 None 时自动从 config.yaml 加载。

    Returns:
        FastAPI: 配置完成的 FastAPI 应用实例，可直接传入 uvicorn.run()。
    """
    if config is None:
        config = load_config()

    # P2-5（后端设计评估 2026-09-06）：docs/redoc/openapi 端点显式开关。
    # FastAPI 默认暴露 /docs /redoc /openapi.json，本地工具场景可接受；
    # 公网部署经 SEEDVR2_ENABLE_DOCS=0 关闭，避免框架指纹与 API 面暴露
    enable_docs = os.environ.get("SEEDVR2_ENABLE_DOCS", "1").strip().lower() not in ("0", "false", "no", "off")

    app = FastAPI(
        title="SeedVR2",
        description="SeedVR2 - AI-powered video & image super-resolution toolkit",
        version=get_app_version(),
        lifespan=lifespan,
        docs_url="/docs" if enable_docs else None,
        redoc_url="/redoc" if enable_docs else None,
        openapi_url="/openapi.json" if enable_docs else None,
    )
    install_healthz(app, "SeedVR2-Turbo", str(get_app_version()), model_state="see /api/system/health")

    allowed_origins = config.get("server", {}).get(
        "allowed_origins", ["http://127.0.0.1:7870", "http://localhost:7870"]
    )
    # P3-8：容器/编排部署经环境变量注入 CORS 白名单（优先级高于 config.yaml），
    # 逗号分隔；替代硬编码 localhost，避免经 Ingress/Service 域名访问被 CORS 拦截
    env_origins = os.environ.get("SEEDVR2_ALLOWED_ORIGINS", "").strip()
    if env_origins:
        allowed_origins = [origin.strip() for origin in env_origins.split(",") if origin.strip()]
    allow_credentials = "*" not in allowed_origins

    app.add_middleware(CSRFMiddleware)

    # Basic Auth 中间件 (公网部署保护, CWE-306 防御)
    from app.integrated_app.middleware.basic_auth import (
        ensure_exposure_auth,
        resolve_auth_settings,
        should_enable_auth,
    )

    if should_enable_auth(config):
        from app.integrated_app.middleware.basic_auth import BasicAuthMiddleware

        auth = resolve_auth_settings(config)
        app.add_middleware(
            BasicAuthMiddleware,
            username=auth["username"],
            password=auth["password"],
            realm=auth["realm"],
            max_auth_failures=auth["max_auth_failures"],
            auth_failure_window_seconds=auth["auth_failure_window_seconds"],
            auth_ban_seconds=auth["auth_ban_seconds"],
        )
        logger.info("Basic Auth 中间件已注册")
    else:
        # 评估报告 R1：容器/编排环境默认绑定 0.0.0.0，未鉴权 + 端口映射即裸奔——
        # fail-closed 拒绝启动并给出修复指引（回环映射的本地容器可用
        # SEEDVR2_ALLOW_UNAUTHENTICATED=1 显式豁免）
        ensure_exposure_auth(config)

    # 请求速率限制中间件 (上传/推理端点防护, CWE-770 防御)
    # 上限取自 config.yaml runtime.security.rate_limit_per_minute (默认 30 次/分钟)
    from app.integrated_app.middleware.rate_limit import RateLimitMiddleware

    _rate_limit_per_minute = int(config.get("runtime", {}).get("security", {}).get("rate_limit_per_minute", 30))
    if _rate_limit_per_minute >= 1:
        app.add_middleware(
            RateLimitMiddleware,
            rate_limit_per_minute=_rate_limit_per_minute,
            # 评估报告 R9：重资源 GET（browse-dir/scan-folder 目录枚举）独立限额
            # （4×上传限额，封顶 240/min），不挤占上传配额；枚举端点是暴露档下的
            # 文件系统结构探测面。默认关闭行为由 get_rate_limit_per_minute=0 保留
            get_rate_limit_per_minute=min(_rate_limit_per_minute * 4, 240),
        )
        logger.info(
            f"Rate Limit 中间件已注册 (limit={_rate_limit_per_minute}/min, "
            f"get={min(_rate_limit_per_minute * 4, 240)}/min)"
        )

    from app.integrated_app.middleware.error_handler import register_error_handlers

    register_error_handlers(app)

    app.state.config = config
    from app.integrated_app.lifecycle.task_scheduler import TaskScheduler

    app.state.task_scheduler = TaskScheduler()
    # 引导态下 ModelManager 为 None（缺 torch），此时只有下载管理页可用
    app.state.model_manager = ModelManager(config) if ModelManager is not None else None
    app.state.gpu_backend = gpu_manager
    app.state.history_db = HistoryDB(
        db_path=config.get("history", {}).get("db_path", "data/history.db"),
        max_records=config.get("history", {}).get("max_records", 10000),
    )
    _runtime_task_cfg = config.get("runtime", {}).get("task", {})
    app.state.task_queue = TaskQueue(
        maxsize=_runtime_task_cfg.get("queue_maxsize", 100),
        task_timeout_seconds=_runtime_task_cfg.get("max_timeout_seconds", 3600),
    )
    app.state.event_bus = event_bus
    app.state.i18n = I18n(
        locales_dir=os.path.join(os.path.dirname(__file__), "locales"),
        default_locale=config.get("i18n", {}).get("default_locale", "zh"),
    )
    app.state.file_cache = FileCache(
        cache_dir="data/uploads",
        ttl=config.get("cache", {}).get("ttl", 86400),
        max_size_mb=config.get("cache", {}).get("max_size_mb", 0) or 0,
    )

    static_dir = os.path.join(os.path.dirname(__file__), "static")
    templates_dir = os.path.join(os.path.dirname(__file__), "templates")

    if os.path.exists(static_dir):
        app.mount("/static", VersionedStaticFiles(directory=static_dir), name="static")

    import jinja2

    if os.path.exists(templates_dir):
        env = jinja2.Environment(
            loader=jinja2.FileSystemLoader(templates_dir),
            autoescape=jinja2.select_autoescape(["html", "xml"]),
        )
        env.globals["asset_v"] = _compute_asset_version(static_dir)
        app.state.jinja_env = env
    else:
        logger.warning(f"模板目录不存在: {templates_dir}")
        os.makedirs(templates_dir, exist_ok=True)
        app.state.jinja_env = jinja2.Environment(
            loader=jinja2.FileSystemLoader(templates_dir),
            autoescape=jinja2.select_autoescape(["html", "xml"]),
        )

    from app.integrated_app.routes import auto_discover_routes, register_page_routes

    # 顺序敏感：必须先注册页面路由、后自动发现 API 路由。
    # FastAPI 0.141 的懒加载 include（_IncludedRouter）下，若 API 路由先于
    # 普通路由注册，页面路由注册后 restore/system 等懒加载路由会整体失配，
    # 请求直接落入 404 handler（实测 scan-folder/health 等全部 404）。
    register_page_routes(app)

    auto_discover_routes(app)

    # 引导态兜底：瘦包（无 torch）下 routes/system/health 等模块在自动发现阶段被跳过，
    # 壳的 /api/system/health 探活会 404 → 壳认为后端没起来，永远不导航到下载页。
    # 这里补一个极简健康端点，只在真正缺失时注册（有完整实现时不覆盖）；且只在
    # ModelManager 不可用（即确实处于引导态）时兜底——完整装态下若因路由懒加载
    # 导致此刻看不到该路径，也不能让极简版去顶替带自检信息的完整实现。
    if ModelManager is None and not any(getattr(route, "path", "") == "/api/system/health" for route in app.routes):

        @app.get("/api/system/health")
        async def _minimal_health():  # noqa: ANN202 - FastAPI 端点不需要显式返回类型
            """最小健康响应（引导态）：壳只要求 200，不计较字段多少。"""
            return respond_success({"status": "ok", "mode": "bootstrap", "degraded": True})

        logger.warning("未注册完整 /api/system/health（引导态），已挂载最小健康端点")

    try:
        from app.integrated_app.optimization.engine.engine_scheduler import EngineScheduler

        _engine_scheduler = EngineScheduler()
        logger.info("Engine Scheduler initialized")
    except Exception as e:
        _engine_scheduler = None
        logger.debug(f"Engine Scheduler not available: {e}")

    if _engine_scheduler is not None:
        from fastapi import APIRouter

        engine_router = APIRouter(prefix="/api/engine", tags=["engine"])

        @engine_router.get("/list")
        async def list_engines():
            """列出所有已注册的推理引擎。

            Returns:
                dict: 统一响应格式，包含所有引擎名称列表和当前可用引擎列表。
            """
            from app.integrated_app.optimization.engine.engine_scheduler import EngineRegistry

            all_engines = EngineRegistry.get_all_registered()
            available_engines = EngineRegistry.get_available_engines()
            return respond_success(
                {
                    "engines": list(all_engines.keys()),
                    "available": available_engines,
                }
            )

        @engine_router.get("/detect")
        async def detect_engines():
            """检测所有推理引擎的可用性状态。

            Returns:
                dict: 统一响应格式，包含各引擎名称到可用性状态的映射。

            Raises:
                Exception: 检测过程出错时返回错误信息。
            """
            try:
                status = _engine_scheduler.detect_available_engines()
                return respond_success({k: v.value for k, v in status.items()})
            except Exception:
                logger.exception("引擎可用性检测失败")
                return respond_error(
                    code="ENGINE_DETECT_FAILED",
                    message="引擎可用性检测失败，请查看服务端日志",
                    status=500,
                )

        @engine_router.post("/submit")
        async def submit_task(
            engine_name: str | None = None,
            input_path: str = "",
            output_path: str = "",
        ):
            """向指定引擎提交推理任务。

            Args:
                engine_name: 引擎名称，为 None 时自动选择。
                input_path: 输入文件路径。
                output_path: 输出文件路径。

            Returns:
                dict: 统一响应格式，成功时包含 task_id，失败时包含错误信息。

            Raises:
                Exception: 任务提交失败时返回错误信息。
            """
            try:
                # P0：引擎提交入口同样受路径白名单约束（与 /api/restore 同源），
                # 避免成为绕过 PathGuard 直接提交任意本地路径的旁路
                from app.integrated_app.security.path_guard import build_default_path_guard

                _allowed_dirs = ((config.get("runtime", {}) or {}).get("security", {}) or {}).get(
                    "allowed_base_dirs", ["outputs/", "data/uploads/"]
                )
                _guard = build_default_path_guard(os.getcwd(), list(_allowed_dirs))
                if not input_path or not _guard.is_safe_path(input_path):
                    return respond_error(
                        code="PATH_NOT_ALLOWED",
                        message="输入路径不在允许的目录范围内",
                        status=403,
                    )
                if output_path and not _guard.is_safe_path(output_path):
                    return respond_error(
                        code="PATH_NOT_ALLOWED",
                        message="输出路径不在允许的目录范围内",
                        status=403,
                    )
                task_id = _engine_scheduler.prepare(
                    engine_name=engine_name,
                    input_path=input_path,
                    output_path=output_path,
                )
                # P3-e：经统一 TaskQueue 单 worker 串行执行——历史实现走调度器自有
                # ThreadPoolExecutor，与主队列并行推理会抢同一张 GPU（两份模型同时驻留）
                from app.integrated_app.exceptions import TaskQueueFullError

                try:
                    await app.state.task_queue.submit(
                        task_id,
                        lambda tid=task_id: asyncio.to_thread(_engine_scheduler.execute, tid),
                    )
                except TaskQueueFullError as e:
                    _engine_scheduler.mark_error(task_id, e.message)
                    return respond_error(
                        code="TASK_QUEUE_FULL",
                        message=e.message,
                        status=503,
                    )
                return respond_success({"task_id": task_id})
            except Exception:
                logger.exception("引擎任务提交失败")
                return respond_error(
                    code="ENGINE_SUBMIT_FAILED",
                    message="引擎任务提交失败，请检查引擎可用性",
                    status=500,
                )

        @engine_router.get("/task/{task_id}")
        async def get_task_status(task_id: str):
            """查询任务状态和结果。

            Args:
                task_id: 任务唯一标识符。

            Returns:
                dict: 统一响应格式，包含任务状态和结果数据（如已完成）。
            """
            status = _engine_scheduler.get_task_status(task_id)
            result = _engine_scheduler.get_result(task_id)
            return respond_success(
                {
                    "task_id": task_id,
                    "status": status,
                    "result": result.__dict__ if result else None,
                }
            )

        app.include_router(engine_router)
        logger.info("Engine Scheduler API routes registered")

    try:
        from app.integrated_app.optimization.webui_enhancement import FileListManager, SettingsPersistence

        _file_list_manager = FileListManager()
        _settings_persistence = SettingsPersistence()
        logger.info("WebUI Enhancement modules loaded")
    except Exception as e:
        _file_list_manager = None
        _settings_persistence = None
        logger.debug(f"WebUI Enhancement not available: {e}")

    # 注册 request_id 中间件（add_middleware 为 LIFO，最后添加最先生效，
    # 确保 request_id 在 CSRF/Auth/路由 handler 之前注入日志上下文）
    app.add_middleware(RequestIDMiddleware)
    # /api/v1 别名必须最外层重写（LIFO 下最后添加 = 最先执行），
    # 让 CSRF/Auth/路由全部看到重写后的规范路径
    app.add_middleware(V1AliasMiddleware)
    # 为根 logger 补充 RequestIDLogFilter，使全链路日志自动携带 request_id
    root_logger = logging.getLogger()
    if not any(isinstance(f, RequestIDLogFilter) for f in root_logger.filters):
        root_logger.addFilter(RequestIDLogFilter())
    if not any(isinstance(f, TraceLogFilter) for f in root_logger.filters):
        root_logger.addFilter(TraceLogFilter())

    # W3C traceparent 传播（P3-8，LIFO 最先执行：完整覆盖全部中间件与 handler 的日志上下文）
    app.add_middleware(TracingMiddleware)

    # 静态资源 gzip（仅 /static/ 下的 CSS/JS/JSON/SVG，不触碰 HTML/API/SSE）：
    # 必须注册在 SecurityHeadersMiddleware 之前（LIFO 下更靠内），
    # 以保持「安全响应头中间件最后注册 = 最外层」的既有不变量。
    app.add_middleware(StaticGZipMiddleware)
    app.add_middleware(HtmlNoCacheMiddleware)

    # 安全响应头中间件（M-02）：最外层，确保全部响应（含 401/403/429）携带 CSP 等安全头。
    # 必须最后注册（Starlette add_middleware 为 LIFO，最后添加 = 最先执行 / 响应最后装配）。
    app.add_middleware(SecurityHeadersMiddleware, config=config)

    # P1-6：CORS 必须位于最外层（LIFO 下最后注册 = 最先执行）——历史实现把它注册在
    # 最前面（最内层），导致 CSRF 403 / BasicAuth 401 / RateLimit 429 等中间件直接
    # 产生的响应不带 CORS 头，且开启 BasicAuth 时浏览器 OPTIONS 预检会被 401 拦截。
    # 放在最外层后：预检由 CORSMiddleware 直接应答，内层任何响应都会补上 CORS 头。
    app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins,
        allow_credentials=allow_credentials,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    try:
        from pathlib import Path

        from app.integrated_app.family_licensing import register_license_routes

        _license_root = Path(PROJECT_ROOT)
        register_license_routes(app, _license_root, _license_root / "data" / "licenses")
    except Exception as exc:  # noqa: BLE001 - 许可页缺失不得阻断主应用
        logger.warning("[create_app] 许可路由挂载失败: %s", exc)

    return app


def find_available_port(start_port: int, max_attempts: int = 200) -> int:
    """从 start_port 开始向上查找第一个可用的端口。

    通过临时绑定 socket 探测端口是否空闲，避免死守单个端口导致
    启动时因端口被占用而失败 (Errno 10048 / Address already in use)。

    Args:
        start_port: 起始端口号（含）。
        max_attempts: 最多向上探测的端口数量。

    Returns:
        int: 第一个可用的端口号。

    Raises:
        OSError: 在给定范围内未找到可用端口时抛出。
    """
    import socket

    for offset in range(max_attempts):
        candidate = start_port + offset
        if candidate > 65535:
            break
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", candidate))
                return candidate
            except OSError:
                continue
    raise OSError(f"在 {start_port}~{start_port + max_attempts} 范围内未找到可用端口")


def main() -> None:
    """启动 SeedVR2 FastAPI 应用服务器。

    完整启动流程：
    1. 加载配置文件
    2. 自动寻找可用端口（配置端口被占用时向上顺延，不再死守单一端口）
    3. 创建 FastAPI 应用实例
    4. 配置日志级别和格式
    5. 启动 Uvicorn 服务器

    服务器配置：
    - 默认监听地址：127.0.0.1
    - 默认端口：config.yaml 中的 server.port（默认 7870）
    - debug 模式下启用热重载（从配置读取）

    Raises:
        OSError: 找不到任何可用端口时抛出。
        SystemExit: Uvicorn 运行出错时可能触发。
    """
    import uvicorn

    config = load_config()
    host = config.get("server", {}).get("host", "127.0.0.1")
    base_port = config.get("server", {}).get("port", 7870)
    debug = config.get("server", {}).get("debug", False)

    # 自动寻找可用端口：配置端口被占用时向上顺延，避免启动失败
    port = find_available_port(base_port)
    if port != base_port:
        logger.warning(f"端口 {base_port} 已被占用，自动切换到可用端口 {port}")
        # 同步更新配置，让 lifespan 打开浏览器 / 输出日志时使用正确端口
        config["server"]["port"] = port
        # 将动态端口加入 CORS 白名单，避免跨域访问受限
        origins = config["server"].setdefault("allowed_origins", [])
        origin = f"http://{host}:{port}"
        if origin not in origins:
            origins.append(origin)

    log_level = config.get("logging", {}).get("level", "INFO")
    setup_logging(config)

    app = create_app(config)

    logger.info(f"SeedVR2启动中... http://{host}:{port}")
    try:
        uvicorn.run(
            app,
            host=host,
            port=port,
            log_level=log_level.lower(),
            reload=debug,
        )
    except OSError as e:
        # 端口在探测与绑定之间被其它进程抢占：只顺延端口重试一次，
        # 绝不终止任何外部进程（进程所有权不属于本应用）。
        if "10048" in str(e) or "already in use" in str(e).lower():
            logger.warning(f"端口 {port} 在启动瞬间被占用，自动顺延到下一个可用端口")
            next_port = find_available_port(port + 1)
            logger.info(f"改用端口 {next_port} 重新启动服务器")
            config["server"]["port"] = next_port
            origins = config["server"].setdefault("allowed_origins", [])
            origin = f"http://{host}:{next_port}"
            if origin not in origins:
                origins.append(origin)
            uvicorn.run(
                app,
                host=host,
                port=next_port,
                log_level=log_level.lower(),
                reload=debug,
            )
        else:
            raise


if __name__ == "__main__":
    main()
