# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""SeedVR2 修复编排子模块（SVR-03 从 restore_service.py 拆出）。"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import logging
import os
import shutil
import time
from pathlib import Path

from app.integrated_app.bad_case_retry import (
    FailureType,
    RetryConfig,
    classify_failure,
)
from app.integrated_app.exceptions import DiskSpaceError, InsufficientVramError
from app.integrated_app.gpu_utils import (
    estimate_vram_requirements,
    get_gpu_memory_info,
    recommend_params,
)
from app.integrated_app.history_db import HistoryDB
from app.integrated_app.model_registry import model_registry
from app.integrated_app.services.task_state import task_state_store

from .restore_state import oom_breaker, quality_breaker

logger = logging.getLogger(__name__)


def oom_breaker_remaining(app_config: dict | None = None) -> float:
    """查询 OOM 熔断剩余拒绝时间（秒），并按 config 同步阈值/冷却期。

    Returns:
        float: >0 表示熔断打开（调用方应拒绝新任务并返回 Retry-After）。
    """
    cfg = (app_config or {}).get("runtime", {}).get("retry", {}).get("oom_breaker", {}) or {}
    if not cfg.get("enabled", True):
        return 0.0
    oom_breaker.configure(
        threshold=int(cfg.get("threshold", 3) or 3),
        cooldown_seconds=float(cfg.get("cooldown_seconds", 600.0) or 600.0),
    )
    return oom_breaker.remaining_cooldown()


def quality_breaker_remaining(app_config: dict | None = None) -> float:
    """查询输出质量劣化熔断剩余拒绝时间（秒），并按 config 同步阈值/冷却期。

    评估 A3 整改：与 oom_breaker_remaining 同构的提交闸同步入口。

    Returns:
        float: >0 表示熔断打开（调用方应拒绝新任务并返回 Retry-After）。
    """
    cfg = (app_config or {}).get("runtime", {}).get("quality", {}) or {}
    if not cfg.get("enabled", True):
        return 0.0
    quality_breaker.configure(
        threshold=int(cfg.get("threshold", 3) or 3),
        luma_min=float(cfg.get("luma_min", 8.0) if cfg.get("luma_min") is not None else 8.0),
        cooldown_seconds=float(cfg.get("cooldown_seconds", 600.0) or 600.0),
        enabled=bool(cfg.get("enabled", True)),
    )
    return quality_breaker.remaining_cooldown()


def is_ram_exhaustion(error: str | None) -> bool:
    """判定错误是否为系统内存守卫触发（评估 P2-2）。

    RAM 守卫失败是确定性资源耗尽：重试只会重复白烧模型加载时间，
    且 OOM 降级阶梯的 blockswap（换出到 CPU）会进一步加剧系统内存压力。

    Args:
        error: 引擎返回的错误消息。

    Returns:
        bool: True 表示系统内存耗尽，调用方应跳过重试。
    """
    _has_failure, failure_type, _reason = classify_failure(message=error or "")
    return failure_type == FailureType.RAM


def _probe_media_geometry(input_path: str, media_type: str) -> tuple[int, int, int] | None:
    """探测输入媒体的宽高与帧数（显存预检估算输入）。

    Args:
        input_path: 媒体文件路径。
        media_type: "image" 或 "video"。

    Returns:
        (width, height, num_frames) 元组；图片帧数恒为 1，视频取
        ffprobe 帧数（缺失时按时长×帧率估算）。任何探测失败返回 None，
        由门禁 fail-open 放行（OOM 由运行期降级重试兜底）。
    """
    try:
        if media_type == "image":
            from PIL import Image  # type: ignore

            with Image.open(input_path) as im:  # noqa: S311 — 上游已完成魔数校验
                width, height = im.size
            if width <= 0 or height <= 0:
                return None
            return width, height, 1

        from app.integrated_app.video_processor import FFmpegWrapper

        info = FFmpegWrapper().get_video_info(input_path)
        if info is None or info.width <= 0 or info.height <= 0:
            return None
        if info.frame_count and info.frame_count > 0:
            num_frames = int(info.frame_count)
        else:
            num_frames = max(1, int((info.duration or 0.0) * (info.fps or 0.0)))
        return info.width, info.height, max(1, num_frames)
    except Exception as e:  # noqa: BLE001 — 预检探测失败不阻塞任务
        logger.debug(f"显存预检媒体探测失败（fail-open 跳过门禁）: {input_path}: {e}")
        return None


