"""P0 回归：本地路径入口必须经过 PathGuard 白名单。

背景（2026-12-25 后端审查 P0-1）：
- ``POST /api/restore/`` 与 ``POST /api/restore/batch`` 的 ``folder_path`` 分支
  此前直接 ``os.walk`` 任意目录并把首个媒体文件当作任务输入，未调用 PathGuard；
- MCP ``restore`` 工具与 ``/api/engine/submit`` 同样按裸路径直读文件。

修复后统一走 ``common.assert_allowed_local_path``（与 scan-folder/download 同源
``runtime.security.allowed_base_dirs``）与 ``collect_media_files_in_folder``
（限深限数遍历，复用 scan 的 ``_limited_walk``）。
"""

from __future__ import annotations

import os
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from PIL import Image

from app.integrated_app.routes.restore import common
from tests.conftest import allow_tmp_in_whitelist, csrf_post


class TestAssertAllowedLocalPath:
    def test_outside_whitelist_rejected_403(self, tmp_path):
        cfg = {"runtime": {"security": {"allowed_base_dirs": ["outputs/"]}}}
        with pytest.raises(HTTPException) as ei:
            common.assert_allowed_local_path(tmp_path, cfg)
        assert ei.value.status_code == 403
        # 403 消息不得回显用户路径（防目录探测）
        assert str(tmp_path) not in str(ei.value.detail)

    def test_inside_whitelist_accepted(self, tmp_path):
        cfg = {"runtime": {"security": {"allowed_base_dirs": [str(tmp_path)]}}}
        assert common.assert_allowed_local_path(tmp_path, cfg) == tmp_path

    def test_symlink_escape_rejected(self, tmp_path):
        """白名单内目录里的符号链接指向外部 → resolve 后越界，必须拒绝。"""
        allowed = tmp_path / "allowed"
        allowed.mkdir()
        outside = tmp_path / "outside"
        outside.mkdir()
        link = allowed / "link"
        try:
            os.symlink(outside, link, target_is_directory=True)
        except (OSError, NotImplementedError):
            pytest.skip("当前环境无法创建目录符号链接")
        cfg = {"runtime": {"security": {"allowed_base_dirs": [str(allowed)]}}}
        with pytest.raises(HTTPException) as ei:
            common.assert_allowed_local_path(link, cfg)
        assert ei.value.status_code == 403

    def test_default_whitelist_when_config_missing(self, tmp_path):
        """配置缺 security 段时回退默认 outputs/ + data/uploads/（tmp_path 仍越界）。"""
        with pytest.raises(HTTPException) as ei:
            common.assert_allowed_local_path(tmp_path, {})
        assert ei.value.status_code == 403


class TestCollectMediaFilesInFolder:
    def test_collects_media_and_skips_non_media(self, tmp_path):
        Image.new("RGB", (4, 4)).save(tmp_path / "a.png")
        (tmp_path / "note.txt").write_text("x", encoding="utf-8")
        sub = tmp_path / "sub"
        sub.mkdir()
        Image.new("RGB", (4, 4)).save(sub / "b.jpg")
        files, truncated = common.collect_media_files_in_folder(tmp_path, common.IMAGE_EXTENSIONS)
        names = sorted(os.path.basename(p) for p, _ in files)
        assert names == ["a.png", "b.jpg"]
        assert truncated is False

    def test_max_files_truncates(self, tmp_path):
        for i in range(3):
            Image.new("RGB", (4, 4)).save(tmp_path / f"{i}.png")
        files, truncated = common.collect_media_files_in_folder(tmp_path, common.IMAGE_EXTENSIONS, max_files=1)
        assert len(files) == 1
        assert truncated is True

    def test_depth_limit_applies(self, tmp_path):
        deep = tmp_path
        for i in range(4):
            deep = deep / f"d{i}"
        deep.mkdir(parents=True)
        Image.new("RGB", (4, 4)).save(deep / "deep.png")
        Image.new("RGB", (4, 4)).save(tmp_path / "top.png")
        files, _ = common.collect_media_files_in_folder(tmp_path, common.IMAGE_EXTENSIONS, max_depth=1)
        names = [os.path.basename(p) for p, _ in files]
        assert "top.png" in names
        assert "deep.png" not in names


@pytest.mark.integration
class TestFolderPathGuardRoutes:
    """接口级回归：白名单外的 folder_path 必须 403，白名单内不再被误拒。"""

    @staticmethod
    def _bypass_gpu(monkeypatch):
        import app.integrated_app.routes.restore.batch as batch_module
        import app.integrated_app.routes.restore.upload as upload_module

        monkeypatch.setattr(upload_module, "gpu_manager", SimpleNamespace(is_gpu_available=True))
        monkeypatch.setattr(batch_module, "gpu_manager", SimpleNamespace(is_gpu_available=True))

    @staticmethod
    def _outside_dir(tmp_path, name: str):
        # pytest 的 tmp_path.parent 为本次运行根目录；新建一个不在 tmp_path 子树下的兄弟目录
        outside = tmp_path.parent / name
        outside.mkdir(exist_ok=True)
        Image.new("RGB", (8, 8)).save(outside / "in.png")
        return outside

    def test_upload_folder_outside_whitelist_403(self, test_app, tmp_path, monkeypatch):
        self._bypass_gpu(monkeypatch)
        outside = self._outside_dir(tmp_path, "outside_upload_guard")
        resp = csrf_post(test_app, "/api/restore/", data={"folder_path": str(outside)})
        assert resp.status_code == 403
        body = resp.json()
        assert body["success"] is False
        assert body["error"]["code"] == "FORBIDDEN"

    def test_batch_folder_outside_whitelist_403(self, test_app, tmp_path, monkeypatch):
        self._bypass_gpu(monkeypatch)
        outside = self._outside_dir(tmp_path, "outside_batch_guard")
        resp = csrf_post(test_app, "/api/restore/batch", data={"folder_path": str(outside)})
        assert resp.status_code == 403
        body = resp.json()
        assert body["success"] is False
        assert body["error"]["code"] == "FORBIDDEN"

    def test_upload_folder_inside_whitelist_passes_guard(self, test_app, tmp_path, monkeypatch):
        """白名单内的空目录：过守卫后应报「未找到图片或视频」400，而不是 403。"""
        self._bypass_gpu(monkeypatch)
        allow_tmp_in_whitelist(test_app, tmp_path)
        empty = tmp_path / "empty_folder"
        empty.mkdir()
        resp = csrf_post(test_app, "/api/restore/", data={"folder_path": str(empty)})
        assert resp.status_code == 400
        assert "未找到" in resp.json()["error"]["message"]

    def test_batch_folder_inside_whitelist_passes_guard(self, test_app, tmp_path, monkeypatch):
        self._bypass_gpu(monkeypatch)
        allow_tmp_in_whitelist(test_app, tmp_path)
        empty = tmp_path / "empty_folder_batch"
        empty.mkdir()
        resp = csrf_post(test_app, "/api/restore/batch", data={"folder_path": str(empty)})
        assert resp.status_code == 400
        assert "未找到" in resp.json()["error"]["message"]


class TestMcpRestorePathGuard:
    def test_mcp_restore_outside_whitelist_rejected(self, tmp_path):
        import asyncio

        from app.integrated_app.mcp_server import MCPServer

        server = MCPServer()
        outside = tmp_path.parent / "outside_mcp_guard"
        outside.mkdir(exist_ok=True)
        Image.new("RGB", (8, 8)).save(outside / "in.png")
        result = asyncio.run(server._handle_restore(media_path=str(outside / "in.png")))
        assert result["success"] is False
        assert "不允许" in result["message"]
