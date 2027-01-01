"""P3-e 回归：/api/engine/submit 经 TaskQueue 串行执行；MCP restore 经本机 HTTP 服务提交。

背景（2026-12-25 后端审查 P3-e）：
- ``/api/engine/submit`` 历史实现调用 ``EngineScheduler.submit()``，任务进入调度器自有
  ThreadPoolExecutor，与主任务队列的单 worker 并行 → 同一张 GPU 可能同时加载两份模型；
- MCP ``restore`` 工具在 stdio 进程内 ``model_registry.get_engine()`` 恒为 None（引擎在
  HTTP 服务进程里），历史实现直接失败；修复后经本机 HTTP API 提交并轮询到终态。
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from tests.conftest import csrf_post


def _write_file(path, data: bytes = b"data") -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return str(path)


def _register_fake_engine(name: str):
    """向 EngineRegistry 注入一个可用的假引擎（测试结束由调用方清理）。"""
    from app.integrated_app.optimization.engine.engine_scheduler import (
        EngineRegistry,
        Upscaler,
        UpscaleResult,
    )

    class _FakeUpscaler(Upscaler):
        engine_name = name
        engine_version = "1.0"
        capabilities: list = []
        requires_gpu = False
        requires_cuda = False

        def is_available(self) -> bool:
            return True

        def get_info(self) -> dict:
            return {"name": name}

        def do_upscale(self, input_path: str, output_path: str, **kwargs) -> UpscaleResult:
            with open(output_path, "wb") as handle:
                handle.write(b"restored")
            return UpscaleResult(success=True, output_path=output_path, processing_time=0.01, metadata={"engine": name})

    EngineRegistry._registry[name] = _FakeUpscaler
    return name


def _cleanup_fake_engine(name: str) -> None:
    from app.integrated_app.optimization.engine.engine_scheduler import EngineRegistry

    EngineRegistry._registry.pop(name, None)
    EngineRegistry._instances.pop(name, None)


class TestEngineSchedulerPrepareExecute:
    def test_prepare_does_not_run_until_execute(self, tmp_path):
        from app.integrated_app.optimization.engine.engine_scheduler import EngineScheduler

        name = _register_fake_engine("fake_engine_prep")
        sched = EngineScheduler(max_workers=1)
        try:
            inp = _write_file(tmp_path / "in.png")
            out = _write_file(tmp_path / "out.png", b"")
            tid = sched.prepare(engine_name=name, input_path=inp, output_path=out)
            assert sched.get_task_status(tid) == "pending"
            assert sched.get_result(tid) is None

            sched.execute(tid)
            assert sched.get_task_status(tid) == "completed"
            result = sched.get_result(tid)
            assert result is not None and result.success is True
            assert result.output_path == out
        finally:
            sched.shutdown()
            _cleanup_fake_engine(name)

    def test_mark_error_sets_pending_task_failed(self, tmp_path):
        from app.integrated_app.optimization.engine.engine_scheduler import EngineScheduler

        name = _register_fake_engine("fake_engine_mark")
        sched = EngineScheduler(max_workers=1)
        try:
            tid = sched.prepare(engine_name=name, input_path="a", output_path="b")
            sched.mark_error(tid, "队列已满")
            assert sched.get_task_status(tid) == "error"
        finally:
            sched.shutdown()
            _cleanup_fake_engine(name)


@pytest.mark.integration
class TestEngineSubmitViaTaskQueue:
    def test_engine_submit_is_enqueued_into_shared_task_queue(self, test_app):
        name = _register_fake_engine("fake_engine_route")
        uploads = os.path.join(os.getcwd(), "data", "uploads")
        os.makedirs(uploads, exist_ok=True)
        inp = os.path.join(uploads, "engine_route_in.png")
        out = os.path.join(uploads, "engine_route_out.png")
        for p in (inp, out):
            if os.path.exists(p):
                os.remove(p)
        with open(inp, "wb") as handle:
            handle.write(b"in")

        tq = test_app.app.state.task_queue
        submitted: list[str] = []
        orig_submit = tq.submit

        async def spy_submit(task_id, coro_factory, on_cancel=None):
            submitted.append(task_id)
            return await orig_submit(task_id, coro_factory, on_cancel=on_cancel)

        tq.submit = spy_submit
        try:
            query = urllib.parse.urlencode({"engine_name": name, "input_path": inp, "output_path": out})
            resp = csrf_post(test_app, f"/api/engine/submit?{query}")
            assert resp.status_code == 200, resp.text
            body = resp.json()
            assert body["success"] is True
            task_id = body["data"]["task_id"]
            assert submitted == [task_id], "引擎任务必须经统一 TaskQueue 入队，而非调度器自有线程池"

            final = "unknown"
            for _ in range(60):
                status_resp = test_app.get(f"/api/engine/task/{task_id}")
                final = status_resp.json()["data"]["status"]
                if final in ("completed", "error"):
                    break
                import time

                time.sleep(0.05)
            assert final == "completed", f"任务应经队列 worker 执行完成，实际状态: {final}"
        finally:
            tq.submit = orig_submit
            _cleanup_fake_engine(name)
            for p in (inp, out):
                if os.path.exists(p):
                    os.remove(p)

    def test_engine_submit_rejects_path_outside_whitelist(self, test_app):
        resp = csrf_post(
            test_app,
            "/api/engine/submit?engine_name=x&input_path=" + urllib.parse.quote("/etc/passwd"),
        )
        assert resp.status_code == 403
        assert resp.json()["error"]["code"] == "PATH_NOT_ALLOWED"


class _StubHandler(BaseHTTPRequestHandler):
    """本机 HTTP 服务桩：模拟 /api/system/health、/api/restore/ 与 /result。"""

    state: dict = {}

    def log_message(self, *args):  # noqa: ANN002 - 静音测试日志
        return

    def _send_json(self, payload: dict, extra_headers: dict[str, str] | None = None) -> None:
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler 约定
        if self.path == "/api/system/health":
            self._send_json(
                {"status": "ok"},
                extra_headers={"Set-Cookie": "csrf_token=tok.sig; Path=/; SameSite=Strict"},
            )
            return
        if self.path.startswith("/api/restore/") and self.path.endswith("/result"):
            type(self).state["polls"] = type(self).state.get("polls", 0) + 1
            if type(self).state.get("final_status", "completed") == "failed":
                data = {"task_id": "t-1", "status": "failed", "error": "boom"}
            elif type(self).state["polls"] < 2:
                data = {"task_id": "t-1", "status": "processing", "progress": 10}
            else:
                data = {
                    "task_id": "t-1",
                    "status": "completed",
                    "output_path": "/out/restored.png",
                    "processing_time": 1.5,
                }
            self._send_json({"success": True, "data": data})
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler 约定
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode()
        type(self).state["post_seen"] = {
            "path": self.path,
            "csrf": self.headers.get("X-CSRF-Token"),
            "cookie": self.headers.get("Cookie"),
            "form": raw,
        }
        self._send_json(
            {
                "success": True,
                "data": {"task_id": "t-1", "record_id": 1, "task_type": "image", "status": "pending"},
            }
        )


@pytest.fixture
def stub_service():
    _StubHandler.state = {"polls": 0, "post_seen": None, "final_status": "completed"}
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _StubHandler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()
    srv.server_close()
    thread.join(timeout=2)


class TestMcpRestoreViaService:
    def test_submit_polls_to_completion_and_sends_csrf(self, stub_service, monkeypatch):
        from app.integrated_app import mcp_server

        monkeypatch.setattr(mcp_server, "_MCP_RESTORE_POLL_INTERVAL_SECONDS", 0.01)
        res = mcp_server.submit_restore_via_service(
            "/x/in.png",
            resolution=1024,
            seed=7,
            model_size="3b",
            base_url=stub_service,
            poll_timeout=5,
        )
        assert res["success"] is True
        assert res["output_path"] == "/out/restored.png"
        assert res["processing_time"] == 1.5
        assert res["task_id"] == "t-1"
        assert _StubHandler.state["polls"] >= 2

        seen = _StubHandler.state["post_seen"]
        assert seen["path"] == "/api/restore/"
        assert seen["csrf"] == "tok.sig"
        assert seen["cookie"] == "csrf_token=tok.sig"
        assert "file_path=%2Fx%2Fin.png" in seen["form"]
        assert "resolution=1024" in seen["form"]
        assert "dit_model=3b" in seen["form"]

    def test_failed_task_maps_to_failure_result(self, stub_service, monkeypatch):
        from app.integrated_app import mcp_server

        monkeypatch.setattr(mcp_server, "_MCP_RESTORE_POLL_INTERVAL_SECONDS", 0.01)
        _StubHandler.state["final_status"] = "failed"
        res = mcp_server.submit_restore_via_service("/x/in.png", base_url=stub_service, poll_timeout=5)
        assert res["success"] is False
        assert "boom" in res["message"]
        assert res["task_id"] == "t-1"

    def test_unreachable_service_returns_readable_error(self):
        from app.integrated_app.mcp_server import submit_restore_via_service

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        res = submit_restore_via_service("/x/in.png", base_url=f"http://127.0.0.1:{port}", poll_timeout=1)
        assert res["success"] is False
        assert "无法连接" in res["message"]

    def test_handle_restore_falls_back_to_service_without_in_process_engine(self, monkeypatch):
        from app.integrated_app import mcp_server
        from app.integrated_app.model_registry import model_registry

        monkeypatch.setattr(model_registry, "get_engine", lambda: None)
        calls: dict = {}

        def fake_submit(media_path, **kwargs):
            calls["media_path"] = media_path
            calls["kwargs"] = kwargs
            return {
                "success": True,
                "output_path": "/out.png",
                "task_id": "t-9",
                "media_type": "image",
                "processing_time": 1.0,
            }

        monkeypatch.setattr(mcp_server, "submit_restore_via_service", fake_submit)
        media = os.path.join(os.getcwd(), "outputs", "mcp_fallback.png")
        res = asyncio.run(mcp_server.MCPServer()._handle_restore(media_path=media, resolution=512, seed=3))
        assert res["success"] is True
        assert res["output_path"] == "/out.png"
        assert calls["media_path"] == media
        assert calls["kwargs"]["resolution"] == 512
        assert calls["kwargs"]["seed"] == 3
        assert calls["kwargs"]["model_size"] == "3b"

    def test_handle_restore_rejects_custom_output_dir_in_service_mode(self, monkeypatch):
        from app.integrated_app import mcp_server
        from app.integrated_app.model_registry import model_registry

        monkeypatch.setattr(model_registry, "get_engine", lambda: None)
        media = os.path.join(os.getcwd(), "outputs", "mcp_outdir.png")
        out_dir = os.path.join(os.getcwd(), "outputs", "custom_out")
        res = asyncio.run(mcp_server.MCPServer()._handle_restore(media_path=media, output_dir=out_dir))
        assert res["success"] is False
        assert "output_dir" in res["message"]
