"""file_list：webui_enhancement.py 拆分出的子模块（P3-b）。"""

import logging
import os
import time
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

logger = logging.getLogger(__name__)


class FileItemStatus(StrEnum):
    """文件项处理状态

    参考 Waifu2x-Extension-GUI 的文件处理状态机:
    - Pending: 等待处理
    - Processing: 正在处理
    - Done: 处理完成
    - Failed: 处理失败
    - Skipped: 跳过 (用户取消或不满足条件)
    - Cancelled: 取消
    """

    PENDING = "pending"
    PROCESSING = "processing"
    DONE = "done"
    FAILED = "failed"
    SKIPPED = "skipped"
    CANCELLED = "cancelled"


@dataclass
class FileItem:
    """文件列表中单个文件条目

    参考 Waifu2x-Extension-GUI 的文件表格视图:
    每个文件项包含路径、状态、进度、耗时等信息，
    支持表格视图中实时更新。

    Attributes:
        path: 文件路径
        name: 文件名
        status: 当前处理状态
        progress: 处理进度 (0.0-1.0)
        current_step: 当前步骤描述
        error_message: 错误信息 (失败时)
        start_time: 开始处理时间戳
        end_time: 结束处理时间戳
        output_path: 输出文件路径 (完成时)
        file_size_mb: 文件大小 (MB)
    """

    path: str
    name: str
    status: FileItemStatus = FileItemStatus.PENDING
    progress: float = 0.0
    current_step: str = ""
    error_message: str = ""
    start_time: float = 0.0
    end_time: float = 0.0
    output_path: str = ""
    file_size_mb: float = 0.0

    @property
    def elapsed_seconds(self) -> float:
        """已用时间 (秒)"""
        if self.start_time == 0:
            return 0.0
        end = self.end_time if self.end_time > 0 else time.time()
        return end - self.start_time

    def to_dict(self) -> dict[str, Any]:
        """转换为前端友好的字典格式"""
        return {
            "path": self.path,
            "name": self.name,
            "status": self.status.value,
            "progress": round(self.progress, 3),
            "current_step": self.current_step,
            "error_message": self.error_message,
            "elapsed_seconds": round(self.elapsed_seconds, 1),
            "output_path": self.output_path,
            "file_size_mb": round(self.file_size_mb, 2),
        }


@dataclass
class FileListProgress:
    """文件列表整体进度

    参考 Waifu2x-Extension-GUI 的批量进度上报:
    - 总文件数 / 已完成 / 失败 / 处理中
    - 整体进度百分比
    - 预估剩余时间
    """

    total: int = 0
    done: int = 0
    failed: int = 0
    processing: int = 0
    pending: int = 0
    skipped: int = 0

    @property
    def overall_progress(self) -> float:
        """整体进度 (0.0-1.0)"""
        if self.total == 0:
            return 0.0
        completed = self.done + self.failed + self.skipped
        return completed / self.total

    @property
    def is_complete(self) -> bool:
        """是否全部处理完毕"""
        return self.total > 0 and (self.done + self.failed + self.skipped) == self.total

    def to_dict(self) -> dict[str, Any]:
        return {
            "total": self.total,
            "done": self.done,
            "failed": self.failed,
            "processing": self.processing,
            "pending": self.pending,
            "skipped": self.skipped,
            "overall_progress": round(self.overall_progress, 3),
            "is_complete": self.is_complete,
        }