_PRECISION_LOAD_ORDER = ("fp16", "fp8", "mxfp8", "int8_convrot", "nvfp4")


def _list_owned_precisions(model_manager: object | None, model_size: str) -> list[str] | None:
    """列出磁盘上真实存在的检查点精度（无从探测时返回 None = 不限制）。

    Args:
        model_manager: ModelManager 实例（None 时无法探测）。
        model_size: 模型尺寸标识（"3b" / "7b" / "7b_sharp"）。

    Returns:
        list[str] | None: 存在的精度列表；无 manager 或列表为空（如 CI/无权重
        环境）时返回 None，调用方按「不掌握磁盘事实」的保守旧语义处理。
    """
    if model_manager is None:
        return None
    try:
        owned: list[str] = []
        for p in _PRECISION_LOAD_ORDER:
            exists = model_manager.check_model_exists(model_size, p)  # type: ignore[attr-defined]
            if inspect.isawaitable(exists):
                # 测试用 AsyncMock 注入的 manager：探测同步语义不成立，放弃探测（不阻塞提交）
                exists.close()  # type: ignore[attr-defined]
                return None
            if exists:
                owned.append(p)
    except Exception as e:  # noqa: BLE001 — 探测失败不得阻塞任务提交
        logger.debug(f"精度可用性探测失败（按不限制处理）: {e}")
        return None
    return owned or None


def _resolve_effective_precision(
    model_manager: object | None,
    model_size: str,
    requested: str,
    owned: list[str] | None,
) -> str:
    """复刻 model_manager 的加载期精度回退链，得出**实际会加载**的精度。

    预检若按「用户所选但磁盘上不存在」的精度估算，会用错基线档位（如按 fp16
    的 16GB 门槛评估一个只有 nvfp4 的任务），造成系统性误拒。

    Args:
        model_manager: ModelManager 实例（None 时不探测）。
        model_size: 模型尺寸标识。
        requested: 用户/配置所选精度。
        owned: `_list_owned_precisions` 结果（None 时直接采纳 requested）。

    Returns:
        str: 实际会用于加载的精度标识。
    """
    if owned is None:
        return requested
    if requested in owned:
        return requested
    # 与 model_manager._load_model_locked 一致：先 fp16↔fp8 互备，再按固定顺序取第一个存在的
    counterpart = "fp8" if requested == "fp16" else "fp16"
    if counterpart in owned:
        return counterpart
    return next((p for p in _PRECISION_LOAD_ORDER if p in owned), requested)


def _max_degraded_fit(model_size: str, width: int, height: int, num_frames: int, owned: list[str] | None) -> float:
    """最大降级组合下的显存估算（GB）：fp8 存在则先换 fp8，再叠加全量 BlockSwap。

    这是门禁判定「真的装不下」的唯一依据 —— 只要该组合能容纳，任务就应该放行，
    由运行期 OOM 阶梯（`blocks_to_swap↑ → resolution↓`）继续兜底。

    Args:
        model_size: 模型尺寸标识。
        width: 输入宽度（像素）。
        height: 输入高度（像素）。
        num_frames: 帧数。
        owned: 磁盘持有的精度列表（None = 不掌握磁盘事实）。

    Returns:
        float: 降级后的估算显存需求（GB）。
    """
    num_blocks = _model_num_blocks_for(model_size)
    precision = "fp8" if (owned is None or "fp8" in owned) else "fp16"
    return estimate_vram_requirements(
        model_size, precision, width, height, num_frames, blocks_to_swap=max(1, num_blocks - 4)
    )


def _model_num_blocks_for(model_size: str) -> int:
    """取模型 Transformer 块数（回退 32，与内置默认一致）。

    Args:
        model_size: 模型尺寸标识。

    Returns:
        int: 块数。
    """
    from app.integrated_app.gpu_utils import _model_num_blocks

    return int(_model_num_blocks().get(model_size, 32))


