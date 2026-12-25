"""pybind：framework_engineering.py 拆分出的子模块（P3-b）。"""

import logging
from dataclasses import dataclass
from typing import Any

import torch

logger = logging.getLogger(__name__)


@dataclass
class PyBindConfig:
    """pybind11 零拷贝配置

    参考 Anime4KCPP 的 pybind11 集成:
    - C++ 引擎通过 pybind11 暴露 Python 接口
    - NumPy 数组零拷贝传递 (避免 CPU-GPU 间数据复制)
    - 支持 CPU 和 GPU 后端

    Anime4KCPP 的绑定设计:
    - ACNet 参数直接传 numpy.ndarray
    - 内部使用 py::array_t<float, py::array::c_style | py::array::forcecast>
    - 返回也是 numpy 数组 (零拷贝)
    """

    enabled: bool = False
    # C++ 扩展模块名
    module_name: str = "seedvr2_cpp"
    # 是否启用 GPU 后端
    gpu_backend: bool = True
    # CUDA 设备 ID
    device_id: int = 0
    # 是否使用零拷贝 (避免内存拷贝)
    zero_copy: bool = True


class PyBindInterface:
    """pybind11 零拷贝调用接口

     参考 Anime4KCPP 的 pybind11 集成模式:
     通过 pybind11 将 C++ 推理引擎暴露为 Python 接口，
     支持 NumPy 数组的零拷贝传递。

     零拷贝原理:
     1. Python 端传入 numpy.ndarray (连续内存)
     2. pybind11 直接获取底层指针 (不复制)
     3. C++ 处理后返回新的 numpy 数组 (也不复制)

    Anime4KCPP 的典型绑定:

     C++ 侧:
         py::array_t<float> process(py::array_t<float, py::array::c_style> input) {
             auto buf = input.request();
             float* ptr = static_cast<float*>(buf.ptr);
             // 直接操作 ptr，零拷贝
             ...
             return py::array_t<float>(...);
         }

     Python 侧:
         import seedvr2_cpp
         output = seedvr2_cpp.process(input_array)  # 零拷贝

     注意: 此模块为参考框架，实际 C++ 绑定需要编译扩展模块。

     Usage:
         interface = PyBindInterface(PyBindConfig(enabled=True))

         if interface.is_available():
             result = interface.call("process", input_array)
    """

    def __init__(self, config: PyBindConfig | None = None):
        self.config = config or PyBindConfig()
        self._module = None

    def is_available(self) -> bool:
        """检测 C++ 扩展模块是否可用"""
        try:
            __import__(self.config.module_name)
            return True
        except ImportError:
            return False

    def load_module(self) -> Any:
        """加载 C++ 扩展模块

        Returns:
            模块对象

        Raises:
            ImportError: 模块不可用
        """
        if self._module is not None:
            return self._module

        try:
            self._module = __import__(self.config.module_name)
            logger.info(f"C++ 扩展已加载: {self.config.module_name}")
            return self._module
        except ImportError as e:
            logger.error(f"C++ 扩展不可用: {self.config.module_name} - {e}")
            raise

    def call(self, func_name: str, *args, **kwargs) -> Any:
        """调用 C++ 扩展函数

        Args:
            func_name: 函数名
            *args: 位置参数
            **kwargs: 关键字参数

        Returns:
            函数返回值
        """
        module = self.load_module()
        func = getattr(module, func_name, None)

        if func is None:
            raise AttributeError(f"C++ 扩展 {self.config.module_name} 中无函数 {func_name}")

        return func(*args, **kwargs)

    def numpy_to_tensor(self, array: Any, device: str = "cuda:0") -> torch.Tensor:
        """将 NumPy 数组零拷贝转换为 PyTorch Tensor

        参考 Anime4KCPP 的零拷贝策略:
        使用 torch.from_numpy 实现 CPU 端零拷贝，
        然后 non_blocking 传输到 GPU。

        Args:
            array: NumPy ndarray
            device: 目标设备

        Returns:
            PyTorch Tensor
        """
        import numpy as np

        if isinstance(array, np.ndarray):
            # torch.from_numpy 零拷贝 (共享底层内存)
            tensor = torch.from_numpy(array)
            if device.startswith("cuda"):
                tensor = tensor.to(device, non_blocking=True)
            return tensor
        else:
            return torch.as_tensor(array, device=device)

    def tensor_to_numpy(self, tensor: torch.Tensor) -> Any:
        """将 PyTorch Tensor 转换为 NumPy 数组

        如果 Tensor 在 GPU 上，先拷贝到 CPU 再转换。

        Args:
            tensor: PyTorch Tensor

        Returns:
            NumPy ndarray
        """
        if tensor.is_cuda:
            tensor = tensor.cpu()
        return tensor.numpy()
