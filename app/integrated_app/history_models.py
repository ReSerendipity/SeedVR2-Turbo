# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""历史库数据类（SVR-03 从 history_db.py 拆出）。"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass
class HistoryRecord:
    """修复任务历史记录数据类。

    存储单次视频/图像修复任务的完整元信息，用于历史页面展示和统计。

    Attributes:
        id: 数据库自增主键，None 表示新记录尚未插入。
        task_type: 任务类型，"video" 或 "image"。
        input_file: 输入文件路径。
        output_file: 输出文件路径。
        model_size: 使用的模型大小/版本标识。
        status: 任务状态: pending / processing / completed / failed / cancelled。
        parameters: 任务参数 JSON 字符串。
        processing_time: 处理耗时（秒）。
        created_at: 记录创建时间（ISO 格式字符串）。
        error_message: 失败时的错误信息。
        output_size_bytes: 输出文件大小（字节），用于按任务聚合存储成本（P1-1）。
        vram_peak_mb: 本次推理的 VRAM 峰值（MB），无监控数据时为 0（P2-1）。
        input_sha256: 源输入文件内容 SHA-256（hex），内容寻址血缘（数据治理 P1-1）；
            空串表示未计算（如内存数据库/测试桩场景）。
        input_width: 输入媒体像素宽（探测失败时为 0；评估 P2-4a 输入分布台账）。
        input_height: 输入媒体像素高（探测失败时为 0）。
        input_duration_sec: 输入视频时长（秒）；图片恒为 0（评估 P2-4a）。
        pinned: 用户「标记保留」。置位后该记录的输出文件被 retention
            年龄/数量清理豁免（数据治理 P1-5）。
    """

    id: int | None = None
    task_type: str = ""
    input_file: str = ""
    output_file: str = ""
    model_size: str = ""
    status: str = ""
    parameters: str = ""
    processing_time: float = 0.0
    created_at: str = ""
    error_message: str = ""
    output_size_bytes: int = 0
    vram_peak_mb: float = 0.0
    input_sha256: str = ""
    input_width: int = 0
    input_height: int = 0
    input_duration_sec: float = 0.0
    pinned: bool = False


@dataclass
@dataclass
class TaskRecord:
    """后台任务实时状态记录数据类。

    持久化运行中任务的状态，用于应用重启后恢复未完成任务。

    Attributes:
        task_id: 任务唯一标识符（UUID）。
        record_id: 关联的 HistoryRecord 主键 ID。
        status: 任务状态: pending / processing / completed / failed / cancelled。
        progress: 任务进度（0.0 ~ 100.0）。
        output_path: 输出文件路径（任务完成后填充）。
        error_message: 失败时的错误信息。
        updated_at: 最后更新时间（ISO 格式字符串）。
    """

    task_id: str = ""
    record_id: int = 0
    status: str = ""
    progress: float = 0.0
    output_path: str = ""
    error_message: str = ""
    updated_at: str = ""