def vram_preflight_gate(
    app_config: dict | None,
    model_size: str,
    precision: str | None,
    input_path: str,
    media_type: str,
    blocks_to_swap: int = 0,
    model_manager: object | None = None,
) -> dict | None:
    """任务提交前的显存预检门禁（成本治理 P1-2）。

    估算「实际会执行的配置」的显存需求并与可用预算比较。门禁的定位是
    **拦截必然 OOM 的任务**，不是替用户决定是否值得尝试：

    - 先按 model_manager 的加载期回退链解析**实际精度**（用户所选精度文件
      常不存在，按所选精度估算会拿错基线档位造成误拒）；
    - 预算 = mem_get_info 驱动层可用显存 + 本进程已分配显存（模型已加载时
      权重驻留会被计为不可用，需加回，避免与估算公式的权重基线二次扣减）；
    - 估算按任务实际生效的 BlockSwap 折算；
    - 只有**最大降级组合（fp8 可用则降 fp8 + 全量 BlockSwap）仍超预算**（risk=high）
      才拒绝（InsufficientVramError → HTTP 503）；其余情形一律放行，tight 时
      把降档建议写入 warning 交前端提示，OOM 由运行期降级阶梯重试兜底。

    Args:
        app_config: 应用配置（读取 runtime.vram_preflight_enabled）。
        model_size: 模型尺寸标识（"3b" / "7b" / "7b_sharp"）。
        precision: 用户/配置所选精度；None 时按 fp16 基线估算。
        input_path: 输入媒体文件路径（用于探测宽高与帧数）。
        media_type: "image" 或 "video"。
        blocks_to_swap: 任务实际生效的 BlockSwap 换出块数（计入估算）。
        model_manager: 模型管理器，用于探测磁盘上真实存在的精度并复刻回退链；
            None 时不探测（按所选精度与「不限制」语义评估）。

    Returns:
        dict | None: 放行时的预检结果（estimated_vram_gb / available_vram_gb /
        risk / warning / input_width / input_height / num_frames /
        requested_precision / effective_precision / blocks_to_swap）；
        fail-open 跳过时返回 None。

    Raises:
        InsufficientVramError: 最大降级仍放不下时抛出（HTTP 503）。
    """
    if not ((app_config or {}).get("runtime", {}) or {}).get("vram_preflight_enabled", True):
        return None

    geometry = _probe_media_geometry(input_path, media_type)
    if geometry is None:
        return None
    width, height, num_frames = geometry

    info = get_gpu_memory_info()
    if info.get("total_mb", 0) <= 0:
        return None
    # 已加载权重/常驻张量计入 allocated：mem_get_info 把它们算作不可用，
    # 而估算公式的权重基线又包含它们，直接用 available 会双重扣减
    budget_gb = (info["available_mb"] + info["allocated_mb"]) / 1024.0

    requested_precision = precision or "fp16"
    owned = _list_owned_precisions(model_manager, model_size)
    effective_precision = _resolve_effective_precision(model_manager, model_size, requested_precision, owned)

    swap = max(0, int(blocks_to_swap or 0))
    estimated = estimate_vram_requirements(model_size, effective_precision, width, height, num_frames, swap)
    recommendation = recommend_params(
        model_size, width, height, num_frames, available_vram_gb=budget_gb, available_precisions=owned
    )
    risk = str(recommendation.get("risk", "low"))
    degraded_fit = _max_degraded_fit(model_size, width, height, num_frames, owned)

    warnings: list[str] = []
    if effective_precision != requested_precision:
        owned_text = "/".join(owned) if owned else "未知"
        warnings.append(
            f"所选精度 {requested_precision} 的权重文件不存在，本次将自动改用已下载的 {effective_precision}（{owned_text}）。"
        )
    if risk == "medium":
        # 需要的降档（BlockSwap 等）尚未体现在任务配置里 → 把推荐原样转达用户
        warnings.append(str(recommendation.get("warning") or "").strip())
    if estimated > budget_gb:
        if risk != "medium":
            warnings.append("显存偏紧，建议开启 BlockSwap 或降低分辨率。")
        if swap == 0:
            warnings.append("若推理中途提示显存不足，系统会自动加大 BlockSwap 重试（速度变慢但可完成）。")

    # 唯一硬拒条件：连最大降级组合都放不下
    if risk == "high" and degraded_fit > budget_gb:
        raise InsufficientVramError(
            f"当前可用显存 {budget_gb:.1f}GB 不足以完成本次任务：即使降到低显存精度并把 BlockSwap 开到最大"
            f"仍需约 {degraded_fit:.1f}GB。建议：① 降低分辨率或减少帧数；② 开启 BlockSwap（速度换显存）；"
            f"③ 改用更小的模型，或用 scripts/download_model.py 下载更省显存的精度权重。",
            detail={
                "estimated_vram_gb": estimated,
                "degraded_vram_gb": round(degraded_fit, 2),
                "available_vram_gb": round(budget_gb, 2),
                "model_size": model_size,
                "precision": effective_precision,
                "requested_precision": requested_precision,
                "owned_precisions": owned,
                "blocks_to_swap": swap,
                "input_width": width,
                "input_height": height,
                "num_frames": num_frames,
                "recommendation": recommendation,
            },
        )

    return {
        "estimated_vram_gb": estimated,
        "available_vram_gb": round(budget_gb, 2),
        "risk": risk,
        "warning": " ".join(w for w in warnings if w),
        "input_width": width,
        "input_height": height,
        "num_frames": num_frames,
        "requested_precision": requested_precision,
        "effective_precision": effective_precision,
        "blocks_to_swap": swap,
    }


