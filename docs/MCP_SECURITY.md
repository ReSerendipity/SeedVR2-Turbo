# MCP 工具能力与权限边界（SVR-08）

MCP 服务器（`app/integrated_app/mcp_server.py`）默认走 stdio，工具白名单与调用预算来自 `runtime.security`。本文是工具能力的唯一口径；新增工具必须同步更新此表和 `mcp_enabled_tools` 默认值。

## 工具与风险级别

| 工具 | 风险 | 只读 | 会写产物 | 用途 |
| --- | --- | --- | --- | --- |
| `list_tools` | read | 是 | 否 | 列出工具、模型尺寸/精度 |
| `status` | read | 是 | 否 | 模型加载状态、GPU 显存 |
| `history` | read | 是 | 否 | 查询修复历史（分页/筛选） |
| `audit` | read | 是 | 否 | 查询 MCP 调用审计（按 job/call） |
| `restore` | write | 否 | 是 | 提交图像/视频修复，写 `outputs/` |

`tools/list` 同时返回：

```json
{
  "riskLevel": "write",
  "annotations": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  }
}
```

`destructiveHint=true` 只表示会写文件，不代表会删除已有文件；MCP 目前没有删除/覆盖历史产物的工具。

## 权限边界

- **白名单**：`runtime.security.mcp_enabled_tools` 同时在 `tools/list` 与 `tools/call` 过滤；空列表 = 全部禁用。
- **频率预算**：`mcp_max_calls_per_minute` 是滑动 60 秒窗口；超限返回 `-32000`。0 = 不限频，仅建议本机调试使用。
- **路径**：`restore` 的 `media_path` 由引擎/路由的路径守卫校验；MCP 不额外放宽 `allowed_base_dirs`。
- **执行路径（P3-e）**：MCP stdio 进程通常没有进程内引擎，`restore` 经本机 HTTP 服务
  `POST /api/restore/`（`file_path` 模式）提交并轮询 `/api/restore/{task_id}/result` 到终态——
  与 WebUI 任务共享 TaskQueue 单 worker 串行队列、历史落账与重试降级；服务端会再次过 PathGuard。
  服务模式不支持自定义 `output_dir`（产物统一写入 `outputs/`）；服务启用 BasicAuth 时凭据取自
  `SEEDVR2_AUTH_USERNAME` / `SEEDVR2_AUTH_PASSWORD` 环境变量。
- **无提权**：MCP 不提供 shell、端口管理、更新器或任意文件读写工具；这些能力只在 HTTP/CLI 的显式入口。

## 审计日志

- 路径：`runtime.security.mcp_audit_log`，默认 `data/mcp_audit.jsonl`（相对项目根目录）。
- 每次 `tools/call`（包括被拒绝的未知/禁用/超预算调用）追加一行 JSONL：

```json
{
  "ts": "2026-12-05T13:00:00+00:00",
  "tool": "restore",
  "risk": "write",
  "request_id": "12",
  "status": "ok",
  "job_id": "job-...",
  "call_id": "mcp-18f...",
  "argument_keys": ["media_path", "resolution"],
  "duration_ms": 8123
}
```

- 只记录参数 **键名**，不记录完整路径、文本或音频内容，避免日志成为隐私副本。
- `job_id` 优先取工具返回的 `job_id`/`task_id`，其次取入参；没有真实 job 时用 `call_id` 占位，响应里回传 `_mcp_call_id`。
- 查询：调用 `audit` 工具，`{"job_id": "...", "limit": 50}`；`job_id` 同时匹配 `job_id` 与 `call_id`，最多 200 条、新→旧。

## 失败语义

| 情况 | JSON-RPC 错误码 | 审计 status |
| --- | --- | --- |
| 未知工具 | -32602 | rejected |
| 白名单禁用 | -32602 | rejected |
| 超出预算 | -32000 | rejected |
| 参数类型错误 | -32602 | error |
| 工具内部异常 | -32603 | error |

审计写入失败只告警，不影响工具返回；但生产环境应把日志目录纳入磁盘监控。
