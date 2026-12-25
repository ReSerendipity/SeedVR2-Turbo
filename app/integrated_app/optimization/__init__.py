"""
Optimization module for SeedVR2

Provides memory management, BlockSwap, and various competitive analysis-inspired
optimization modules for running large models on limited VRAM systems.

Modules:
- blockswap: Dynamic block swapping between GPU and CPU (ComfyUI-inspired)
- memory_manager: VRAM/RAM monitoring and model device management
- cache_manager: CPU tensor cache for VRAM pressure relief (RVRT-inspired)
- tile_blend: Spatial and temporal tile blending utilities

Competitive analysis modules (from repo/ 40 repositories):
- vram_monitor: VRAM peak monitoring (DiffBIR-inspired, P1)
- vae_tiled_enhance: VAE tiled processing enhancements (SCST/VEnhancer/DiffBIR, P0-P1)
- temporal_processing: Frame consistency and temporal processing (StableVSR/FlashVSR/Turtle, P0-P2)
- engine_scheduler: Multi-engine scheduling framework (Waifu2x-Extension-GUI, P0-P2)
- diffusion_sampling: Diffusion scheduling, CFG, and samplers (Vivid-VR/Stream-DiffVSR, P0-P2)
- post_processing: Post-processing and color correction (DiffBIR/Real-ESRGAN, P1-P2)
- dit_optimization: DiT model architecture optimizations (FlashVSR/HunyuanVideo, P0-P3)
- video_processing_enhance: Video processing and frame interpolation (VEnhancer/DAIN, P1-P3)
- gpu_compatibility: GPU/hardware compatibility (Anime4KCPP/Waifu2x-Extension-GUI, P1-P3)
- webui_enhancement: WebUI/user interaction (SUPIR/Waifu2x-Extension-GUI, P1-P2)
- vram_toolchain: VRAM optimization toolchain (CogVideo/FlashVSR, P1-P2)
- framework_engineering: Framework and engineering patterns (BasicSR/DiffBIR, P2-P3)
- specialized_engines: Specialized engine/scenario extensions (CodeFormer/Anime4KCPP, P1-P3)
- license_compliance: License compliance reference (Chapter 13-14)
- roadmap: Implementation roadmap (Chapter 15)
"""

# Core modules (always available)
from .gpu.blockswap import apply_block_swap_to_dit, is_blockswap_enabled
from .gpu.memory_manager import clear_memory, get_ram_usage, get_vram_usage

__all__ = [
    # Core
    "apply_block_swap_to_dit",
    "is_blockswap_enabled",
    "clear_memory",
    "get_vram_usage",
    "get_ram_usage",
]

# Competitive analysis modules (lazy import to avoid dependency issues).
# SVR-07: stable/experimental split. Experimental modules are locked unless
# SEEDVR2_EXPERIMENTAL_OPTIMIZATION=1 is explicitly set.
from .registry import (  # noqa: E402  (registry has no heavy imports)
    ALL_MODULES,
    ENV_FLAG,
    is_enabled,
    module_path,
)
from .registry import (
    require_enabled as require_enabled,  # noqa: F401  re-export
)
from .registry import (
    snapshot as optimizations_snapshot,  # noqa: F401  re-export
)
from .registry import (
    tier_of as tier_of,  # noqa: F401  re-export
)

__all__.extend(ALL_MODULES.keys())
__all__.extend(
    [
        "ENV_FLAG",
        "is_enabled",
        "optimizations_snapshot",
        "require_enabled",
        "tier_of",
    ]
)


def __getattr__(name):
    """Lazy import with SVR-07 stable/experimental gate."""
    path = module_path(name)
    if path is not None:
        if not is_enabled(name):
            raise AttributeError(f"实验优化模块 {name!r} 默认关闭；设置 {ENV_FLAG}=1 后重启服务再导入。")
        import importlib

        module = importlib.import_module(path)
        globals()[name] = module
        return module

    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
