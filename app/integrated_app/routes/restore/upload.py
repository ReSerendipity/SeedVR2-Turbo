#!/usr/bin/env python3
"""单文件上传与修复路由模块（HTTP 适配层）。

处理文件上传、修复任务创建；任务执行编排已迁移到
services/restore_service.py（P0-2 分层治理），本模块只负责：
HTTP 参数解析、输入校验（大小/魔数/类型）、磁盘/GPU/模型预检、任务入队。

支持直接上传文件或指定本地文件夹路径两种输入方式，
自动检测媒体类型并分发到图像/视频推理引擎。

API 端点：
- POST /api/restore/: 上传文件或指定文件夹创建修复任务

所属项目：SeedVR2 (SeedVR2 视频/图像修复工具)
"""

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import re
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile

from app.integrated_app.cache import FileCache
from app.integrated_app.config_models import (
    ImageRestoreParams,
    UnifiedRestoreParams,
    VideoRestoreParams,
)
from app.integrated_app.dependencies import (
    get_config,
    get_file_cache,
    get_history_db,
    get_model_manager,
    get_task_queue,
)
from app.integrated_app.exceptions import TaskQueueFullError
from app.integrated_app.gpu_backend import gpu_manager
from app.integrated_app.history_db import HistoryDB, HistoryRecord
from app.integrated_app.model_manager import ModelManager
from app.integrated_app.model_registry import model_registry
from app.integrated_app.routes.restore import common
from app.integrated_app.security.magic_check import validate_upload_magic
from app.integrated_app.security.path_guard import build_default_path_guard
from app.integrated_app.services.restore_service import (
    _probe_media_geometry,
    model_size_from_dit_model,
    process_image_task,
    process_video_task,
    vram_preflight_gate,
)
from app.integrated_app.spec import precision_from_dit_model
from app.integrated_app.task_queue import TaskQueue
from app.integrated_app.utils.hashing import compute_file_sha256
from app.integrated_app.utils.output_names import build_output_name
from app.integrated_app.utils.response import respond_success

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/restore", tags=["修复"])

# P1-4：客户端幂等键合法格式（字母/数字/下划线/点/连字符，≤64 字符）
_IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9_.\-]{1,64}$")


def _lineage_parameters(params_json: str, task_type: str) -> str:
    """任务参数 JSON 注入 ffmpeg 版本血缘（数据治理 P1-2）。

    仅视频任务注入（图像链路不经过 ffmpeg）；ffmpeg 不可用时保持
    原参数 JSON——血缘缺失可接受，绝不影响任务提交。

    Args:
        params_json: 参数模型序列化 JSON。
        task_type: 任务类型（"image"/"video"）。

    Returns:
        注入 ffmpeg_version 后的 JSON 字符串（或原串）。
    """
    if task_type != "video":
        return params_json
    try:
        from app.integrated_app.video_processor import get_ffmpeg_version

        version = get_ffmpeg_version()
        if not version:
            return params_json
        data = json.loads(params_json)
        data["ffmpeg_version"] = version
        return json.dumps(data, ensure_ascii=False)
    except (ValueError, TypeError, ImportError) as e:
        logger.debug(f"ffmpeg 版本血缘注入跳过: {e}")
        return params_json


def _resolve_idempotency_key(request: Request, form_key: str | None) -> str | None:
    """解析并校验客户端幂等键（P1-4）。

    优先取请求头 ``Idempotency-Key``，回退表单字段 ``idempotency_key``。

    Returns:
        str | None: 规范化后的幂等键；未提供返回 None。

    Raises:
        HTTPException: 幂等键格式非法时抛出 400。
    """
    raw = (request.headers.get("Idempotency-Key") or form_key or "").strip()
    if not raw:
        return None
    if not _IDEMPOTENCY_KEY_RE.match(raw):
        raise HTTPException(
            status_code=400,
            detail="幂等键格式非法：仅允许字母/数字/下划线/点/连字符，长度 1-64",
        )
    return raw


