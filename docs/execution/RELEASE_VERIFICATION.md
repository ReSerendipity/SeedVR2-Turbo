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
- `docker-publish` 在 v2.0.4 tag 运行中因 Trivy 门禁阻断失败，待查清发现项后重跑或登记豁免（根因与闭环路径见 2027-01-01 复核）。
- 真机 `/S` 安装、启动、自更新链路冒烟待补，完成后在本文件追加记录。

## 2027-01-01 治理审查复核（A-03 根因查明）

- **失败根因**：run 49977844634 的 `Scan image (Trivy, gate)` 输出为 Debian 12 基础镜像的 **18 项 HIGH、0 项 CRITICAL**（`Total: 18 (HIGH: 18, CRITICAL: 0)`）：util-linux `CVE-2026-53613`、glibc `CVE-2026-136270`、libpam `CVE-2025-6020`、zstd `CVE-2026-124851`、shadow-utils `CVE-2026-150246`、zlib `CVE-2026-85091`，**全部列有 Fixed Version**（`bsdutils` / `libblkid1` / `libmount1` / `libsmartcols1` / `libuuid1` / `util-linux` / `util-linux-extra`、`libc-bin` / `libc6`、`libpam-modules` / `libpam-modules-bin` / `libpam-runtime` / `libpam0g`、`libzstd1`、`login` / `passwd`、`zlib1g`）。根因是浮动基础镜像 `python:3.12-slim-bookworm` 当时未含 Debian 安全更新，**不是仓内依赖或锁文件缺陷**。
- **现状证据**：`Dockerfile` 与 `docker-publish.yml` 自 `v2.0.4` 以来未改动（`git log v2.0.4..HEAD -- Dockerfile .github/workflows/docker-publish.yml` 空）；`main` 的 docker-publish 自 2026-12-29 起连续 success（最近 run `52787018275`，2026-12-30，Trivy 门禁通过），说明上游基础镜像已刷新修复。
- **不应做**：为上述 18 项有修复版的 CVE 添加 `.trivyignore.yaml` 豁免——与 §10.4「有修复版时门禁阻断」相悖，且它们会随基础镜像刷新自然消失。
- **闭环待办（owner 执行）**：在 GitHub Actions 对 run 49977844634 点 **Re-run all jobs**（仍是 `v2.0.4` tag / 提交 `ceda37e225d4`，不移动 tag），重跑通过后在本文件追加 run 结果并销项；若重跑仍红，按新的发现项重新排查。
- **SHA256SUMS.txt 差异**：仍待治理侧裁决（见上文第 1 条），本轮未改动任何已发布资产。
