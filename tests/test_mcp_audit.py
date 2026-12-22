"""SVR-08：MCP 工具风险级别与按 job/call 查询的审计日志。"""

from __future__ import annotations

import json

import pytest

from app.integrated_app.mcp_server import MCPRequest, MCPServer, MCPTool


def _server(tmp_path) -> MCPServer:
    server = MCPServer()
    server._audit_path = tmp_path / "audit.jsonl"
    server._enabled_tools = {"probe"}
    server._max_calls_per_minute = 0
    return server


async def _probe(job_id: str = "job-1") -> dict:
    return {"success": True, "job_id": job_id}


def _register_probe(server: MCPServer, risk: str = "write") -> None:
    server.register_tool(
        MCPTool(
            name="probe",
            description="test probe",
            input_schema={"type": "object", "properties": {}},
            handler=_probe,
            risk=risk,
        )
    )


@pytest.mark.asyncio
async def test_tools_list_exposes_risk_level_and_annotations(tmp_path):
    server = _server(tmp_path)
    _register_probe(server)
    resp = server._handle_tools_list(MCPRequest(id=1, method="tools/list"))
    tool = resp.result["tools"][0]
    assert tool["riskLevel"] == "write"
    assert tool["annotations"]["readOnlyHint"] is False
    assert tool["annotations"]["destructiveHint"] is True


@pytest.mark.asyncio
async def test_audit_log_can_be_queried_by_job_id(tmp_path):
    server = _server(tmp_path)
    _register_probe(server)
    for i, job in enumerate(("job-a", "job-b"), start=1):
        resp = await server._handle_tools_call(
            MCPRequest(
                id=i,
                method="tools/call",
                params={"name": "probe", "arguments": {"job_id": job}},
            )
        )
        assert resp.error is None
        payload = json.loads(resp.result["content"][0]["text"])
        assert payload["_mcp_call_id"].startswith("mcp-")

    rows = server._read_audit(job_id="job-a")
    assert len(rows) == 1
    assert rows[0]["job_id"] == "job-a"
    assert rows[0]["status"] == "ok"
    assert rows[0]["risk"] == "write"
    assert rows[0]["argument_keys"] == ["job_id"]


@pytest.mark.asyncio
async def test_disabled_tool_is_audited_as_rejected(tmp_path):
    server = _server(tmp_path)
    server._enabled_tools = set()
    _register_probe(server)
    resp = await server._handle_tools_call(
        MCPRequest(id=3, method="tools/call", params={"name": "probe", "arguments": {}})
    )
    assert resp.error["code"] == -32602
    rows = server._read_audit()
    assert len(rows) == 1
    assert rows[0]["status"] == "rejected"
    assert rows[0]["error"] == "tool_disabled"
