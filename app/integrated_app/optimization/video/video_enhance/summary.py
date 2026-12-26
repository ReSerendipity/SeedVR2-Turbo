"""summary：video_processing_enhance.py 拆分出的子模块（P3-b）。"""

from typing import Any


def get_video_processing_summary() -> dict[str, Any]:
    """获取视频处理增强模块的功能摘要

    Returns:
        包含各功能及其优先级和状态的字典
    """
    return {
        "venhancer_pipeline": {
            "name": "空间+时间+精炼一体化帧插值",
            "source": "VEnhancer",
            "priority": "P1",
            "description": "三阶段协同处理框架，空间超分+时间插帧+精炼后处理",
            "status": "implemented",
        },
        "raft_flow": {
            "name": "RAFT 光流集成",
            "source": "Upscale-A-Video",
            "priority": "P2",
            "description": "帧间运动估计与对齐，支持前向-后向一致性检查",
            "status": "reference",
        },
        "depth_aware_interp": {
            "name": "深度感知帧插值",
            "source": "DAIN",
            "priority": "P3",
            "description": "利用深度信息指导流投影，遮挡区域更准确的插帧",
            "status": "reference",
        },
        "causal_inference": {
            "name": "因果条件推理",
            "source": "Stream-DiffVSR",
            "priority": "P3",
            "description": "仅使用过去帧的在线流式推理框架",
            "status": "reference",
        },
        "frame_analysis": {
            "name": "视频帧分析",
            "source": "Waifu2x-Extension-GUI",
            "priority": "P2",
            "description": "重复帧检测和场景变化识别",
            "status": "implemented",
        },
        "rife_interp": {
            "name": "RIFE 帧插值",
            "source": "CogVideo",
            "priority": "P2",
            "description": "实时中间流估计帧插值参考",
            "status": "reference",
        },
        "hierarchical_degradation": {
            "name": "分层退化处理",
            "source": "STAR",
            "priority": "P2",
            "description": "light_deg/heavy_deg 退化预设参数与自动检测",
            "status": "implemented",
        },
    }
