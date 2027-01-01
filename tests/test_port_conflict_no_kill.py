"""SVR-01 回归：端口冲突只顺延，绝不强杀外部进程。

审计结论要求删除 `_kill_port_process()` / `taskkill /F` 路径：端口被其它
进程占用时，应用只能选择下一个可用端口，不能终止不属于自己的进程。
"""

from __future__ import annotations

import socket
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
APP_SERVER = PROJECT_ROOT / "app" / "integrated_app" / "app_server.py"


def test_no_taskkill_or_process_kill_in_server():
    source = APP_SERVER.read_text(encoding="utf-8")
    assert "taskkill" not in source.lower()
    assert "_kill_port_process" not in source
    assert "netstat" not in source.lower()


def test_find_available_port_skips_busy_port():
    from app.integrated_app.app_server import find_available_port

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as holder:
        holder.bind(("127.0.0.1", 0))
        holder.listen(1)
        busy = holder.getsockname()[1]
        assert find_available_port(busy) != busy


def test_main_defers_to_next_port_when_bind_races(monkeypatch):
    from app.integrated_app import app_server

    calls: list[int] = []

    def fake_run(app, host, port, **kwargs):  # noqa: ANN001, ARG001
        calls.append(port)
        if len(calls) == 1:
            raise OSError("[WinError 10048] Only one usage of each socket address")

    import uvicorn

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as holder:
        holder.bind(("127.0.0.1", 0))
        holder.listen(1)
        busy = holder.getsockname()[1]

        monkeypatch.setattr(
            app_server,
            "load_config",
            lambda: {"server": {"host": "127.0.0.1", "port": busy}, "logging": {"level": "INFO"}},
        )
        monkeypatch.setattr(app_server, "create_app", lambda config: object())
        monkeypatch.setattr(app_server, "setup_logging", lambda config: None)
        monkeypatch.setattr(uvicorn, "run", fake_run)

        app_server.main()

    assert len(calls) == 2, f"应重试一次，实际调用: {calls}"
    assert calls[0] != busy
    assert calls[1] > calls[0]
