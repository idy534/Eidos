# Eidos CLI：`eidos exec` 与交互式终端（C1、C2）

> 文档分类：设计与实施记录。日期 2026-12-09。前序调研见 [外部 Harness 接入调研与设计](external-harness-research-and-design.md) 第 9 节（E1）。状态：C1、C2 已实现（`runtime/eidos_cli`，开发入口 `scripts/eidos`）。当前行为以源码和测试为准。

## 1. 目标与范围

- **C1 `eidos exec`**：一次性无头运行，给 CI、评测、脚本和上层 Harness 使用。
- **C2 交互式终端**：`eidos` 在当前目录打开一个会话，流式显示过程，在终端里回答审批和提问，运行中可以插话引导。

两者共用同一个“无头会话内核”，只是输入输出和人机交互不同。这与 Codex（`codex` / `codex exec`）和 Claude Code（`claude` / `claude -p`）的做法一致。

不在本期范围：打包进 App 和 Homebrew（C3）、`--output-schema`、`--worktree` 交付、`--mcp-config`、审批交还上层（`--on-approval parent`）、Desktop 显示 CLI 会话、`eidos mcp`、`eidos acp`、全屏 TUI。

## 2. 决策

| # | 决策 | 结论 | 理由 |
|---|---|---|---|
| 1 | 前端语言 | Python，新包 `runtime/eidos_cli` | 安装包已带 Python；以后可以单独 `uv tool install`，在 Linux/CI 上不依赖 Electron。CLI 只说协议，不 import Runtime 代码，启动快、边界清楚。 |
| 2 | 状态模型 | 每个会话一个独立数据目录；模型配置从 profile 只读读取 | `runtime.lock` 是独占锁。这样既不和 Desktop 抢锁，多个终端和子 Agent 也能并行。 |
| 3 | 凭据 | CLI 从环境变量读 Key，经 stdio 传给 Runtime，只保存在内存 | Key 不写入 `models.json`，也不进入 Runtime 的环境变量，Shell 子进程拿不到。 |
| 4 | 交互形态 | inline REPL，不用全屏 | 保留终端回滚记录，便于复制。 |
| 5 | 新依赖 | `prompt-toolkit`、`rich` | 前者负责输入、历史和补全；后者负责 Markdown 与 Diff 渲染。`rich` 已在锁文件中，改为直接依赖。 |

## 3. 进程与包结构

```
eidos（开发：scripts/eidos；发布：C3）
 └ eidos_cli（Python 包，与 eidos_runtime 同级）
    ├ paths       profile、CLI 根目录、会话目录与会话锁
    ├ rpc         RuntimeConnection：拉起 Runtime 子进程、JSON-RPC、读线程、事件队列
    ├ host        SessionHost：模型解析、项目与会话、run/start、引导、取消、审批与提问路由
    ├ events      内部通知 → 公开事件 eidos.exec/v1
    ├ exec_command  C1：text / json / stream-json、退出码、信号
    ├ interactive   C2：输入循环、渲染、斜杠命令
    └ sessions      会话列表与恢复
 └ Runtime 子进程（语义不变）
    EIDOS_DATA_DIR    = <cli 根>/sessions/<key>/state     独占
    EIDOS_PROFILE_DIR = ~/.eidos（或用户设置的数据目录）   只读：models.json
```

- Runtime 仍然是 stdio 子进程，和 Desktop 走同一条边界。
- Runtime 放进独立的进程组（`start_new_session`）。终端的 Ctrl-C 只送到 CLI，由 CLI 按协议取消和关停，Runtime 不会被信号直接打断。
- `eidos_cli` 只依赖标准库、`prompt-toolkit` 与 `rich`，不 import `eidos_runtime`；Runtime 也不 import `eidos_cli`。由架构测试 `test_cli_is_a_protocol_client` 检查。
- CLI 靠通知驱动：读线程把通知和服务端请求放进队列，主线程按事件处理。`event/list` 不用于常规流程。

## 4. 状态模型

### 4.1 目录

