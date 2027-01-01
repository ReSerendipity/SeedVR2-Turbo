"""catalog：specialized_engines.py 拆分出的子模块（P3-b）。"""

from typing import Any

from app.integrated_app.optimization.engine.engine_scheduler import EngineCapability, EngineRegistry


def get_specialized_engine_preferences() -> dict[EngineCapability, list[str]]:
    """获取专用引擎偏好映射

    返回各类任务的推荐引擎优先级列表。
    高优先级引擎排在前面，调度器会自动选择第一个可用的引擎。

    Returns:
        {能力类型: [引擎名称优先级列表]}
    """
    return {
        EngineCapability.IMAGE_RESTORE: ["seedvr2", "diffbir", "real_cugan"],
        EngineCapability.VIDEO_RESTORE: ["seedvr2", "ftvsr", "propainter"],
        EngineCapability.IMAGE_UPSCALE: ["seedvr2", "diffbir", "real_cugan", "anime4kcpp"],
        EngineCapability.VIDEO_UPSCALE: ["seedvr2", "real_cugan", "anime4kcpp"],
        EngineCapability.FACE_RESTORE: ["codeformer"],
        EngineCapability.COLOR_FIX: ["deoldify", "seedvr2"],
        EngineCapability.FRAME_INTERPOLATE: ["rife"],
    }


def get_all_specialized_engines() -> dict[str, dict[str, Any]]:
    """获取所有专用引擎的注册信息

    Returns:
        {引擎名称: {info 字典}} 映射
    """
    engines_info = {}
    for name in [
        "codeformer",
        "real_cugan",
        "anime4kcpp",
        "deoldify",
        "ftvsr",
        "diffbir",
        "propainter",
    ]:
        engine_cls = EngineRegistry.get_all_registered().get(name)
        if engine_cls:
            try:
                instance = engine_cls()
                engines_info[name] = instance.get_info()
            except Exception as e:
                engines_info[name] = {"name": name, "error": str(e)}
    return engines_info
