#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""SVR-09：CLI 全命令面与参数契约测试（无需服务/GPU）。"""

from __future__ import annotations

import pytest

from scripts.agent_cli import EXIT_INVALID_ARGS, EXIT_MISSING_RESOURCE, main


def test_help_lists_all_commands(capsys):
    with pytest.raises(SystemExit) as exc:
        main(["--help"])
    assert exc.value.code == 0
    out = capsys.readouterr().out
    for command in ("restore", "batch", "jobs", "download", "history", "settings", "serve"):
        assert command in out


def test_batch_missing_folder_is_resource_error(capsys, tmp_path):
    rc = main(["batch", "--folder", str(tmp_path / "missing"), "--json"])
    assert rc == EXIT_MISSING_RESOURCE
    assert "文件夹不存在" in capsys.readouterr().out


def test_download_requires_identifier(capsys):
    rc = main(["download", "--json"])
    assert rc == EXIT_INVALID_ARGS
    assert "task-id" in capsys.readouterr().out


def test_settings_rejects_unknown_key(capsys):
    rc = main(["settings", "--set", "no_such_key=1", "--json"])
    assert rc == EXIT_INVALID_ARGS
    assert "未知设置项" in capsys.readouterr().out