```
<profile>/cli/                      0700
  sessions/<key>/                   一个会话一个目录
    session.json                    展示缓存：cwd、模型、标题、最后状态（不是事实来源）
    cli.lock                        CLI 进程持有的会话锁
    state/                          该会话 Runtime 的 EIDOS_DATA_DIR
  tmp/<key>/                        --ephemeral 会话，退出后删除
```

- `key` 形如 `20261209-153012-a1b2c3`，可按前缀恢复。
- `profile` 依次取 `EIDOS_PROFILE_DIR`、`EIDOS_DATA_DIR`、`~/.eidos`。
- 会话是否在运行，以 `cli.lock` 能否加锁判断。`session.json` 只用于列表展示；恢复时以 `state/` 里的 SQLite 为准。

### 4.2 只读 profile（Runtime 改动）

- 新增环境变量 `EIDOS_PROFILE_DIR`。它和数据目录不同时，`ModelConfigStore` 从 `<profile>/models.json` 读取，不创建目录、不迁移、不写入。`model/create`（持久化）、`model/update`、`model/delete` 返回 `PROFILE_READ_ONLY`。
- 默认不设置时，profile 就是数据目录，Desktop 行为不变。
- Seatbelt 的受保护路径加入 profile 目录。CLI 会话的数据目录在 profile 之内，所以 Shell 既读不到 profile 中的 `models.json`，也读不到 Desktop 的 `state.sqlite`。
- 本期只共享模型配置。用户级 Skill、自定义子 Agent、Hooks、MCP、记忆不共享（见第 10 节）。项目内的 Skill（`.eidos/.agents/.claude/skills`）和项目规则文件照常生效，因为它们随工作区读取。

### 4.3 只放内存的模型

- `model/create` 新增 `persist`（默认 `true`）。`persist=false` 时，配置只加入内存覆盖层，进程结束即消失；同 ID 时覆盖 profile 中的条目。
- CLI 用法：`-m <模型> --api-key-env <变量名>`。CLI 读取该变量，通过 `model/presets` 找到提供商，再以 `persist=false` 注册。也可用 `EIDOS_API_KEY`。该变量和 `EIDOS_API_KEY` 都不传给 Runtime 进程，Shell 子进程继承不到。
- 恢复会话时重新注册即可；内置提供商的模型 ID 稳定。

## 5. 无头会话内核

### 5.1 启动

1. 获取会话锁；创建或打开会话目录。
2. 拉起 Runtime：`python -u -m eidos_runtime`，`cwd` 为包所在目录，设置 `PYTHONPATH`、`EIDOS_DATA_DIR`、`EIDOS_PROFILE_DIR`、`PYTHONNOUSERSITE`。
3. `initialize`。`capabilities.runShell` 为 `false`（例如上层已经在沙盒里，Seatbelt 自检失败）时，以 7 退出；`--allow-no-shell` 可以继续，但 Agent 没有 Shell。绝不在没有沙盒的情况下运行 Shell。
4. 解析模型（第 4.3 节）：`-m` 依次匹配 profile 中的 ID、名称、远端模型 ID；没有 `-m` 时用 `EIDOS_MODEL`，再用 `model/list` 的默认模型；都没有时以 2 退出并列出可选模型。找不到时原样传给 Runtime，由 `run/start` 报错。
5. 新会话：`project/create`（工作区为 `-C` 或当前目录的真实路径）→ `session/create`（`executionMode=local`）。恢复：`session/list` 取该目录唯一的会话。
6. `run/start`。

### 5.2 运行中

| 输入 | 处理 |
|---|---|
| `item/started`、`item/delta`、`item/completed`、`item/updated` | 归一成公开事件，交给前端渲染 |
| `item/requestApproval`（服务端请求） | 交给审批策略；回复 `{decision, feedback?}` |
| `run/updated` 且状态为 `waiting_input` | `planning/read` 取待答问题，交给输入策略，`planning/answer` 回复 |
| `run/completed` | 记录最终状态；`context/usage` 读取用量 |
| Runtime 进程退出 | 立即结束；运行中退出按“副作用不确定”处理 |