class FileListManager:
    """文件列表管理器

    参考 Waifu2x-Extension-GUI 的文件列表状态机:
    - 表格视图管理多个文件的修复状态
    - 实时进度上报 (单文件进度 + 整体进度)
    - 支持添加/移除/重新排队文件
    - 状态变更回调通知

    Usage:
        manager = FileListManager()

        # 添加文件
        manager.add_file("/path/to/image.png")

        # 更新进度
        manager.update_progress("/path/to/image.png", progress=0.5, step="DiT 采样")

        # 标记完成
        manager.mark_done("/path/to/image.png", output_path="/path/to/output.png")

        # 获取整体进度
        progress = manager.get_overall_progress()
    """

    def __init__(self):
        self._files: dict[str, FileItem] = {}
        self._order: list[str] = []  # 保持插入顺序
        self._callbacks: list[callable] = []

    def add_file(self, file_path: str) -> FileItem:
        """添加文件到列表

        Args:
            file_path: 文件路径

        Returns:
            创建的 FileItem
        """
        path = str(file_path)
        if path in self._files:
            logger.debug(f"文件已存在，跳过: {path}")
            return self._files[path]

        name = os.path.basename(path)
        file_size_mb = 0.0
        try:
            if os.path.exists(path):
                file_size_mb = os.path.getsize(path) / (1024 * 1024)
        except OSError:
            pass

        item = FileItem(path=path, name=name, file_size_mb=file_size_mb)
        self._files[path] = item
        self._order.append(path)
        logger.debug(f"文件已添加: {name} ({file_size_mb:.2f}MB)")
        self._notify_callbacks(item)
        return item

    def add_files(self, file_paths: list[str]) -> list[FileItem]:
        """批量添加文件"""
        return [self.add_file(p) for p in file_paths]

    def remove_file(self, file_path: str) -> bool:
        """从列表中移除文件

        Args:
            file_path: 文件路径

        Returns:
            是否成功移除
        """
        path = str(file_path)
        if path not in self._files:
            return False

        item = self._files[path]
        # 不允许移除正在处理中的文件
        if item.status == FileItemStatus.PROCESSING:
            logger.warning(f"无法移除正在处理的文件: {path}")
            return False

        del self._files[path]
        self._order.remove(path)
        logger.debug(f"文件已移除: {path}")
        return True

    def update_progress(
        self,
        file_path: str,
        progress: float | None = None,
        step: str | None = None,
    ) -> bool:
        """更新文件处理进度

        Args:
            file_path: 文件路径
            progress: 进度值 (0.0-1.0)
            step: 当前步骤描述

        Returns:
            是否成功更新
        """
        path = str(file_path)
        if path not in self._files:
            return False

        item = self._files[path]
        if item.status == FileItemStatus.PENDING:
            item.status = FileItemStatus.PROCESSING
            item.start_time = time.time()

        if progress is not None:
            item.progress = max(0.0, min(1.0, progress))
        if step is not None:
            item.current_step = step

        self._notify_callbacks(item)
        return True

    def mark_done(self, file_path: str, output_path: str = "") -> bool:
        """标记文件处理完成"""
        path = str(file_path)
        if path not in self._files:
            return False

        item = self._files[path]
        item.status = FileItemStatus.DONE
        item.progress = 1.0
        item.end_time = time.time()
        item.output_path = output_path
        item.current_step = "完成"
        logger.info(f"文件处理完成: {item.name} ({item.elapsed_seconds:.1f}s)")
        self._notify_callbacks(item)
        return True

    def mark_failed(self, file_path: str, error_message: str = "") -> bool:
        """标记文件处理失败"""
        path = str(file_path)
        if path not in self._files:
            return False

        item = self._files[path]
        item.status = FileItemStatus.FAILED
        item.end_time = time.time()
        item.error_message = error_message
        item.current_step = "失败"
        logger.error(f"文件处理失败: {item.name} - {error_message}")
        self._notify_callbacks(item)
        return True

    def mark_skipped(self, file_path: str, reason: str = "") -> bool:
        """标记文件跳过"""
        path = str(file_path)
        if path not in self._files:
            return False

        item = self._files[path]
        item.status = FileItemStatus.SKIPPED
        item.current_step = f"跳过: {reason}" if reason else "跳过"
        logger.debug(f"文件已跳过: {item.name} - {reason}")
        self._notify_callbacks(item)
        return True

    def cancel_file(self, file_path: str) -> bool:
        """取消文件处理"""
        path = str(file_path)
        if path not in self._files:
            return False

        item = self._files[path]
        if item.status not in (FileItemStatus.PENDING, FileItemStatus.PROCESSING):
            return False

        item.status = FileItemStatus.CANCELLED
        item.end_time = time.time()
        item.current_step = "已取消"
        logger.debug(f"文件已取消: {item.name}")
        self._notify_callbacks(item)
        return True

    def retry_file(self, file_path: str) -> bool:
        """重新排队失败/取消的文件"""
        path = str(file_path)
        if path not in self._files:
            return False

        item = self._files[path]
        if item.status not in (FileItemStatus.FAILED, FileItemStatus.CANCELLED):
            return False

        item.status = FileItemStatus.PENDING
        item.progress = 0.0
        item.current_step = ""
        item.error_message = ""
        item.start_time = 0.0
        item.end_time = 0.0
        item.output_path = ""
        logger.debug(f"文件已重新排队: {item.name}")
        self._notify_callbacks(item)
        return True

    def get_file(self, file_path: str) -> FileItem | None:
        """获取文件条目"""
        return self._files.get(str(file_path))

    def get_all_files(self) -> list[FileItem]:
        """获取所有文件条目 (按添加顺序)"""
        return [self._files[p] for p in self._order if p in self._files]

    def get_overall_progress(self) -> FileListProgress:
        """获取整体进度统计"""
        progress = FileListProgress()
        progress.total = len(self._files)
        for item in self._files.values():
            if item.status == FileItemStatus.DONE:
                progress.done += 1
            elif item.status == FileItemStatus.FAILED:
                progress.failed += 1
            elif item.status == FileItemStatus.PROCESSING:
                progress.processing += 1
            elif item.status == FileItemStatus.PENDING:
                progress.pending += 1
            elif item.status == FileItemStatus.SKIPPED or item.status == FileItemStatus.CANCELLED:
                progress.skipped += 1
        return progress

    def get_next_pending(self) -> FileItem | None:
        """获取下一个待处理文件"""
        for p in self._order:
            item = self._files.get(p)
            if item and item.status == FileItemStatus.PENDING:
                return item
        return None

    def clear(self):
        """清空文件列表"""
        self._files.clear()
        self._order.clear()

    def on_change(self, callback: callable):
        """注册状态变更回调

        Args:
            callback: 回调函数，接收 FileItem 参数
        """
        self._callbacks.append(callback)

    def _notify_callbacks(self, item: FileItem):
        """通知所有回调"""
        for cb in self._callbacks:
            try:
                cb(item)
            except Exception as e:
                logger.debug(f"文件列表回调异常: {e}")
