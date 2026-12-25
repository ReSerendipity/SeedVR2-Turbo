#!/usr/bin/env python3
"""SVR-05：版本单一事实源同步/校验。

``pyproject.toml`` 的 ``[project].version`` 是唯一真相；桌面壳的
``desktop/package.json``、``desktop/src-tauri/tauri.conf.json`` 和
``desktop/src-tauri/Cargo.toml`` 必须与之一致。CI 用 ``--check``，
发布前用 ``--write``。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def project_version() -> str:
    data = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    return str(data["project"]["version"]).strip()


def _targets() -> dict[Path, str]:
    return {
        ROOT / "desktop" / "package.json": "json",
        ROOT / "desktop" / "src-tauri" / "tauri.conf.json": "json",
        ROOT / "desktop" / "src-tauri" / "Cargo.toml": "cargo",
    }


def read_version(path: Path, kind: str) -> str:
    text = path.read_text(encoding="utf-8")
    if kind == "json":
        return str(json.loads(text).get("version", "")).strip()
    match = re.search(r'(?m)^version\s*=\s*"([^"]+)"', text)
    return match.group(1) if match else ""


def write_version(path: Path, kind: str, version: str) -> None:
    text = path.read_text(encoding="utf-8")
    if kind == "json":
        payload = json.loads(text)
        payload["version"] = version
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return
    updated, count = re.subn(r'(?m)^version\s*=\s*"[^"]+"', f'version = "{version}"', text, count=1)
    if count == 0:
        raise SystemExit(f"{path} 缺少 [package].version")
    path.write_text(updated, encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="仅校验，不一致返回 1")
    parser.add_argument("--write", action="store_true", help="把 pyproject 版本写入桌面壳")
    args = parser.parse_args()
    if not args.check and not args.write:
        parser.error("必须指定 --check 或 --write")

    version = project_version()
    problems = []
    for path, kind in _targets().items():
        actual = read_version(path, kind)
        if actual != version:
            problems.append(f"{path.relative_to(ROOT)}: {actual or '<missing>'} != {version}")
            if args.write:
                write_version(path, kind, version)
    if problems and args.check:
        print("版本不一致：\n  " + "\n  ".join(problems), file=sys.stderr)
        return 1
    if args.write:
        print(f"已同步桌面壳版本为 {version}")
    else:
        print(f"版本一致：{version}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
