"""_common：specialized_engines.py 拆分出的子模块（P3-b）。"""


def experimental_placeholder(cls):
    """SVR-02：半成品引擎只做能力占位，绝不注册为可用。"""
    cls.experimental = True
    cls.is_available = lambda self: False  # noqa: ARG005
    original_info = cls.get_info

    def get_info(self):
        info = original_info(self)
        info["experimental"] = True
        info["experimental_reason"] = "框架已接线，推理实现未完成；不参与实际调度"
        return info

    cls.get_info = get_info
    return cls
