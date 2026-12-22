# SPDX-FileCopyrightText: Copyright (c) 2024-2026 ReSerendipity
# SPDX-License-Identifier: Apache-2.0
"""修复编排的进程级熔断器单例（SVR-03）。"""

from __future__ import annotations

from app.integrated_app.services.oom_breaker import OomBreaker
from app.integrated_app.services.quality_breaker import QualityBreaker

oom_breaker = OomBreaker()
quality_breaker = QualityBreaker()
