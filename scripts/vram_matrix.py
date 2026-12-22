#!/usr/bin/env python3
"""SVR-06：3B/7B 在 8/12/24GB 下的“分辨率-显存-耗时”矩阵骨架。

设计约束：
- 本脚本**不加载权重、不触发 GPU 推理**，只读取 ``config.yaml`` 的
  ``min_vram_*`` 门槛做容量估算；
- 输出中的 ``measured_*`` 一律为 ``null``，``status=ESTIMATE-ONLY``，
  避免把配置基线冒充实测数据；
- 真实实测需在目标 GPU 上运行 ``scripts/gpu_nightly.py`` 或手工脚本后回填。

用法：
    python scripts/vram_matrix.py
    python scripts/vram_matrix.py --check   # 仅校验矩阵完整性与标注
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "config.yaml"
OUT_JSON = ROOT / "docs" / "vram-matrix.json"
OUT_MD = ROOT / "docs" / "vram-matrix.md"

MODELS = ("3b", "7b")
PRECISIONS = ("fp16", "fp8")
GPUS_GB = (8, 12, 24)
RESOLUTIONS = (960, 1280, 1920)


def _base_vram_gb(model_cfg: dict, precision: str) -> float:
    if precision == "fp8":
        return float(model_cfg.get("min_vram_fp8_gb", 8))
    return float(model_cfg.get("min_vram_fp16_gb", 16))


def build_matrix(config: dict, previous: dict | None = None) -> dict:
    models = (config.get("model") or {}).get("models") or {}
    prior_rows = {}
    if previous:
        for row in previous.get("rows", []):
            if any(
                row.get(k) is not None
                for k in ("measured_seconds_p50", "measured_seconds_p95", "measured_peak_vram_gb")
            ):
                prior_rows[(row.get("model"), row.get("precision"), row.get("resolution"), row.get("gpu_vram_gb"))] = (
                    row
                )
    rows = []
    for model in MODELS:
        model_cfg = models.get(model) or {}
        for precision in PRECISIONS:
            base = _base_vram_gb(model_cfg, precision)
            for resolution in RESOLUTIONS:
                pixel_factor = max(1.0, (resolution * resolution) / (1920 * 1080))
                estimate = round(base * pixel_factor, 2)
                for gpu in GPUS_GB:
                    row = {
                        "model": model,
                        "precision": precision,
                        "resolution": resolution,
                        "gpu_vram_gb": gpu,
                        "estimated_peak_gb": estimate,
                        "fits": estimate <= gpu,
                        "measured_seconds_p50": None,
                        "measured_seconds_p95": None,
                        "measured_peak_vram_gb": None,
                        "status": "ESTIMATE-ONLY",
                    }
                    prior = prior_rows.get((model, precision, resolution, gpu))
                    if prior:
                        for key in ("measured_seconds_p50", "measured_seconds_p95", "measured_peak_vram_gb"):
                            row[key] = prior.get(key)
                        row["status"] = "MEASURED"
                    rows.append(row)
    measured_count = sum(1 for row in rows if row["status"] == "MEASURED")
    return {
        "schema_version": "svr06-vram-matrix/1",
        "status": "MEASURED-PARTIAL" if measured_count else "ESTIMATE-ONLY",
        "measured": measured_count > 0,
        "measured_rows": measured_count,
        "blocked_reason": (
            f"仅 {measured_count}/{len(rows)} 行有本机实测；其余行仍为估算，禁止当作实测数据"
            if measured_count
            else "未运行真实 GPU 推理；measured_* 字段为 null，禁止当作实测数据"
        ),
        "source": "config.yaml model.models[*].min_vram_*_gb + measured_* 回填",
        "rows": rows,
    }


def render_md(matrix: dict) -> str:
    measured_count = matrix.get("measured_rows", 0)
    if measured_count:
        intro = [
            f"> **状态：{matrix['status']}。** 共 {measured_count}/{len(matrix['rows'])} 行为本机真实实测，",
            "> 其余行仍由 `config.yaml` 显存门槛按像素因子估算；空值表示未实测。",
        ]
    else:
        intro = [
            "> **状态：ESTIMATE-ONLY。** 本表由 `config.yaml` 的显存门槛按像素因子估算，",
            "> 未运行任何真实 GPU 推理；`实测 p50/p95/峰值显存` 均为空，不能作为验收实测数据。",
        ]
    lines = [
        "# SVR-06 分辨率-显存-耗时矩阵",
        "",
        *intro,
        "",
        "| 模型 | 精度 | 分辨率 | GPU 显存 | 估算峰值 | 可加载 | 实测 p50 | 实测 p95 | 实测峰值 |",
        "|---|---|---:|---:|---:|:---:|---:|---:|---:|",
    ]
    for row in matrix["rows"]:

        def fmt(value, suffix=""):
            return "—" if value is None else f"{value}{suffix}"

        lines.append(
            "| {model} | {precision} | {resolution} | {gpu_vram_gb} GB | "
            "{estimated_peak_gb} GB | {fit_label} | {p50} | {p95} | {peak} |".format(
                **row,
                fit_label="是" if row["fits"] else "否",
                p50=fmt(row["measured_seconds_p50"], " s"),
                p95=fmt(row["measured_seconds_p95"], " s"),
                peak=fmt(row["measured_peak_vram_gb"], " GB"),
            )
        )
    lines += [
        "",
        "## 回填方法",
        "",
        "1. 在 8GB / 12GB / 24GB 实机分别运行固定种子、固定输入的 3B/7B 推理；",
        "2. 记录每秒耗时（p50/p95）与 `torch.cuda.max_memory_allocated()`；",
        "3. 将 `measured_*` 与 `status=MEASURED` 写回 `docs/vram-matrix.json`，再重跑本脚本生成表；",
        "4. 前端推荐接口只读取 `status=MEASURED` 的行；估算行必须标“预估/待实测”。",
        "",
        "## 当前阻塞",
        "",
        "- 本机仅 12GB RTX 5070 Ti Laptop；8GB/24GB 实机不可用，7B 权重未确认存在；",
        "- 3B/fp8 的 960、1280 已在本机实测（clean window）；后续 ComfyUI 100% GPU 占用时复跑为 25–122s，未计入矩阵；",
        "- 其余行保留 `ESTIMATE-ONLY`，不得当作实测数据。",
        "",
    ]
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="只校验矩阵规模与标注")
    args = parser.parse_args()

    config = yaml.safe_load(CONFIG.read_text(encoding="utf-8")) or {}
    previous = None
    if OUT_JSON.is_file():
        try:
            previous = json.loads(OUT_JSON.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            previous = None
    matrix = build_matrix(config, previous)

    expected = len(MODELS) * len(PRECISIONS) * len(RESOLUTIONS) * len(GPUS_GB)
    assert len(matrix["rows"]) == expected, f"rows={len(matrix['rows'])} expected={expected}"
    for row in matrix["rows"]:
        measured = [row[k] for k in ("measured_seconds_p50", "measured_seconds_p95", "measured_peak_vram_gb")]
        if row["status"] == "MEASURED":
            assert all(value is not None for value in measured), f"incomplete measured row: {row}"
        else:
            assert all(value is None for value in measured), f"estimate row has measurements: {row}"

    measured_count = matrix.get("measured_rows", 0)
    if args.check:
        print(
            f"PASS rows={len(matrix['rows'])} status={matrix['status']} "
            f"measured={matrix['measured']} measured_rows={measured_count}"
        )
        return 0

    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(matrix, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    OUT_MD.write_text(render_md(matrix), encoding="utf-8")
    print(f"wrote {OUT_JSON.relative_to(ROOT)} and {OUT_MD.relative_to(ROOT)} ({len(matrix['rows'])} rows)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