def ensure_disk_space(target_dir: str, min_free_gb: float) -> None:
    """任务启动前磁盘剩余空间预检（成本治理 P0-1）。

    检查输出目录所在磁盘的剩余空间，不足时抛出领域异常 DiskSpaceError
    （HTTP 507），避免推理中途（尤其长视频帧落盘阶段）写满磁盘导致服务不可用。

    Args:
        target_dir: 输出目录（以其所在磁盘为检查对象，无需事先存在）。
        min_free_gb: 最低剩余空间（GB），<=0 时跳过预检。

    Raises:
        DiskSpaceError: 剩余空间低于阈值时抛出（全局处理器转换为 HTTP 507）。
    """
    if not min_free_gb or min_free_gb <= 0:
        return
    # shutil.disk_usage 要求路径存在：向上回溯到最近存在的祖先目录
    # （输出目录通常在任务启动后才创建，其所在磁盘与最终落盘磁盘一致）
    probe = target_dir
    while not os.path.exists(probe):
        parent = os.path.dirname(probe)
        if parent == probe:
            break
        probe = parent
    try:
        usage = shutil.disk_usage(probe)
    except OSError:
        # 磁盘信息不可用时放行，不阻塞正常推理
        return
    free_gb = usage.free / (1024**3)
    if free_gb < min_free_gb:
        raise DiskSpaceError(
            f"磁盘剩余空间不足（当前 {free_gb:.1f}GB < 最低要求 {min_free_gb:.1f}GB），"
            f"请清理 outputs/ 输出目录或释放磁盘空间后重试",
            detail={"free_gb": round(free_gb, 2), "min_required_gb": min_free_gb},
        )


def build_retry_config(app_config: dict | None = None) -> RetryConfig:
    """从应用配置构建推理坏案例自动重试配置（成本治理 P0-2 接线）。

    读取 config.yaml 的 runtime.retry 段；enabled=false 或 max_retries=0
    时返回不重试的空配置。

    默认 3 次重试对应阶梯 blockswap↑ → tile↓ → resolution↓ → precision↓，
    保证 tile 档插在分辨率降档之前后，分辨率档仍在默认预算内可达。

    Args:
        app_config: 应用配置字典（get_app_config() 或依赖注入的 config）。

    Returns:
        RetryConfig: 传给 retry_with_bad_case_detection 的重试配置。
    """
    cfg = (app_config or {}).get("runtime", {}).get("retry", {}) or {}
    if not cfg.get("enabled", True):
        return RetryConfig(max_retries=0, enable_degradation=False, enable_seed_rotation=False)
    return RetryConfig(
        max_retries=int(cfg.get("max_retries", 3) or 0),
        base_delay_seconds=float(cfg.get("base_delay_seconds", 1.0) or 0.0),
        max_delay_seconds=float(cfg.get("max_delay_seconds", 30.0) or 1.0),
    )


