# SSH 连接

用户在 **设置 → SSH 连接** 添加服务器。连接记录包含名称、主机、SSH 用户、端口、远端起始目录和一把主机公钥。用户应通过管理员、服务器控制台或已验证的通道取得主机公钥。例如，OpenSSH 管理员可提供服务器的 `ssh_host_ed25519_key.pub`。用户在本机的 SSH Agent 中加载自己的登录密钥。Eidos 使用 Agent 签名，并在签名前验证服务器的主机密钥。

用户可以在设置页测试连接。Eidos 会登录并尝试进入起始目录。测试在后台运行，退出时由 Runtime 取消。用户改变主机、账号、主机密钥或目录时，需要新建连接。用户移除旧连接后，已有会话会保留目标和历史。Runtime 打开 SSH 通道后会在提交命令前再检查连接。已经通过提交检查的命令按原执行结果处理。

用户在无项目的新会话中，从输入区的会话执行位置选择 SSH 连接。会话在第一次发送时保存这个连接。后续消息使用同一个目标。同目录分叉继承连接，并继续使用同一个远端起始目录。SSH 会话使用本地工作区保存附件。桌面的文件面板、终端、Git、Diff 和工作树仍使用本地文件。Checkpoint 只能恢复本地工作区的变更。

## 执行规则

- Eidos Desktop、Agent Runtime、模型连接、会话历史和审批都留在本机。Agent 使用 `run_remote_shell` 在 SSH 主机上执行命令。Agent 也通过该工具读取、查找、编辑远端文件和运行测试。远端需要 SSH 服务器、兼容 POSIX 的登录 Shell 和 `/bin/sh`。
- Eidos 只使用本机 SSH Agent 中的登录身份。它用连接中保存的服务器公钥核对主机身份。Eidos 禁用 X.509 主机信任、密码和交互式登录，也关闭 SSH Agent 转发。它直接连接用户填写的地址。SSH 别名、跳板、端口转发和 SFTP 目录浏览暂未接入。
- 起始目录只决定命令从何处开始。远端账号的系统权限决定它能访问的文件和网络。用户在普通审批模式下确认每条命令。自动审查可以拒绝高危命令，允许时仍需用户确认。用户可以在 Desktop 核对目标账号后开启完全访问。本次打开应用期间，Desktop 只对该会话和目标记住此选择。启动、排队和重新回答时，Runtime 会核对确认的连接 ID。已接纳的 Run 延续提交时的权限，包括重启后继续排队的同一个 Run。Eidos 在执行前保存 Durable Intent。
- 每次调用运行一个前台命令。Eidos 关闭标准输入，最多等待 120 秒，并分别保留 8 KiB 的标准输出和错误输出。用户停止、等待超时或应用退出时，Eidos 尝试停止远端命令并关闭 SSH。只有远端返回退出状态或信号时，Eidos 才能确认命令退出。执行请求发出后若断线且没有退出报告，Eidos 会保留未知结果。Runtime 重启不会重放该命令。
- SSH 工具可用于 Desktop 中用户发起的主 Run。自动化、消息渠道、自动目标续跑、子 Agent、团队成员和团队消息唤起的 Run 都不会获得这个工具。SSH 会话创建的团队在自动唤起负责人或成员时，把会话带入的完全访问改为请求审批。

## 调用链和兼容性

连接管理走 Renderer → typed preload IPC → Main RuntimeClient → `remoteConnections/*` → Runtime → SQLite 或 SSH。会话创建通过 `session/create` 保存连接 ID。Runtime 在构建 Step 工具列表时读取会话绑定。命令走 ToolExecutionController → Approval → Durable Intent → SSH → 结果校验 → SQLite 和 Event/Outbox。Eidos 使用 AsyncSSH 处理 SSH 握手、认证、通道、输出和退出报告。SSH 任务使用现有 Async Kernel。

SQLite 从 58 升到 59。迁移加入连接表和可空会话绑定。主库启动、旧库布局迁移和离线备份恢复都应用该迁移。旧会话没有连接，继续走本地工具。撤销后的连接在数据库中保留，供旧会话和待决审批核对。备份保存目标、公钥和撤销状态，登录密钥留在本机 SSH Agent。用户回退旧版时需要保留当前数据，并在独立目录恢复升级前的备份。

## 调研和方案评审

| 产品 | Agent 和工具 | 认证与主机校验 | 权限与目录 | 停止与断线 |
| --- | --- | --- | --- | --- |
| Codex Desktop | 桌面通过 SSH 启动远端 Codex App Server；远端项目的命令和文件操作在服务器执行。 | OpenSSH 解析 `~/.ssh/config` 的明确主机别名。用户需要先验证 SSH 登录，在服务器安装并登录 Codex。官方文档要求使用可信密钥和最小权限账号。 | 用户选择远端项目目录。连接仍采用目标主机的沙盒、审批和安全设置。 | App Server 有 `turn/interrupt` 和独立命令的 `command/exec/terminate`。协议把退出订阅和取消分成两个动作。公开 SSH 设置说明没有承诺断线后命令必停。 |
| Claude Code Desktop | 桌面在 SSH 主机安装 Claude Code 和辅助进程。Agent 与文件、Shell 工具在远端运行。 | 用户可选 SSH 别名、Agent 或私钥路径。首次信任和密钥更换时，官方说明要求用户用可信渠道核对指纹。 | 用户保存主机和文件夹作为环境，可使用远端工作树。Claude Code 的权限模式、工作目录和远端设置仍然有效。 | 用户可以中断正在运行的回合。SSH 断线后，辅助进程可让任务继续运行。桌面能重新接入时会恢复待处理审批，并取回有限的近期输出。远端进程已退出时，Claude Code 可能从历史新起进程。 |

来源：[Codex 远程连接](https://learn.chatgpt.com/docs/remote-connections#connect-to-an-ssh-host)、[Codex App Server](https://learn.chatgpt.com/docs/app-server)、[Claude Code Desktop SSH](https://code.claude.com/docs/en/desktop#ssh)、[Claude Code 权限](https://code.claude.com/docs/en/permissions)、[Claude Code 中断与引导](https://code.claude.com/docs/en/how-claude-code-works)、[OpenSSH 配置手册](https://man.openbsd.org/ssh_config)、[AsyncSSH 文档](https://asyncssh.readthedocs.io/en/latest/)。

评审后采用独立远端工具。当前本地 Session 的工作区会经过路径、设备和 inode 检查，文件写入还有版本、Diff 和提交后核验。把 SSH 路径当成本地工作区会绕开这些前提。新方案借鉴两个产品的会话入口，在本地保留现有状态和权限判断，在远端运行明确批准的命令。评审还要求固定目标、撤销后复查、首次连接即核对主机密钥，并以退出报告判断命令结果。
