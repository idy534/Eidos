# 外部 Harness 接入调研与设计方案

> 文档分类：设计与实施记录（含调研）。本文记录 2026-12-06 的外部调研、Eidos 源码对照和推荐方案。外部 CLI 和协议变化很快，第 3 节的外部行为只代表调研当天的公开资料，实施前要按版本重新核对。当前行为以 [当前说明](../README.md#当前说明)、源码和测试为准。

日期：2026-12-06。

状态：调研与方案设计，没有对应实现。2026-12-06 调整了优先级：先做“在 Eidos 内接入其他厂商的 CLI”（第 8 节 L0–L4），Eidos 自身的 CLI 模式放到后面（第 9 节 E1–E3）。第 12 节列出待确认的决策。

## 1. 结论

1. 接入其他厂商的 Harness 有三种形态。区别在于由谁运行 Agent Loop、由谁执行工具：
   - **模型传输**：Eidos 运行 Loop，也执行工具，只借用 Harness 的模型访问。Qoder 已经是这种形态。
   - **委派子 Agent**：Eidos 主 Agent 把一个边界清楚的任务交给外部 Harness。Harness 在独立 Worktree 中运行，结果和改动交回父任务。
   - **会话引擎**：整个 Session 由外部 Harness 运行。Eidos 负责界面、审批、持久化、Checkpoint 和恢复。T3Code 采用这种做法。
2. 先做委派子 Agent，再做会话引擎。理由如下：
   - 委派子 Agent 能复用现有的 `spawn_agent`、Worktree、交付和 `integrate_agent_changes` 管道。外部写入被隔离在 Worktree 中，进入父工作区时仍经过 Eidos 的 Durable Intent。
   - 它会先验证事件归一化、进程生命周期和恢复，这三项也是会话引擎的底座。
3. 外部 Harness 在 Eidos 中表示为合成的“Harness 模型条目”，例如 `harness:codex:gpt-6.2`。
   - Run 启动时，沿用现有机制冻结模型 Profile。
   - Supervisor 按冻结的 Profile 选择原生引擎或外部引擎。
   - 子 Agent 定义、模型选择器和 Run 快照都不需要新增选择通道。
4. 不同 Harness 用不同的接入协议：

   | Harness | 交互式接入 | 委派子 Agent 阶段 |
   | --- | --- | --- |
   | Codex | `codex app-server` | 一次性 `codex exec --json` |
   | Claude Code | Agent SDK，放在隔离的 worker 进程中，沿用 Qoder 的模式 | 一次性 `claude -p --output-format stream-json` |
   | 其他厂商（Antigravity/Gemini、OpenCode、Cursor、Copilot、DeepSeek Harness、Kimi、Qwen、Goose 等） | 统一的 ACP 客户端 | 同左 |

5. 职责边界：
   - 外部 Harness 接管它自己的 Agent Loop、工具执行和上下文压缩。
   - Run 状态机、审批决定、Event/Outbox、Recovery 和 Checkpoint 仍由 Eidos 负责。
   - 外部工具调用记为“观察到的事实”，不进入 Durable Intent，也不重放。
   - 工作区改动以 Eidos 的 Git 快照为准。
6. 级别与优先级：

   | 级别 | 内容 | 优先级 |
   | --- | --- | --- |
   | L0 | 发现 Harness，探测版本和登录状态，提供设置页 | P0 |
   | L1 | 一次性委派子 Agent：Codex、Claude Code | P0 |
   | L2 | 交互式会话引擎：Codex app-server、Claude Agent SDK，桥接审批 | P1 |
   | L3 | 通用 ACP 引擎与 Registry 安装，覆盖其余厂商 | P2 |
   | L4 | 跨 Harness 协作：会话中途切换引擎、`@` 委派、向外部 Harness 提供 Eidos 工具 | P3 |
   | E1–E3 | Eidos 自身的 CLI 模式：`exec`、`mcp`、`acp` | P4 |

## 2. 术语与范围

| 术语 | 本文含义 |
| --- | --- |
| Harness | 自带 Agent Loop、工具和会话存储的编码 Agent 程序，例如 Codex CLI、Claude Code、Gemini CLI、OpenCode、DeepSeek Harness（`dsh`）。 |
| 引擎（Engine） | 运行某个 Eidos Run 的执行者。`eidos` 指现有的 RuntimeEngine；外部引擎指某个 Harness。 |
| 驱动（Driver） | 引擎与 Harness 之间的具体协议实现，包括一次性模式（`exec`/`-p`）、Codex app-server、Claude SDK worker 和 ACP。 |
| 外部会话 | Harness 自己的会话，包括 Codex thread、Claude session 和 ACP session。Eidos 只保存它的 id。 |
| Harness 模型条目 | Eidos 根据探测结果合成的模型选项。选择它就等于选择对应的引擎。 |
| 交接包 | 跨引擎切换时注入新外部会话的内容，包括按预算截取的历史和工作区摘要。 |

本文覆盖 macOS 上由 Eidos 调用本机已安装 Harness 的场景。以下内容不在范围内：

- 云端 Agent，例如 Codex Cloud、Claude Code on the web、Jules；
- 远程主机上的 Harness；
- A2A；
- Windows 适配。后续做 Windows 适配时，不得改变 macOS 的构建、打包、启动和执行流程。

## 3. 业界调研

### 3.1 各 Harness 的程序化接口

| Harness | 一次性无头模式 | 长连接与 SDK | ACP | 会话 | 结构化输出与无人值守 |
| --- | --- | --- | --- | --- | --- |
| Codex | `codex exec --json` 输出 JSONL 事件，`-o` 写出最终回答 | `codex app-server`：JSON-RPC over stdio，也可监听 unix socket；可生成 TS 和 JSON Schema。另有 `codex mcp-server` | 有适配器 | `exec resume <id>` 或 `--last`，`--ephemeral` | `--output-schema`；用审批策略配合沙盒 |
| Claude Code | `claude -p`，输出 text、json 或 stream-json | stream-json 输入加 `control_request`（中断、权限回调）；Agent SDK 有 TS 和 Python 两版 | Zed 适配器 | `--resume`、`--continue`、`--session-id`、`--fork-session`、`--no-session-persistence` | `--json-schema` 结果写入 `structured_output`；`--permission-mode`、`--permission-prompts none`、`--permission-prompt-tool`、`--max-turns`、`--max-budget-usd` |
| Gemini CLI | `-p --output-format stream-json`，事件为 init、message、tool_use、tool_result、error、result | — | `--acp` | — | 免费层和 Google One 用户自 6 月 18 日起改用 Antigravity CLI |
| OpenCode | `run --format json` | `serve`（HTTP）加 `run --attach` | `opencode acp` | 有 | — |
| Cursor CLI | `agent -p` | 官方 SDK | `agent acp` | — | — |
| GitHub Copilot CLI | — | — | `copilot --acp`，公开预览 | — | — |
| DeepSeek Harness（`dsh`） | headless profile：stdin 读任务，`--json` 输出 NDJSON 事件 | — | `dsh acp` | `--session-id` | `DSH_PERMISSION_MODE=read-only`（来源为第三方文档） |

Codex app-server 与接入相关的要点：

- **握手与能力开关**：先发 `initialize`，再发 `initialized`。实验特性需要用 `capabilities.experimentalApi` 显式开启。
- **线程与回合**：线程有 `thread/start`、`thread/resume`、`thread/fork`（`lastTurnId`）、`thread/revert`（`beforeTurnId`，不回退文件），`thread/rollback` 已移除。回合有 `turn/start`、`turn/steer`（`expectedTurnId`）和 `turn/interrupt`。
- **Item 类型**：`agentMessage`、`reasoning`、`commandExecution`、`fileChange`、`mcpToolCall`、`webSearch`、`plan`、`contextCompaction` 等。状态取值为 `inProgress`、`completed`、`failed`、`declined`。
- **审批**：服务端主动向客户端发请求，例如 `item/commandExecution/requestApproval` 和 `item/fileChange/requestApproval`。决定可以是 `accept`、`acceptForSession`、`decline` 或 `cancel`。另有 permissions、MCP elicitation 和 user input 请求。事件顺序为：`item/started` → 请求 → 应答 → `serverRequest/resolved` → `item/completed`。
- **未文档化的部分**：文档没有说明客户端断开时进行中的 turn 如何处理，也没有说明 stdio 的背压。
- **认证限制**：文档写明 app-server 认证“从未允许用于商业或托管服务”。

Claude Code 无头模式与接入相关的要点：

- **事件流**：stream-json 的第一条是 `system/init`，最后一条是 `result`，其中包含 session_id、usage、成本、`permission_denials` 和错误子类型。
- **控制协议**：`control_request` 必须原样回传 `request_id`。stdin 一侧的完整报文格式没有公开文档，所以交互式接入应使用官方 SDK。
- **默认权限**：2.1.302 起，`-p` 不指定权限模式时按 Manual 处理，未批准的调用会被拒绝。`--permission-prompts none` 让无人值守的运行直接拒绝，而不是等待。
- **退出与信号**：SIGTERM 以 143 退出，进行中的 turn 不产出 result。SIGINT 会先结束当前 turn。

### 3.2 协议现状

- **ACP**：
  - v1 是稳定版。`session/list` 和 `session/resume` 已在 2026 年稳定。
  - Registry 于 2026-03 上线。每个条目是一份 `agent.json`，分发方式为 binary、npx 或 uvx。RFD 中没有校验和字段，CI 要求 `authMethods` 非空。
  - v2 于 2026-07 发布草案，主要变化：prompt 的结束改由 `state_update` 宣告；删除客户端侧的 fs、terminal、modes 和 `session/load`；版本协商失败返回 `-32022`。
  - 迁移指南建议：按协商结果分别实现 v1 和 v2，不在两者之间做转换。
- **MCP**：Tasks 在 2025-11-25 版是核心规范中的实验特性，在 2026-07-28 版移入扩展。将来要把 Eidos 工具提供给外部 Harness 时可以用到（L4）。

### 3.3 多 Harness 客户端

**T3Code** 的架构与 Eidos 高度同构，是本方案的主要参照：

- **结构**：一个 Node 服务端包装各家 Provider 的 CLI；Web、Electron 和移动端客户端通过带认证的 RPC 连接到它。
- **接入方式**：
  - Codex 用 app-server JSON-RPC，Claude Code 用 Agent SDK；
  - Cursor 和 OpenCode 用各自的 SDK；
  - Antigravity 和 Grok Build 用 ACP；
  - Kiro、Pi 等用 CLI；
  - 另有通用的 ACP Registry 接入：优先 v2，不支持时回退到 v1。

  原则是“原生 adapter 只用于非 ACP 协议”。
- **编排**：采用事件溯源。
  - 纯函数的 Orchestrator 做决定；
  - EventSink 在同一个数据库事务中提交事件、投影、回执和 outbox；
  - EffectWorker 执行副作用。

  外部进程丢失后，与它绑定的副作用在恢复时直接退役，不重放。Checkpoint 存在隐藏的 Git ref 中。
- **规则**：
  - 编排和客户端只读取 adapter 声明的 capability，不按 Provider 名称分支。
  - 只声明真实支持的能力，不模拟缺失的权限模式。
  - 审批选项 ID 原样透传，每个请求都必须能被拒绝。
  - 所有退出路径都要结清未完成的工具调用和请求。
  - Provider 不支持回滚时，先拒绝对话回滚，再去动文件。
  - adapter 测试使用从真实 Provider 录制的回放 fixture。
- **会话维度**：
  - 每个 thread 选择一个 Provider，thread 中途可以换模型。
  - 跨 Provider 切换使用按预算截取的历史，默认 16k token，最新的输入不截断。这一条出自第三方深度评测，未见官方文档。
  - `delegate_task` 可以把子任务派给其他 Provider，并放在独立 Worktree 中执行。
- **账号**：
  - 驱动用户已经登录的 CLI，不转售 token。
  - 多账号通过 `CODEX_HOME` 和 `CLAUDE_CONFIG_DIR` 隔离。
  - 健康探测必须是被动的，不能打开会话、启动 MCP、运行 Hooks 或触发登录。

**其他参照**：

- **Vibe Kanban**：为每个 CLI 写一个 executor，每个任务使用一个 Worktree，把各家日志归一成统一的条目。续接时，Codex 先 fork thread 再开新 turn，Claude 以 resume 模式启动。
- **Zed 和 JetBrains**：作为 ACP 客户端，通过 Registry 一键安装 Agent。
- **PAL MCP 的 `clink`**：让 Claude Code、Codex 和 Gemini CLI 互相当子 Agent，只回传最终结果。但它用 yolo 或 bypass 权限启动子 CLI，属于反面例子。

### 3.4 账号与计费

- **Anthropic**：
  - 2026-02 明确禁止第三方工具使用订阅 OAuth，4 月开始执行。
  - 5 月放宽：自 6 月 15 日起，基于 Agent SDK 的第三方程序化使用改为从月度额度池扣减。
  - 这是调研时能找到的最新信息，之后可能还有变化。
- **OpenAI**：app-server 文档要求不得用于商业或托管服务。
- **Eidos 的应对**：
  - 只驱动用户本机安装的官方二进制或 SDK，使用用户自己的登录。
  - 不读取、不转存、不代理 token。
  - 在设置页说明计费来自哪里。

### 3.5 归纳

1. 交互式接入的主流是长连接的双向协议，包括 Codex app-server、Claude 控制协议和 ACP。一次性 JSONL 适合委派任务。
2. ACP 已成为长尾厂商的标准，新的 CLI 基本都提供 `acp` 子命令。
3. 审批都采用同一种结构：服务端发出请求，客户端回复决定，选项由 Harness 定义。
4. 成熟的客户端都把“单事务提交、外部副作用不重放”作为恢复原则。Eidos 的 Event/Outbox 与此一致。

## 4. Eidos 现状与可复用接缝

| 能力 | 源码 | 对本方案的意义 |
| --- | --- | --- |
| 模型条目与冻结的 Profile。Qoder 使用 `ModelConfig.qoder` 和 `wire_api="qoder_sdk"`，快照中记录 SDK、CLI 和资源版本 | [config.py:208](../../runtime/eidos_runtime/model/config.py:208)、[client.py:176](../../runtime/eidos_runtime/model/client.py:176) | Harness 模型条目照此扩展 |
| Run 的执行入口。`_run_worker` 先租用模型，再调用 `engine_factory` | [supervisor.py:1071](../../runtime/eidos_runtime/runtime/supervisor.py:1071)、[supervisor.py:1116](../../runtime/eidos_runtime/runtime/supervisor.py:1116) | 在这里分流到 HarnessEngine |
| 子 Agent。spawn 时由 `AgentCatalog.resolve_model` 冻结子 Run 的模型，并可准备 Worktree | [collaboration.py:115](../../runtime/eidos_runtime/application/collaboration.py:115) | Agent TOML 的 `[model]` 指向 Harness 条目即可委派 |
| 交付与整合。`review_agent_changes` 和 `integrate_agent_changes` 经过 apply_patch 管道 | [agent_integration.py:144](../../runtime/eidos_runtime/tools/agent_integration.py:144) | 外部改动进入父工作区时经过 Durable Intent |
| 审批。先持久化，再发 `item/requestApproval`；决定只有 approve 和 reject | [supervisor.py:661](../../runtime/eidos_runtime/runtime/supervisor.py:661)、[schemas.py:63](../../runtime/eidos_runtime/protocol/schemas.py:63) | 需要扩展为可透传的选项 |
| Item 种类：user_message、assistant_message、file_change、command_execution、tool_call | [execution.py:27](../../runtime/eidos_runtime/domain/execution.py:27) | 与 Codex 的 item 类型和状态基本一一对应 |
| 进程。`host_processes.start` 让子进程使用独立的进程组；Qoder 先停止进程组再验证组已消失 | [host_processes.py:30](../../runtime/eidos_runtime/infrastructure/host_processes.py:30)、[qoder_model_driver.py:170](../../runtime/eidos_runtime/infrastructure/qoder_model_driver.py:170) | 直接复用 |
| 恢复：`recover_runtime_facts` | [recovery.py:76](../../runtime/eidos_runtime/db/recovery.py:76) | 增加外部进程的清理 |
| Checkpoint：`RuntimeEngine.run` 在开始时捕获 | [engine.py:189](../../runtime/eidos_runtime/runtime/engine.py:189) | HarnessEngine 同样调用 |
| Desktop 组件：`ModelSelector`、`ApprovalComposer`、`ExecutionFeed`、`AgentPanel`，以及 `settings/` 下的 `SettingSection`、`SettingRow`、`StatusBadge` | `desktop/renderer/src/components/` | 复用，不新建同类组件 |

[test_architecture_rules.py](../../runtime/tests/test_architecture_rules.py) 中的架构规则对本方案的约束：

- infrastructure 不得 import 业务层；
- 等待由事件唤醒，不做快速轮询；
- 新的 pydantic 模型使用 Eidos 的基类；
- schema 变更要提升版本号（当前 `SCHEMA_VERSION = 60`）；
- 并发上限由用户决定：每个父 Run 最多 8 个并发子 Run，只按范围计数，不设 Runtime 级的全局配额。

当前的差距：

1. 没有“非 Eidos 引擎”的 Run 执行路径。
2. 审批只能在 approve 和 reject 之间二选一，无法透传外部选项。
3. Item 没有外部 id 和来源字段，外部事件无法幂等写入。
4. 外部进程的身份没有持久化。Runtime 崩溃后，外部进程可能残留，并继续写 Worktree。
5. 没有发现和探测 CLI 的机制。

## 5. 设计目标与非目标

目标：

- 用户可以把任务委派给本机已安装的 Codex 或 Claude Code，并在 Eidos 内审阅、整合结果。
- 用户可以用外部 Harness 运行整个 Session。审批、流式输出、取消、续聊和 Checkpoint 的体验与原生引擎一致。
- 一个 adapter 覆盖所有支持 ACP 的长尾厂商。
- 满足 AGENTS.md 的规则：安全边界 fail closed；Cancel 不被迟到的结果覆盖；审批等待不阻塞其他 Session；Shutdown 时资源静止。

非目标：

- 不模拟外部 Harness 不支持的权限模式或能力。
- 不读取、转存或代理 Harness 的凭据，也不提供托管服务。
- 不把外部 Harness 的会话存储当作 Eidos 状态的来源。
- 不替代 Eidos 原生引擎。默认引擎仍是原生引擎。
- 不做云端或远程 Harness。

## 6. 方案比较

### 6.1 先做哪种形态

| 维度 | 委派子 Agent（先做） | 会话引擎 |
| --- | --- | --- |
| 复用程度 | 复用 spawn、Worktree、交付和整合的全部链路 | 需要新的审批桥接、会话绑定和界面 |
| 安全边界 | 外部写入限制在 Worktree 内，整合时经过 Durable Intent | 外部写入直接进入工作区，靠 Harness 的沙盒和审批 |
| 审批 | 无交互审批，用父 Run 的策略预设沙盒 | 必须桥接交互审批 |
| 用户价值 | 主 Agent 能调用不同 Harness 的长处，例如审查、并行实现、第二意见 | 用户直接在 Eidos 中使用 Codex 或 Claude Code |
| 风险 | 低 | 中到高，上游协议变化快 |

### 6.2 引擎怎样表示

| 方案 | 做法 | 优点 | 缺点 |
| --- | --- | --- | --- |
| A. Session 新增 `engine` 字段 | Session 绑定引擎 | 语义直观 | 子 Agent 定义、模型选择器和 Run 快照都要新增一条选择通道；切换引擎要改 Session |
| **B. 合成的 Harness 模型条目（推荐）** | 选择模型即选择引擎；Profile 冻结引擎、驱动和版本 | 复用模型选择器、Agent TOML 的 `[model]` 和 Run 快照；跨引擎切换就是换模型 | 快照中上下文窗口等字段对 Harness 只作展示用；Supervisor 需要分流 |
| C. 把 Harness 包成 MCP 工具 | 即 PAL `clink` 的做法 | 实现最省事 | 没有流式、审批、取消和恢复，不满足 AGENTS.md 的规则 |

## 7. 推荐架构

### 7.1 总体结构

```
Desktop：ModelSelector / ApprovalComposer / ExecutionFeed / AgentPanel / 设置 - Harness
   │ typed IPC
Electron Main ── stdio JSON-RPC（不变）
   ▼
RunSupervisor ── 读取冻结 Profile 的 wire_api
   ├─ 原生模型 → RuntimeEngine（不变）
   └─ "harness" → HarnessEngine ── HarnessDriver
                      ├─ OneShotDriver：codex exec --json、claude -p stream-json（L1）
                      ├─ CodexAppServerDriver：codex app-server（L2）
                      ├─ ClaudeSdkDriver：隔离的 SDK worker（L2）
                      └─ AcpDriver：任意 ACP Agent（L3）
HarnessEngine：
   → SessionStore：item upsert 与 Event/Outbox 在同一事务中提交 → EventProjector → 通知
   → ApprovalCoordinator：先持久化，再请求用户，最后回复 Harness
   → checkpoint_capture：Run 开始时捕获 Git 快照
```

外部 Harness 进程的特点：

- 每个进程使用独立的进程组；
- 只获得最小的环境变量；
- 使用用户自己的 CLI 登录和配置（`~/.codex`、`~/.claude` 等）；
- 不被 Eidos 的 Seatbelt 包裹，原因见 7.6 节。

模块落点要遵守架构分层：

| 层 | 模块 | 职责 |
| --- | --- | --- |
| domain | `domain/harness.py` | 事件、能力和描述符的纯模型 |
| infrastructure | `infrastructure/harness/` | 各驱动的协议与进程管理；只产出 domain 事件，不 import 业务层 |
| runtime | `runtime/harness_engine.py` | 事件写库、审批、取消和恢复 |
| application | `application/harnesses.py` | 目录、探测和设置 |
| persistence | `persistence/harness_sessions.py` | 外部会话与外部进程的持久化 |
| protocol | `protocol/harnesses.py` | 协议 DTO |

### 7.2 Harness 目录与探测（L0）

- `HarnessDescriptor` 包含以下字段：
  - id 和名称；
  - 可用的驱动；
  - 可执行文件的解析方式；
  - 版本命令；
  - 已验证的版本范围；
  - 能力声明。
- 可执行文件按以下顺序解析：
  1. 用户指定的路径；
  2. 用户登录 Shell 的 PATH；
  3. 常见安装位置，例如 Homebrew、npm 全局目录、`~/.local/bin`。

  Desktop 从 Finder 启动时进程 PATH 不完整，所以不能只看进程 PATH。实施时需要核对现有的 Shell 环境设置能否提供登录 Shell 的 PATH。
- 探测只运行版本、登录状态这类被动命令，带超时，并使用最小的环境变量。探测不得打开会话、启动 MCP、运行 Hooks 或触发登录。没有被动状态命令的 CLI，登录状态显示“未知”。
- 版本不在已验证范围内时仍然可以使用，但设置页会给出提示，Run 快照会记录实际版本。
- 路径覆盖和启用状态写入现有的设置存储。探测结果只缓存在内存中。

### 7.3 Harness 模型条目与 Run 路由

- **条目**：
  - id 采用 `harness:<engine>:<model>`，例如 `harness:codex:gpt-6.2`、`harness:claude-code:opus`。
  - 模型列表来自 Harness 本身：Codex 用 `model/list`，Claude 用其公开的模型别名。条目不由用户手填，用户可以隐藏。
- **快照**：
  - `ModelProfileSnapshot` 新增 `harness` 子结构，包含 engine、driver、cli_version、adapter_version、schema_hash 和 permission_preset。`wire_api` 增加 `harness` 取值。
  - 上下文窗口等字段取 Harness 报告的值；没有报告值时取保守的默认值，只用于展示。
- **路由**：`_run_worker` 读取冻结的 Profile。`wire_api == "harness"` 时：
  - 不创建 ModelClient lease，改为创建 `HarnessLease`，由它持有外部进程；
  - 由 `HarnessEngine` 执行 Run；
  - `finally` 中关闭 lease 的路径保持不变。
- **标题**：Harness Session 的标题由用户默认的 Eidos 模型生成。没有可用的模型时，截取首条输入作为标题。

### 7.4 驱动接口与能力声明

```python
class HarnessDriver(Protocol):
    descriptor: HarnessDescriptor               # id、版本、已验证的 capabilities
    async def probe(self) -> HarnessHealth       # 被动探测：路径、版本、登录状态
    async def open(self, spec: EngineSessionSpec) -> EngineSession  # 新建或续接外部会话

class EngineSession(Protocol):
    async def start_turn(self, turn: TurnInput, overrides: TurnOverrides) -> TurnRef
    def events(self) -> AsyncIterator[HarnessEvent]          # 归一化后的事件
    async def answer(self, request_id: str, option_id: str) -> None
    async def interrupt(self, turn: TurnRef) -> None
    async def steer(self, turn: TurnRef, text: str) -> None    # 需要 steer 能力
    async def fork(self, after: TurnRef | None) -> ExternalRef  # 需要 fork 能力
    async def revert(self, before: TurnRef) -> None             # 需要 revert 能力
    async def close(self) -> None                               # 进程组静止后才返回
```

能力清单：resume、fork、revert、steer、interrupt、审批种类（command、file、network、permissions、elicitation）、user_input、plan、token_usage、会话中途换模型、图片输入、MCP 透传、结构化输出、支持的沙盒模式。

编排层和 Desktop 只读取能力，不按驱动名称分支。没有经过录制 fixture 验证的能力不得声明。

### 7.5 事件归一化与持久化

| Eidos | Codex app-server | Codex `exec --json` | Claude（SDK 或 stream-json） | ACP |
| --- | --- | --- | --- | --- |
| assistant_message | `agentMessage` 及其 delta | `agent_message` | assistant 文本块，`stream_event` | `agent_message_chunk` |
| 思考内容 | `reasoning` | `reasoning` | thinking 块 | `agent_thought_chunk` |
| command_execution | `commandExecution`（aggregatedOutput、exitCode） | `command_execution` | Bash 的 tool_use 与 tool_result | `tool_call`，kind=execute |
| file_change | `fileChange`（changes、diff） | `file_change` | Edit、Write 的 tool_use | `tool_call`，kind=edit，内容为 diff |
| tool_call | `mcpToolCall`、`webSearch`、`collabToolCall` 等 | `mcp_tool_call`、`web_search` | 其他 tool_use | 其他 kind |
| todos | `turn/plan/updated`、`plan` | `todo_list` | TodoWrite | `plan` |
| 用量 | `thread/tokenUsage/updated` | `turn.completed` 中的 usage | `result.usage` | v1 没有统一字段 |

Codex `exec --json` 的事件名和字段以录制的 fixture 为准。

状态的对应关系：`inProgress` 对应 in_progress；`completed`、`failed`、`declined` 对应同名状态；turn 的 `interrupted` 对应 Run 的 canceled。

写库规则：

- 每个外部 item 以 `(run_id, external_item_id)` 为唯一键，重复事件按 upsert 处理，delta 按序号追加。
- item 变化、Event 和 Outbox 在同一事务中提交，再经 EventProjector 发出通知。Desktop 的渲染组件不变。
- Run 进入终态后，同一 turn 迟到的事件只写诊断日志，不改变 Run 和 item 的状态。
- 输出大小沿用现有的工具输出上限，超出的部分用 `read_tool_output` 分页读取。
- 工作区改动以 Run 开始时的 Git 快照和结束时的 Git diff 为准，Harness 上报的 diff 只用于实时展示。这样 Shell 命令改动的文件也能被统计到。

### 7.6 权限、审批与沙盒

原则：

1. 只暴露 Harness 原生支持的权限模式，不用自动应答来模拟某种模式。
2. 外部的审批请求先持久化为 pending，再发出 `item/requestApproval`。用户的决定提交之后，才回复 Harness。遇到关闭、断连或超时等无法展示的情况，回复拒绝或取消。
3. Harness 提供的选项 ID 原样透传，每个请求都必须能被拒绝。
4. auto_review 模式下，由 Eidos 的审核模型逐条判断外部请求，记录为 `ApprovalReview.source = "model"`。这是 Eidos 自己做出的决定，不属于模拟。full_access 只映射到 Harness 原生的完全访问模式，并且必须先经过 Eidos 的确认流程。
5. 外部 Harness 使用它自己的沙盒，Eidos 不再用 Seatbelt 包裹它，因为 macOS 的沙盒不能嵌套。这一点需要实测后写成测试。
6. 子进程只获得最小的环境变量：PATH、HOME、LANG、代理设置，以及 Harness 专用的目录变量（`CODEX_HOME`、`CLAUDE_CONFIG_DIR`）。不传 Eidos 的模型 Key 和插件凭据。

L1 一次性委派的预设：权限从父 Run 推导，Agent 定义只能收窄，不能放宽。

| 父 Run | Codex `exec` | Claude `-p` |
| --- | --- | --- |
| manual 或 auto_review | `--sandbox workspace-write`，不升级权限，网络沿用 Codex 默认值（关闭） | `--permission-mode acceptEdits --permission-prompts none`，并打开 Claude 自带的 sandbox，Bash 只在 sandbox 内运行 |
| full_access（已确认） | `--sandbox danger-full-access` | `--permission-mode bypassPermissions` |
| Agent 定义收窄为只读 | `--sandbox read-only` | `--permission-mode plan`，或只允许读类工具 |

具体参数以 L0 探测到的版本和录制的 fixture 为准。Claude sandbox 通过 `--settings` 打开，具体字段待核对。Harness 拒绝的操作记录在结果中：Claude 来自 `permission_denials`，Codex 来自状态为 declined 的 item。

L2 交互式会话的映射：

| Eidos | Codex app-server | Claude Agent SDK | ACP |
| --- | --- | --- | --- |
| manual | `approvalPolicy: on-request`，`sandbox: workspace-write`，请求桥接给用户 | permissionMode `default`，`canUseTool` 桥接给用户 | 所有 `session/request_permission` 都桥接给用户 |
| auto_review | 同上，由 Eidos 审核模型先判断，判断不了再交给用户 | 同上 | 同上 |
| full_access（已确认） | `approvalPolicy: never`，`danger-full-access` | `bypassPermissions` | 只有 Agent 声明了对应模式时才映射，否则不提供 |

协议变更：

- `item/requestApproval` 的参数新增可选的 `options: [{id, label, kind}]`，kind 取值为 approve、approve_session、reject、cancel。原生审批不带这个字段，现有行为不变。
- `ApprovalDecisionDto` 新增 `optionId`。
- 审批记录保存所有选项和被选中的选项。

### 7.7 取消、恢复与资源静止

- **启动外部进程**：
  - 启动前，在事务中写入 `harness_processes` 意图记录，包含 Run、驱动和时间。
  - 启动后，补记 pid、进程组和进程的启动时刻。启动时刻用于防止 PID 被复用。
- **取消**：
  1. 先发送驱动自己的中断：Codex 用 `turn/interrupt`，Claude 用 interrupt，ACP 用 `session/cancel`，一次性模式用 SIGINT。
  2. 等待 Harness 确认。超时后对进程组依次发送 SIGTERM 和 SIGKILL，并确认进程组已经消失，做法与 Qoder 相同。
  3. 如果 turn 在确认前就被强制结束，Run 置 `side_effects_may_exist` 和 `reconciliation_required`。
- **迟到的结果**：Run 进入 canceled 后，同一 turn 的事件不再改变 Run 和 item 的状态。
- **Runtime 重启**：`recover_runtime_facts` 增加以下处理：
  1. 对仍处于 running 的外部进程核对身份，确认后结束其进程组；
  2. 把对应的 Run 记为 interrupted；
  3. 如果有进行中或已批准的命令、文件 item，置 reconciliation 标记。

  恢复时不自动重放。用户下一次输入时，通过外部会话的 resume 继续。
- **审批等待**：
  - 每个 Session 使用独立的事件泵，一个会话在等待审批时不阻塞其他会话。
  - 外部子 Agent 计入现有的“每个父 Run 最多 8 个并发子 Run”。不新增 Runtime 级的配额，这与已确认的决策一致。
- **Shutdown**：`runtime/shutdown` 要等所有 `HarnessLease` 关闭、所有进程组消失之后，才算资源静止。
- **空闲回收**：会话引擎的外部进程空闲一段时间后关闭，下次输入时 resume。空闲时长待定。

### 7.8 Checkpoint、Rewind 与 Fork

- HarnessEngine 在 Run 开始时调用现有的 checkpoint capture。
- **Rewind**：
  - 文件由 Eidos 回退。
  - 对话只在驱动声明了 revert 能力时回退，例如 Codex 的 `thread/revert`。
  - 驱动不支持时，先拒绝对话回退，文件也保持不动。
- **Session fork**：
  - 驱动声明了 fork 能力时直接使用，例如 Codex 的 `thread/fork` 和 Claude 的 fork session。
  - 不支持时，用交接包新开一个外部会话（L4）。

### 7.9 外部会话记录

新增 `harness_sessions` 表，字段包括：

- `session_id`、`engine`、`driver`；
- `external_session_id`、`cli_version`、`last_turn_ref`；
- `state`、`created_at`、`updated_at`。

一个 Eidos Session 切换过引擎后，可能对应多条记录。Harness 自己的会话存储（Codex rollout、Claude JSONL）属于 Harness 的内部状态。Eidos 只按 id 引用它，不根据它推导 Eidos 的状态。

### 7.10 Desktop

| 位置 | 变化 | 生效级别 |
| --- | --- | --- |
| 设置 | 新增 Harness 页，复用 `SettingSection`、`SettingRow` 和 `StatusBadge`，显示路径、版本和登录状态 | L0 |
| Agent 设置 | `AgentEditorDialog` 的模型下拉框列出 Harness 条目 | L1 |
| `ModelSelector` | 按引擎分组 | L2 |
| `ApprovalComposer` | 渲染 options | L2 |
| `ExecutionFeed`、`AgentPanel` | 复用现有渲染；引擎信息由模型名体现，不另加说明性标签 | L1 起 |
| 登录 | 需要在终端登录的 Harness（例如 ACP Terminal Auth）复用 Desktop 的终端 | L3 |

### 7.11 变更清单

| 层 | 变更 |
| --- | --- |
| domain | `harness.py`：描述符、能力、归一化事件和外部引用 |
| infrastructure | `harness/process.py`（启动、身份、进程组停止）、`harness/oneshot_codex.py`、`harness/oneshot_claude.py`、`harness/codex_app_server.py`、`harness/claude_sdk_worker.py` 与 worker 契约、`harness/acp_client.py` |
| runtime | `harness_engine.py`；`supervisor.py` 分流；`approval.py` 支持 options；`recovery.py` 清理外部进程 |
| application | `harnesses.py`（目录、探测、设置、模型条目）；`collaboration.py` 要求 Harness 子 Agent 使用 Worktree |
| persistence 与 db | `harness_sessions` 和 `harness_processes` 两张表；items 增加 `origin` 和 `external_item_id`；approvals 增加 `options_json`、`selected_option_id` 和 `external_request_id`；迁移并提升 `SCHEMA_VERSION` |
| model | `ModelProfileSnapshot.harness`，`wire_api` 增加 `harness` |
| protocol | `harness/list`、`harness/update`、`harness/probe`；`harness/changed` 通知；审批的 options 和 optionId；模型条目的 `engine` 字段。改动后运行 `pnpm test:contracts` |
| Desktop | 见 7.10 |
| 资源 | Claude SDK worker 作为托管资源包提供，复用 Qoder 的资源包机制，不放进 Runtime 进程 |

## 8. 级别拆分

### L0 发现与探测（P0）

- **目标**：Eidos 知道本机装了哪些 Harness、各自的版本和登录状态。用户可以设置路径和启用状态。
- **范围**：
  - 支持 Codex 和 Claude Code。
  - ACP 系 Harness 只显示“已检测到”，接入要等到 L3。
  - 提供 `harness/list`、`harness/update`、`harness/probe` 和设置页。
- **不做**：打开任何会话；托管安装。
- **测试**：用假 CLI 脚本记录调用参数，断言探测只调用版本和状态命令。覆盖超时、缺少二进制、版本异常、PATH 解析顺序和环境变量白名单。
- **验收**：在 PATH 不完整（模拟从 Finder 启动）的情况下，仍能检测到 Homebrew 和 npm 全局安装的 CLI；探测过程不产生 Harness 会话文件。

### L1 一次性委派子 Agent（P0）

- **目标**：Eidos 主 Agent 通过 `spawn_agent` 把有边界的任务交给 Codex 或 Claude Code，在 Worktree 中完成后，由父任务审阅并整合。这是“按长处分派给不同 Harness”的第一步。
- **步骤**：
  - **L1a Codex**：`codex exec --json`；跟进任务（`followup_task`）用 `codex exec resume <id>`。
  - **L1b Claude Code**：`claude -p --output-format stream-json --verbose`；跟进任务用 `--resume <session_id>`。
- **主要改动**：
  - **入口**：Harness 模型条目只在 Agent 设置中出现，L1 阶段不进入 `ModelSelector`。检测到 Harness 后，Agent 目录合成一个对应的类型（例如 `codex`、`claude_code`），用户也可以在 TOML 中自定义。
  - **Worktree**：使用 Harness 模型的子 Agent 必须使用 Worktree。在 shared 模式下 spawn 返回 `agent_harness_requires_worktree`。非 Git 项目返回 `agent_worktree_unavailable`。
  - **执行与归一化**：OneShotDriver 解析 JSONL，转成 item 和最终回答，用量写入 AgentUsage。改动沿用 `review_agent_changes` 和 `integrate_agent_changes`。
  - **权限**：按 7.6 节的 L1 预设，不做交互审批。
  - **取消与恢复**：按 7.7 节，包括 `harness_processes` 和恢复时的清理。
- **不做**：交互审批；把子 Agent 的消息发给父任务（外部子 Agent 只回传最终结果）；在顶层 Session 中选择 Harness。
- **测试**：
  - 用录制的 JSONL 回放成功、失败、格式错误、超大输出和中途退出。
  - 竞态：`stop_agent` 与迟到的输出；两个外部子 Agent 并行；父任务取消时级联结束子任务。
  - 恢复：Runtime 被 kill 后重启，残留的外部进程被清理，子 Run 为 interrupted，Worktree diff 可以审阅。
  - 断言子进程环境中不含 Eidos 的凭据。
- **验收**：
  - 在测试仓库中，Codex 和 Claude Code 各完成一个任务，并通过 `integrate_agent_changes` 整合到父工作区。
  - 录制的 fixture 已提交，并标注版本。

L1 的一次性驱动也能用于 [评测方案](evaluation-system-design.md) 中的“同模型跨 Harness 对照”。

### L2 交互式会话引擎（P1）

- **目标**：用户在 `ModelSelector` 中选择“Codex · 某模型”或“Claude Code · 某模型”后，整个 Session 由该 Harness 运行。流式输出、审批、取消、续聊、用量和 todos 都可用。
- **步骤**：
  - **L2a Codex**：
    - 驱动为 app-server。
    - 每个 Eidos Session 一个进程，空闲后回收，下次用 `thread/resume`。
    - 按支持的版本用 `generate-json-schema` 生成 pydantic 模型并提交。
    - 默认不开启 experimentalApi。
  - **L2b Claude Code**：
    - Python `claude-agent-sdk` 放在隔离的 worker 中，作为托管资源提供。
    - worker 使用用户安装的 `claude`，与 Runtime 之间通过版本化的 stdio 契约通信，做法同 `qoder_protocol.py`。
- **主要改动**：
  - **路由**：Supervisor 分流到 HarnessEngine。
  - **审批**：options 透传，涉及协议变更。
  - **输入与用量**：排队输入在有 steer 能力时转为 steer，否则排到下一个 turn。用量接入 `ContextIndicator`。
  - **错误**：usage_limit 等错误分类，附带 resetAt。
  - **对话操作**：rewind 和 fork 按能力开放。
  - **Desktop**：`ModelSelector` 按引擎分组，`ApprovalComposer` 渲染 options。
  - **外部子 Agent**：外部子 Agent 改用会话驱动，因此可以桥接交互审批，审批展示在父 Session 中。是否允许 shared 工作区，单独决定。
- **测试**：
  - 用录制的 app-server 和 SDK fixture 回放。
  - 竞态：审批中取消；`turn/completed` 晚于取消；两个 Session 同时等待审批；Shutdown 时仍有待审批请求。
  - 外部进程中途崩溃后，Run 为 interrupted 并带 reconciliation 标记。
  - 进程空闲回收后再输入，可以正确 resume。
- **验收**：
  - 在 Codex 和 Claude Code 中各完成一个多轮任务，其中至少有一次命令审批和一次拒绝。
  - Checkpoint diff 与 Harness 报告的改动一致。
  - 驱动不支持 revert 时，rewind 拒绝修改文件。

### L3 通用 ACP 引擎（P2）

- **目标**：用一个驱动接入其余所有厂商，包括 Antigravity/Gemini、OpenCode、Cursor、Copilot、DeepSeek Harness、Kimi、Qwen、Goose、Grok Build 等。
- **步骤**：
  - **L3a ACP v1 客户端**：
    - 消息模型由 ACP 官方 JSON Schema 生成，并固定 schema 版本；也可以引入官方 Python SDK，作为锁定的依赖。
    - `initialize` 时声明不提供 fs 和 terminal。
    - 只使用 Agent 列出的 `authenticate` 方式。
    - `session/new` 时传入 cwd，mcpServers 为空。
    - `session/prompt` 和 `session/update` 归一化为 item。
    - `session/request_permission` 透传选项（allow_once、allow_always、reject_once、reject_always）。
    - 支持 `session/cancel`，并按能力使用 load、resume 和 list。
    - Agent 提供 session modes 时直接展示，不模拟。
    - 用户可以手动登记 Agent，填写命令、参数和环境变量。
  - **L3b Registry 安装**：
    - 读取 `registry.json`，安装到 `~/.eidos/harnesses/<id>/<version>/`。
    - RFD 中没有校验和字段，所以 Eidos 在首次安装时记录 sha256，之后只接受同一摘要，并在界面展示来源。
    - npx 和 uvx 分发需要本机已有 Node 或 uv。
  - **L3c 由 Eidos 代为执行（可选）**：
    - 在 v1 中声明 fs 和 terminal 能力，让使用客户端能力的 Agent 把写文件和命令交给 Eidos 执行。
    - 这些操作走完整的 Validate → Permission → Durable Intent → Execute → Verify → Commit，命令在 Seatbelt 中运行。
    - v2 删除了这两类能力，所以只作为 v1 的增强。
  - **v2**：等草案稳定后，按协商结果分别实现 v1 和 v2。
- **测试**：用脚本化的假 ACP Agent 覆盖完整的生命周期和取消竞态。E3 完成后，可以再用 `eidos acp` 配合假模型做确定性的端到端测试。
- **验收**：至少两个 Registry 中的 Agent（例如 OpenCode、Gemini/Antigravity）完成多轮任务，审批和取消都可用，也能作为子 Agent 被委派。

### L4 跨 Harness 协作（P3）

- **会话中途切换引擎**：切换模型时，如果跨了引擎，就产生一次交接 turn，新开外部会话并注入交接包：
  1. 按预算截取的 transcript：默认 16k token，最新的输入不截断，省略的部分保留 id；
  2. 相对会话基线的 git status 和 diff 摘要；
  3. 未完成的 todos；
  4. 读取更早 item 的只读工具。

  旧的外部会话保留，切回时 resume，并补一段增量交接。切回原生引擎时，外部 item 已经在 Eidos 库中，context builder 可以直接使用。
- **`@` 委派**：沿用输入框 `+` 引用自定义 Agent 的机制，把一个任务委派给某个 Harness，不切换当前 Session 的引擎。
- **向外部 Harness 提供 Eidos 工具**：在支持 MCP 透传的驱动上（Claude SDK 的 mcp_servers、ACP 的 mcpServers；Codex 待核对），提供 `eidos_session_read`、给父任务的 `send_message` 和只读记忆。
- **跨引擎 fork**、按引擎统计的用量与成本。

## 9. Eidos 自身的 CLI 模式（后置，P4）

本节只记录方向。完整的设计在 L2 完成后另行评审。

| 级别 | 内容 | 依赖 |
| --- | --- | --- |
| E1 | `eidos exec`：一次性无头运行。输出 text、json 或 stream-json，有退出码、信号处理、审批策略（deny、fail、auto-review、parent）和 Worktree 交付 | 无 |
| E2 | `eidos mcp`：提供 `eidos_run` 和 `eidos_reply` 两个工具，供 Claude Code、Codex 等当作子 Agent | E1 的无头会话宿主 |
| E3 | `eidos acp`：ACP v1 Agent，可发布到 Registry | 复用 L3 的 ACP 模型 |

已经确定的约束：

- CLI 前端放在 `eidos_runtime` 包外，因为架构规则要求 Runtime 的 stdout 只承载协议。前端通过 stdio 启动 Runtime 子进程，与 Desktop 相同。
- `~/.eidos/runtime.lock` 是独占锁，所以每个无头会话使用独立的 state 目录。模型、Agent、Skill、Hooks 从 profile 只读加载，需要新增 `EIDOS_PROFILE_DIR`。凭据只放在内存中，不写入 `models.json`。

## 10. 测试与验收

- **假 Harness**：用脚本回放录制的 JSONL 或 JSON-RPC。不依赖网络和真实账号，默认测试集中可以运行。
- **录制 fixture**：每个支持的版本都从真实 CLI 录制，升级版本时重新录制。fixture 不含用户数据和凭据。
- **AGENTS.md 要求的失败和竞态测试**：取消与迟到的结果；审批中取消；审批等待不阻塞其他 Session；Shutdown 达到资源静止；崩溃恢复不重放。
- **真实冒烟**：需要已登录的 CLI，标记为 `integration`，只在维护者本机运行。
- **测试范围**：按 AGENTS.md 只运行与改动相关的测试；协议改动运行 `pnpm test:contracts`；Python 改动运行对应的 pytest 文件，以及 `pnpm lint:python` 和 `pnpm lint:architecture`。

## 11. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 上游协议和参数变化快（Codex app-server 迭代频繁；ACP v2 仍是草案；Claude 计划把 `--bare` 改为 `-p` 的默认行为） | 按版本固定 schema 和参数；快照中记录 CLI 版本；用录制的 fixture 回归；超出已验证的版本范围时提示用户 |
| 订阅和计费政策反复 | 只驱动用户自己的官方 CLI；设置页说明计费来源；支持各 Harness 的 API Key 登录 |
| 外部工具调用没有 Durable Intent | 在文档和界面中明确边界；需要强保证的任务走 L1 Worktree 委派；L3c 让 ACP Agent 的副作用交给 Eidos 执行 |
| macOS 沙盒不能嵌套 | 外部 Harness 使用自己的沙盒；实测后写成测试；不支持沙盒的 Harness 只在用户明确选择后运行 |
| Runtime 崩溃后外部进程残留 | 持久化进程身份，恢复时清理 |
| 每个外部会话一个 Node 进程，资源占用高 | 空闲回收；外部子 Agent 计入每个父 Run 8 个的上限 |
| 外部 Harness 加载用户自己的 Hooks 和 MCP | 这是用户 Harness 的既有行为，Eidos 不干预；设置页展示 Harness 使用的配置目录 |
| Worktree 中没有被忽略的依赖目录（例如 `node_modules`） | 沿用现有 Worktree 子 Agent 的说明；任务描述中要求子 Agent 自己安装依赖 |

## 12. 待确认的决策

1. 引擎的表示方式：推荐方案 B，即合成的 Harness 模型条目，而不是给 Session 新增 `engine` 字段。
2. L1 中使用 Harness 的子 Agent 必须使用 Worktree，并且只支持 Git 项目。推荐采纳。
3. Claude 的接入方式：L1 用 `claude -p` 的 stream-json，L2 用隔离的 Agent SDK worker。也可以考虑直接实现控制协议或使用 ACP 适配器。推荐前者。
4. 审批协议增加 `options` 和 `optionId`。推荐采纳。
5. full_access 只映射到 Harness 原生的完全访问模式，不模拟。推荐采纳。
6. 会话引擎外部进程的空闲回收时长。不设 Runtime 级的进程配额，沿用已确认的并发决策。
7. L3 是否引入 Registry 安装，以及首次安装时记录 sha256 的策略。
8. ACP 消息模型的来源：由官方 JSON Schema 生成，还是引入官方 Python SDK 作为锁定的依赖。

## 13. 参考资料

- [Codex App Server](https://developers.openai.com/codex/app-server)、[Codex 非交互模式](https://developers.openai.com/codex/noninteractive)
- [Claude Code 无头模式](https://code.claude.com/docs/en/headless)、[Claude Code CLI 参考](https://code.claude.com/docs/en/cli-reference)、[Agent SDK 权限](https://code.claude.com/docs/en/agent-sdk/permissions)
- [T3Code README](https://raw.githubusercontent.com/pingdotgg/t3code/main/README.md)、[T3Code AGENTS.md](https://raw.githubusercontent.com/pingdotgg/t3code/main/AGENTS.md)、[T3 Code 深度评测](https://flaviocopes.com/t3-code)
- [ACP 更新记录](https://agentclientprotocol.com/updates)、[session/list 稳定](https://agentclientprotocol.com/announcements/session-list-stabilized)、[session/resume 稳定](https://agentclientprotocol.com/announcements/session-resume-stabilized)、[ACP v2 草案](https://agentclientprotocol.com/announcements/acp-v2-draft)、[v2 迁移指南](https://agentclientprotocol.com/protocol/v2/migration)、[Registry RFD](https://agentclientprotocol.com/rfds/acp-agent-registry)
- [Gemini CLI 无头模式](https://geminicli.com/docs/cli/headless/)、[Gemini CLI ACP](https://geminicli.com/docs/cli/acp-mode/)、[OpenCode CLI](https://opencode.ai/docs/cli/commands.md)、[Cursor ACP](https://cursor.com/docs/cli/acp)、[Copilot CLI ACP](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)
- [DeepSeek Harness 速查](https://computingforgeeks.com/deepseek-harness-cheat-sheet/)、[@deepseek-ai/dsh](https://socket.dev/npm/package/@deepseek-ai/dsh)
- [MCP Tasks（2025-11-25）](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks)、[MCP Tasks 扩展](https://modelcontextprotocol.io/extensions/tasks/overview.md)
- [The Register：Anthropic 禁止第三方使用订阅](https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access)、[VentureBeat：Anthropic 政策回调](https://venturebeat.com/ai/anthropic-reinstates-openclaw-and-third-party-agent-usage-on-claude-subscriptions-with-a-catch/)
- [Vibe Kanban](https://github.com/BloopAI/vibe-kanban)、[Vibe Kanban 术语](https://deepwiki.com/BloopAI/vibe-kanban/11-glossary)、[PAL MCP](https://raw.githubusercontent.com/BeehiveInnovations/pal-mcp-server/main/README.md)

返回 [设计与实施记录](README.md)。
