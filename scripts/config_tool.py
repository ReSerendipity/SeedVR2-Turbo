#!/usr/bin/env python3
"""SVR-10：配置 schema / 预设档位 / 启动前校验。

- ``--schema`` 输出 AppConfig 的 JSON Schema（给编辑器/文档消费）
- ``--preset NAME`` 输出合并后的配置（可再 ``--write PATH``）
- ``--validate PATH`` 严格校验用户配置，非法时打印可读错误并返回 2
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import yaml  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from app.integrated_app.config_models import AppConfig  # noqa: E402

PRESET_DIR = ROOT / "configs" / "presets"


def _deep_merge(base: dict, extra: dict) -> dict:
    result = dict(base)
    for key, value in extra.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _deep_merge(result[key], value)
        else:
            result[key] = value
    return result


def load_preset(name: str) -> dict:
    path = PRESET_DIR / f"{name}.yaml"
    if not path.is_file():
        raise SystemExit(f"未知预设 {name}；可用：{', '.join(sorted(p.stem for p in PRESET_DIR.glob('*.yaml')))}")
    return yaml.safe_load(path.read_text(encoding="utf-8")) or {}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--schema", action="store_true")
    parser.add_argument("--preset")
    parser.add_argument("--validate")
    parser.add_argument("--write")
    args = parser.parse_args()

    if args.schema:
        print(json.dumps(AppConfig.model_json_schema(), ensure_ascii=False, indent=2))
        return 0

    raw: dict = {}
    if args.validate:
        raw = yaml.safe_load(Path(args.validate).read_text(encoding="utf-8")) or {}
    if args.preset:
        raw = _deep_merge(raw, load_preset(args.preset))
    if not args.validate and not args.preset:
        parser.error("需要 --schema / --preset / --validate 之一")

    try:
        validated = AppConfig(**raw)
    except ValidationError as exc:
        print("配置非法：", file=sys.stderr)
        for error in exc.errors():
            print(f"  - {'.'.join(map(str, error['loc']))}: {error['msg']}", file=sys.stderr)
        return 2

    payload = validated.model_dump(mode="json")
    if args.write:
        Path(args.write).write_text(yaml.safe_dump(payload, allow_unicode=True, sort_keys=False), encoding="utf-8")
        print(f"已写入 {args.write}")
    else:
        print(yaml.safe_dump(payload, allow_unicode=True, sort_keys=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
