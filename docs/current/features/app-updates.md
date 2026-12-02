# 应用内更新

Eidos 在 macOS 打包版本中检查 GitHub Release 上的新版本。用户确认后，Eidos 在应用内下载并安装新版本，不需要卸载再重装。

## 范围

- 平台：只在 macOS 的打包 App 中启用（`app.isPackaged`）。开发启动、Windows 预览和设置 `EIDOS_DISABLE_UPDATE_CHECK=1` 时不检查更新。
- 来源：`idy534/Eidos` 的 Latest Release，读取其中的 `latest-mac.yml`。文档资源 Release 以 `--latest=false` 发布，不会被当作 App 版本。预发布版本和降级不参与。
- 机制：electron-updater 6.8.11 负责检查、下载、sha512 校验和差量下载；Squirrel.Mac 负责签名核验、替换 `.app` 和重启。Eidos 只负责状态、确认和退出顺序。

## 流程

1. 启动约 10 秒后检查一次，之后每 6 小时检查一次，系统唤醒后再检查一次。后台检查失败只写日志，不显示错误，也不清除已经显示的新版本提示。
2. 发现新版本时，侧边栏底部「设置」右侧出现下载图标。点击后弹窗显示新版本、当前版本和「更新说明」链接，并说明更新会在后台下载、完成后自动重启。
3. 用户点击「更新」后弹窗立即关闭，更新在后台下载。图标变为环形进度并实时更新，悬停显示百分比。点击图标可以查看已下载大小或取消下载。
4. 下载完成后图标变为校验中：浅色轨道保持静止，只有深色弧线转动。只有 Squirrel.Mac 确认新包的签名符合当前 App 的签名要求后，状态才变为 `ready`。
5. 进入 `ready` 后 Eidos 自动重启，不再二次确认，走正常退出流程：有运行中的任务时，系统弹窗询问是否停止任务并更新；用户返回则保留任务，图标变为重启图标，之后可点击「重启更新」。Runtime 静止后，Squirrel.Mac 替换 App 并重新打开。
6. 用户放弃自动重启后直接退出时，Squirrel.Mac 也会在退出时安装已经校验的新版本，下次打开即为新版本。

## 无法应用内安装的情况

以下情况只提供「前往下载页」，打开对应版本的 Release 页面：

- 当前 App 的签名要求绑定单次构建的 cdhash，也就是 ad-hoc 签名或本地未签名构建。0.5.8 及更早的公开版本都属于这种情况，用户需要手动安装一次带更新功能的版本。
- App 位于 `/Volumes/`（直接从 DMG 运行）、被系统转移到 `AppTranslocation`，或 App 及其所在目录不可写。
- Squirrel.Mac 报告签名不符或安装失败。签名不符说明新版本不是由同一张证书签名的。

## 签名要求

应用内更新要求每个发布版本都用同一张代码签名证书签名。当前发布使用自签名证书：

- App 的签名要求形如 `identifier "com.idy.eidos" and certificate leaf = H"<证书 SHA-1>"`。新版本必须满足旧版本的这条要求，Squirrel.Mac 才会安装。
- 自签名证书不能通过 Gatekeeper 的开发者身份检查。用户首次从浏览器下载安装时仍需在系统设置中允许打开；之后的应用内更新不经过浏览器下载，不会再次出现这个提示。
- 证书私钥丢失或更换证书后，旧版本无法接受新版本，用户需要手动重装一次。
- 已用一张临时自签名证书在本机完成端到端验证：已安装的旧版本检查、下载、等待 Squirrel.Mac 核验后重启，替换后的 App 为新版本，签名要求不变，并自动重新启动。
- 打包方式见 [开发参考：自签名发布](../../development/README.md#自签名发布)。

## 状态与接口

Main 进程的 `AppUpdateController`（`desktop/main/app-update.ts`）是唯一的更新状态来源。Renderer 只读取状态快照并发送意图，不提供 URL、路径或版本号。

| 状态 | 含义 |
| --- | --- |
| `disabled` | 当前构建不检查更新。 |
| `idle` / `checking` | 没有可用更新，或正在检查。 |
| `available` | 有新版本，可以下载。 |
| `downloading` | 正在下载，带已下载和总字节数。 |
| `verifying` | 下载完成，等待 Squirrel.Mac 核验签名并准备安装。 |
| `ready` | 已校验，Eidos 自动请求重启；用户保留运行中的任务时，等待手动重启。 |
| `manual` | 有新版本，但只能手动安装（`unsigned_build` 或 `read_only_location`）。 |
| `error` | `check_failed`、`download_failed`、`signature_mismatch` 或 `install_failed`。 |

IPC 通道为 `app-update:get-state`、`check`、`download`、`cancel`、`install`、`open-release` 和状态事件 `app-update:state`。

## 限制

- 更新包是完整 App（约 240 MB 的 zip）。首次更新完整下载；之后 electron-updater 可以基于上一次缓存的 zip 做 blockmap 差量下载。
- 当前没有「跳过此版本」或关闭自动检查的设置项；只能用环境变量 `EIDOS_DISABLE_UPDATE_CHECK=1` 关闭。
- 新版本启动后会按需迁移 SQLite。旧版本遇到更高的 Schema 会拒绝启动（`schema_revision_unsupported`）。应用内更新不提供回滚；需要回退时，用户需要手动安装旧版本并恢复升级前的数据备份。
- Windows 预览版没有接入应用内更新。
