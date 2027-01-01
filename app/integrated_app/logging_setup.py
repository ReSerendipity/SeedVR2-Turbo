# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""日志初始化（SVR-03 从 app_server.py 拆出）。"""

from __future__ import annotations

import contextlib
import json
import logging
import logging.handlers
import os
import sys

from app.integrated_app.middleware.request_id import RequestIDLogFilter
from app.integrated_app.middleware.tracing import TraceLogFilter

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

LOG_FORMAT = "[%(asctime)s] [%(levelname)s] [PID:%(process)d TID:%(thread)d] [%(name)s:%(filename)s:%(lineno)d] [req=%(request_id)s] [trace=%(trace_id)s] %(message)s"  # noqa: E501


class JSONLogFormatter(logging.Formatter):
    """结构化 JSON 日志格式器（LOG_FORMAT=json 时启用）。

    输出单行 JSON 事件流（ts/level/logger/request_id/trace_id/msg...），
    供 ELK / Loki / CloudWatch 等采集器直接解析，无需 grok 正则（12-Factor XI）。
    """

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, object] = {
            "ts": self.formatTime(record, datefmt="%Y-%m-%dT%H:%M:%S%z"),
            "level": record.levelname,
            "logger": record.name,
            "module": f"{record.module}:{record.lineno}",
            "pid": record.process,
            "request_id": getattr(record, "request_id", "-"),
            "trace_id": getattr(record, "trace_id", "-"),
            "msg": record.getMessage(),
        }
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        try:
            return json.dumps(payload, ensure_ascii=False)
        except (TypeError, ValueError):  # 消息含不可序列化对象时降级为字符串
            payload["msg"] = str(payload.get("msg", ""))
            return json.dumps(payload, ensure_ascii=False, default=str)


def setup_logging(config: dict | None = None) -> None:
    """集中配置日志：控制台 + 按大小轮转的文件双通道输出。

    从 config.yaml 的 ``logging`` 段读取 level / file / max_size_mb / backup_count，
    与配置文件定义保持一致，修复此前仅 basicConfig 输出到 stderr、日志不落盘的问题。
    日志级别与路径支持环境变量覆盖（优先级高于配置）：
    - ``LOG_LEVEL``：DEBUG / INFO / WARNING / ERROR
    - ``LOG_PATH``：日志文件路径，默认 ``<项目根>/logs/app.log``

    Args:
        config: 应用配置字典，可为 None（使用默认值）。
    """
    log_cfg = (config or {}).get("logging", {}) or {}
    level_name = str(os.environ.get("LOG_LEVEL", log_cfg.get("level", "INFO"))).upper()
    log_level = getattr(logging, level_name, logging.INFO)
    log_file = str(os.environ.get("LOG_PATH", log_cfg.get("file", "logs/app.log")))
    max_bytes = int(log_cfg.get("max_size_mb", 50)) * 1024 * 1024
    backup_count = int(log_cfg.get("backup_count", 3))

    # B-9：stdout/stderr 显式 UTF-8（桌面端 Python 子进程 stdout 重定向到
    # logs/python_*.log，Windows 默认按 GBK 解码会把中文日志写坏；与文件
    # handler 的 utf-8 对齐，避免同一份日志两种编码）。
    for _stream in (sys.stdout, sys.stderr):
        if _stream is None:
            continue
        reconfigure = getattr(_stream, "reconfigure", None)
        if callable(reconfigure):
            with contextlib.suppress(AttributeError, ValueError, OSError):
                reconfigure(encoding="utf-8", errors="replace")

    handlers: list[logging.Handler | None] = [
        logging.StreamHandler(sys.stdout),
    ]
    if max_bytes > 0:
        try:
            log_path = os.path.join(PROJECT_ROOT, log_file)
            os.makedirs(os.path.dirname(log_path), exist_ok=True)
            handlers.append(
                logging.handlers.RotatingFileHandler(
                    log_path,
                    maxBytes=max_bytes,
                    backupCount=backup_count,
                    encoding="utf-8",
                )
            )
        except (OSError, ValueError) as exc:  # 文件路径不可写时降级为仅控制台
            if handlers[0] is not None:
                handlers[0].setLevel(logging.WARNING)
            logging.getLogger("seedvr2").warning(f"文件日志初始化失败，降级为仅控制台输出: {exc}")

    formatter: logging.Formatter
    # P3-8 结构化日志开关：LOG_FORMAT=json 输出 JSON 事件流（容器/聚合采集场景），
    # 默认 text 保持人类可读格式
    if str(os.environ.get("LOG_FORMAT", "text")).lower() == "json":
        formatter = JSONLogFormatter()
    else:
        formatter = logging.Formatter(LOG_FORMAT, datefmt="%Y-%m-%d %H:%M:%S")
    for handler in handlers:
        if handler is not None:
            handler.setFormatter(formatter)
            handler.addFilter(RequestIDLogFilter())
            handler.addFilter(TraceLogFilter())

    logging.basicConfig(
        level=log_level,
        handlers=[h for h in handlers if h is not None],
        force=True,
    )
