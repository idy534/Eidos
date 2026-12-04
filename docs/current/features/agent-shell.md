# Agent Shell

Agent Shell 由 Python Runtime 按 Run 管理。`run_shell` 默认继续使用 PIPE。模型可以设置 `tty=true`，为需要终端的程序创建 PTY。Desktop Terminal 是用户操作的另一条路径。

Windows Agent Shell 使用 Windows PowerShell。原生 MXC 自检通过时，受限 Run 的 PIPE 命令和命令 Hook 使用微软 ProcessContainer。默认允许工作区内普通写入、临时目录读写和本地固定 NTFS 卷的广泛读取，保护 Git 与 Eidos 保留路径并禁网。缺失的 `.git`、`.agents`、`.eidos` 也纳入系统拒绝规则。附加文件和联网权限沿用审批与 Run Grant。当前联网扩权支持访问公网。MXC 在前台命令退出时结束容器内的全部进程，受限命令启动的后台进程不会留在会话中，结果也不带 `backgroundProcesses`。需要常驻的服务应作为前台命令运行，工具说明在 Windows 上同样提示模型。

Windows 缺少所需能力或自检失败时，受限命令返回沙盒不可用。单条 Shell 可显式申请沙盒外执行，用户也可确认整个 Run 完全访问。Windows 沙盒外的 `tty=true` 接入 ConPTY。Runtime 登记启动后放行命令，Job Object 管理 PIPE、PTY 及其子进程。PIPE Ctrl-C 结束进程树，PTY 将 Ctrl-C 交给终端。Windows 用户终端使用 `node-pty`，下文的 `openpty`、Unix 信号和 Seatbelt 说明适用于 macOS。

## 工具

模型可以按以下顺序使用工具：

```json
{"command":"python interactive.py","tty":true,"columns":100,"rows":30,"yieldTimeMs":1000}
```

`run_shell` 会返回 `sessionId`、`executionStatus` 和输出。模型可以使用这个 ID 发送输入：

```json
{"sessionId":"<返回的 ID>","chars":"回答\r","yieldTimeMs":1000}
```

