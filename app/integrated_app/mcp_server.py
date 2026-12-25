#!/usr/bin/env python3
"""MCP (Model Context Protocol) 服务器模块（SeedVR2 适配版）。

提供符合 MCP 规范的服务器实现，允许 AI 助手（如 Claude Desktop、Cursor 等）
通过标准化协议调用 SeedVR2 的功能。

请求/响应签名与 TTS_MultiModel/app/integrated_app/mcp_server.py 保持一致：
  - MCPTool / MCPRequest / MCPResponse dataclass
  - MCPServer: register_tool / _handle_request / _handle_initialize /
    _handle_tools_list / _handle_tools_call / _parse_message / run_stdio
  - JSON-RPC 2.0 消息格式，MCP 协议版本 2024-11-05

提供的 MCP 工具 (Tools):
- list_tools: 列出服务器可用工具与可用模型尺寸
- restore: 提交图像/视频修复任务（接现有 engine 推理接口）
- status: 获取模型加载状态与 GPU 显存信息
- history: 查询修复历史记录

支持的传输方式：
- stdio: 标准输入输出（默认，用于 Claude Desktop 等桌面客户端）

设计要点：
- 遵循 MCP 规范（JSON-RPC 2.0 消息格式）
- 延迟导入引擎/数据库等重依赖，避免服务器启动时加载大模型
- 异步实现，支持并发请求
- 提供工具描述、参数 schema 供 LLM 理解
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# MCP 协议常量
# ---------------------------------------------------------------------------

MCP_PROTOCOL_VERSION = "2024-11-05"
MCP_SERVER_NAME = "seedvr2"
MCP_SERVER_VERSION = "1.0.0"

# ---------------------------------------------------------------------------
# 本机 HTTP 服务桥接（P3-e：MCP stdio 进程无进程内引擎，经本机 API 收敛进 TaskQueue）
# ---------------------------------------------------------------------------

_MCP_HTTP_TIMEOUT_SECONDS = 30.0
_MCP_RESTORE_SUBMIT_TIMEOUT_SECONDS = 60.0
_MCP_RESTORE_POLL_TIMEOUT_SECONDS = 3600.0
_MCP_RESTORE_POLL_INTERVAL_SECONDS = 1.0


def _service_base_url() -> str:
    """本机 SeedVR2 HTTP 服务基址（取自 config.yaml 的 server.host/port）。

    Returns:
        形如 ``http://127.0.0.1:7870`` 的基址；配置不可读时回退默认值。
    """
    try:
        from app.integrated_app.config import load_config

        server_cfg = (load_config(strict=False) or {}).get("server", {}) or {}
        host = str(server_cfg.get("host") or "127.0.0.1")
        if host in ("0.0.0.0", "::"):
            host = "127.0.0.1"
        port = int(server_cfg.get("port") or 7870)
        return f"http://{host}:{port}"
    except Exception:  # noqa: BLE001 — 配置不可读时回退默认地址
        return "http://127.0.0.1:7870"


def _http_call(
    method: str,
    url: str,
    *,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = _MCP_HTTP_TIMEOUT_SECONDS,
) -> tuple[int, bytes, Any]:
    """最小 stdlib HTTP 调用（不引入第三方依赖，MCP stdio 进程可直接用）。

    Args:
        method: HTTP 方法。
        url: 完整 URL。
        body: 请求体字节。
        headers: 请求头。
        timeout: 超时秒数。

    Returns:
        (status_code, body_bytes, headers_message) 三元组。
    """
    import urllib.error
    import urllib.request

    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read(), resp.headers
    except urllib.error.HTTPError as exc:
        try:
            data = exc.read()
        finally:
            exc.close()
        return exc.code, data, exc.headers


def _service_post_headers(base_url: str) -> dict[str, str]:
    """构造面向本机服务的非安全请求头：CSRF double-submit +（可选）BasicAuth。

    CSRF token 通过 GET ``/api/system/health`` 触发中间件补种 cookie 获取；
    取不到时不带 CSRF 头（与服务端「CSRF 关闭」档位兼容，与桌面壳同款自适应策略）。

    Args:
        base_url: 服务基址。

    Returns:
        可直接用于 POST 的请求头字典。
    """
    import base64
    import re as _re

    headers: dict[str, str] = {}
    user = os.environ.get("SEEDVR2_AUTH_USERNAME", "").strip()
    password = os.environ.get("SEEDVR2_AUTH_PASSWORD", "").strip()
    if user and password:
        token = base64.b64encode(f"{user}:{password}".encode()).decode("ascii")
        headers["Authorization"] = f"Basic {token}"
    try:
        _status, _body, resp_headers = _http_call("GET", f"{base_url}/api/system/health", headers=headers, timeout=5.0)
    except Exception:  # noqa: BLE001 — 健康检查失败不阻断，后续 POST 会给出连接错误
        return headers
    cookies = resp_headers.get_all("Set-Cookie") if hasattr(resp_headers, "get_all") else None
    for cookie in cookies or []:
        match = _re.search(r"csrf_token=([^;]+)", cookie)
        if match:
            csrf = match.group(1)
            headers["Cookie"] = f"csrf_token={csrf}"
            headers["X-CSRF-Token"] = csrf
            break
    return headers


def submit_restore_via_service(
    media_path: str,
    *,
    resolution: int = 2160,
    seed: int = 1373201197,
    model_size: str | None = None,
    base_url: str | None = None,
    poll_timeout: float | None = None,
) -> dict[str, Any]:
    """经本机 HTTP 服务提交修复任务并轮询到终态（MCP stdio 进程的正路，P3-e）。

    走 ``POST /api/restore/``（file_path 模式）进入 TaskQueue 单 worker 串行队列，
    与 WebUI 任务共享队列、PathGuard 校验、历史落账与重试降级；随后轮询
    ``GET /api/restore/{task_id}/result`` 直到 completed/failed/cancelled。

    Args:
        media_path: 输入媒体路径（服务端仍会再过一遍 PathGuard）。
        resolution: 输出分辨率。
        seed: 随机种子。
        model_size: 模型尺寸（3b/7b/7b_sharp），映射为表单 dit_model。
        base_url: 服务基址；None 时读配置。
        poll_timeout: 轮询总超时（秒）；None 时用默认值。

    Returns:
        与进程内路径同形的结果字典（success/output_path/processing_time/media_type/task_id）。
    """
    import time as _time
    import urllib.parse

    base = (base_url or _service_base_url()).rstrip("/")
    headers = _service_post_headers(base)
    form_data: dict[str, str] = {
        "file_path": media_path,
        "task_type": "auto",
        "resolution": str(resolution),
        "seed": str(seed),
    }
    if model_size:
        form_data["dit_model"] = str(model_size)
    headers["Content-Type"] = "application/x-www-form-urlencoded"
    try:
        status, body, _h = _http_call(
            "POST",
            f"{base}/api/restore/",
            body=urllib.parse.urlencode(form_data).encode(),
            headers=headers,
            timeout=_MCP_RESTORE_SUBMIT_TIMEOUT_SECONDS,
        )
    except Exception as exc:  # noqa: BLE001 — 连接失败转为可读消息
        return {
            "success": False,
            "message": f"无法连接本机 SeedVR2 服务（{base}），请先启动应用/服务后重试: {exc}",
        }
    try:
        payload = json.loads(body.decode("utf-8", errors="replace"))
    except ValueError:
        payload = {}
    if status != 200 or not payload.get("success"):
        err = ((payload.get("error") or {}).get("message")) or f"HTTP {status}"
        return {"success": False, "message": f"提交修复任务失败: {err}"}
    data = payload.get("data") or {}
    task_id = data.get("task_id")
    if not task_id:
        return {"success": False, "message": "服务未返回 task_id"}

    deadline = _time.monotonic() + (poll_timeout or _MCP_RESTORE_POLL_TIMEOUT_SECONDS)
    while _time.monotonic() < deadline:
        try:
            rstatus_code, rbody, _rh = _http_call("GET", f"{base}/api/restore/{task_id}/result", headers=headers)
            rpayload = json.loads(rbody.decode("utf-8", errors="replace")) if rstatus_code == 200 else {}
        except Exception:  # noqa: BLE001 — 轮询瞬断重试
            _time.sleep(_MCP_RESTORE_POLL_INTERVAL_SECONDS)
            continue
        rdata = rpayload.get("data") or {}
        rstatus = rdata.get("status")
        if rstatus == "completed":
            return {
                "success": True,
                "output_path": rdata.get("output_path"),
                "processing_time": float(rdata.get("processing_time") or 0.0),
                "media_type": data.get("task_type") or "unknown",
                "task_id": task_id,
                "job_id": task_id,
            }
        if rstatus in ("failed", "cancelled"):
            return {
                "success": False,
                "message": rdata.get("error") or f"任务状态: {rstatus}",
                "task_id": task_id,
                "job_id": task_id,
            }
        _time.sleep(_MCP_RESTORE_POLL_INTERVAL_SECONDS)
    return {
        "success": False,
        "message": f"等待任务 {task_id} 完成超时（{poll_timeout or _MCP_RESTORE_POLL_TIMEOUT_SECONDS:.0f}s）",
        "task_id": task_id,
    }


# ---------------------------------------------------------------------------
# 数据类（与 TTS_MultiModel 保持一致）
# ---------------------------------------------------------------------------


@dataclass
class MCPTool:
    """MCP 工具定义。

    Attributes:
        name: 工具名称（唯一标识）。
        description: 工具描述（供 LLM 理解用途）。
        input_schema: JSON Schema 定义输入参数。
        handler: 异步处理函数。
        risk: 风险级别：read（只读）/ write（会创建或修改产物）。
    """

    name: str
    description: str
    input_schema: dict[str, Any]
    handler: Any
    risk: str = "read"


@dataclass
class MCPRequest:
    """MCP JSON-RPC 请求。

    Attributes:
        id: 请求 ID（用于响应匹配）。
        method: 方法名。
        params: 参数字典。
    """

    id: int | str | None
    method: str
    params: dict[str, Any] = field(default_factory=dict)


@dataclass
class MCPResponse:
    """MCP JSON-RPC 响应。

    Attributes:
        id: 请求 ID（与请求对应）。
        result: 成功结果。
        error: 错误信息。
    """

    id: int | str | None
    result: Any | None = None
    error: dict[str, Any] | None = None

    def to_json(self) -> str:
        """序列化为 JSON 字符串。

        Returns:
            JSON 字符串。
        """
        response: dict[str, Any] = {"jsonrpc": "2.0", "id": self.id}
        if self.error is not None:
            response["error"] = self.error
        else:
            response["result"] = self.result
        return json.dumps(response, ensure_ascii=False)


# ---------------------------------------------------------------------------
# MCP 服务器类
# ---------------------------------------------------------------------------


class MCPServer:
    """MCP 服务器实现。

    处理 JSON-RPC 2.0 消息，提供 tools/list 和 tools/call 等标准方法，
    将 SeedVR2 功能暴露给 AI 助手。

    Usage::

        server = MCPServer()
        await server.run_stdio()
    """

    def __init__(self) -> None:
        """初始化 MCP 服务器，注册所有工具。"""
        self._tools: dict[str, MCPTool] = {}
        self._register_default_tools()
        self._enabled_tools, self._max_calls_per_minute = self._load_mcp_policy()
        self._call_times: deque[float] = deque()
        self._audit_path = self._load_audit_path()

    def _register_default_tools(self) -> None:
        """注册默认的 SeedVR2 相关工具。"""
        self.register_tool(
            MCPTool(
                name="list_tools",
                description="列出 SeedVR2 MCP 服务器提供的所有工具，以及可用模型尺寸与精度。",
                input_schema={"type": "object", "properties": {}},
                handler=self._handle_list_tools,
            )
        )

        self.register_tool(
            MCPTool(
                name="restore",
                description=(
                    "提交图像或视频修复（超分辨率/增强）任务。"
                    "输入为本地文件路径（image_path 或 video_path），"
                    "输出修复后的文件路径。支持指定模型尺寸、分辨率、随机种子与精度。"
                ),
                input_schema={
                    "type": "object",
                    "properties": {
                        "media_path": {
                            "type": "string",
                            "description": "输入图片或视频的本地绝对路径（按扩展名自动识别类型）",
                        },
                        "model_size": {
                            "type": "string",
                            "description": "模型尺寸：3b / 7b / 7b_sharp，默认 3b",
                            "default": "3b",
                        },
                        "resolution": {
                            "type": "integer",
                            "description": "输出分辨率（短边像素），默认 2160；0 表示用配置默认值",
                            "default": 2160,
                        },
                        "seed": {
                            "type": "integer",
                            "description": "随机种子，-1 表示随机，默认 1373201197",
                            "default": 1373201197,
                        },
                        "output_dir": {
                            "type": "string",
                            "description": "输出目录，默认 outputs/（自动追加 image/ 或 video/ 子目录）",
                        },
                    },
                    "required": ["media_path"],
                },
                handler=self._handle_restore,
                risk="write",
            )
        )

        self.register_tool(
            MCPTool(
                name="status",
                description="获取当前模型加载状态（模型尺寸/精度/是否就绪）与 GPU 显存信息。",
                input_schema={"type": "object", "properties": {}},
                handler=self._handle_status,
            )
        )

        self.register_tool(
            MCPTool(
                name="history",
                description="查询修复历史记录（支持按任务类型与状态筛选，分页）。",
                input_schema={
                    "type": "object",
                    "properties": {
                        "task_type": {
                            "type": "string",
                            "description": "任务类型筛选：image / video，缺省为全部",
                        },
                        "status": {
                            "type": "string",
                            "description": "状态筛选：pending / processing / completed / failed / cancelled",
                        },
                        "limit": {
                            "type": "integer",
                            "description": "返回条数上限，默认 20",
                            "default": 20,
                        },
                    },
                },
                handler=self._handle_history,
            )
        )

        self.register_tool(
            MCPTool(
                name="audit",
                description="查询 MCP 工具调用审计日志；可按 job_id/task_id 过滤，最多返回 200 条。",
                input_schema={
                    "type": "object",
                    "properties": {
                        "job_id": {
                            "type": "string",
                            "description": "任务 ID（restore 结果或历史任务 ID）；缺省返回最近调用",
                        },
                        "limit": {
                            "type": "integer",
                            "description": "返回条数上限，默认 50，最大 200",
                            "default": 50,
                        },
                    },
                },
                handler=self._handle_audit,
                risk="read",
            )
        )

    def _load_mcp_policy(self) -> tuple[set[str], int]:
        """从 config.yaml runtime.security 读取 MCP 工具白名单与调用预算。

        对应评估（LLM 与生成式 AI 应用工程待改进 #1）：工具此前注册即可用，无权限
        登记与频率约束。配置缺失或加载失败时回退默认（全部工具可用 + 不限频），
        与历史行为一致，不阻断 MCP 启动。
        """
        all_tools = set(self._tools.keys())
        try:
            from app.integrated_app.config import get_app_config

            # get_app_config() 返回经验证的 AppConfig 模型（属性访问，非 dict）
            security = get_app_config().runtime.security
            enabled = list(security.mcp_enabled_tools or [])
            if enabled:
                enabled_set = {str(t) for t in enabled} & all_tools
            else:
                enabled_set = set()
            max_calls = int(security.mcp_max_calls_per_minute)
        except Exception as e:
            logger.warning(f"[MCP] 读取 MCP 安全策略失败，回退默认（全部工具、不限频）: {e}")
            return all_tools, 0
        return enabled_set, max_calls

    def _budget_exceeded(self) -> bool:
        """登记一次工具调用并判断是否超出滑动 60s 窗口预算。

        Returns:
            True 表示超出 runtime.security.mcp_max_calls_per_minute，调用方应拒绝本次
            tools/call；预算 <= 0 视为不限频，恒返回 False。
        """
        if self._max_calls_per_minute <= 0:
            return False
        now = time.monotonic()
        window = self._call_times
        while window and now - window[0] > 60.0:
            window.popleft()
        if len(window) >= self._max_calls_per_minute:
            return True
        window.append(now)
        return False

    def _load_audit_path(self) -> Path:
        """审计日志路径：配置相对路径按项目根目录解析。"""
        raw = "data/mcp_audit.jsonl"
        try:
            from app.integrated_app.config import get_app_config

            security = get_app_config().runtime.security
            raw = str(getattr(security, "mcp_audit_log", raw) or raw)
        except Exception as exc:  # noqa: BLE001 - 审计配置不可用不阻断 MCP
            logger.warning(f"[MCP] 读取审计日志路径失败，回退默认: {exc}")
        path = Path(raw)
        if not path.is_absolute():
            path = Path(__file__).resolve().parents[2] / path
        return path

    def _audit(
        self,
        *,
        tool_name: str,
        risk: str,
        request_id: Any,
        arguments: Any,
        status: str,
        job_id: str | None = None,
        call_id: str | None = None,
        error: str | None = None,
        duration_ms: int = 0,
    ) -> None:
        """追加一条 JSONL 审计记录；只记参数键名，不落完整路径/文本。"""
        record = {
            "ts": datetime.now(UTC).isoformat(timespec="seconds"),
            "tool": tool_name,
            "risk": risk,
            "request_id": None if request_id is None else str(request_id),
            "status": status,
            "job_id": job_id or None,
            "call_id": call_id or None,
            "argument_keys": sorted(arguments) if isinstance(arguments, dict) else [],
            "duration_ms": max(0, int(duration_ms)),
        }
        if error:
            record["error"] = error[:500]
        try:
            self._audit_path.parent.mkdir(parents=True, exist_ok=True)
            with open(self._audit_path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(record, ensure_ascii=False) + "\n")
        except OSError as exc:
            logger.warning(f"[MCP] 审计日志写入失败: {exc}")

    def _read_audit(self, job_id: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        """读取审计日志，按 job_id 过滤，返回最近 limit 条（新→旧）。"""
        if not self._audit_path.is_file():
            return []
        records: list[dict[str, Any]] = []
        try:
            with open(self._audit_path, encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        item = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if job_id and str(job_id) not in (
                        str(item.get("job_id") or ""),
                        str(item.get("call_id") or ""),
                    ):
                        continue
                    records.append(item)
        except OSError as exc:
            logger.warning(f"[MCP] 审计日志读取失败: {exc}")
            return []
        return list(reversed(records[-limit:]))

    async def _handle_audit(self, job_id: str | None = None, limit: int = 50, **kwargs: Any) -> dict[str, Any]:
        """审计查询工具：按 job 过滤，最多 200 条。"""
        limit = max(1, min(int(limit), 200))
        records = self._read_audit(job_id=job_id, limit=limit)
        return {
            "records": records,
            "count": len(records),
            "job_id": job_id or None,
            "audit_log": str(self._audit_path),
        }

    def register_tool(self, tool: MCPTool) -> None:
        """注册一个 MCP 工具。

        Args:
            tool: MCPTool 实例。
        """
        self._tools[tool.name] = tool

    async def _handle_request(self, request: MCPRequest) -> MCPResponse:
        """处理单个 MCP 请求。

        Args:
            request: MCP 请求。

        Returns:
            MCP 响应。
        """
        try:
            if request.method == "initialize":
                return self._handle_initialize(request)
            elif request.method == "tools/list":
                return self._handle_tools_list(request)
            elif request.method == "tools/call":
                return await self._handle_tools_call(request)
            elif request.method == "ping":
                return MCPResponse(id=request.id, result={})
            else:
                return MCPResponse(
                    id=request.id,
                    error={
                        "code": -32601,
                        "message": f"方法未找到: {request.method}",
                    },
                )
        except Exception as e:
            logger.error(f"[MCP] 处理请求失败: {e}", exc_info=True)
            return MCPResponse(
                id=request.id,
                error={
                    "code": -32603,
                    "message": f"内部错误: {str(e)}",
                },
            )

    def _handle_initialize(self, request: MCPRequest) -> MCPResponse:
        """处理 initialize 方法，返回服务器能力。

        Args:
            request: 初始化请求。

        Returns:
            包含服务器信息和能力的响应。
        """
        return MCPResponse(
            id=request.id,
            result={
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "serverInfo": {
                    "name": MCP_SERVER_NAME,
                    "version": MCP_SERVER_VERSION,
                },
                "capabilities": {
                    "tools": {"listChanged": False},
                },
            },
        )

    def _handle_tools_list(self, request: MCPRequest) -> MCPResponse:
        """处理 tools/list 方法，返回所有已注册工具。

        Args:
            request: 请求。

        Returns:
            工具列表响应。
        """
        tools_list = []
        for tool in self._tools.values():
            if tool.name not in self._enabled_tools:
                continue
            tools_list.append(
                {
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                    "riskLevel": tool.risk,
                    "annotations": {
                        "readOnlyHint": tool.risk == "read",
                        "destructiveHint": tool.risk == "write",
                        "idempotentHint": False,
                        "openWorldHint": False,
                    },
                }
            )

        return MCPResponse(
            id=request.id,
            result={"tools": tools_list},
        )

    async def _handle_tools_call(self, request: MCPRequest) -> MCPResponse:
        """处理 tools/call 方法，调度到对应工具处理函数。

        Args:
            request: 工具调用请求（包含 name 和 arguments 参数）。

        Returns:
            工具执行结果响应。
        """
        tool_name = request.params.get("name")
        arguments = request.params.get("arguments", {})

        if tool_name not in self._tools:
            self._audit(
                tool_name=str(tool_name or ""),
                risk="unknown",
                request_id=request.id,
                arguments=arguments,
                status="rejected",
                error="unknown_tool",
            )
            return MCPResponse(
                id=request.id,
                error={
                    "code": -32602,
                    "message": f"未知工具: {tool_name}",
                },
            )

        # 权限登记（评估 P1#1）：不在 runtime.security.mcp_enabled_tools 白名单内的工具拒绝调用
        if tool_name not in self._enabled_tools:
            self._audit(
                tool_name=str(tool_name),
                risk=self._tools[tool_name].risk,
                request_id=request.id,
                arguments=arguments,
                status="rejected",
                error="tool_disabled",
            )
            return MCPResponse(
                id=request.id,
                error={
                    "code": -32602,
                    "message": f"工具已被安全策略禁用（runtime.security.mcp_enabled_tools）: {tool_name}",
                },
            )

        # 调用预算（评估 P1#1）：滑动 60s 窗口限频，超出 runtime.security.mcp_max_calls_per_minute 拒绝
        if self._budget_exceeded():
            self._audit(
                tool_name=str(tool_name),
                risk=self._tools[tool_name].risk,
                request_id=request.id,
                arguments=arguments,
                status="rejected",
                error="budget_exceeded",
            )
            return MCPResponse(
                id=request.id,
                error={
                    "code": -32000,
                    "message": (
                        "MCP 调用预算耗尽：超过 runtime.security.mcp_max_calls_per_minute "
                        f"（上限 {self._max_calls_per_minute}/分钟），请稍后重试"
                    ),
                },
            )

        if not isinstance(arguments, dict):
            arguments = {}
        tool = self._tools[tool_name]
        call_id = f"mcp-{time.time_ns():x}"
        started = time.perf_counter()
        try:
            result = await tool.handler(**arguments)
            job_id = None
            if isinstance(result, dict):
                job_id = result.get("job_id") or result.get("task_id")
            if not job_id:
                job_id = arguments.get("job_id") or arguments.get("task_id")
            self._audit(
                tool_name=str(tool_name),
                risk=tool.risk,
                request_id=request.id,
                arguments=arguments,
                status="ok",
                job_id=str(job_id) if job_id else call_id,
                call_id=call_id,
                duration_ms=int((time.perf_counter() - started) * 1000),
            )
            if isinstance(result, dict):
                result = {**result, "_mcp_call_id": call_id}
            return MCPResponse(
                id=request.id,
                result={
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(result, ensure_ascii=False, indent=2),
                        }
                    ]
                },
            )
        except TypeError as e:
            self._audit(
                tool_name=str(tool_name),
                risk=tool.risk,
                request_id=request.id,
                arguments=arguments,
                status="error",
                job_id=call_id,
                call_id=call_id,
                error=f"invalid_arguments: {e}",
                duration_ms=int((time.perf_counter() - started) * 1000),
            )
            return MCPResponse(
                id=request.id,
                error={
                    "code": -32602,
                    "message": f"参数错误: {str(e)}",
                },
            )
        except Exception as e:
            self._audit(
                tool_name=str(tool_name),
                risk=tool.risk,
                request_id=request.id,
                arguments=arguments,
                status="error",
                job_id=call_id,
                call_id=call_id,
                error=f"{type(e).__name__}: {e}",
                duration_ms=int((time.perf_counter() - started) * 1000),
            )
            return MCPResponse(
                id=request.id,
                error={
                    "code": -32603,
                    "message": f"工具执行失败: {str(e)}",
                },
            )

    # -----------------------------------------------------------------------
    # 工具处理函数
    # -----------------------------------------------------------------------

    async def _handle_list_tools(self, **kwargs: Any) -> dict[str, Any]:
        """列出可用工具与模型尺寸工具处理函数。

        Returns:
            工具列表与可用模型信息。
        """
        try:
            from app.integrated_app.model_registry import model_registry

            tools = [
                {
                    "name": tool.name,
                    "description": tool.description,
                    "riskLevel": tool.risk,
                }
                for tool in self._tools.values()
                if tool.name in self._enabled_tools
            ]

            model_info: dict[str, Any] = {"available_sizes": list(model_registry.list_engines())}
            info = model_registry.get_status()
            if info.get("current_model_size"):
                model_info["current_model_size"] = info["current_model_size"]
                model_info["current_precision"] = info.get("current_precision")

            return {"tools": tools, "count": len(tools), "model": model_info}

        except Exception as e:
            logger.error(f"[MCP] 列出工具失败: {e}", exc_info=True)
            return {"tools": [], "count": 0, "error": str(e)}

    async def _handle_restore(
        self,
        media_path: str,
        model_size: str = "3b",
        resolution: int = 2160,
        seed: int = 1373201197,
        output_dir: str | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        """图像/视频修复工具处理函数。

        两条路径（P3-e）：
        1. 进程内已加载引擎（嵌入式/测试）：直接按扩展名分发到 infer_image / infer_video；
        2. 无进程内引擎（MCP stdio 进程的常态）：经本机 HTTP 服务 ``POST /api/restore/``
           提交（走 TaskQueue 单 worker 串行队列 + 历史落账 + PathGuard 复验），轮询到终态。

        Args:
            media_path: 输入媒体文件绝对路径。
            model_size: 模型尺寸（3b/7b/7b_sharp），服务模式下映射为表单 dit_model。
            resolution: 输出分辨率。
            seed: 随机种子。
            output_dir: 输出目录（仅进程内引擎路径支持；服务模式不支持自定义）。

        Returns:
            包含修复结果的字典（success/output_path/processing_time/media_type/task_id）。
        """
        try:
            import os

            from fastapi import HTTPException

            from app.integrated_app.config import load_config
            from app.integrated_app.routes.restore.common import assert_allowed_local_path, detect_media_type

            # P0：MCP 入口与 HTTP 入口共用同一份路径白名单（runtime.security.allowed_base_dirs），
            # 否则 MCP 工具会成为绕过 PathGuard 读取任意本地文件并写产物的旁路
            mcp_config = load_config(strict=False)
            try:
                assert_allowed_local_path(media_path, mcp_config, message="不允许访问该路径（不在允许的目录范围内）")
                if output_dir:
                    assert_allowed_local_path(
                        output_dir, mcp_config, message="不允许写入该路径（不在允许的目录范围内）"
                    )
            except HTTPException as exc:
                return {"success": False, "message": str(exc.detail)}

            media_type = detect_media_type(os.path.splitext(media_path)[1])
            if media_type is None:
                return {
                    "success": False,
                    "message": f"不支持的文件格式: {os.path.splitext(media_path)[1]}",
                }

            from app.integrated_app.model_registry import model_registry

            engine = model_registry.get_engine()
            if engine is None:
                # P3-e：MCP stdio 进程与 HTTP 服务不同进程，进程内通常没有已加载引擎
                # （历史实现在此直接失败，工具形同虚设）。收敛路径：经本机 HTTP API 提交，
                # 走 TaskQueue 单 worker 串行队列 + 历史落账 + PathGuard 复验，再轮询到终态。
                if output_dir:
                    return {
                        "success": False,
                        "message": "经本机服务提交时不支持自定义 output_dir（产物统一写入 outputs/）",
                    }
                return await asyncio.to_thread(
                    submit_restore_via_service,
                    media_path,
                    resolution=resolution,
                    seed=seed,
                    model_size=model_size,
                )

            base_dir = output_dir or os.path.join(os.getcwd(), "outputs")
            out_dir = os.path.join(base_dir, media_type)

            if media_type == "image":
                from app.integrated_app.engines.seedvr2_engine import ImageInferenceConfig

                image_config = ImageInferenceConfig(resolution=resolution, seed=seed)
                result = await engine.infer_image(
                    image_path=media_path,
                    output_dir=out_dir,
                    config=image_config,
                )
            else:
                result = await engine.infer_video(
                    video_path=media_path,
                    output_dir=out_dir,
                    resolution=resolution,
                    seed=seed,
                )

            response: dict[str, Any] = {
                "success": result.success,
                "output_path": result.output_path,
                "processing_time": result.processing_time,
                "media_type": media_type,
            }
            if result.error:
                response["message"] = result.error
            if result.metadata:
                response["metadata"] = result.metadata
            return response

        except Exception as e:
            logger.error(f"[MCP] 修复任务失败: {e}", exc_info=True)
            return {"success": False, "message": str(e)}

    async def _handle_status(self, **kwargs: Any) -> dict[str, Any]:
        """模型加载状态工具处理函数。

        Returns:
            模型状态与 GPU 显存信息。
        """
        try:
            from app.integrated_app.gpu_backend import gpu_manager
            from app.integrated_app.model_registry import model_registry

            info = model_registry.get_status()
            status: dict[str, Any] = {
                "model_loaded": model_registry.model_loaded,
                "current_model_size": info.get("current_model_size"),
                "current_precision": info.get("current_precision"),
                "model_info": model_registry.model_info or None,
            }

            try:
                gpu_info = gpu_manager.get_gpu_info()
                status["gpu"] = {
                    "available": gpu_manager.is_gpu_available,
                    "name": gpu_info.name,
                    "vram_total_gb": round(gpu_info.total_vram_mb / 1024, 2),
                    "vram_used_gb": round((gpu_info.total_vram_mb - gpu_info.available_vram_mb) / 1024, 2),
                }
            except Exception as e:  # noqa: BLE001 — GPU 信息是尽力而为
                status["gpu"] = {"error": str(e)}

            return status

        except Exception as e:
            logger.error(f"[MCP] 获取模型状态失败: {e}", exc_info=True)
            return {"error": str(e)}

    async def _handle_history(
        self,
        task_type: str | None = None,
        status: str | None = None,
        limit: int = 20,
        **kwargs: Any,
    ) -> dict[str, Any]:
        """历史记录查询工具处理函数。

        Args:
            task_type: 任务类型筛选（image/video）。
            status: 状态筛选。
            limit: 返回条数上限。

        Returns:
            历史记录列表与统计。
        """
        try:
            from app.integrated_app.config import get_app_config
            from app.integrated_app.history_db import HistoryDB

            config = get_app_config()
            db_path = config.get("history", {}).get("db_path", "data/history.db")

            limit = max(1, min(int(limit), 100))
            records: list[dict[str, Any]] = []
            total = 0

            async with HistoryDB(db_path=db_path) as db:
                await db.initialize()
                rows, total = await db.get_records(
                    task_type=task_type,
                    status=status,
                    limit=limit,
                    offset=0,
                )
                for r in rows:
                    records.append(
                        {
                            "id": r.id,
                            "task_type": r.task_type,
                            "input_file": r.input_file,
                            "output_file": r.output_file,
                            "status": r.status,
                            "model_size": r.model_size,
                            "error_message": r.error_message,
                            "created_at": r.created_at,
                        }
                    )

            return {
                "records": records,
                "total": total,
                "limit": limit,
            }

        except Exception as e:
            logger.error(f"[MCP] 查询历史失败: {e}", exc_info=True)
            return {"records": [], "total": 0, "error": str(e)}

    # -----------------------------------------------------------------------
    # 传输层
    # -----------------------------------------------------------------------

    @staticmethod
    def _parse_message(line: str) -> MCPRequest | None:
        """解析一行 JSON-RPC 消息。

        Args:
            line: JSON 字符串行。

        Returns:
            MCPRequest 实例，解析失败返回 None。
        """
        line = line.strip()
        if not line:
            return None

        try:
            data = json.loads(line)
            return MCPRequest(
                id=data.get("id"),
                method=data.get("method", ""),
                params=data.get("params", {}),
            )
        except json.JSONDecodeError as e:
            logger.warning(f"[MCP] JSON 解析失败: {e}, line: {line[:100]}")
            return None

    async def run_stdio(self) -> None:
        """通过 stdio 运行 MCP 服务器。

        从 stdin 读取 JSON-RPC 请求，处理后将响应写入 stdout。
        这是 Claude Desktop 等桌面客户端的标准接入方式。
        """
        logger.info("[MCP] MCP 服务器启动 (stdio 模式)")

        reader = asyncio.StreamReader()
        protocol = asyncio.StreamReaderProtocol(reader)

        await asyncio.get_event_loop().connect_read_pipe(lambda: protocol, sys.stdin)

        while True:
            try:
                line = await reader.readline()
                if not line:
                    break

                line_str = line.decode("utf-8", errors="replace")
                request = self._parse_message(line_str)

                if request is None:
                    continue

                response = await self._handle_request(request)
                response_json = response.to_json()

                sys.stdout.write(response_json + "\n")
                sys.stdout.flush()

            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error(f"[MCP] 主循环错误: {e}", exc_info=True)

        logger.info("[MCP] MCP 服务器停止")


# ---------------------------------------------------------------------------
# 便捷启动函数
# ---------------------------------------------------------------------------


def run_mcp_server(transport: str = "stdio") -> None:
    """启动 MCP 服务器。

    Args:
        transport: 传输方式，目前支持 "stdio"。
    """
    server = MCPServer()

    if transport == "stdio":
        asyncio.run(server.run_stdio())
    else:
        raise ValueError(f"不支持的传输方式: {transport}")


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    run_mcp_server()
