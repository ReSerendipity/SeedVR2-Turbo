#!/usr/bin/env python3
"""校验手工 vendored 前端库的版本清单与 SHA256（DEP-04）。

用法：
    python scripts/check_vendor_frontend.py           # 校验当前文件哈希与清单一致
    python scripts/check_vendor_frontend.py --update  # 受控升级 vendored 文件后刷新哈希
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VENDOR = ROOT / "app" / "integrated_app" / "static" / "vendor"
MANIFEST = VENDOR / "frontend-vendor-manifest.json"


def sha256_file(path: Path) -> str:
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--update", action="store_true", help="刷新清单中的 SHA256")
    args = parser.parse_args(argv if argv is not None else [])
    data = json.loads(MANIFEST.read_text(encoding="utf-8"))
    errors: list[str] = []
    for pkg in data.get("packages", []):
        for rel, expected in pkg.get("files", {}).items():
            fp = VENDOR / rel
            if not fp.is_file():
                errors.append(f"missing vendored file: {rel}")
                continue
            actual = sha256_file(fp)
            if args.update:
                pkg["files"][rel] = actual
            elif expected != actual:
                errors.append(f"hash mismatch: {rel} (manifest={expected}, actual={actual})")
    if args.update:
        MANIFEST.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
        print(f"updated vendor manifest: {MANIFEST}")
        return 0
    if errors:
        for e in errors:
            print(f"[FAIL] {e}", file=sys.stderr)
        return 1
    print("vendor frontend manifest OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
