# 发布验证记录（RELEASE_VERIFICATION）

> 按 `REPOSITORY_GUIDELINES.md` §10.5 维护：发布后留可复核记录。
> 记录口径：只写可复核事实（GitHub Release API、Actions 运行 URL、资产 digest 实测）；未执行的验证项显式标为「未覆盖」，不冒充已验。

## v2.0.4（2026-12-17 发布）

| 项 | 结果 | 证据 |
|---|---|---|
| Release | published（非 draft） | https://github.com/ReSerendipity/SeedVR2-Turbo/releases/tag/v2.0.4 |
| tag → 提交 | `v2.0.4` → `ceda37e225d4` | `git rev-parse v2.0.4^{commit}` |
| 版本位一致 | tag `v2.0.4` == `version.json` `2.0.4` == `pyproject.toml` `2.0.4` | `git show v2.0.4:version.json` / `pyproject.toml` |
| 资产清单 | `SeedVR2-Setup-v2.0.4.exe`（349,009,260 B）、`SeedVR2-Setup-v2.0.4.exe.sha256`（91 B） | Release API（2026-12-29 回读） |
| 安装器 SHA256 | `.exe.sha256` 内容 `4534ae92…c844` 与 GitHub 资产 digest 逐字符一致 | `gh api` 回读资产 + 比对（2026-12-29） |
| 发布工作流 | `Desktop Installer (Windows)` success；`Portable Release` success；`docker-publish` **failure**（`Scan image (Trivy, gate)` → `Trivy vulnerability scan (gate, blocks on findings)`） | run [49977844527](https://github.com/ReSerendipity/SeedVR2-Turbo/actions/runs/49977844527)、[49977844665](https://github.com/ReSerendipity/SeedVR2-Turbo/actions/runs/49977844665)、[49977844634](https://github.com/ReSerendipity/SeedVR2-Turbo/actions/runs/49977844634) |
| 真机安装 / 自更新冒烟 | **未覆盖**（本次只做资产与清单核对，未执行 /S 安装与更新链路） | — |

## 已知偏差 / 待办

- 本 Release 资产未附 `SHA256SUMS.txt`（当前为单产物 `*.exe.sha256`），与 §10.1 字面口径存在差异，待治理侧裁决。
- `docker-publish` 在 v2.0.4 tag 运行中因 Trivy 门禁阻断失败，待查清发现项后重跑或登记豁免。
- 真机 `/S` 安装、启动、自更新链路冒烟待补，完成后在本文件追加记录。