运行中再收到用户输入（C2）：`run/start` 生成排队 Run，再用 `run/steerQueued` 并入当前 Run。

### 5.3 取消与关停

- 取消：`run/cancel`，等 `run/completed`，最多 8 秒。
- 关停：`runtime/shutdown`，等进程退出，最多 8 秒；超时后 `SIGTERM`，再等 2 秒后 `SIGKILL`，并报告副作用不确定。
- 第二次 Ctrl-C：跳过等待，直接终止 Runtime 进程组。
- stdout 被关闭（`BrokenPipeError`）：按取消处理，以 1 退出。

## 6. C1：`eidos exec`

```
eidos exec [选项] [PROMPT | -]
eidos exec resume <KEY | --last> [选项] [PROMPT | -]
  -C, --cd DIR             工作目录（默认当前目录）
  -m, --model MODEL        模型
  --api-key-env NAME       从该环境变量读取 Key，只放内存
  --reasoning LEVEL        none | thinking | low | medium | high | xhigh | max
  --approval MODE          manual（默认）| auto-review | full-access
  --dangerously-full-access  与 full-access 同时使用才生效
  --on-approval POLICY     deny（默认）| fail
  --on-input POLICY        skip（默认）| fail
  --plan                   以 Plan 模式运行
  --output-format FORMAT   text（默认）| json | stream-json
  -o, --output-last-message FILE
  --timeout DURATION       例如 90s、30m、2h
  --ephemeral              会话目录在退出后删除
  --allow-no-shell         Shell 沙盒不可用时仍然运行
```

**输出**

- `text`：过程（工具摘要、中间说明）写 stderr，最后一条回答写 stdout。
- `json`：结束时向 stdout 写一个 `result` 对象。Run 开始前就失败（模型、锁、沙盒）时写 `{"status": "error", "exitCode", "error"}`。
- `stream-json`：每行一个公开事件；最后一行是 `result`。
- `--ephemeral` 会话的 `sessionKey` 为空，因为退出后无法恢复。

**公开事件 `eidos.exec/v1`**

| type | 主要字段 |
|---|---|
| `session.started` | `schema`、`sessionKey`、`sessionId`、`workspace`、`model`、`runtimeVersion`、`resumed` |
| `run.started` | `runId` |
| `item.started` / `item.completed` | `item`：`id`、`kind`、`status`、`text`、`tool`（`name`、`command`、`exitCode`、`files`、`diff`） |
| `item.delta` | `itemId`、`delta` |
| `approval.requested` / `approval.resolved` | `approvalId`、`kind`、`summary`、`command`、`decision`、`by` |
| `input.requested` / `input.resolved` | `requestId`、`questions`、`status` |
| `run.completed` | `runId`、`status`、`errorCode`、`stopReason`、`sideEffectsMayExist`、`reconciliationRequired` |
| `result` | `status`、`exitCode`、`sessionKey`、`sessionId`、`runId`、`finalMessage`、`changedFiles`、`deniedApprovals`、`usage`、`durationMs`、`uncertainEffects` |

公开事件不直接转发内部通知；内部字段变化不会破坏调用方。

**退出码**

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | 失败 |
| 2 | 用法或配置错误 |
| 3 | 被审批拦住（`--on-approval fail`） |
| 4 | 需要用户输入（`--on-input fail`），可以 resume |
| 5 | 超时或达到上限后停止 |
| 6 | 结束时副作用不确定，需要人工核对 |
| 7 | Runtime、会话锁或沙盒不可用 |
| 130 / 143 | 收到 SIGINT / SIGTERM |

**策略**

- `--on-approval deny`：逐条拒绝，并附一句说明，让模型在现有权限内换做法。`fail`：拒绝后取消 Run，以 3 退出。
- `auto-review` 模式下，审核模型先判断；仍需人工确认的请求再交给上述策略。
- `--on-input skip`：以 `skipped` 回答，模型按自己的判断继续。`fail`：取消 Run，把问题写到 stderr，以 4 退出。

## 7. C2：交互式终端