@router.post("/")
async def upload_and_restore(
    request: Request,
    file: UploadFile | None = File(None),
    folder_path: str | None = Form(None),
    file_path: str | None = Form(None),
    idempotency_key: str | None = Form(None),
    raw_params: UnifiedRestoreParams = Depends(common.parse_unified_params),
    history_db: HistoryDB = Depends(get_history_db),
    file_cache: FileCache = Depends(get_file_cache),
    task_queue: TaskQueue = Depends(get_task_queue),
    config: dict = Depends(get_config),
    model_manager: ModelManager = Depends(get_model_manager),
):
    """上传文件或指定本地文件夹，创建修复任务并加入后台队列。

    API 端点：POST /api/restore/

    支持三种输入方式（三选一）：
    1. multipart/form-data 上传文件：字段名 "file"
    2. form 字段 "folder_path" 指定本地文件夹路径（取第一个媒体文件）
    3. form 字段 "file_path" 指定本地单个媒体文件路径（B18 桌面拖拽按路径提交，
       PathGuard 白名单校验，后端直接按路径读取，无需 base64 整读进内存）

    通用表单参数（由 common.parse_unified_params 解析）：
    - task_type: "auto"/"image"/"video"，默认 "auto"
    - dit_model, seed 等修复参数（详见 common.parse_unified_params）

    幂等（P1-4）：请求头 ``Idempotency-Key``（优先）或表单字段 ``idempotency_key``
    提供时，同键重复提交返回既有任务状态（duplicate=true），不会创建重复任务。

    返回格式（JSON，统一包装 {success, data, error}）：
    {
        "success": true,
        "data": {
            "task_id": str,       // 任务 ID，用于查询进度/下载结果
            "record_id": int,     // 历史记录数据库 ID
            "task_type": "image"|"video",
            "status": "pending",
            "message": "修复任务已创建并加入队列"
        }
    }

    错误响应：
    - 400: 参数错误（未提供文件/路径、格式不支持、文件过大等）
    - 503: GPU 不可用，或模型自动加载失败
    - 507: 磁盘剩余空间不足

    Args:
        request: FastAPI 请求对象。
        file: 上传的文件（multipart/form-data），可选。
        folder_path: 本地文件夹路径（form 字段），可选。
        raw_params: 解析后的统一修复参数（通过依赖注入）。
        history_db: 历史记录数据库实例（通过依赖注入）。
        file_cache: 文件缓存实例（通过依赖注入）。
        task_queue: 任务队列实例（通过依赖注入）。
        config: 应用配置（通过依赖注入）。
        model_manager: 模型管理器（通过依赖注入）。

    Returns:
        统一格式的 JSON 响应，包含任务信息。

    Raises:
        HTTPException: 输入校验失败或服务不可用时抛出。
    """
    has_path = bool((folder_path and folder_path.strip()) or (file_path and file_path.strip()))
    if not (file and file.filename) and not has_path:
        raise HTTPException(status_code=400, detail="请上传文件或指定文件夹路径")

    # ============== 幂等键（P1-4） ==============
    # 客户端提供 Idempotency-Key（头，优先）或 idempotency_key（表单）时，
    # 以该键作为 task_id：同键重复提交不会创建重复任务，而是返回既有任务状态
    client_key = _resolve_idempotency_key(request, idempotency_key)
    if client_key is not None:
        dup = await common.lookup_existing_task(client_key, history_db)
        if dup is not None:
            logger.info(f"幂等命中：task_id={client_key} 已存在（status={dup['status']}），未重复创建")
            return respond_success(dup)

    # OOM 熔断检查（P2-12）：连续 OOM 达到阈值后拒绝新任务，避免队列白烧 GPU。
    # 先于 GPU 能力检查：熔断是全局安全状态，无 GPU 环境（CI）也应观测到该语义
    from app.integrated_app.services.restore_service import oom_breaker_remaining, quality_breaker_remaining

    _breaker_remaining = oom_breaker_remaining(config)
    if _breaker_remaining > 0:
        raise HTTPException(
            status_code=503,
            detail=(
                f"连续推理 OOM 触发熔断，请降低分辨率/切换更小模型后重试（约 {_breaker_remaining:.0f} 秒后自动恢复）"
            ),
            headers={"Retry-After": str(int(_breaker_remaining) + 1)},
        )

    # 输出质量劣化熔断检查（评估 A3 整改）：连续低亮度输出达到阈值后拒绝新任务，
    # 避免熔断打开期间继续产出「全黑」类劣化结果；冷却期结束半开放行探测。
    _quality_remaining = quality_breaker_remaining(config)
    if _quality_remaining > 0:
        raise HTTPException(
            status_code=503,
            detail=(
                f"输出质量劣化触发熔断（疑似全黑输出），已自动卸载疑似异常权重；"
                f"约 {_quality_remaining:.0f} 秒后自动放行探测，若复现请检查模型权重完整性"
            ),
            headers={"Retry-After": str(int(_quality_remaining) + 1)},
        )

    if not gpu_manager.is_gpu_available:
        raise HTTPException(
            status_code=503,
            detail="SeedVR2 需要 GPU 推理（支持 NVIDIA CUDA / AMD ROCm / Apple Silicon MPS），当前未检测到可用 GPU。请安装对应 GPU 与 PyTorch 后端。",
        )

    input_path: str
    detected_type: str | None = None
    # P1-1：源文件内容哈希（内容寻址血缘），上传分支用已读入内存的字节，folder 分支落盘计算
    input_sha256: str = ""

    # 上传分支的原始文件名：缓存层会把它改成 `<时间戳>_<原名>_<uuid6>`，
    # 产物名必须回到用户看到的那个名字，否则「输出名=输入名」在网页上传路径上落空
    upload_original_name: str | None = None

    if file and file.filename:
        upload_original_name = file.filename
        file_ext = os.path.splitext(file.filename)[1].lower()
        detected_type = common.detect_media_type(file_ext)
        if detected_type is None:
            raise HTTPException(status_code=400, detail=f"不支持的文件格式: {file_ext}")

        # 大小限制从配置读取（runtime.security.max_upload_*_mb），常量仅作回退默认值
        security_cfg = (config.get("runtime", {}) or {}).get("security", {}) or {}
        max_image_size = int(security_cfg.get("max_upload_image_mb", 50) or 50) * 1024 * 1024
        max_video_size = int(security_cfg.get("max_upload_video_mb", 500) or 500) * 1024 * 1024

        if detected_type == "image":
            if file_ext not in common.ALLOWED_IMAGE_EXTENSIONS:
                raise HTTPException(status_code=400, detail=f"不支持的图片格式: {file_ext}")
            contents = await file.read()
            if len(contents) > max_image_size:
                raise HTTPException(
                    status_code=400, detail=f"图片文件大小超过限制（最大 {max_image_size // (1024*1024)}MB）"
                )
            # 魔数校验：防止伪装扩展名上传恶意文件 (T4-2)
            magic_ok, _, magic_err = validate_upload_magic(contents, file_ext)
            if not magic_ok:
                raise HTTPException(status_code=400, detail=magic_err)
            # P1-1：源文件内容哈希（血缘）
            input_sha256 = hashlib.sha256(contents).hexdigest()
            await file.seek(0)
            _, input_path = await file_cache.save_upload_file(file, sub_dir="image")
        else:
            if file_ext not in common.ALLOWED_VIDEO_EXTENSIONS:
                raise HTTPException(status_code=400, detail=f"不支持的视频格式: {file_ext}")
            contents = await file.read()
            if len(contents) > max_video_size:
                raise HTTPException(
                    status_code=400, detail=f"视频文件大小超过限制（最大 {max_video_size // (1024*1024)}MB）"
                )
            # 魔数校验：防止伪装扩展名上传恶意文件 (T4-2)
            magic_ok, _, magic_err = validate_upload_magic(contents, file_ext)
            if not magic_ok:
                raise HTTPException(status_code=400, detail=magic_err)
            # P1-1：源文件内容哈希（血缘）
            input_sha256 = hashlib.sha256(contents).hexdigest()
            await file.seek(0)
            _, input_path = await file_cache.save_upload_file(file, sub_dir="video")

    elif file_path and file_path.strip():
        # B18 桌面拖拽按路径提交：PathGuard 白名单校验 + 本地媒体防线，直接按路径读取
        src = Path(file_path.strip())
        allowed_dirs = (
            config.get("runtime", {}).get("security", {}).get("allowed_base_dirs", ["outputs/", "data/uploads/"])
        )
        path_guard = build_default_path_guard(os.getcwd(), allowed_dirs)
        if not path_guard.is_safe_path(src):
            raise HTTPException(status_code=403, detail="不允许访问该路径（不在允许的目录范围内）")
        if not await asyncio.to_thread(src.is_file):
            raise HTTPException(status_code=400, detail="文件不存在或不是有效文件")
        file_ext = src.suffix.lower()
        detected_type = common.detect_media_type(file_ext)
        if detected_type is None:
            raise HTTPException(status_code=400, detail=f"不支持的文件类型: {src.name}")
        input_path = str(src)
        common.validate_local_media_files([(input_path, detected_type)], config)
        input_sha256 = await asyncio.to_thread(compute_file_sha256, input_path)

    elif folder_path and folder_path.strip():
        # P0：folder_path 与 file_path / scan-folder 同源，必须先过 PathGuard 白名单，
        # 并复用限深限数遍历（原先直接 os.walk 任意目录 = 任意媒体文件读取 + 全盘枚举）
        folder = common.assert_allowed_local_path(
            folder_path.strip(), config, message="不允许访问该文件夹（不在允许的目录范围内）"
        )
        if not await asyncio.to_thread(folder.exists) or not await asyncio.to_thread(folder.is_dir):
            raise HTTPException(status_code=400, detail=f"文件夹不存在: {folder_path}")

        media_files, _truncated = await asyncio.to_thread(
            common.collect_media_files_in_folder,
            folder,
            common.IMAGE_EXTENSIONS | common.VIDEO_EXTENSIONS,
        )
        if not media_files:
            raise HTTPException(status_code=400, detail=f"文件夹中未找到图片或视频: {folder_path}")
        input_path, file_ext = media_files[0]
        detected_type = common.detect_media_type(file_ext)
        # P1-2：folder 模式对齐上传分支的输入防线（大小 + 魔数），堵旁路校验缺口
        common.validate_local_media_files([(input_path, detected_type)], config)
        # P1-1：folder 模式源文件内容哈希（线程内计算，避免阻塞事件循环）
        input_sha256 = await asyncio.to_thread(compute_file_sha256, input_path)

    # ============== 两倍模式后端互斥校验 ==============
    # 当 double_res=True 且输入是图片时，忽略任何客户端传入的分辨率，
    # 用 Pillow 重新读取真实宽高并按 short_edge × 2 覆写 raw_params.resolution。
    # 输入非图片或解析失败时 fail-safe 保留原数值，不抛异常打断任务。
    # P2-9：视频宽高探测走 ffprobe（子进程，超时 60s），移入线程避免阻塞事件循环
    await asyncio.to_thread(
        common.enforce_double_resolution_if_enabled,
        raw_params,
        detected_type,
        input_path,
        common.resolve_max_output_side(config),
    )

    # ============== 磁盘空间预检（成本治理 P0-1） ==============
    # 输出目录所在磁盘剩余空间不足时拒绝任务（DiskSpaceError → 全局处理器 507），
    # 防止长视频帧落盘阶段写满磁盘
    common.ensure_disk_space(
        os.path.join(os.getcwd(), "outputs"),
        float((config.get("retention", {}) or {}).get("disk_min_free_gb", 5.0) or 0),
    )

    # 产物名：上传取用户原始名（扩展名由引擎按目标格式覆写），本地文件夹路径留空由引擎按输入名推
    desired_output_name = build_output_name(upload_original_name, "") if upload_original_name else None

    # P2-19：模型自动加载放在输入校验/磁盘预检之后——避免一个非法上传（坏魔数/超限/
    # 路径越界）也触发一次耗时数十秒的模型加载（资源放大面）
    await common.ensure_model_loaded(model_manager, raw_params.dit_model)

    task_type = raw_params.task_type
    if task_type == "auto":
        task_type = detected_type or "image"
    elif task_type not in ("image", "video"):
        raise HTTPException(status_code=400, detail=f"无效的任务类型: {task_type}")

    dit_model = raw_params.dit_model
    use_model_size = model_size_from_dit_model(dit_model)

    # ============== 显存预检门禁（成本治理 P1-2） ==============
    # 按**实际会执行的配置**估算：精度经 model_manager 的加载期回退链解析（用户所选
    # 精度文件常不存在），BlockSwap 取表单值与 config inference.blocks_to_swap 的较大者
    # （引擎加载期换块与表单无关）。仅当「最大降级仍放不下」才拒绝（InsufficientVramError
    # → 全局处理器 503）；显存偏紧一律放行并把降档建议写入响应 warning 与任务状态缓存，
    # 真 OOM 由运行期降级阶梯（blocks_to_swap↑ → resolution↓）兜底
    vram_preflight = vram_preflight_gate(
        config,
        use_model_size,
        precision_from_dit_model(dit_model) or (config.get("model", {}) or {}).get("default_precision", "fp16"),
        input_path,
        task_type,
        blocks_to_swap=max(int(raw_params.blocks_to_swap or 0), common.config_blocks_to_swap(config)),
        model_manager=model_manager,
    )
    vram_warning = (vram_preflight or {}).get("warning", "")

    params: ImageRestoreParams | VideoRestoreParams
    if task_type == "image":
        image_fields = {k: v for k, v in raw_params.model_dump().items() if k in ImageRestoreParams.model_fields}
        params = ImageRestoreParams(**image_fields)
    else:
        video_fields = {
            "seed": raw_params.seed,
            "resolution": raw_params.resolution,
            "max_resolution": raw_params.max_resolution,
            "cache_model": raw_params.dit_cache_model,
            "blocks_to_swap": raw_params.blocks_to_swap,
            "batch_size": raw_params.batch_size,
            "force_reload_dit": raw_params.force_reload_dit,
        }
        params = VideoRestoreParams(**video_fields)

    # 幂等键通过格式校验后作为 task_id 使用（客户端可据此实现提交去重）
    task_id = client_key or uuid.uuid4().hex[: config.get("runtime", {}).get("task", {}).get("id_length", 16)]
    # 输入分布台账（评估 P2-4a）：探测宽高/时长写入历史记录；探测失败返回 None → 保持 0
    # P2-9：视频几何探测（ffprobe 子进程，超时 60s）移入线程，避免阻塞事件循环
    geometry = await asyncio.to_thread(_probe_media_geometry, input_path, task_type)
    record = HistoryRecord(
        task_type=task_type,
        input_file=input_path,
        model_size=use_model_size,
        status="pending",
        parameters=_lineage_parameters(params.model_dump_json(), task_type),
        input_sha256=input_sha256,
        input_width=geometry[0] if geometry else 0,
        input_height=geometry[1] if geometry else 0,
        input_duration_sec=geometry[2] if geometry else 0.0,
    )
    record_id = await history_db.add_record(record)
    try:
        await common.create_task_state(task_id, record_id, history_db, task_type=task_type)
    except Exception as create_err:  # noqa: BLE001 — P2-13：并发同键竞态回退为幂等命中
        dup = await common.lookup_existing_task(task_id, history_db) if client_key is not None else None
        if dup is None:
            raise
        # 竞态失败方：回滚刚写入的 history 记录，返回先到者创建的任务（不再 500）
        with contextlib.suppress(Exception):
            await history_db.delete_record(record_id, soft=False)
        logger.info(f"幂等并发命中：task_id={client_key} 已由并发请求创建，返回既有任务（{create_err}）")
        return respond_success(dup)
    # B19：尽力生成「修复前」低码率代理（与原始上传 7 天清理解耦），供前后对比长期可用；
    # 失败不影响任务提交，/input 端点在代理缺失时回退原始文件。
    try:
        from app.integrated_app.services.input_proxy import ensure_input_proxy

        await asyncio.to_thread(ensure_input_proxy, task_id, input_path, task_type)
    except Exception as e:  # noqa: BLE001
        logger.debug("修复前代理生成跳过: task_id=%s error=%s", task_id, e)
    if vram_warning:
        # medium 风险提示：仅写缓存（DB 白名单不含 warning），随进度查询/SSE 透出
        common.get_task_cache().update(task_id, vram_warning=vram_warning)
    engine = model_registry.get_engine()
    on_cancel = engine.request_cancel if engine else None

    try:
        if task_type == "image":
            img_params = params if isinstance(params, ImageRestoreParams) else ImageRestoreParams()
            await task_queue.submit(
                task_id,
                lambda: process_image_task(
                    task_id, record_id, input_path, img_params, history_db, task_queue, output_name=desired_output_name
                ),
                on_cancel=on_cancel,
            )
        else:
            vid_params = params if isinstance(params, VideoRestoreParams) else VideoRestoreParams()
            await task_queue.submit(
                task_id,
                lambda: process_video_task(
                    task_id,
                    record_id,
                    input_path,
                    use_model_size,
                    vid_params,
                    history_db,
                    task_queue,
                    output_name=desired_output_name,
                ),
                on_cancel=on_cancel,
            )
    except TaskQueueFullError as e:
        # 评估 P2-1：队列满快速拒绝。任务未入队，回写失败账目避免残留 pending/processing 态
        await common.update_task_state(task_id, history_db, status="failed", error_message=e.message)
        await history_db.update_record(record_id, status="failed", error_message=e.message)
        raise common.queue_full_rejection(e) from e

    return respond_success(
        {
            "task_id": task_id,
            "record_id": record_id,
            "task_type": task_type,
            "status": "pending",
            "vram_warning": vram_warning,
            "message": "修复任务已创建并加入队列",
        }
    )
