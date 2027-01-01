# REVISION_LOG（自进化修订记录）

> 本地未分发引用：AGENTS.md

> 本文件由自进化协议维护：每次更新根 `AGENTS.md` 后追加一行，不删不改历史行。
> 路径优先 `local/agents/REVISION_LOG.md`；存量 `docs/agents/REVISION_LOG.md` 视为历史分片。
> 顶部「自进化版本」必须与最后一行版本对应；有 `scripts/check_revision_log.py` 的仓继续用机械闸。

| 自进化版本 | 日期 | 触发原因 | 更新内容摘要 | 对应项目版本 | 已校验 |
| :---: | ---------- | --- | --- | :---: | :-: |
| v1.0 | YYYY-MM-DD | 初始化台账 | 建立 GOTCHAS / REVISION_LOG 标准表头 | 当前版本 | — |
| v1.1 | 2026-11-01 | 同步治理 §17 自主收口条款（ADR-0015） | 根 AGENTS.md §6 增「提交 / 推送 / 合并 / CI 监控在任务结尾自主完成，不询问用户」一行 | — | ✅ |
| v1.2 | 2026-11-26 | 项目更名后本地根规则未同步 | 标题、CI 数量、当前版本、发布仓库与发布基线改为 SeedVR2-Turbo 2.0.2；新增跨 workspace Better Harness 的 static-only 证据边界 | v2.0.2 | ✅ |
| v1.3 | 2027-01-01 | A3 治理审查整改 B-02：版本/计数/发布链描述过期、FIX_LOG（本地未分发） 引用缺失、§2 内联契约与模板非逐字 | 根 AGENTS.md：workflow 数 22→23、当前版本 v2.0.2→v2.0.4、头部增「对应项目版本」与契约版本 v2.2；§2 从 `docs/agent-contract.md` 逐字回贴；§5 发布链按现行三条流水线重写并标 SHA256SUMS 差异待裁决；重建本地 FIX_LOG（本地未分发）（被 .gitignore 排除） | v2.0.4 | ✅ |
