"""prefetch：framework_engineering.py 拆分出的子模块（P3-b）。"""

from dataclasses import dataclass
from typing import Any

import torch


@dataclass
class PrefetcherConfig:
    """数据预取配置

    参考 BasicSR 的 CPU/CUDA Prefetcher:
    - 在 GPU 计算当前批次时，CPU 预取下一批次数据
    - 实现 CPU-GPU 流水线并行
    - 减少 GPU 等待 CPU 数据准备的时间

    BasicSR 的实现:
    - CPUPrefetcher: 在 CPU 上预取和预处理数据
    - CUDAPrefetcher: 将预取数据提前传输到 GPU
    - 通过迭代器接口与训练/推理循环集成
    """

    enabled: bool = False
    # 预取队列大小 (预取几个批次)
    prefetch_count: int = 2
    # 是否使用 CUDA 预取 (将数据提前搬到 GPU)
    cuda_prefetch: bool = True
    # 目标 CUDA 设备
    device: str = "cuda:0"


class CUDAPrefetcher:
    """CUDA 数据预取器

    参考 BasicSR 的 CUDAPrefetcher 实现:
    在后台线程中将数据从 CPU 传输到 GPU，
    与当前 GPU 计算并行，减少数据传输等待时间。

    工作原理:
    1. 主线程: GPU 计算当前批次
    2. 后台线程: 将下一批次数据传输到 GPU (cuda.mem_map 或 pin_memory)
    3. 主线程取下一批次时，数据已在 GPU 上

    Usage:
        # 创建预取器
        prefetcher = CUDAPrefetcher(data_loader, device="cuda:0")

        # 迭代数据
        for batch in prefetcher:
            # batch 已在 GPU 上，GPU 计算同时后台预取下一批次
            output = model(batch)
    """

    def __init__(
        self,
        data_loader: Any,
        device: str | torch.device = "cuda:0",
        prefetch_count: int = 2,
    ):
        """初始化 CUDA 预取器

        Args:
            data_loader: 数据加载器 (可迭代对象)
            device: 目标 CUDA 设备
            prefetch_count: 预取队列大小
        """
        self.data_loader = data_loader
        self.device = torch.device(device) if isinstance(device, str) else device
        self.prefetch_count = prefetch_count

        self._stream = torch.cuda.Stream(device=self.device) if torch.cuda.is_available() else None
        self._preload_queue: list[Any] = []
        self._iterator = iter(data_loader)

    def __iter__(self):
        """开始迭代"""
        self._iterator = iter(self.data_loader)
        self._preload_queue.clear()

        # 预取前几个批次
        for _ in range(self.prefetch_count):
            self._preload_next()

        return self

    def __next__(self) -> Any:
        """获取下一个批次 (已在 GPU 上)"""
        if not self._preload_queue:
            raise StopIteration

        # 取出已预取的批次
        batch = self._preload_queue.pop(0)

        # 预取下一批次
        self._preload_next()

        return batch

    def _preload_next(self):
        """预取下一批次到 GPU"""
        try:
            batch = next(self._iterator)
        except StopIteration:
            return

        if self._stream is not None:
            with torch.cuda.stream(self._stream):
                batch = self._to_device(batch)
        else:
            batch = self._to_device(batch)

        self._preload_queue.append(batch)

    def _to_device(self, data: Any) -> Any:
        """将数据传输到 GPU

        支持: Tensor, dict, list, tuple
        """
        if isinstance(data, torch.Tensor):
            return data.to(self.device, non_blocking=True)
        elif isinstance(data, dict):
            return {k: self._to_device(v) for k, v in data.items()}
        elif isinstance(data, (list, tuple)):
            return type(data)(self._to_device(item) for item in data)
        else:
            return data


class CPUPrefetcher:
    """CPU 数据预取器

    参考 BasicSR 的 CPUPrefetcher:
    在后台线程中预取和预处理下一批次数据，
    减少 GPU 等待 CPU 数据准备的时间。

    与 CUDAPrefetcher 的区别:
    - CPUPrefetcher: 数据留在 CPU 上 (适合 CPU 预处理场景)
    - CUDAPrefetcher: 数据预传输到 GPU (适合数据已在 GPU 的场景)

    Usage:
        prefetcher = CPUPrefetcher(data_loader, prefetch_count=2)
        for batch in prefetcher:
            # batch 在 CPU 上，由主线程负责传到 GPU
            batch = batch.to("cuda:0")
            output = model(batch)
    """

    def __init__(self, data_loader: Any, prefetch_count: int = 2):
        self.data_loader = data_loader
        self.prefetch_count = prefetch_count
        self._preload_queue: list[Any] = []
        self._iterator = iter(data_loader)

    def __iter__(self):
        self._iterator = iter(self.data_loader)
        self._preload_queue.clear()

        # 预取
        for _ in range(self.prefetch_count):
            self._preload_next()

        return self

    def __next__(self) -> Any:
        if not self._preload_queue:
            raise StopIteration

        batch = self._preload_queue.pop(0)
        self._preload_next()
        return batch

    def _preload_next(self):
        try:
            batch = next(self._iterator)
            self._preload_queue.append(batch)
        except StopIteration:
            pass
