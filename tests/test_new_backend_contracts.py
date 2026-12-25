"""本轮新增后端契约单测（B19 原始素材端点 / B18 按路径提交 / D7 预设单源 / D8 任务中心 / D9 批量 SSE）。"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.integrated_app.app_server import create_app
from app.integrated_app.services.input_proxy import (
    cleanup_expired_proxies,
    ensure_input_proxy,
    find_input_proxy,
)
from tests.conftest import csrf_post


@pytest.fixture(scope="module")
def client():
    with TestClient(create_app({})) as c:
        yield c


def test_d7_restore_preferences_presets_and_defaults(client, tmp_path, monkeypatch):
    """D7：presets 整体替换 + defaults 浅 merge，均持久化到后端单源。
    隔离到临时 config 文件，避免写污染受禁区保护的仓库 config.yaml。"""
    from app.integrated_app.optimization.webui_enhancement import SettingsPersistence
    from app.integrated_app.routes.ui import parameters as ui_params

    cfg = tmp_path / "config.yaml"
    cfg.write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(ui_params, "_get_persistence", lambda: SettingsPersistence(config_path=str(cfg)))

    r = client.get("/api/ui/restore-preferences")
    assert r.status_code == 200
    data = r.json()["data"]
    assert isinstance(data.get("presets"), list)
    assert isinstance(data.get("defaults"), dict)

    # 保存预设
    r = csrf_post(client, "/api/ui/restore-preferences", json={"presets": [{"name": "P1", "values": {"seed": "42"}}]})
    assert r.status_code == 200 and r.json()["success"]
    assert r.json()["data"]["presets"][0]["name"] == "P1"

    # 非法预设（缺 name / values 非 dict）被丢弃
    r = csrf_post(
        client, "/api/ui/restore-preferences", json={"presets": [{"name": "ok", "values": {"seed": "1"}}, {"name": ""}]}
    )
    assert len(r.json()["data"]["presets"]) == 1

    # defaults 浅 merge + 整体替换
    r = csrf_post(client, "/api/ui/restore-preferences", json={"defaults": {"seed": "7", "resolution": "960"}})
    assert r.json()["data"]["defaults"]["seed"] == "7"
    r = csrf_post(client, "/api/ui/restore-preferences", json={"defaults": {"seed": "9"}, "replace_defaults": True})
    assert r.json()["data"]["defaults"] == {"seed": "9"}

    # 清理
    csrf_post(client, "/api/ui/restore-preferences", json={"presets": [], "defaults": {}, "replace_defaults": True})


def test_d8_task_center_contract(client):
    """D8：任务中心返回 active_count / active / recent / queue_size。"""
    r = client.get("/api/system/tasks/center")
    assert r.status_code == 200
    data = r.json()["data"]
    assert isinstance(data["active_count"], int)
    assert isinstance(data["active"], list)
    assert isinstance(data["recent"], list)
    assert isinstance(data["queue_size"], int)


def test_b19_input_proxy_service(tmp_path, monkeypatch):
    """B19：图片低码率代理生成、按 task_id 查找、过期清理。"""
    from app.integrated_app.services import input_proxy

    monkeypatch.setattr(input_proxy, "proxies_dir", lambda: tmp_path / "proxies")
    src = tmp_path / "input.png"
    # 1x1 PNG
    import base64

    src.write_bytes(
        base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
        )
    )
    proxy = ensure_input_proxy("test-b19-task", str(src), "image")
    assert proxy and Path(proxy).is_file()
    assert find_input_proxy("test-b19-task") == proxy
    assert find_input_proxy("../escape") is None
    assert cleanup_expired_proxies(0) == (0, 0)


def test_b19_input_endpoint_404_for_unknown_task(client):
    """B19：不存在的任务 /input 返回 404。"""
    r = client.get("/api/restore/does-not-exist-xyz/input")
    assert r.status_code == 404


def test_b18_file_path_requires_pathguard(client, monkeypatch):
    """B18：file_path 指向白名单外路径时返回 403；未提供任何输入返回 400。"""
    from app.integrated_app.gpu_backend import gpu_manager
    from app.integrated_app.routes.restore import common

    async def _noop(*a, **k):
        return None

    monkeypatch.setattr(common, "ensure_model_loaded", _noop)
    monkeypatch.setattr(type(gpu_manager), "is_gpu_available", property(lambda self: True))
    r = csrf_post(client, "/api/restore/", data={"file_path": "C:/Windows/system32/config/sam"})
    assert r.status_code == 403
    r = csrf_post(client, "/api/restore/", data={})
    assert r.status_code == 400


def test_811_history_thumbnail_endpoint(tmp_path, monkeypatch):
    """§8.11：历史缩略图端点生成 JPEG 缓存，按 size 钳位，缺失记录 404。"""
    import base64

    from app.integrated_app.app_server import create_app
    from app.integrated_app.dependencies import get_config, get_history_db
    from app.integrated_app.services import input_proxy

    monkeypatch.setattr(input_proxy, "proxies_dir", lambda: tmp_path / "proxies")
    src = tmp_path / "out.png"
    src.write_bytes(
        base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
        )
    )

    class _Rec:
        output_file = str(src)
        task_type = "image"

    class _DB:
        async def get_record(self, rid):
            return _Rec() if rid == 42 else None

    # 服务层：生成、缓存复用、缺失返回 None
    thumb = input_proxy.ensure_thumbnail(42, str(src), "image", 240)
    assert thumb and Path(thumb).is_file()
    assert input_proxy.ensure_thumbnail(42, str(src), "image", 240) == thumb
    assert input_proxy.ensure_thumbnail(999, str(tmp_path / "missing.png"), "image", 240) is None

    # 端点层：依赖注入隔离（PathGuard 白名单需包含临时目录）
    app = create_app({})
    app.dependency_overrides[get_history_db] = lambda: _DB()
    app.dependency_overrides[get_config] = lambda: {"runtime": {"security": {"allowed_base_dirs": [str(tmp_path)]}}}
    with TestClient(app) as c:
        r = c.get("/api/system/history/42/thumb?size=240")
        assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
        assert r.content[:2] == b"\xff\xd8"
        assert c.get("/api/system/history/999/thumb").status_code == 404


def test_css_layers_split_and_aggregate():
    """C6：style.css 为 @import 聚合入口，4 个分层文件按序存在且含核心声明。"""
    css = Path("app/integrated_app/static/css")
    agg = (css / "style.css").read_text(encoding="utf-8")
    for name in ("tokens.css", "base.css", "components.css", "pages.css"):
        assert f'@import url("{name}");' in agg
        assert (css / name).is_file()
    tokens = (css / "tokens.css").read_text(encoding="utf-8")
    assert "--sv-primary:" in tokens
    assert "--sv-duration-normal: 250ms" in tokens
