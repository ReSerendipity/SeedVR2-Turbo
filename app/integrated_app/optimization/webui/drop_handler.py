"""drop_handler：webui_enhancement.py 拆分出的子模块（P3-b）。"""

import logging
import os
from dataclasses import dataclass, field
from pathlib import Path

from .file_list import FileListManager

logger = logging.getLogger(__name__)


@dataclass
class DropTarget:
    """拖放目标区域定义

    参考 upscayl 的拖放交互设计:
    - 支持图片和文件夹拖放
    - 拖放区域视觉反馈 (高亮/动画)
    - 文件类型过滤
    - 递归扫描文件夹
    """

    # 目标区域标识
    id: str
    # 接受的文件扩展名 (空列表表示接受所有)
    accepted_extensions: list[str] = field(default_factory=list)
    # 是否接受文件夹拖放
    accept_folders: bool = True
    # 是否递归扫描子文件夹
    recursive_scan: bool = False
    # 最大文件大小限制 (MB, 0 = 无限制)
    max_file_size_mb: float = 0.0
    # 最大文件数量限制 (0 = 无限制)
    max_file_count: int = 0


@dataclass
class DropResult:
    """拖放操作结果"""

    accepted_files: list[str] = field(default_factory=list)
    rejected_files: list[dict[str, str]] = field(default_factory=list)
    # 被拒绝的原因: "extension" | "size" | "count"
    rejection_reasons: dict[str, str] = field(default_factory=dict)


class FileDropHandler:
    """文件拖放处理器

    参考 upscayl 的拖放交互模式:
    - 验证拖入的文件类型和大小
    - 递归扫描文件夹
    - 与 FileListManager 集成
    - 提供拖放事件的回调接口

    此类处理后端逻辑，前端交互由 UI 框架实现。

    Usage:
        handler = FileDropHandler()

        # 定义目标区域
        handler.add_target(DropTarget(
            id="image_drop",
            accepted_extensions=[".png", ".jpg", ".jpeg", ".webp", ".bmp"],
            accept_folders=True,
        ))

        # 处理拖放
        result = handler.handle_drop("image_drop", ["/path/to/image.png", "/path/to/folder"])

        # 获取接受的文件列表
        print(result.accepted_files)
    """

    # 支持的图片扩展名
    IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff", ".tif"}
    # 支持的视频扩展名
    VIDEO_EXTENSIONS = {".mp4", ".avi", ".mkv", ".mov", ".webm", ".flv", ".wmv"}

    def __init__(self, file_list_manager: FileListManager | None = None):
        """初始化拖放处理器

        Args:
            file_list_manager: 可选的 FileListManager，自动将接受的文件添加到列表
        """
        self._targets: dict[str, DropTarget] = {}
        self._file_list_manager = file_list_manager

    def add_target(self, target: DropTarget):
        """添加拖放目标区域"""
        self._targets[target.id] = target
        logger.debug(f"拖放目标已添加: {target.id}")

    def get_target(self, target_id: str) -> DropTarget | None:
        """获取拖放目标"""
        return self._targets.get(target_id)

    def handle_drop(self, target_id: str, paths: list[str]) -> DropResult:
        """处理拖放操作

        验证拖入的路径列表，过滤无效文件，返回接受/拒绝结果。

        Args:
            target_id: 拖放目标区域ID
            paths: 拖入的文件/文件夹路径列表

        Returns:
            DropResult 包含接受的文件和被拒绝的文件
        """
        target = self._targets.get(target_id)
        if target is None:
            logger.warning(f"未知的拖放目标: {target_id}")
            return DropResult()

        accepted: list[str] = []
        rejected: list[dict[str, str]] = []
        rejection_reasons: dict[str, str] = {}

        # 收集所有文件路径 (展开文件夹)
        all_files: list[str] = []
        for path in paths:
            path_obj = Path(path)
            if path_obj.is_file():
                all_files.append(str(path_obj.resolve()))
            elif path_obj.is_dir() and target.accept_folders:
                scanned = self._scan_folder(path_obj, target.recursive_scan)
                all_files.extend(scanned)
            else:
                rejected.append({"path": path, "reason": "不是文件或文件夹"})
                rejection_reasons[path] = "invalid_path"

        # 过滤文件
        current_count = len(accepted)
        for file_path in all_files:
            # 检查扩展名
            if target.accepted_extensions:
                ext = Path(file_path).suffix.lower()
                if ext not in target.accepted_extensions:
                    rejected.append({"path": file_path, "reason": f"不支持的文件类型: {ext}"})
                    rejection_reasons[file_path] = "extension"
                    continue

            # 检查文件大小
            if target.max_file_size_mb > 0:
                try:
                    size_mb = os.path.getsize(file_path) / (1024 * 1024)
                    if size_mb > target.max_file_size_mb:
                        rejected.append(
                            {
                                "path": file_path,
                                "reason": f"文件过大: {size_mb:.1f}MB > {target.max_file_size_mb:.1f}MB",
                            }
                        )
                        rejection_reasons[file_path] = "size"
                        continue
                except OSError:
                    rejected.append({"path": file_path, "reason": "无法读取文件大小"})
                    rejection_reasons[file_path] = "size"
                    continue

            # 检查文件数量
            if target.max_file_count > 0 and current_count >= target.max_file_count:
                rejected.append({"path": file_path, "reason": f"超过最大文件数: {target.max_file_count}"})
                rejection_reasons[file_path] = "count"
                continue

            accepted.append(file_path)
            current_count += 1

        # 自动添加到 FileListManager
        if self._file_list_manager is not None:
            self._file_list_manager.add_files(accepted)

        logger.debug(f"拖放处理完成: 接受 {len(accepted)} 个文件, " f"拒绝 {len(rejected)} 个文件")
        return DropResult(
            accepted_files=accepted,
            rejected_files=rejected,
            rejection_reasons=rejection_reasons,
        )

    def _scan_folder(self, folder: Path, recursive: bool = False) -> list[str]:
        """扫描文件夹中的文件

        Args:
            folder: 文件夹路径
            recursive: 是否递归扫描子文件夹

        Returns:
            文件路径列表
        """
        files: list[str] = []
        try:
            if recursive:
                for root, _dirs, filenames in os.walk(folder):
                    for filename in filenames:
                        files.append(str(Path(root) / filename))
            else:
                for item in folder.iterdir():
                    if item.is_file():
                        files.append(str(item))
        except OSError as e:
            logger.warning(f"扫描文件夹失败: {folder} - {e}")

        return files