`write_stdin` 的空 `chars` 只等待和读取新输出。PTY 会把 `\u0003` 交给终端处理。程序可以处理 Ctrl-C 后继续运行。PIPE 保留原有的 Ctrl-C 发送和退出清理行为。后台任务的结果会自动送达，工具说明提示模型不必轮询，见[后台任务](#后台任务)。

工具说明会提示模型在每次调用 `run_shell` 时填写 `display_intent`，包括同一轮里的后续调用。例如，模型可以把 `git status --short` 说明为「检查当前工作区有哪些未提交的改动」。Runtime 保存最多 120 个字符的单行说明。Runtime 先对完整说明脱敏，再把超长部分截断并以「…」结尾。执行记录优先显示说明和实际运行状态。用户展开记录后可以查看并复制命令。

给模型的工具定义把 `display_intent` 列为第一个参数，并标为必填。执行校验仍然接受缺少说明的调用。说明缺失、为空、不是字符串、含换行或控制字符、超过 2000 个字符时，执行记录沿用命令摘要。旧记录也使用同一规则。模型填写了说明但 Runtime 没有采用时，Runtime 写入一条 `shell_display_intent_dropped` 本地日志，日志包含 Run、Provider Call ID 和原因，不包含说明内容。

Runtime 在后续请求中把已保存的说明放回该次 `run_shell` 调用参数的最前面。模型因此能看到自己之前写过说明。执行参数、审批依据和重复调用判断仍然使用不含说明的参数。Fork 继承的历史记录使用同一规则。

人工审批卡在完整命令旁显示「模型说明」。申请原因继续来自 `justification`。Runtime 依据实际参数和权限证据处理审批。说明单独保存在 ToolCall 中，实时通知、会话快照和历史记录都使用这份记录。Hook 改写命令或工作目录时，Runtime 会清除原说明，并在命令被改写时显示改写后的命令。

SQLite v53 为 Shell 展示增加可空字段。升级和备份恢复都保留旧命令及待审批记录。旧记录无需补写说明。

模型可以使用 `control_shell` 明确控制命令：

```json
{"sessionId":"<返回的 ID>","action":"resize","columns":120,"rows":40}
{"sessionId":"<返回的 ID>","action":"terminate","yieldTimeMs":1000}
{"sessionId":"<PIPE 返回的 ID>","action":"close_stdin","yieldTimeMs":1000}
{"sessionId":"<返回的 ID>","action":"background"}
```

`resize` 只接受活动 PTY。宽度和高度均为 2～500，默认值分别为 100 和 30。`terminate` 终止已有进程组，并等待有界输出和结果提交；结果用 `termination=terminated` 区别于 Run 取消。`close_stdin` 只关闭 PIPE 的输入。PTY 的 Ctrl-D 是终端输入，不是关闭单向管道。`background` 不改变进程，只把运行中的会话转为后台任务。模型不能传入任意 PID，也不能控制其他 Run 的 Shell。

## 启动、权限和退出

Runtime 使用标准库 `openpty` 分配终端。一个独立 Python helper 使用 `login_tty` 建立控制终端，再执行原有 Shell 命令。Runtime 不在线程中的 `preexec_fn` 里调用 fork 后的 Python 代码。helper 只依赖随应用打包的 Python 标准库。

helper 会先确认终端准备完成，再等待 Runtime 放行。Runtime 会先登记资源所有者并记录执行开始，然后才允许用户命令执行。准备失败或系统在放行前发现取消时，helper 不会执行用户命令。

PIPE 和 PTY 共用参数校验、路径身份核验、权限、Durable Intent、结果核验和 SQLite 提交。普通权限模式继续使用有效 Seatbelt。PTY 只增加对当前已分配终端及 `/dev/tty` 的数据写入许可，不开放整个设备目录、其他路径或网络。`full_access` 沿用用户确认的既有规则。输入和控制操作继续通过 Runtime 创建各自的 Intent。

PTY 将 stdout 和 stderr 合并到 `stdout`，并返回 `transport=pty`、`outputMerged=true`、`columns` 和 `rows`。PIPE 返回 `transport=pipe` 和 `outputMerged=false`。PTY 设置 `TERM=dumb`、`NO_COLOR=1`、`PAGER=cat` 和 `GIT_PAGER=cat`。每次命令仍启动独立 Shell，系统不会保留 aliases、functions 或 Shell 变量状态。

Run 取消、收尾和关闭继续清理进程组及终端描述符。Runtime 不跨 Run 或重启恢复进程。系统会保留已提交结果和未知 Intent，且不会自动重放命令。

## 后台进程

命令可以在前台启动服务，也可以用 `&` 把进程放到后台。主进程退出而同一进程组仍有成员时，Runtime 不会立即终止它们。会话保持 `executionStatus=running`，本次 `run_shell` 或 `write_stdin` 立即返回，结果带有 `backgroundProcesses=true` 和主进程的 `leaderExitCode`。之后的等待按普通运行中会话处理，继承了输出管道的后台进程输出仍会被捕获。

后台进程全部退出、模型调用 `control_shell` 的 `terminate`，或 Run 收尾清理时，系统才提交该命令的最终结果，最终 `exitCode` 是主进程的退出码。Run 收尾停止这些后台进程时，结果与显式 `terminate` 一样记为 `termination=terminated`，不记为未知结果。仍在执行的前台命令（例如没有转入后台的 PTY 会话）在 Run 收尾被停止时，继续记为 `canceled` 和未知结果。最终结果之后不会再出现该命令的后台写入。通过 setsid 或 daemon 模式脱离进程组的进程不在 Run 所有权内，Runtime 无法跟踪或停止它们；工具说明要求模型不要这样启动服务。

## 后台任务

后台任务是被标记为后台的 `run_shell` 会话。进程、Seatbelt 或 MXC 权限、Durable Intent、取消和结果提交都沿用上文的 Shell 规则。任务属于启动它的 Run，不跨 Run 移交。

`run_shell` 像终端一样在工具调用里等待命令，参照 Claude Code：PIPE 命令默认等 2 分钟（`yieldTimeMs` 默认 120000，最多 300000），PTY 会话默认仍等 10 秒，因为它多半在等输入。等待期间模型不出 token、不轮询，测试和检查大多在这段时间内直接返回结果。等待在工具截止时间前 5 秒结束，不会因截止取消而停止命令。新的用户输入（引导）会提前结束等待，让模型及时看到。

命令有三种方式进入后台：

- PIPE 命令在前台等待结束时主进程仍在运行，自动转入，来源记为 `auto`。新用户输入提前结束等待时也按这条规则转入。
- `run_shell` 传入 `runInBackground: true`，等待缩短为 1 秒，用来捕获立即失败，来源记为 `explicit`。工具说明要求只在不需要下一步用到结果的长任务、或同一步并行启动多个长命令时使用。
- 用户在 Feed 的 Shell 行点击「转入后台」（相当于 Claude Code 的 Ctrl+B；只对 PIPE 命令，在命令运行满 10 秒后出现，审批时间不计入），或模型调用 `control_shell` 的 `background`，把运行中的会话转入，可用于 PTY，来源记为 `promoted`。

PTY 会话默认不自动转入。返回时主进程已经退出、只剩 `&` 子进程的服务也不算后台任务，仍在 Run 收尾时清理。转入后台的结果带有 `background` 字段，`summary` 告诉模型结果会自动送达、不要轮询。

等待不靠轮询：

- 有命令在后台运行时，`background-tasks` 区块每一步都提示模型不要轮询、读取或用 sleep 等待；没有独立工作时只简短回复、不调用工具，这不会结束任务，命令结束后 Run 继续。
- 对后台会话发空的 `write_stdin` 不再立即返回，而是在工具调用里等到命令结束或新的用户输入，最多 5 分钟。模型即使轮询，也只花一次调用。
- `read_tool_output` 读取仍在运行的后台命令时返回 `background_command_running` 和上述说明，不返回部分输出。命令结束后可以照常分页读取。
- 有后台命令运行时，只包含 `sleep` 的命令返回 `sleep_wait_rejected`，不会执行。

结果送达：每个 Step 都从 SQLite 重建上下文末尾的 `background-tasks` 区块，与 agent-evidence 同一种形式。区块列出运行中的任务，完整投影已结束且未送达的结果，并把本 Run 最近 8 条已送达的结果压成一行。区块最多约 64 KiB，超出时较早的新结果只保留退出码、结束方式和 `outputCallId`。命令输出整体 JSON 编码，前缀写明它不是用户指令。只有被成功接受的模型请求才写入送达回执；请求失败或取消时，下一次请求照常送达。模型自己用 `write_stdin` 或 `control_shell` 看到退出时，系统在该结果的提交事务里记为已查看，不再重复送达。主进程退出而子进程仍在时，主进程退出本身就是可送达的结果。

两种执行方式：

- 并行继续：模型拿到 `sessionId` 后可以继续做不依赖结果的工作，命令结束后，下一个 Step 的上下文带上结果。`wait_agents` 也会因后台结果提前返回，`data.wait.reason` 为 `background_task`。
- 结束本轮等待：模型给出回答时如果仍有主进程在运行的后台任务，回答照常落库，Run 不收尾，`runs.waiting_for` 记为 `background_tasks`。Worker 保留进程，不调用模型，也不持数据库事务或执行名额。后台任务结束、用户引导、子任务结束或发来消息、取消都会唤醒同一个 Run，清空 `waiting_for` 并重建上下文。等待没有期限，也没有定时唤醒。

收尾判定顺序：有未送达的后台结果、待处理引导或未读子任务消息时拒绝完成并重建上下文；仍有运行中的后台任务或必需子任务时进入同一个收尾等待；都没有时才清理 Shell、执行 Stop Hook 和 Goal 判定并完成。最终提交事务里如果发现未送达的后台结果，完成会以 `background_task` 原因延后。计划提交路径先等后台任务结束，再清理。

等待中取消优先，后台命令按前台规则记为 `canceled` 和未知结果，迟到的退出不会唤醒 Run。Runtime 重启时清空 `waiting_for`，运行中的后台命令按现有规则记为 `runtime_interrupted`；因为没有送达回执，Run 继续时模型会看到「结果未知」。系统不接回进程，也不重放命令。

SQLite v60 增加 `background_tasks` 表和 `runs.waiting_for` 列。表只记录后台特有的事实：来源、主进程退出码和时间、停止者以及送达方式；运行状态、退出码和结束方式仍从 `tool_calls.result_json` 读取。v59 升级、失败回滚和备份恢复都已覆盖，旧库没有后台任务，无需回填。

Desktop 通过 `backgroundTask/promote` 结束一条命令的前台等待：Supervisor 经 Run 登记的 Shell 管理器释放该 ToolCall 的等待，命令继续运行并作为后台任务返回；等待已经结束时返回 `moved=false`，ToolCall 不属于该 Run 或不是运行中的 `run_shell` 时拒绝。Desktop 通过 `backgroundTask/list` 读取本 Session 的后台任务（运行中的在前，其余按开始时间倒序），通过 `backgroundTask/stop` 停止一个任务。停止时 Supervisor 经 Run 登记的 Shell 管理器终止该命令，结果记为 `termination=terminated`，`stopped_by` 记为 `user`，送达模型时注明是用户停止。任务已结束时停止请求原样返回，Run 不匹配时拒绝。任务创建、主进程退出、结束、停止和送达都会发出 `backgroundTask/changed`。界面入口见 [当前能力](../capabilities.md)。

## 输出边界

Runtime 为 stdout 和 stderr 各保留最多 1 MiB，合计最多 2 MiB。后台会话和一次性执行使用同一套保留规则：每条流保留前半部分和最新后半部分，系统会在缺口处插入省略字节数。PTY 只有一条合并流，所以最多保留 1 MiB。系统会按 UTF-8 边界返回文字。增量等待使用原始流的字节位置，已读内容不会因为尾部滚动而重新返回。

Feed 的实时追加预览合计最多 256 KiB。模型可以继续轮询最新尾部。命令退出后，Feed 会在实时预览不足时展示结果中保留的首尾。模型投影每条流最多 32 KiB，按约 1:3 保留首尾，Shell 结果整份最多 64 KiB；两条流都很长时按比例收缩。原始捕获已省略的内容无法恢复。

`read_tool_output` 继续使用原 `run_shell` 的 provider call ID。活动输出返回 `outputRevision`。模型在后续分页时应传回该值；快照变化时，工具会返回 `output_snapshot_changed`，模型应从零或 `fromEnd=true` 重新读取。活动输出已经截断时，系统拒绝没有版本的非零偏移分页。终态输出仍可从 SQLite 分页读取。

## 当前范围

第一版支持终端检测、无换行提示、输入、Unicode、尺寸调整、终端 Ctrl-C、显式停止和 PIPE EOF。Feed 会移除 ANSI/OSC 控制序列，并按纯文本展示输出。第一版没有完整终端画面、屏幕光标状态、用户接管、跨 Run 常驻服务或重启接回进程的能力。后台进程最长存活到所属 Run 结束。后台任务没有按输出唤醒（类似 Claude Code 的 Monitor），也不适用于 `search_text` 或长时间 MCP 调用。
