"""手工 vendored 前端依赖的版本/哈希清单回归测试（DEP-04）。"""

from pathlib import Path

from scripts.check_vendor_frontend import main as check_vendor


def test_vendor_frontend_manifest_matches_files():
    assert check_vendor() == 0


def test_vendor_manifest_has_versions_and_upstreams():
    import json

    root = Path(__file__).resolve().parent.parent
    data = json.loads(
        (root / "app/integrated_app/static/vendor/frontend-vendor-manifest.json").read_text(encoding="utf-8")
    )
    names = {p["name"]: p for p in data["packages"]}
    assert names["bootstrap"]["version"] == "5.3.3"
    assert names["bootstrap-icons"]["version"] == "1.11.3"
    assert names["htmx"]["version"] == "2.0.4"
    for pkg in data["packages"]:
        assert pkg["upstream"].startswith("https://github.com/")
        assert pkg["files"]