def _load_app_config_dict() -> dict:
    """读取当前应用配置（config.yaml 验证后）为字典；失败时返回空字典。

    单独抽成函数便于测试替换：任务路径的重试配置必须与 config.yaml
    的 runtime.retry 保持一致，而不是只吃 dataclass 默认值。
    """
    try:
        from app.integrated_app.config import get_app_config

        return get_app_config().model_dump()
    except Exception as e:  # noqa: BLE001 — 配置读取失败不能阻断任务
        logger.warning(f"读取应用配置失败，回退默认重试配置: {e}")
        return {}


def resolve_retry_config(app_config: dict | None = None) -> RetryConfig:
    """任务路径的重试配置：显式配置优先，否则读取当前应用配置。"""
    if app_config is None:
        app_config = _load_app_config_dict()
    return build_retry_config(app_config)


def model_size_from_dit_model(dit_model: str) -> str:
    """根据 dit_model 参数确定使用的模型尺寸。

    解析模型名称字符串，提取模型尺寸标识。对于 sharp 变体保留 "size_sharp" 格式，
    其他模型只返回尺寸前缀。如参数为空则返回当前已加载模型尺寸或默认 "3b"。

    Args:
        dit_model: DiT 模型名称字符串，如 "3b_fp16"、"7b_sharp_fp16"。

    Returns:
        模型尺寸字符串，如 "3b"、"7b_sharp"。
    """
    if dit_model:
        parts = dit_model.split("_")
        if len(parts) >= 3 and parts[1] in ("sharp",):
            return f"{parts[0]}_{parts[1]}"
        return parts[0]
    return model_registry.current_model_size or "3b"


def create_db_progress_persister(
    task_id: str,
    history_db: HistoryDB,
    interval_seconds: float = 30.0,
):
    """创建「定期写数据库进度」的同步持久化器（断点续传 / 心跳）。

    引擎的进度回调运行在 `asyncio.to_thread` 的工作线程、且为同步函数，无法直接
    await 写数据库。此工厂在异步上下文调用时捕获主事件循环，返回一个同步 `persist(progress)`
    函数：按 `interval_seconds` 节流，通过 `asyncio.run_coroutine_threadsafe` 把进度
    写回数据库。

    好处：
    1. 定期同步 DB 的 `progress` 与 `updated_at` → 长视频工作期间 DB 时间戳保持新鲜，
       卡死清理不会因时间戳陈旧而误杀正常任务；
    2. 进度落盘 → 服务重启后 `recover_tasks`/断点续传能拿到更接近实时的进度。

    Args:
        task_id: 任务唯一标识。
        history_db: 历史记录数据库实例。
        interval_seconds: 两次写库的最小间隔秒数，默认 30 秒。

    Returns:
        `Callable[[float], None]`：同步进度持久化函数。
    """
    loop = asyncio.get_running_loop()
    last_persist = [0.0]

    def _consume(_fut) -> None:
        # 消费 future 结果，避免「异常未被获取」告警；忽略写库失败
        with contextlib.suppress(Exception):
            _fut.exception()

    def persist(progress: float) -> None:
        now = time.monotonic()
        if now - last_persist[0] < interval_seconds:
            return
        last_persist[0] = now
        fut = asyncio.run_coroutine_threadsafe(
            task_state_store.update(task_id, history_db, progress=float(progress)),
            loop,
        )
        fut.add_done_callback(_consume)

    return persist


def _checkpoint_output_exists(output_path: object) -> bool:
    """断点记录中的成品必须是非空字符串且指向非空普通文件。"""
    if not isinstance(output_path, str) or not output_path.strip():
        return False
    try:
        path = Path(output_path)
        return path.is_file() and path.stat().st_size > 0
    except (OSError, ValueError):
        return False


def create_batch_item(path: str) -> dict:
    """创建批量任务中的单文件项结构。

    Args:
        path: 文件的绝对路径。

    Returns:
        批量任务项字典，包含 path/name/status/output_path/error/processing_time/retry_count 字段。
    """
    return {
        "path": path,
        "name": os.path.basename(path),
        "status": "pending",
        "output_path": None,
        "error": None,
        "processing_time": None,
        "retry_count": 0,
    }
