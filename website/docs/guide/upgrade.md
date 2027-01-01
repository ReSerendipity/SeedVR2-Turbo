# 升级与回滚

当前对外分发为 **Windows 单文件安装器** `SeedVR2-Setup-vX.Y.Z.exe`（见 [Releases 页面](https://github.com/ReSerendipity/SeedVR2-Turbo/releases)）。本页说明升级、回滚与下载校验；历史 Release 资产长期保留、不可变（已发布资产不覆盖）。

## 应用内更新

桌面应用启动后会检查 GitHub 上的新版本（semver 比较），发现更新时下载 `SeedVR2-Setup-vX.Y.Z.exe`，先做 SHA256 校验，再静默覆盖安装并自动重启。

## 手动升级（覆盖安装）

1. 到 [Releases 页面](https://github.com/ReSerendipity/SeedVR2-Turbo/releases) 下载最新版 `SeedVR2-Setup-vX.Y.Z.exe` 与同名校验文件 `SeedVR2-Setup-vX.Y.Z.exe.sha256`；
2. 先按下文「验证下载完整性」比对 SHA256；
3. 双击运行安装包：安装器会自动关闭运行中的 SeedVR2、覆盖安装，安装完成后自动重启应用。

**覆盖安装会保留**：模型权重、已安装的推理运行环境、用户配置（`config.yaml` 会在覆盖前备份、安装后还原）与历史记录；**应用本体**（桌面壳与内置应用数据）替换为新版本。

::: tip 自动更新失败
检查网络与磁盘空间后重试；也可以直接下载当前版本完整安装包覆盖安装。
:::

## 回滚（回到旧版本）

没有自动回滚通道；当前为完整安装包覆盖安装，已不再提供增量包自动回滚。

1. 在 Releases 页面找到要回到的旧版本 tag，下载该版本的 `SeedVR2-Setup-vX.Y.Z.exe`；
2. 先备份数据目录中的 `data\history.db`（新版可能以增量迁移方式升级过数据库，**降级后旧版不保证能读新库**）；
3. 运行旧版安装包覆盖安装，完成后启动旧版本并确认可用。

::: warning 降级兼容性
从新版降回旧版时数据库不保证向后兼容，回滚前务必先备份 `data\history.db`；历史 Release 资产不可变，可随时回下载。
:::

## 验证下载完整性

每个 Release 的安装器资产都附带同名校验文件 `SeedVR2-Setup-vX.Y.Z.exe.sha256`（内容为 SHA-256 十六进制值 + 两个空格 + 安装包文件名）。在下载文件所在目录用 PowerShell 比对：

```powershell
$exe = '.\SeedVR2-Setup-vX.Y.Z.exe'
$expected = (Get-Content "$exe.sha256" -Raw).Trim().Split(' ')[0].ToUpperInvariant()
$actual   = (Get-FileHash $exe -Algorithm SHA256).Hash
if ($actual -eq $expected) { "OK   $exe" } else { "FAIL $exe" }
```

安装器内嵌的更新链路在覆盖安装前也会校验 SHA256，校验不通过会拒绝继续。

::: info 关于 GPG 分离签名
GPG 分离签名（`SHA256SUMS.gpg`）已于 2026-10-18 退出发布链路，当前 Release 不再提供该文件；下载完整性以随附的 `.exe.sha256` 校验文件与安装器自身校验为准。历史便携分卷包（旧版本 Release）曾附带 `SHA256SUMS.txt`，仅对应那一批旧资产、不再更新。
:::