```
eidos [选项] [PROMPT]          在当前目录打开新会话；有 PROMPT 时先发送
eidos resume [KEY | --last]    恢复会话
eidos sessions [--all] [--json]  列出会话（默认只列当前目录的）
eidos models [--json]            列出已配置模型与内置目录
eidos doctor                   检查 Runtime、沙盒与模型配置
```

- **输入**：prompt_toolkit，多行（Esc Enter 或 Alt Enter 换行）、历史（`<cli 根>/history`）、`/` 命令与 `@路径` 补全。
- **输出**：在提示符上方打印。用户消息、工具摘要（`$ 命令`、`✎ 文件 +增 -删`、其他工具名）、回答（rich Markdown，在回答完成时渲染；生成过程中在底部状态栏显示进度）。补丁完成后显示简短 Diff。
- **审批**：上方打印审批卡片；状态栏提示“批准？y / n [理由]”；下一行输入作为回答。
- **提问**：逐题显示，选项按编号作答，也可以直接输入文字。
- **引导**：运行中输入普通文本，走 `run/start` + `run/steerQueued`。
- **Ctrl-C**：运行中取消当前 Run；空闲时清空输入；1.5 秒内连按两次退出。Ctrl-D 退出。
- **斜杠命令**：`/help`、`/model [ID]`、`/approval [模式]`、`/plan`（下一条消息用 Plan 模式）、`/compact`、`/status`、`/diff`、`/cancel`、`/new`、`/exit`。切换到 `full-access` 需要以 `--dangerously-full-access` 启动。
- 退出时如果还有 Run 在运行，先取消并等待最多 8 秒。非终端（stdin 或 stdout 不是 tty）以 2 退出，提示改用 `eidos exec`。
- 状态栏：模型、审批模式、上下文占用、运行状态。

## 8. 测试

全部经过真实 stdio 与真实 Runtime 子进程，模型用 `EIDOS_FAKE_MODEL`（新增 fixture：`cli-long-shell`、`cli-input`、`cli-chat`）：

| 文件 | 覆盖 |
|---|---|
| `test_cli_exec.py` | text / json / stream-json 与 `-o`；审批 deny 与 fail（3）；提问 skip 与 fail（4）；SIGINT（130）与 SIGTERM（143）取消后 Shell 不残留；超时（5）；Runtime 中途被杀（6）；会话锁被占（7）；`resume --last`；`--ephemeral`；stdin 输入；`changedFiles`；Key 不落盘；用法错误（2）；Run 前失败的 JSON 输出 |
| `test_cli_terminal.py` | pty 驱动：多轮对话与 `/status`；审批在提示符作答（含无效输入）；按编号回答提问；Ctrl-C 取消后会话保留；运行中退出先取消；`resume` 按后缀恢复；非终端以 2 退出 |
| `test_cli_input_parsing.py` | 时长、审批与提问应答解析，会话查找，Runtime 环境变量剔除 Key，补全，退出码映射（含迟到的取消不覆盖成功） |
| `test_model_profile_sharing.py` | 只读 profile 拒绝修改且文件不变；内存模型不落盘、覆盖同 ID；profile 与数据目录相同时不只读；受保护路径包含 profile |
| `test_architecture_rules.py` | `test_cli_is_a_protocol_client`：两包互不 import |

## 9. 风险

- 冷启动：Runtime `initialize` 约 1.7 秒（包含 Seatbelt 自检）。
- 每个新会话重建仓库索引，大仓库首轮检索会慢；C4 考虑共享只读缓存。
- 强制终止 Runtime 时，Shell 子进程可能残留；这种情况以“副作用不确定”报告。

## 10. 后续

- C3：App 内 `bin/eidos` 与签名、Homebrew `binary`、Desktop“安装命令行工具”；`--output-schema`、`--worktree`/`--deliver`、`--mcp-config`、`--on-approval parent`；评测 adapter 改走 `eidos exec`。
- C4：Desktop 是否显示 CLI 会话；共享用户级 Skill、子 Agent、MCP；`eidos mcp`、`eidos acp`；Linux。
