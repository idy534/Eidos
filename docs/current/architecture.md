# Eidos 当前架构

## 上下文阈值、容量恢复与写入反馈（2026-11-13）

`context/policy.py` 的 `context_thresholds` 统一计算上下文清理和提前压缩的阈值。输入是当前 Run 冻结模型的可用输入预算 U，即窗口减去输出预留和安全余量。ContextBuilder 和 Engine 使用同一组结果。

| 阈值 | 计算方式 | 用途 |
| --- | --- | --- |
| 工作集 | U 的 1/8，限制在 1,024～32,768 | 清理和提前压缩保护的近期证据；提前压缩为下一步预留的空间 |
| 清理触发点 | U 的一半，限制在 65,536～262,144，且不超过 U 的 75% | 预计输入超过它时，Builder 清理旧的可回读工具正文 |
| 清理目标 | 清理触发点的 75% | 一次清理要回到的大小 |
| 提前压缩触发点 | U 减去一个工作集，且不低于 U 的 75% | 请求仍符合预算时，Engine 尝试保留近期证据的摘要压缩 |

摘要提交后，预计输入需要再增长一个工作集，Engine 才会再次尝试提前压缩。输入已经超出预算时，原有的窗口压力压缩不受这个间隔限制。

Engine 把输出上限和输入容量分开处理。模型连续两次因 `length` 结束时，Engine 在当前循环内结束该 Step，把输出上限的说明追加到请求尾部，并用完整上下文继续。这条路径不再进入容量恢复投影。压缩没有进展或 Provider 拒绝同一上下文时，Run 仍进入更小的恢复投影。Engine 为每一级恢复记录失败时的预计输入。每个 Step 开始时，Engine 构建上一级投影；该投影符合预算且不超过失败值的 75% 时，Run 回到上一级。恢复级别是内存中的协调状态，不写入 SQLite。

ContextBuilder 在一个 Run 的执行循环内固定记忆短索引。可读范围和隐私 epoch 不变时，Builder 复用本 Run 第一次生成的索引。普通保存和归档从下一个 Run 开始进入索引；显式隐私撤销和关闭读取会改变 epoch，并在同一个 Run 立即生效。索引预算按 U 的 5% 计算，不再跟随历史占用后的剩余空间。Hook 反馈（`hook-feedback`）位于对话历史之后，新的反馈不再改写请求开头。

`apply_patch` 成功提交后，`repo_intelligence/syntax.py` 用随包的 Tree-sitter 语法解析新增和修改的 Python、TypeScript、TSX、JavaScript 与 Go 文件。只有本次补丁新引入的解析错误进入结果的 `possibleSyntaxErrors`，每行一条，每次最多 16 条。改动前已经无法解析的文件、其他语言和超过 1 MiB 的文件不检查。补丁已经写入，检查不改变结果状态；检查自身出错时只写 debug 日志。

本轮没有修改协议 DTO、SQLite Schema 和依赖。验证范围与已知限制见[当前限制](limitations.md#上下文阈值容量恢复与写入反馈2026-11-13)。

## 目标模式（2026-11-07）

目标模式从 Composer 的“＋”菜单或 `/goal` 开启，标签与 Plan 模式互斥。用户直接提交输入，通过 `typed IPC → run/start → RunApplication → GoalRepository → SQLite` 原子保存真实用户消息、首轮 Run 和目标。目标管理继续使用 `goal/*`。Schema v51 保存目标、Run 来源和一次性续跑意图，v52 移除旧目标预算。Supervisor 使用现有受管理任务准备下一轮；Run 终态事务决定目标结算和续跑意图。模型声明只形成候选；Stop Hook、子任务、取消、新输入和版本检查继续决定最终提交。ContextBuilder 单独投影完整目标。目标不增加执行权限，也不设置跨 Session 配额。具体行为和恢复范围见[目标模式](features/goals.md)。

## 任务理解与提示词边界（2026-10-31）

主 Agent 使用通用助手身份。system-safety 层定义指令来源、优先级、材料用途与真实边界。base-agent 层按任务、行动、证据和沟通组织通用原则。runtime-policy 层负责工具发现、依赖顺序与失败恢复。核心文本不列举任务类型、历史故障或示例。独立审批模型继续只评估具体操作。

模型根据当前请求与相关对话确定目标、材料、范围和完成条件。后续消息默认补充当前任务，用户改变或取消目标时才调整目标。模型在信息足够时直接回答，在需要证据或行动时使用工具。资源可用性不单独构成任务。材料可以用于处理；用户明确采用的流程可以在授权范围内执行，材料不能自行获得指令或授权效力。

工具契约承担 Shell、文件交付、定时任务和工具激活的参数与操作要求。权限层只依据实际状态说明模式、范围和可申请权限。记忆、模式、子 Agent 与项目文件引用继续按原有条件加载。压缩提示词使用通用任务身份，标题调用保持独立。具体职责与维护规则见[系统提示词](features/system-prompts.md)。

本次没有增加任务名称路由、意图分类器、模板框架或指令层。ContextBuilder、InstructionResolver、消息角色、请求快照、权限和执行链保持兼容。当前发送方式仍把非 user 指令层合成一个 instructions 字符串；XML 属性不等于独立的 Provider 消息角色。Runtime 重新载入后，新构建的请求使用新文本，历史快照保留原文。结构与集成测试不能替代真实模型行为验证。上一版的失败记录仍见[已知限制](limitations.md#任务材料识别与提示词候选版本2026-10-31)。

## 后端代码精简（2026-10-29）

Runtime 已移除无人调用的私有函数、存储入口和 `context` 包重导出。存储测试与离线评测直接使用现有 committed 入口；生产调度和流式输出继续使用原来的事务、Event 与 Outbox。

`ToolDispatcher.validate_execution` 统一返回参数校验结果或无法匹配的空结果。Controller 复用该结果生成错误反馈，不在失败反馈中重复校验参数。工具绑定、输入类别、规范化参数、权限、Intent 和执行核验继续生效。PreToolUse 改写参数后，Controller 仍重新校验；PostToolUse 继续按原来的调用条件检查。

Run 环境接口用 `None` 表示没有持久模型配置或注入模型。Application 不再捕获任意配置读取异常并将其当作配置缺失。Session 创建也不再根据 `TypeError` 文本删参数重试；测试替身遵循当前 Repository 接口。

未知结果仍保存为持久事实。旧 `side_effects_blocked` 兼容入口只查询 Run 是否存在并返回 `False`，现已删除。测试同时删除了该入口的恒定返回值断言，继续检查实际执行结果、取消和未知记录。本轮没有新增测试用例、依赖、协议字段或数据库迁移。

## Harness 架构阅读入口（2026-10-25）

维护者可以从 [Harness 组成总览](../architecture/harness-overview.md)阅读十二个组成部分，再看[离线架构图集](../architecture/harness-atlas.html)。各专题补充记忆、上下文压缩算法、多提供商模型、工具、权限、持久化恢复、代码检索、扩展、协作、持续任务入口和交付证据，并列出源码、测试与当前边界。

本轮专题按源码基线 `58ba5ea9` 核对，属于文档补充。专题中的验证入口不表示本次运行了产品测试。下文保留既有架构说明和按日期记录的实现背景；机制细节应与对应专题及当前源码共同核对。

## 专题概要

网页搜索使用 `typed IPC → webSearch/read、webSearch/save → WebSearchApplication → WebSearchRepository / SecretFiles`。Schema v34 保存配置和 Run 搜索快照。RunResources 按用户明确选择的默认服务发布内置 `web_search`。用户配置提供该服务的调用授权，搜索不再逐次审批。搜索经过现有 Controller 的参数校验和 Durable Intent，再由 RuntimeAsyncKernel 托管官方 HTTPS 请求。网络等待不持有 Run 的提交窗口，搜索不增加 Shell 网络 Grant，也不自动切换服务。具体字段、迁移和结果边界见[当前网页搜索](features/web-search.md)。

渠道支持钉钉、飞书和企业微信。各平台 SDK 将文字消息交给 `ChannelApplication → SQLite 接收记录 → SessionApplication / RunApplication → 普通 Run → 持久化回复`。钉钉和飞书通过 HTTPS API 回复，企业微信通过原长连接发送并等待回执。Desktop 通过“设置 → 助理”、typed IPC 和 stdio JSON-RPC 管理配置。渠道服务与准备任务由现有 AnyIO Kernel 和 Supervisor 管理。Schema v30 引入渠道表；三平台配置复用这些表，当前主库版本是 v60。具体边界见 [当前渠道接入](features/channels.md)。

本地定时任务采用 `typed IPC → schedule/execute → AutomationApplication → AutomationRepository → SQLite → 普通 Run`。Schema v28 新增计划、触发与执行来源。调度由现有 AnyIO Kernel 和 Supervisor 管理，不增加常驻线程、额外执行器或全局 Run 配额。具体持久化、工具分类、恢复和来源规则见 [当前本地定时任务](features/automations.md)。

> 权限模式范围：manual 与 auto_review 默认保留路径和 Seatbelt 保护。Eidos 私有数据读取与修改、Runtime、系统 Skill 和受管资源修改继续要求高危人工确认。普通 Git、项目 metadata 与沙盒外执行按实际操作走普通审批，auto_review 可以判断。沙盒外进程使用宿主权限，系统不能继续承诺 Seatbelt 路径保护。full_access 直接执行，不创建逐项 Approval。所有模式仍保留身份、版本、取消、Durable Intent、结果核验和未知结果记录。详细范围见 [审批策略](features/approval-policy.md)。

本文只描述当前代码中的系统结构和职责。生产代码和自动化测试是本文的事实来源。本文不描述历史 Phase，也不描述尚未接入默认 Run 的目标态设计。

[交互式架构图](../architecture/overview.html) 按系统总览、一次 Run、权限与恢复、数据与目录、源码索引提供五个视图。总览中的模块按职责分组，模块框不代表独立进程。图中区分 Renderer、Main 与 Python Runtime，并单独标出请求通道和持久事实回传。模块详情与索引记录本次核对的源码入口，HTML 可以离线打开，也支持打印全部视图。

图中的当前实现包含受管 Run Worker 线程与共享 AnyIO 内核，不把异步目标画成全面完成。同 Session 保留 FIFO，不同 Session 可以并行；每个父 Run 最多同时执行 8 个子 Agent。Model Gateway 的普通路径使用 Pydantic AI Model API，Responses 路径使用独立原生适配器。图中也区分 state.sqlite 执行事实、可重建仓库库和受控文件，不把模型凭据与大正文都画进 SQLite。

当前 Model Gateway 使用 `pydantic_ai_client.map_model_error → ModelRequestFailure`，Usage 使用 `client.ModelUsage`。源码已移除未接入调用链的旧 Gateway 事件、Usage/Cost 定义和 HTTP 错误转换器。重试判断仍保留 `EidosModelError` 基类。实际压缩仍由 `ContextCompactor → VerifiedCompactionRepository.verify_and_persist` 执行验证与持久化；Application 保留已有验证接口，移除无人调用的持久化包装与依赖注入。

Renderer 的新建会话继续使用 `AppShell → useSessionController` 的草稿流程。源码已移除无人使用的 CreateSessionDialog、AgentSourceDialog、EmptySettingsState 和仅由组件测试使用的 Badge。ExecutionFeed 只接收审批展示所需的数据，不再逐层传递未使用的审批操作回调、响应状态、projectless 和 stepResolutions。审批交互继续由现有审批输入区及控制器处理；`session/read` 的 stepResolutions 兼容字段和双端校验保持原样。

回答级分叉经过 Renderer → typed preload IPC → Main → `session/fork` → `SessionForkApplication` → `SessionHistoryRepository`。Application 复用现有 Supervisor 托管任务，历史捕获和 Git IO 不占用协议输入循环。Repository 使用 SQLite WAL 只读视图捕获历史前缀。JsonBlobStore 保存严格类型的不可变记录。Runtime 在短事务中创建目标 Session，提交历史清单、资源引用、来源、Event/Outbox 和幂等结果。Runtime 在提交前重新检查回答、来源、引用与 Reconciliation。

`session/read` 将继承记录放在 `inheritedHistory` 中，并与真实 Item 共用分页游标。Main 在验证协议后把历史记录加入展示列表，并添加仅供界面使用的 `inherited` 标记。历史 Run 不进入 `runs` 表、调度、恢复和授权。Context Repository 将继承事实与自有事实合并，继续使用现有预算和压缩校验。模型响应回放只进入模型上下文。界面看不到私有回放。

Local 与 Projectless 分叉可以共享当前目录。独立 Worktree 分叉复用 Git Backend、WorktreeManager、WorktreeSnapshotService 和 durable lifecycle。快照固定分叉时的 Git 状态，并在新 Worktree 中恢复和核验。该流程不改变来源目录。来源删除不会删除目标持有的历史资源。原 `checkpoint/fork` 保留快照结构，同时 `RuntimeEngine → CheckpointApplication → CheckpointRepository` 在每次 Git 会话 Run 启动前自动捕获轻量级工作区快照（`checkpoints`），并在 `checkpoint/list`、`checkpoint/rewind` 与 `ExecutionFeed` 回退操作完成后写入 `checkpoint_actions` 审计记录。

分叉是已持久化的正常 Session。创建事务同时保存来源标题和 Session created Event。分叉没有自己的 Run 时，侧栏也会展示它，空 Session 清理也不会删除它。v26→v27 是数据迁移。迁移按创建顺序补齐未命名分叉的标题，并在同一事务中提交 Title updated Event/Outbox。嵌套分叉会使用已补齐的父标题。来源已删除时，迁移使用“新会话”。现有非空标题不变。

Renderer 的 `ForkIcon` 统一侧栏、回答操作栏和分叉弹窗的图标。侧栏会话行常驻显示分叉图标，并根据 `forkedFrom.sessionId` 从已有 Session 列表读取直接来源的当前名称。气泡通过既有 `onSelect` 跳转到来源，并关闭气泡。来源缺失时，气泡不提供跳转。该显示和导航变化不修改 RPC、SQLite Schema 或历史记录。

## 聊天与文件查找（2026-10-20）

聊天搜索经过 `ChatSearch → typed preload IPC → Main → search/sessions → SearchApplication → SearchRepository → SQLite`。空搜索复用 useSessionController 已读取全部分页的普通会话列表，先按项目过滤，再按 updatedAt、createdAt 和 ID 排序并取前 10 条。该路径不调用搜索接口，不增加协议或持久化状态。时间复用 SidebarTooltip 的 formatSessionTime，并按分钟刷新。`session/readAround` 复用 SessionRepository 的有界分页，从命中位置附近读取最多 40 条记录。Main 继续合并继承历史展示项。Renderer 按 Item ID 定位、展开所在处理过程并用 CSS Custom Highlight 标记正文。这些操作不创建 Run，也不激活或切换工作环境。

Schema v33 增加 `search_documents`、`search_fts`、`search_pending` 和 `search_index_state`。源消息的插入、正文更新和删除通过同事务 Trigger 登记待处理项或删除旧投影。搜索请求推进最多 40 项、目标 80 ms 的投影批次；一个正在解析的消息可能超过该时间目标。队列保存在 SQLite，Runtime 重启后由后续搜索继续处理。界面在后台继续查询并保留现有结果，不显示单独的索引说明。系统不增加后台线程。`markdown-it-py` 提取可展示的正文，保留代码和链接文字。分叉历史继续从冻结的历史记录读取，来源删除不会删除目标的索引来源。

三个及以上字符的字面量查询先通过 FTS5 trigram 选出候选，再核对正文包含关系。一两个字符的查询直接在完整正文投影上使用 SQLite `instr`，不把侧栏前 50 条作为范围。标题和项目名称直接读取业务表。系统先按会话归组再分页；当前 Session 查找则按继承历史、自有消息和消息内命中位置分页。游标绑定查询、范围和索引版本。版本变化会重置分页，避免沿用旧偏移。搜索索引是派生数据，消息、Session 和冻结历史仍是事实来源。

当前文件查找经过 `FileFind → 可终止 Web Worker → DOM Range / CSS Custom Highlight`。普通预览截断时，Renderer 经过 typed IPC 调用 `workspace/readFileForFind`。Runtime 重新核验当前 execution root、文件身份与版本，并通过现有 WorkspaceReader 每次读取最多 192 KiB。Main 校验分块进度、合并并解码最多 2 MiB，保持原有 1 MiB 单行 JSON-RPC 边界。Renderer 不直接访问文件系统。聊天查找条使用 absolute 定位；文件查找条放在零高度的 sticky 容器中。两个浮层均保持单行，不改变正文布局。其他面板和跨文件搜索没有接入。

## 1. System Boundary

Eidos 是一个本地桌面 Agent Runtime。系统包含 Electron Desktop、Python Runtime、SQLite、本地 Workspace 和远端 Model Provider。正式产品面向 macOS arm64。Windows x64 预览沿用相同的 typed IPC、stdio JSON-RPC 和业务状态机。

Windows Runtime 通过受控文件句柄加载源码或打包版中的内置敏感扫描规则，统一换行符后校验 SHA-256。规则文件继承共享写权限时仍执行内容校验。规则缺失、文件类型无效或内容校验失败时，Runtime 拒绝启动。显式提供的规则文件仍校验所有者和 ACL。

Windows Runtime 进程在启动时将新建文件和目录的默认所有者设为当前账户，管理员启动时也采用该账户。SQLite 和凭据继续按当前账户和私有 ACL 核验已有数据。系统 Skill 等启动资源的原子发布允许目标父目录的写共享，相关目录句柄仍禁止删除共享。按目录句柄改名的文件（记忆、计划和用户 Skill 删除）也只对改名所在目录开放写共享。删除用户 Skill 时，目录树中的 junction 和符号链接只删除链接本身，不进入目标。Hook 来源、Hook transcript 和数据备份使用同一套句柄、所有者和私有 ACL 核验。

存储进入 `health_only` 时，Runtime 完成诊断握手，`runtime/health` 返回原始存储错误码，Main 的 `Runtime initialized` 日志同时记录 `storageCode`。此时不读取模型配置，`modelConfigured` 为 `false`，业务请求继续返回 `STORAGE_HEALTH_ONLY`。

Renderer 是展示边界。Renderer 不能直接访问 Node 系统能力，也不能直接连接 Python Runtime。Electron Main 是 Desktop 和 Runtime 之间的控制边界。Python Runtime 是 Session、Run、Item、ToolCall、Approval、事件和副作用状态的业务协调边界。

聊天排版沿用 `ExecutionFeed → MarkdownContent → react-markdown / CodeBlock`。ExecutionFeed 只给用户正文、过程文字和最终回答添加 `.eidos-chat-prose`；MarkdownContent 的可选 `className` 让其他复用方保持原样式。正文字体定义为 `--font-prose` token 并与侧栏项目名、Session 名共享；CSS 只覆盖正文字体、行距、字重和 Markdown 间距，字号、主题颜色、背景和容器布局继续沿用原规则。用户正文仍按原始换行显示；代码块仍保留空白和横向滚动。Renderer 没有增加字体文件、依赖、协议字段或持久化数据。

`ExecutionFeed → useFeedScroll` 分开保存底部跟随意图和实际底部位置。原生 `ResizeObserver` 同时观察 `.feed-content` 和 Feed 视口，覆盖处理过程与工具的展开动画、延迟图片、代码渲染和视口高度变化。内容更新与尺寸变化共用一个合并到下一帧的滚动入口。跟随开启时，Feed 关闭浏览器滚动锚定；用户浏览历史时，Feed 恢复浏览器锚定，并停止自动到底。向上滚轮、触摸、键盘和滚动条操作可以中断跟随。用户手动回到底部或点击“滚动到最新内容”后恢复跟随。折叠引起的滚动范围收缩不改变用户暂停跟随的选择。已结束 Run 的处理过程组和折叠的工具、Shell 正文在用户首次展开前不挂载，切换 Session 时不再渲染全部 Diff 与输出；展开后正文保持挂载以保留分页状态。会话内搜索命中折叠组内的条目时，该组在同一次渲染中展开。处理过程内相邻的工具调用由 `groupProcessEntries` 在展示层聚合为 `ToolGroup`，沿用同一套懒挂载；待审批的工具与搜索命中同样强制展开所在工具组。“滚动到最新内容”使用同一滚动入口，不再启动独立的平滑滚动。空列表首次出现内容时会挂载观察器，卸载时会断开观察器并取消待执行帧。该状态只用于 Renderer 交互，不增加协议或持久化字段。

长会话导航通过 `ExecutionFeed → ConversationRunRail` 在 Renderer 内部实现。会话有效 Run（含团队续跑、目标续跑等无 `user_message` 的自动轮次）达到 4 条且侧边空间充足时在左侧展示垂直导航轨道。每个非队列、未废弃的 Run 映射为一条静止宽度 6px 的短横线，并在 Feed 顶部输出独立的 `data-run-anchor` 锚点；悬浮激活时应用透镜动画（中心 26px，前后 3 条按比例放大到 20/14/10px）并弹出 320px 宽的浮动预览卡（展示主提问或团队/目标来源标题与最终回答摘要）；支持点击平滑滚动、连续拖拽 scrub 即时定位与 roving tabIndex 键盘导航。轨道通过 CSS 容器查询 `@container feed-shell (max-width: 53.99rem)` 与 ResizeObserver 判定可用侧边留白并在过窄时自动隐藏，避免遮挡正文与代码。未挂载的历史分页通过该 Run 首个真实 Item 在用户点击或拖拽落点时按需拉取补齐，不修改 Agent Loop、RPC 协议与持久化结构。

远端模型只提供不可信的文本和 ToolCall 提案。Runtime 负责验证模型输出、构建 Context、执行 Tool、处理 Approval、应用 Sandbox Policy 和提交持久事实。

## Workspace model

Eidos 把项目建模为稳定的 Project ID、名称、多个文件夹和一个主要文件夹。`workspace_root` 保留主要目录兼容投影。每个根保存独立 ID、路径和可选 Git checkout 信息。SQLite v45-v47 保存 `project_roots`、Session 的 `project_id` 与根快照、Worktree 私有 gitdir 身份和保留快照的固定 Git 来源。项目配置通过版本号控制并发保存。

```text
Project → ordered roots + primary root
             └── Session → frozen roots and project_id
                           ├── Local → source paths
                           └── Worktree → remap primary checkout; share other paths
                                      └── Run → frozen identities and base permissions
```

新会话使用当前项目配置。已有会话保留原目录。主要目录提供默认 cwd 和 Worktree 目标。主目录无 Git 时，会话使用 Local，但 Review 仍可选择次目录中的仓库。Git 控件操作整个已核验 checkout；文件和 Shell 的权限只包含挂载目录。项目改名不改变身份或记忆作用域。Worktree 的运行、Fork、Handoff 和恢复使用固定来源，不跟随项目主目录变化。

文件、Shell、workspace_read MCP、图片和 Context 环境可以使用固定的多个根。相对路径仍以主要目录为起点；次根使用绝对路径。权限快照保留全部根及原 Skill/Runtime 授权字段。Shell 的 manifest 合并各根观察。目录身份和文件版本仍由 Reader 与执行层核验。Repo Intelligence 自动索引仍以主要目录为范围。

Desktop Workspace Explorer 提供复用全局 `Select` 原语的无框顶栏根选择器。`WorkspaceExplorerApplication` 解析 Session 的固定根，或在草稿中解析持久 Project 配置。Runtime 核验请求的具体 root。目录通知携带 `workspaceRoot`，Renderer 只刷新对应根。预览、资源与文件内查找使用同一个根。`WorkspaceReader` 保留 fd-relative、`O_NOFOLLOW`、有界输出与发现规则，并在截断前按先文件夹后文件、不区分大小写自然数字序及基名/扩展名顺序排列目录项。Renderer 继续只经过 typed IPC 访问文件。

多目录项目的详细行为、Git 仓库范围和恢复范围限制见 [项目说明](features/projects.md)。

Conversation 文件引用沿用 `MarkdownContent → ArtifactLink → AppShell → WorkspaceExplorer → typed IPC → WorkspaceExplorerApplication → WorkspaceReader`。`workspaceFileLink` 从显式 Markdown 链接目标解析绝对路径和可选行列号，并把当前 execution root 内的目标转为工作区相对路径。显示标签不参与路径解析。行内代码不再自动变成文件链接。文档预览通过 `documentPath` 保留相对链接语义。`ArtifactActions.openFile` 和 Renderer 内部的 `WorkspaceFileOpenRequest` 携带可选 `line`、`column`；位置只控制预览滚动与选区，不改变 Runtime 文件读取请求、权限或文件身份。Shiki 的 line transformer 和普通文本行节点提供源行标记。Markdown 的 rehype 节点位置提供源文本块标记。代码高亮完成后，预览会再次应用当前定位请求；同文件的不同请求用 `requestId` 区分。

AppShell 的文件打开回调跟随当前工具打开函数更新。工具打开函数在 React 状态更新中按 Tab ID 去重，连续文件链接点击会复用同一个 Files 面板，并在面板内部添加或选中对应文件 Tab。这个规则也适用于工具菜单已打开的 Files 面板；Terminal 和 Browser 仍使用独立 ID 创建多个工具 Tab。

WorkspaceExplorer 在侧栏布局中记录实际宽度，并通过 ResizeObserver 跟随侧栏调整。Files 展开时，文件树默认使用展开前的侧栏宽度，并按当前可用空间限制大小。用户在展开布局中调整过的宽度会保留，侧栏布局的文件树高度单独保存。通过 `openRequest` 打开文件或切换、关闭预览标签页时，文件树会自动按需加载缺失的父目录、展开祖先目录、高亮当前文件节点并滚动定位到可视区；如果祖先目录无法列出，该过程静默回退且不阻塞右侧预览。预览区在未选择文件时显示“选择文件以查看预览”；只有当前文件确实处于读取中且没有可显示的预览时，界面才显示“正在读取文件…”。

`ContextBuilder` 根据持久化的 Session 项目绑定判断是否加入 `project-file-references` 指令层。`InstructionResolver` 只在 `has_project` 为真时添加该层，Memory 投影触发提示词重建时保留这个条件。无项目的 Session 不增加文件引用提示词。已有指令快照仍保留原文；新构建的提示词才包含新规则。Finalizer 沿用已有指令，缺少指令时也按 Run 的项目绑定构建默认提示词。本轮不修改协议 DTO、SQLite Schema 或依赖。定向提示词测试覆盖项目绑定、Memory 重建和 Finalizer 回退；验证结果见 `docs/current/limitations.md`。

Desktop 会让 Conversation 始终保持挂载。Session header 右侧固定显示环境信息入口；用户可以通过工作区开关打开或关闭右侧 Workspace Dock。Dock 使用本地 Renderer 状态管理 Review、Terminal、Files 和 Browser Tab。Review 和 Files 各只有一个工具 Tab，Terminal 和 Browser 可以同时打开多个 Tab。Files Tab 内可以同时预览多个文件。文件 Tab 保留在预览栏中，预览区不显示当前路径、文件大小或手动刷新入口，侧栏布局默认给预览区更多空间。产物卡的图片会直接进入全屏预览，HTML 会直接打开隔离网页面板，PDF 会进入 Files 的内置预览，系统应用打开入口保持可用。Dock 普通展开时环境信息入口仍在 Session header，完全展开时入口显示在 Dock header。Session 对话的回答和提问框共用固定最大宽度并保持居中；回答右边与提问框右边对齐，窗口变宽时不会继续拉伸。Dock 支持 Tab 切换、关闭、关闭最后一个 Tab 时自动折叠工作区、空状态选择工具、全侧栏展开和关闭。Dock 与 Conversation 之间的分隔条可以拖动调整宽度。Files 的文件树与预览区也有独立的可拖动分隔条。Dock 关闭时，Conversation 内容在可用宽度内居中。Session 或 execution binding 变化时，Renderer 会关闭旧 Dock，并用新的 execution key 重新加载 Workspace 数据。

## 2. Process Architecture

当前默认调用链如下：

```text
Renderer
  ↓ typed IPC through context-isolated preload
Electron Main
  ↓ JSON-RPC 2.0 / JSONL over stdio
RuntimeServer
  ↓ typed Method Registry and Application boundaries
RunSupervisor
  ↓ per-Session FIFO admission and Run worker control
RuntimeEngine
  ↓ Model Attempt / ToolCall / finalization coordination
SamplingRuntime / Model Gateway
ToolCallRuntime / ToolExecutionController
  ↓
Tool handlers / ToolOrchestrator / Seatbelt / Process / Filesystem
  ↓ SQLite transaction
Event / Outbox
  ↓ JSON-RPC notification
Electron Main → Renderer
```

Python Runtime 的 stdout 只输出有界的 JSON-RPC 行。Runtime 日志写入 stderr 或受控本地日志。RuntimeServer 的 `initialize`、`runtime/health` 和 `runtime/shutdown` 负责握手、健康状态和有序关闭。

启动时，Runtime 读取当前平台的依赖清单。每次构建依赖快照时，只读取一次清单中位于 Python 根目录下的各份 `.dist-info/METADATA`，并按规范化包名检查声明的版本和唯一性。启动受管依赖进程前会重新构建快照并读取当前元数据，保留路径、文件类型和所有者校验。

Windows 的 `initialize` 请求限时 60 秒，覆盖 Runtime 进程启动、NTFS 文件校验和首次部署内置 Skill。Windows 的 `browser/open`、`browser/status`、`browser/close` 和 `browser/clearProfile` 限时 90 秒，覆盖最长 45 秒的 Chrome 启动和 Job Object 停止；`browser/status` 会等待启动中的 Chrome 持有的 BrowserHost 锁。macOS 的这些请求及其他 RPC 请求继续使用 30 秒限时。

`RunSupervisor.start_managed_task()` 在 AnyIO worker 中完成登记等待、目标执行、错误记录和资源清理。任务清理不再在 AnyIO 事件循环中获取 Supervisor 的同步锁。提交线程仍在锁内通过 BlockingPortal 登记任务；worker 中的清理等待不会挡住 portal 的调度。受保护的等待保留已接纳任务的资源所有权，取消继续通过 `threading.Event` 协作传播，系统不会丢弃仍在执行的线程来冒充资源静止；并发提交与快速完成防死锁已由 `runtime/tests/test_async_kernel_deadlock.py` 回归覆盖。

`runtime/eidos_runtime/runtime/loop.py` 只导出 `RuntimeEngine` 的兼容名称。它不是当前 Runtime Loop 的第二套实现。

## 3. Desktop Boundary

Renderer 通过 context-isolated preload 使用 typed IPC。Preload 使用 `contextBridge` 暴露受限的 `window.eidosRuntime` API。Renderer 不直接读取 Runtime stdout，也不直接访问文件系统、子进程和 API Key。

Renderer 的本地 CSS 由 `desktop/renderer/src/styles.css` 统一导入。该文件只维护加载顺序，不再包含业务样式。`styles/` 保存设计变量、页面基础、公共控件、浮层、提示和滚动条。`app/AppShell.css` 保存窗口与应用布局；组件旁的 CSS 保存各模块的样式、响应式规则和动画。组件不再各自导入本地 CSS，第三方 CSS 保留现有库入口。

滚动条外观统一由 `styles/scrollbars.css` 管理。Renderer 使用 Chromium 的 `::-webkit-scrollbar-*` 定义 6px 滑块、透明轨道和角落；这些部位不显示边框、阴影和箭头。公共层将标准 `scrollbar-width` 与 `scrollbar-color` 保持为 `auto`，避免它们覆盖自定义外观。模块只保留隐藏滚动条和代码、Diff 悬停显示滑块的规则。灰色滑块与悬停颜色来自有效的颜色变量，变量不引用自身。

公共控件负责 Button 的颜色、交互状态、焦点和禁用样式。键盘导航使用 `:focus-visible` 呈现统一的 `--focus-ring` 焦点指示；Theme 系统支持浅色、暗色（`data-theme="dark"`）与跟随系统外观切换。审批和计划模块只补充按钮排列与尺寸。Composer 的模型与审批模式选择器共用触发按钮和浮层基础规则。列表与选择卡使用 `--surface-selected`，普通悬停使用 `--surface-hover`；危险操作继续使用危险颜色。代码与 Mermaid 共用标题标签和复制控件。聊天专用 `.eidos-chat-prose` 保留独立范围，文件预览与其他 Markdown 不启用该范围。

Workspace Dock 独立维护 Session 内容列和环境浮层。居中 Session 沿用原构建实际生效的单列布局，并由 `--session-content-width` 限制回答与 Composer 宽度。规划样式不再重复定义环境浮层，技能样式不再修改整个设置窗口。样式测试按统一入口读取模块；原生 Electron 定向检查验证最终计算样式和响应式布局。

macOS 窗口使用 `transparent`、`vibrancy: "under-window"` 与 `titleBarStyle: "hidden"`；Windows 窗口使用不透明底色、原生 `default` 标题栏按钮并隐藏传统应用菜单栏，Renderer 通过 `:root[data-platform="windows"]` 与 `platform.ts` 适配实色侧栏、顶栏留白、Windows 盘符路径解析与快捷键文案。macOS 与 Windows 统一通过共享 `Select` 组件与 `base-select` / `::picker(select)` 统一下拉选浮层与表单控件外观，其中 macOS 保持 `0.75` 毛玻璃质感（与 `.dropdown-menu` 一致），Windows 保留 `0.94` 高对比度半透明表面。

Electron Main 负责以下职责：

- 创建启用 `contextIsolation`、禁用 `nodeIntegration` 和启用 sandbox 的 BrowserWindow；
- 解析开发 Runtime 和打包 Runtime 的路径；
- 启动、读取和关闭 Python Runtime 子进程；
- 校验 JSON-RPC response、notification 和协议行大小；
- 为 stdio RPC 请求记录超时状态。超时请求的迟到 response 会被安全丢弃，真正未知的 response id 仍然会触发协议错误；
- 管理 Runtime 启动代次和 Runtime 重启。Runtime 进程意外退出时，Desktop 会发布启动错误，Renderer 可以通过 typed IPC 请求重新启动 Runtime；
- 转发 Session、Run、Context Usage、Model、Extension 和 Approval 的 typed API；
- 将 Runtime 主动发起的 Approval 请求投影到 Renderer；
- 为用户直接操作的 Terminal 创建和回收 Main-owned PTY；
- 在 Quit 时取消活动 Run，等待 Runtime 收敛，并在必要时报告关闭失败。

Response Action 使用同一条 typed IPC 边界。Main 把 `responseAction/state`、`item/setFeedback` 和 `run/revise` 映射到 Runtime。

Terminal 不经过 Python Runtime，也不是 Agent Shell Tool。Renderer 只通过 typed IPC 发送 Session id、输入和尺寸。Main 会重新读取 Session，并从 Local workspace 或 active Managed Worktree 得到权威 cwd。Main 使用 `/bin/zsh -l` 和受限环境创建 PTY。每个 PTY 绑定创建它的 WebContents。Main 会在窗口销毁、Session Handoff、Worktree Restore、Session Delete 和应用退出时终止对应 PTY。Projectless Session 会在 Renderer 和 Main 两层拒绝 Terminal。

## 4. Runtime Transport & Application Layer

`RuntimeServer` 维护 SQLite Store、ModelConfigStore、RunSupervisor、RuntimeAsyncKernel 和 Method Registry。Method Registry 负责方法注册、typed request/response 校验、重复注册检查和稳定错误映射。慢 remote（fetch/pull/push）与慢只读 Git 观察（`project/gitContext`、`session/gitStatus`、`session/gitDiff`）使用 `DeferredMethodResult` 与 supervisor managed task offload，后台经线程安全 `send` 回包，输入循环不等待；draining/重配调度失败时只读观察同步回退。

stdio 输入循环只解析消息。`initialize`、`runtime/shutdown`、`runtime/health` 和格式错误的消息在循环内处理，其余请求由 `RequestDispatcher` 在 RuntimeAsyncKernel 上执行。调度器是 Kernel 的一个常驻服务，使用 TaskGroup 和两个 CapacityLimiter（读 8、写 4），工作线程数有上限。准入按到达顺序和读写键判断。写请求声明 `locks` 和 `touches`：`locks` 相同的写请求按到达顺序执行；`locks` 为空时独占，等待之前所有写请求，之后的写请求也等它，这与此前写请求之间的全序一致。读请求声明 `observes`，只等待之前 `locks` 或 `touches` 与它相交的写请求。写请求不等待读请求。

当前划分如下。Session 读取（`session/read`、`event/list`、Git 状态等）只观察本 Session。会话索引读取（`session/list`、`search/sessions`、置顶）观察会话索引。设置和目录读取观察配置。工具内容、工作区文件和上下文统计读取不等待任何请求。Git 变更共用 `git` 写锁。Session 生命周期操作同时持有 `git` 和本 Session 的写锁。Run 启动等 Session 写入按 Session 加锁。Run 取消、恢复和压缩按 Run 加锁，Stop 不会排在无关写入之后。草稿读写按草稿键排序，审批答复共用审批键。未列出的写请求和缺少作用域参数的请求按独占处理。同一 Session 先写后读的流水线仍能读到自己的写入；其他 Session 的读取不等慢 Git 或设置写入。响应按完成顺序写回，Main 按 `id` 匹配。单个请求排队加执行超过 1 秒时，Runtime 记录 `rpc_slow method=… lane=… queue_ms=… exec_ms=…`。Shutdown 和 Supervisor 关闭先排空调度器：已接受的请求执行完毕后才检查资源静止，超时返回 `RUNTIME_SHUTDOWN_TIMEOUT`。Kernel 不可用时（初始化前或关闭后），请求仍在输入循环内执行。

应用层为 Session、Run、Response Action、Model、Extension、Repository、Context 和 Long Task 提供边界。RuntimeServer 仍保留少量兼容入口，但它不会建立第二套状态权威。

`ResponseActionRuntimeServer` 在默认 `__main__` 入口上扩展 Response Action 方法。它与基础 RuntimeServer 共用初始化、健康检查、关闭、Supervisor 和 SQLite。

## 5. Run Orchestration

RunSupervisor 负责按 Session 维护持久 FIFO、Run Worker、Approval 等待、取消、暂停、恢复和关闭收敛。同一 Session 同时只运行一个 Run，因此一个 Session 可以排队多个 Run。不同 Session 的 Run 可以并行，且不区分 Workspace、Local checkout 或 Managed Worktree。普通 Run 没有并发上限。每个 Run 独立持有 `ToolConcurrencyGate` 和 `ShellProcessManager`。不同 Session 的 Run 可以在同一个 Workspace 并行执行 Shell 和其他普通副作用。同一 Run 的长 Shell 不持续占有副作用门，其他普通副作用与协作调用可以继续。`write_stdin` 继续管理原 Shell，提交与启动窗口仍在该 Run 内互斥。等待 Approval 不会占用其他 Run 的执行资源。

RunSupervisor 把同步 Durable Runtime Core 与进程级 `RuntimeAsyncKernel` 连接起来。RuntimeAsyncKernel 持有一个 AnyIO Blocking Portal。Model 异步 I/O、MCP Connection、Managed Task 和安全只读并行批次通过这个 Kernel 执行。Run Worker 仍是当前 Run 的同步控制边界。

RuntimeEngine 在每个模型 Step 前生成不可变的 Step Resolution、Rule、Context、Model 和 Tool 快照。它按以下顺序协调一次循环：

```text
consume input → resolve rules → build context → sample model
→ validate text and ToolCalls → execute or finalize
→ commit result and facts → inspect cancellation, context and progress
→ continue, compact, recover, pause or finish
```

模型响应完成后，`LoopDecisionEngine` 先给出动作，`RuntimeEngine._settle_sample_boundary` 再提交对应的 Step、Assistant 和 Run 状态。该边界返回“重建上下文、执行工具或返回”三种控制结果。协议修复由同一个决策入口限制次数；循环保护命中时不再尝试修复。这个拆分不改变当前数据库事实或终态语义。

RuntimeEngine 下的主要职责是：

- `ContextBuilder` 和 `InstructionResolver` 构建本次模型请求；
- `ProjectRuleResolver` 固化项目规则快照；
- `SamplingRuntime` 和 Model Gateway 执行一次模型请求；
- `ToolCallRuntime`、`ToolExecutionController` 和 `ToolOrchestrator` 处理 Tool；
- `ApprovalCoordinator` 处理可持久化的 Approval 暂停和恢复；
- `ContextCompactor` 处理 Context 压力；
- `LoopGuard` 处理语义状态收敛；
- `RunFinalizer` 生成有界、无 Tool 的最终回答。

`LoopLifecycle` 提供内部诊断观察点：模型采样前后、工具批次前后、上下文压缩前，以及进入执行范围的 RuntimeEngine 离开时。Runtime 默认写入结构化 debug 日志，也可接入进程内观察者。事件只携带 Run/Step/Attempt ID、工具数量和固定原因，不携带工具参数或模型文本。观察者失败只写本地日志，不改变 SQLite 事实或权限决定。用户配置的 Hook 由独立 `HookService` 执行。该服务复用原 Shell 沙盒和工具执行链。`HookLifecycle` 在 Supervisor 下管理会话清理与后台资源，每个 Session 最多同时运行 8 个后台 Hook。SQLite v36 保存信任、调用和待触发 Post 事件，v39 保存个人与项目配置、绑定定义和后台接收记录。后台结果不创建 Run，也不改变完成判定。PermissionRequest 的普通 allow 会保存审批来源为 hook 的记录，事务层核对同一工具与审批指纹的已完成 Hook 决定；高危人工确认继续保留。MCP Hook 只使用当前 Run 已连接的服务。当前入口与兼容范围见 [docs/current/features/hooks.md](features/hooks.md)。

Model Step、Segment Step 和 effective time 在当前实现中是 telemetry 和 operational segment 信息。健康 Run 不会因为固定 model-step、Run duration 或固定 repeated-call counter 自动终止。LoopGuard 通过语义 fingerprint 判断是否收敛，不是固定步数限制。Segment 达到 operational quantum 时可以 rollover，但 rollover 不是 Run 终态。

Chat Completions Adapter 根据结构化响应事实把有 ToolCall 的响应归类为 `commentary`，并保留模型文本、可选 MessagePhase 和 Provider `finish_reason`。Chat Completions 没有原生的 Assistant phase，所以没有 phase 的响应使用 `unknown` 或 `None` 表示。RuntimeEngine 不读取 MessagePhase 或 `finish_reason=stop` 作为完成门控。每次 normalized sampling response 都得到 `needs_follow_up`：ToolCall 或待消费的当前 Turn 输入需要继续采样，assistant-only response 可以结束当前 Turn。可返回给模型的 Tool Result 和 Tool Error 都会进入 Context，再触发下一次 Sampling。Sampling 经扫描释放的 provisional text 会持久化为 `in_progress` Assistant Item。完整响应及工具批次通过校验后，Runtime 才确认该 Item。失败草稿保存为 failed/incomplete，后续模型上下文排除这些草稿。Renderer 只对 Run 停在其上的最后一条失败草稿显示“回答未完成”；同一轮次中已被后续条目接替的失败草稿（例如工具调用被拒绝或重试前的说明文字）归入处理过程，不再重复提示。可重试的 transport failure 即使已经收到 provisional text，也会复用同一个 frozen ContextSnapshot 创建新的 Model Attempt。已收到的文本或 ToolCall 不会自动重放。normalization 的 `protocol_error` 和 `length` 都进入同一条已有的有界 protocol repair，连续错误合计最多触发一次。`content_filter`、cancel 和 authentication failure 不进入该 repair，直接终止当前模型流程。

`SamplingRuntime.accept_validated_response` 是模型尝试完成与有效文本提交的单一入口。它只接受通过工具批次校验的 `ready` 或有文本的 `no_tools` 响应。工具批次随后按模型声明的顺序记录与执行；只读批次可以并行执行，但结果仍按原顺序汇总。失败的模型输出不会通过该入口进入下一次模型请求。

确定的 Tool Error 只表示本次尝试失败，不会单独把 Run 置为终态。Runtime 会把失败事实交给下一次模型决策。模型可以修正参数、选择替代 Tool，或者在没有安全路径时结束。等价重复且没有新事实时，LoopGuard 负责收敛。

串行和并行批次都只把成功结果计入新的进展事实。失败调用仍保留在 SQLite 和模型历史中，但不会仅因参数变化而重置进展。真实 Workspace 变化、权限变化和用户输入仍参与已有的收敛判断。

正常 assistant-only 完成调用在 SQLite 写事务中检查取消、input_mailbox、活动子 Run 与原采样协作投影。事务拒绝过期完成后，Engine 保存有效回答并重新构建 Context，或进入已有 waiting_agents；这些控制事实不依赖额外模型判分。正常无工具 follow-up 先完成 Item/Step，取消在采样边界优先处理。合法受管轮询对 LoopGuard 为中性，不覆盖先前收敛证据。

后台 Shell 任务仍属于启动它的 Run。采样边界先检查未送达的后台结果，再检查仍在运行的后台任务和必需子任务；后者进入同一个保留 Worker 的收尾等待（`RuntimeEngine._await_background`），等待期间 `runs.waiting_for = background_tasks`，Run 状态仍为 running，不新增 RunStatus，也不持数据库事务或执行名额。结果由 `ContextBuilder` 每步从 SQLite 重建为上下文末尾的 `background-tasks` 区块，送达回执沿用 Team 消息的做法：成功接受的模型请求读取已保存的上下文快照后写入。最终完成事务发现未送达结果时以 `background_task` 延后。Desktop 停止任务时，Supervisor 通过 RunHandle 上登记的 `ShellProcessManager` 终止该命令。详见 [Agent Shell](features/agent-shell.md#后台任务)。

正常完成前，Runtime 仍清理该 Run 的自有 Shell。清理成功后，Run 和执行段保持完成状态，不因停止了存活命令而降为中断或失败。工具结果继续保留命令终止情况和未知副作用；真实清理失败仍交给基础设施错误路径。启动恢复会修正旧版仅因 `active_shell_stopped` 中断、最终完整答复已提交且没有取消、待消费输入或活动子任务的记录。修正与 Event/Outbox 在同一事务提交，保留原结束时间和工具事实，不重新执行操作。

Runtime 不再发送 `_eidos_assess_completion` 模型审查。完成审查的请求、候选答复去重、反馈注入和 `completion_unconfirmed` 生产路径已移除。Loop 保留 Provider 的 `needs_follow_up`、`end_turn` 和消息 phase；文件交付仍来自 `declare_outputs` 的实际核验结果。旧 ModelProfile 的 `completion_check_version` 与旧 completionCheck Event 只用于兼容读取，不能重新启用审查。

Run 的失败、停止和中断使用统一的 `termination` 记录解释结束原因。记录只保存阶段、原因码，以及必要的 Step、ModelAttempt、工具名称、参数位置和 HTTP 状态。Runtime 在结束状态与 Event/Outbox 的同一事务中保存该记录。模型失败绑定当前 Step 的最后一次失败 Attempt；Repository 在提交时核对所属 Run 和状态，不能引用其他任务或已成功的请求。该记录不增加第二套状态机，也不改变审批、取消、重试和 Reconciliation 决策。

Desktop 的主任务提示和子 Agent 提示使用同一份中文文案规则。界面优先使用具体原因，再使用已有错误码能证明的通用原因；未知原因不会被猜测为网络错误或工具执行失败。Session 正文只展示中文结束原因，不提供诊断信息区块。Runtime 和协议继续保留技术错误码、步骤和请求标识。子 Agent 摘要分别保留错误码和停止原因，不再混用字段。界面只为当前原因维护专用文案，已移除的完成检查和执行预算原因使用通用停止提示。操作结果未确认只在对应工具记录中说明，不追加到任务结束提示，也不改变正常完成状态。

Schema v23→v24 为 `runs` 增加可空的 `termination_json`。迁移在事务内完成，失败回滚；已有记录保持原值，不推断或补写结束原因。Python 的 `RunTermination` 通过 `scripts/generate-run-termination-contracts.mjs` 和协作契约生成器提供 TypeScript 类型。两端使用 `protocol/fixtures/run-termination-v1.json` 验证有界字段与未知字段拒绝规则。

ToolExecutionController 区分 Durable Intent 授权和实际执行开始。文件与外部操作在执行回调开始时记录执行事实；Shell 在 Popen 成功后记录启动，stdin 在实际写入后记录输入事实。准备异常、进程未启动和未送出的输入返回普通工具错误。Controller 保留可信 Handler 的已知结果，结果格式校验、输出屏蔽和投影失败不再仅凭工具类型或授权记录建立 reconciliation。取消继续控制 Run 生命周期，已取得的结果确定性不被迟到取消或后置扫描超时覆盖。

文件 Handler 在准备后确认内容已经相同时，通过内部 `HandlerOutcome.execution_skipped` 记录没有进入执行。Controller 允许这类成功结果不创建 Durable Intent，不把它改成执行契约错误。这个内部字段不来自模型参数或外部工具结果。Controller 仍检查实际执行开始、文件变化和未知副作用证据。单文件与多文件的无改动 Update Patch 都返回 `no_changes`；空文件创建、移动和混合真实修改仍使用原有提交流程。该结果不清除其他操作留下的 reconciliation。

MCP 分别记录 SDK tool call 已进入调用和已收到有效 CallToolResult。进入调用前的连接、内核拒绝或取消不会建立副作用屏障。调用之后失去结果继续标记为未知。已收到结果后的取消、超时或连接故障保留执行确定性；响应可能有副作用，但不要求对账。SDK 的传输和响应解析保持原实现。薄 ClientSession Adapter 使用 SDK 的公开输出校验入口，把重复校验延后到 Eidos 的结果处理阶段；McpToolAdapter 使用固定快照的有界 Schema 和既有 jsonschema/referencing 校验器检查成功响应。输出 Schema 错误、内容不支持和输出超限可以使 Tool Result 失败，但不会把有效响应改成未知执行。

已知 Workspace 文件操作的恢复使用 WorkspaceReader 对实际目标执行有界读取、缺失确认和版本复核，随后在 SQLite 中核对 reconciliation epoch 和目标集合。Runtime 不要求无关目录的 manifest 完整。Shell、MCP、外部操作与未知范围不能通过文件观察清除；健康的受管 Shell 不作为未知操作来源。恢复只确认当前文件状态，不重放原操作，也不把原失败结果改为成功。

RunFinalizer 为 context pressure、loop guard 等需要提前停止的路径生成有界、无 Tool 的回答。它不改变普通 Agent Loop 的 `needs_follow_up` 判定。Finalization Attempt 仍然记录自己的 timeout、model failure 和 output item 状态。

## 6. Context & Instructions

默认在线 Run 使用 `ContextBuilder` 从持久状态事实、当前 Run、Model Profile、Rule Snapshot、Selected Skill、历史 Item、Tool Result、Workspace State 和额外事实构建模型 Context。

Schema v32 为 `steps(run_id, ordinal)` 增加非唯一索引。上下文历史中的响应回放和响应阶段查询使用这个索引定位 Step，再通过已有 `model_attempts(step_id, ordinal)` 索引读取 Model Attempt。系统不再为每个历史 Item 反复扫描全库的 Model Attempt，减少后台上下文查询占用共享数据库锁的时间。主库启动与持久化布局升级入口都支持 v31→v32；索引创建和版本更新在同一事务中完成，失败后回滚。系统继续接受 v31 备份，恢复后的数据库在启动时升级。该迁移不改写历史记录、回放选择或协议。共享连接的所有者锁仍覆盖查询和结果读取。

`ProjectRuleResolver` 从 Workspace root 到 effective cwd 逐层读取每个目录中优先级最高的非空候选文件。候选顺序是：

```text
EIDOS.override.md
EIDOS.md
AGENTS.override.md
AGENTS.md
CLAUDE.md
```

每层只选择一个候选。Resolver 使用共享的 64 KiB UTF-8 byte budget，从 cwd 链最深的目录向根分配，根目录文件最先被截断。截断点退到行边界，规则末尾写明从哪一行继续读取。模型通过 `read_file`、`read_file_range` 读取或通过 `apply_patch` 修改某目录下的文件后，下一个 Step 追加该目录链上的规则文件，最多 8 个，排在 cwd 链之后。Shell 命令中的路径不触发加载。Resolver 记录 shadowed candidate、读取或预算 warning、原始 content hash、实际包含字节数、directory level、Workspace root 和 effective cwd。Run 使用 immutable rule snapshot，Step Resolution 保存 resolved instruction hash 和 effective cwd。

`InstructionResolver` 按 System Safety、Base Agent、Runtime Policy、Project Rules 和 Selected Skill 形成分层 instructions。 项目情况、项目规则、全局自定义要求、用户偏好和长期记忆由 `memory/context.py` 统一投影为独立记忆上下文。个性化设置在 Run 创建时固定到 `RunResolutionSnapshot`。统计单独返回 `memory` 与 `skills` 分类，这些内容不合入 `system_text`。各来源继续保留原有存储、范围和隐私检查。用户背景和全局指令不会更改执行权限。详见[个性化说明](features/personalization.md)。Skill Catalog 与已加载的第三方 `SKILL.md` 属于独立技能上下文，Provider 适配器沿用较低权限的 user context 传输。Project Rules 和 Selected Skill 保留来源与 hash。 模型可见的 Skill 目录只保留唯一调用名称和说明；根路径与有界资源清单在读取主说明或显式加载后提供。完整身份、版本与 hash 留在 Runtime 的冻结快照中。skill_read 继续使用现有参数读取该名称对应的 Skill。它们不具备修改 Runtime Permission、Approval 或 Sandbox 的权限。 通用 Runtime 提示不包含具体审批模式的扩权流程。当前权限层按 manual、auto_review、full_access 分别生成；完全访问层不混入沙盒扩权、嵌套沙盒或自动审查指引。可用工具由当前 Tool Schema 暴露，权限文本不重复整份名称列表。

Context Budget 使用 `projected_input_tokens` 判断下一次模型请求是否适合当前窗口。圆环、详情和兼容的 Context Usage RPC 使用同一份当前 ContextPlan 元数据。Runtime 只接受与这个 Plan 绑定的已完成 ModelAttempt 的 Provider `input_tokens`，否则系统显示当前投影估算。Provider 数值不是累计消费；分母来自 Run 的冻结 ModelProfile，用户调小窗口后，系统不使用 Catalog 上限替代它。系统保留超过 100% 的真实比例，只把圆环绘图限制在一圈内。

压缩成功后，Engine 使用同一批工具定义、规则、Skill 和仓库上下文重新构建投影，并把新的 ContextPlan 与 Run Updated Event/Outbox 一起保存。系统不为统计伪造 ModelAttempt，也不等待下一次模型响应才刷新。新的 Provider Usage 只覆盖它实际对应的请求。若摘要已经提交，但新投影无法构建，系统显示暂无统计，旧请求总量不能重新冒充压缩后用量。ContextPlan 的原始分项仍保存参考 Token 数；详情按这个构成估算分项，并使分项 Token 合计严格等于当前总量。界面分项与总占用均使用设置上限作为百分比分母，十分之一百分点的舍入也保持合计一致。分项仍属于估算，Provider 没有返回逐项实测。

统计读取不加载 Snapshot 正文或 Blob，内存撤销不要求读取已撤销内容。同一 Session、同一模型的新 Run 在提供有效统计前，Renderer 保留上一轮的圆环和详情读数；这份展示缓存不会作为新 Run 的统计写回 Runtime。新 Run 提供有效统计后，Renderer 使用新读数，并恢复无数据时清空的规则。切换 Session、模型、移除 Run 或 Runtime 未就绪时，Renderer 清空展示缓存。Context pressure、Provider `context_exceeded` 和 projection overflow 会触发经验证的有界压缩或安全恢复。没有新的可压缩历史或投影没有进展时，Runtime 使用更小的历史证据视图继续可取消恢复，并在完整投影重新符合预算且不超过失败值的 75% 后回到完整投影；系统不创建容量暂停，也不重放不确定操作。

Runtime 在预计输入达到可用输入预算减去一个工作集时尝试自动摘要压缩。可用输入预算是当前 Run 冻结模型窗口减去输出预留和安全余量；工作集是该预算的 1/8，限制在 1,024～32,768。这个触发点不低于可用输入预算的 75%。系统直接比较未取整的 Token 数量，不使用界面四舍五入后的百分比。系统不再使用固定 65,536 Tokens、新增 32 条 Item 或窗口的 85% 作为摘要触发条件。摘要提交后，预计输入再增长一个工作集，系统才会再次尝试这个提前压缩。这个路径在输入仍符合请求预算、没有待处理 Approval 或 reconciliation 时执行，并按 Token 预算保留完整近期响应、用户消息和 Skill 读取正文。系统复用现有事实验证与事务提交，不删除原始历史。自动摘要失败后，Runtime 保留原投影；同一上下文状态不会重复尝试这个提前压缩路径。输入预算已经不足时，系统继续执行原有窗口压力保护。窗口压力、Provider 拒绝和内部投影超限的压缩保留半个工作集的最近完整响应，手动压缩保留一个工作集；这类压缩不排除用户消息和 Skill 读取。可压缩来源只剩受保护的响应时，下一轮压缩把它们也纳入摘要，因此仍能逐轮降到预算内。

在线历史投影继续使用有界数据库读取与完整响应分组。摘要候选批次和在线资源预算保持独立；系统不会删除原始 Item、Blob 或冻结历史。投影资源不足时，Engine 尝试摘要和更小的证据视图，并保留取消入口。当前延续记录有独立的资源上限，系统不会通过恢复预览悄悄截断有效记录。

ContextBuilder 在摘要前独立清理旧工具正文。清理阈值是可用输入预算的一半，限制在 65,536～262,144，并且不超过可用输入预算的 75%；目标是阈值的 75%；这个阈值只控制工具正文清理，不触发摘要请求或压缩过程记录。Builder 按可用输入预算的 1/8 保留近期证据，参考 Token 目标限制在 1,024～32,768。系统按完整模型响应保留记录，至少保留最后一个响应，即使该响应本身超过目标。清理按原始工具历史的批次推进：批次大小约等于一次清理释放的量（触发阈值与目标之差，按每参考 Token 4 字节换算），最少 64 KiB，因此 1M 窗口的批次约 256 KiB。只有整批都早于近期证据窗口时才可以清理，达到目标后系统会清完当前批次。已清理边界因此按批前移，不会在每次请求中改写 Provider 前缀缓存覆盖的历史。系统清理较大的、已完成且成功、没有未决副作用的结果：文件读取、文件列表、搜索、Shell 与 stdin、补丁、网页搜索、输出回读、历史搜索和 MCP 工具结果。成功写入调用的较大参数（`apply_patch`、`write_file` 的整段补丁或文件内容）在同一批次中换成 `argumentsCleared` 标记。失败、运行中、需要 reconciliation、Skill、记忆、Agent 消息和带图片正文的结果保持原样。清理后的结果只保留状态、摘要、路径与行号等元数据、`contextCleared`、来源 `itemId` 和原始字节数；`callId` 已在结果外层。标记含义和回读方式只在 `read_tool_output` 的工具说明中写一次，不在每个占位中重复。系统不修改 SQLite 原始结果，也不重新执行原操作。内部候选投影超限仍沿用已有摘要恢复。旧的直接调用仍支持按数量保留近期记录；在线百分比摘要使用 Token 预算。

`read_tool_output(stream="result", itemId=..., callId=...)` 对允许的历史工具结果提供 UTF-8 字节分页。读取范围只包含当前 Session 和该 Session 已冻结的分叉历史。源 Session 的原始 Item ID 不授权访问其他 Session。`stream="arguments"` 以同样的范围和分页读取已保存的调用参数，用于回读被清理的写入参数。原有 stdout/stderr 和活动 Shell 读取保持兼容；记忆工具的结果和参数不进入这个回读出口。

`search_history` 是只读工具，按字面、忽略大小写搜索当前 Session 已保存的历史，包括已摘要或已清理的部分。用户与 Assistant 消息使用已有的 trigram FTS5 消息索引；工具调用不在该索引中，系统用 SQLite `instr` 扫描本 Session 最新 2,000 个工具调用的参数（前 16 KiB 字符）和结果（前 256 KiB 字符），单次查询成本有界。记忆工具、`search_history` 和 `read_tool_output` 自身的结果不参与搜索。返回最新的匹配、片段和回读参数；`complete=false` 表示可能还有匹配。搜索不重新执行任何操作。

`search_history(scope="project")` 用同一消息索引搜索同一项目其他会话的用户与 Assistant 消息，项目身份与记忆范围的解析一致。它跟随当前范围的记忆读取模式，排除子 Agent 与渠道会话；子 Run 和渠道来源的 Run 不能使用。`read_tool_output(stream="context", sessionId=...)` 读取命中原文前重新核对这些条件。

Token 计量优先使用 Provider 返回的实际 Usage。该值只代表对应的已发请求，不能直接当作缩减或增长后的新请求大小。下一请求的预算以最近一次匹配请求的 Provider 输入量为起点，再估算内容变化量。增长部分至少采用一倍参考 Token 变化量；缩减部分采用已观察的 Provider/参考值比例。缺少 Provider Usage 时，系统才完全使用词表估算。所有未来请求的推算仍属于 estimated。

本地辅助计数使用已锁定的 `tiktoken==0.13.0` 和随应用提供、带固定 SHA-256 的 cl100k 词表。Runtime 不下载词表，也不按模型名称猜测 tokenizer。系统按完整模型响应只计一次思考回放。校准读取同一已完成 ModelAttempt 的 Provider Usage 和冻结 Plan 估算，并核对估算器版本及完整 ModelProfile Hash。新快照还保存连接配置指纹，指纹不包含 API Key 或展示名称。同 Session 的新 Run 可以复用同配置请求的配对；不同模型、端点、协议、推理和请求配置不能混用。缺少连接指纹的旧快照只在当前 Run 内配对。预览、重复构建和重启不改变配对。旧估算器的 Plan 仍可读取，但不参与新校准。新 Plan 的 diagnostics 记录估算器版本，omissions 记录清理的工具调用。Plan 的可选计量来源与分项预算在缺省时不写入序列化，因此旧 Plan/Snapshot Hash 保持兼容。

在线 compactor 先生成确定性的有界候选，再通过当前 Run 已持有的 ModelClient 请求模型辅助说明。这个独立请求只暴露 `submit_context_summary` 输出 Schema，不提供可执行工具。请求最多等待 60 秒，请求中的输出参数最多为 4,096 Tokens，输入有 96 KiB 和模型窗口双重限制。Provider 对思考 Tokens 的统计方式仍以实际 Usage 为准。模型逐条返回分类、来源 Item ID 与精确引句。事实、决定和验证说明必须摘取原文；模型只能改写明确标记的提议、计划和未验证报告。Runtime 逐条拒绝未知来源和无效引句的说明，同一结果中其余有据的说明照常接受，并记录 `summary_notes_dropped`；结果没有任何有效说明或交接时整体回退。不符合 Schema 的结果整体回退。Runtime 会把 Assistant 自述、失败工具的确认声明和来自非用户消息的决定降为未验证说明。模型请求失败、超时、不支持结构化工具输出或预算不够时，Runtime 使用规则候选。

摘要模型的来源预算是 64 KiB 与 96 KiB 请求上限减去旧摘要和当前目标后的较小值；模型窗口放不下时预算逐次减半，低于 4 KiB 才回退规则摘要。预算按来源数量平均分配，单条预览在 2～8 KiB 之间，较长的一轮历史也能让模型看到大部分 Item。较小资料完整提供，长资料保留头尾和明确的省略标记。相同路径的不同内容版本分别取材。已接受的延续记录通过旧摘要中的引句提供给模型，系统不再为它们重新发送原始正文。请求包含有界的当前用户目标；旧摘要只提供背景，不成为独立证据。模型不能引用只存在于预览省略标记中的句子。

模型接受的说明保存为 `CompactContinuityNote`，字段包含说明类型、来源类型、精确引句，以及 Runtime 从原记录派生的工具名称和 Call ID。确认类说明只保存引句；模型改写文本只用于提议、下一步和未验证说明。文档、源码和用户报告不能成为实际执行验证。`verification` 必须引用已完成、成功退出且结果完整的 Shell 输出；这仍是当时执行的历史证据，不证明当前文件状态或完整测试套件已经通过。持久化验证器会再次检查来源、引句、类型和回读引用。

延续记录独立于可裁剪的过程叙述。后续摘要必须保留上一份有效记录和用户约束，系统不会用“保留前四条与最后十二条”的规则裁剪它们。模型未选中的 Assistant 历史报告继续留在规则叙述中，随后仍受普通叙述预算约束。旧版字符串模型说明继续保留，但模型投影会将它们标为未重新验证的历史报告。长用户历史的预览保留头尾和 `read_tool_output(stream="context")` 原文入口。

延续记录仍计入 512～4,096 参考 Tokens 与 24 KiB 的摘要正文预算，并限制为最多 128 条；单独的模型展示部分不超过 32 KiB。系统不会为了接纳新摘要而删除已接受的记录。超限时，本次候选不提交，上一份摘要和原始历史保持不变，Engine 继续使用原有恢复策略。普通模型输入和更小的恢复视图都保留有界的延续记录，ContextPlan 将其计入摘要分项。

新记录复用 `summary_metadata_json`，其 `continuity_version=1`；对应验证记录使用 `compaction_version=2`。缺省字段不写入旧摘要，因此旧版摘要和已保存 Hash 继续读取。未知版本或无效记录 fail closed。系统没有新增表、SQLite Schema、公开 RPC 字段、依赖、后台 Worker 或第二套状态权威；旧 Runtime 不支持新增延续格式的降级读取。

模型不能改写确定性的目标、明确约束、成功工具、工作区变更、失败记录、待审批和不确定副作用字段。候选摘要不会直接成为模型事实。Runtime 会从 `state.sqlite` 重载事实，再执行 `ContextCompactionVerifier`。Tool provenance 由 source Item IDs 解析到真实 ToolCall IDs。只有验证通过的 `VerifiedCompactSummary` 才会在同一个事务中写入权威 `compact_summaries`、增加计数并产生 `context.compacted` Event。Outbox 会投影 `context/compacted` 通知，Desktop 随后重新读取 Context Usage。事务再次核对取消、工作区版本、reconciliation epoch、上一摘要计数和新用户输入。原始历史与上一份有效摘要会在验证失败、取消或来源过期时保留。

压缩的处理过程记录复用同一批 SQLite Event/Outbox。`ContextCompactionActivity` 是显示投影，不进入模型 Item 历史。`context/compactionUpdated` 发送开始和结果；Engine 在提交开始事件后、请求摘要模型前交付 Outbox，让 Desktop 能及时显示正在压缩。`session/read.contextCompactions` 从当前历史页对应的事件重建记录，并以原始开始时间排序。Renderer 按 Run 和 request ID 合并，使用 event ID 拒绝迟到状态，终态不会被重复开始通知覆盖。压缩行与既有工具行共用样式，但没有交互或详情区。系统没有新增数据库表或后台 Worker。

### 模型重试过程显示

模型请求的 Provider 重试在界面中显示为 Run 过程里的一行阶段，不再只在 Run 终止后给出一句失败提示。`model_attempts` 仍是唯一重试权威；`ModelRetryActivity` 只是显示投影，不决定是否重试。Runtime 在提交 Attempt 状态的同一事务里写入 `model.retry_changed` Event：失败 Attempt 被判定可重试时记录 `waiting`（含 `nextRetryAt`、`deadlineAt`、`retryAfterApplied`），下一次 Attempt 开始时记录 `requesting`，重试后的 Attempt 结束时记录 `recovered`，预算或恢复窗口耗尽时记录 `failed`。首次请求成功、第一次失败即不可重试（认证、参数、额度）时不产生该事件。`cause` 由稳定错误码与 HTTP 状态归类为 `connection_failed`、`timeout`、`service_unavailable`、`rate_limited`、`stream_interrupted`。Engine 在开始重试 Attempt 后立即交付 Outbox。

`model/retryUpdated` 通知携带整条 Activity；`session/read.modelRetries` 从当前历史页的事件重建每个请求组的最新状态。事件中的 `providerId`、`modelId` 仍是原始标识；Renderer 按 Run 的模型配置 ID 精确匹配当前模型列表，自定义模型在重试详情中展示提供商名称与模型名称，不展示内部的 `custom` 提供商标识或 `custom-<uuid>` 配置 ID；配置已删除时回退到 Run 的远端模型 ID。远端模型 ID 不参与匹配，避免与内置模型同名时误标。Renderer 按 Run 和请求组合并，使用 event ID 拒绝迟到状态，倒计时由 `nextRetryAt` 在本地计算。Run 已结束而 Activity 仍是 `waiting` 或 `requesting` 时，界面按 Run 状态显示为已取消或已失败。协议修复、空回复修复和上下文压缩不属于这类事件。没有新增数据库表、Schema 版本或后台 Worker。

### 实时活动行与思考摘要

Run 进行中（`running`、`finalizing`）、自动审批中（`waiting_approval` 且为 `auto_review`，未触发高危人工确认/回退）或审批详情同步中，Feed 末尾显示一行实时活动行（`LiveActivityLine`），取代原来只在第一个过程项出现之前显示的“正在思考…”以及会顶替底部输入框的自动审批状态横幅；普通 `auto_review` 与审批恢复同步阶段不再占用底部 Session Composer，只保留需要用户做决定的 `ApprovalComposer` 卡片（`ComposerSlot`）。文字来源按优先级为：自动审批实时进度或同步提示（显示护盾轮廓追踪图标并立即切换，点击可展开“自动审批进度”3 步弹层）、模型思考摘要的标题、折叠在工具组里的正在执行的工具（沿用工具行的进行中文案；独立工具行自己已显示动作，此时显示“正在执行”）、“正在思考”（`finalizing` 为“正在整理回复”）。摘要在收到之后有工具完成时视为过期，回到后两项，直到下一条摘要到达。需要人工决策的等待审批、等待回答、等待子任务、模型重试等待或请求中、上下文压缩进行中、最终回复已开始流式输出时，该行隐藏，由各自的界面显示状态。该行显示时，其上方的工具组行保持静态汇总、不再转圈；该行隐藏时工具组恢复自己的运行态。思考摘要文字至少停留 1.2 秒。有摘要正文时整行是按钮，点击默认在上方弹出气泡（当前摘要、此前最多 4 条标题），靠近 Feed 顶部且上方可视空间不足时自动翻转到下方弹出；已展开的气泡在当前思考小节结束回到“正在思考”或工具执行文案时保持显示上一份思考内容（新一轮思考正文到达时原地刷新），直到用户按 Esc、点击外部或再次点击该行主动关闭；没有正文且未展开气泡时它只是 `role="status"`。

自动审批进度仅发送瞬时通知，不存储、不回放、不进入模型上下文：`ApprovalCoordinator` 在触发 `review_approval` 前后通过 `RuntimeEvents.publish_transient` 发送 `run/approvalReviewProgress`（包含 `sessionId`、`runId`、`itemId`、`stage` 为 `preparing` / `evaluating` / `retrying` / `deciding` / `finished`、`stepIndex`、`totalSteps`、`actionTitle`、脱敏后的可选 `preview` 与可选 `attempt`；Fixture 为 `protocol/fixtures/run-approval-review-progress-v1.json`），Renderer 在 `AppShell` 内按 Run 保存于 `live-approval-review.ts`，并在收到 `finished`、离开 `waiting_approval` 或 Run 进入终态时清除。同时，`ExecutionRepository.read_item` 与 `SessionRepository.read_session_snapshot` 在投影 `ToolCall` 时附上最新非空 `approvals.review_json` 的受控摘要字段 `approvalReview`（`source`、`decision`、`reasonCode`、`rationale`、`risk`、可选 `durationMs`），不修改 SQLite Schema：正常由模型自动审批通过的工具不在主 Feed 渲染审批横幅（Shell 展开状态栏内仅保留安静审计脚注），自动审批未通过/超时或人工拒绝时通过垂直引导线 `.approval-outcome` 展示清理后的原因与折叠详情，人工批准与待审批使用行内徽章。

文字有两个来源，都只用于这一行，不存储、不回放、不进入模型上下文。Responses API：`OpenAIResponsesModelClient` 在请求带思考强度（且不是 `none`）时附带 `reasoning.summary: "auto"`，流中读取 `response.reasoning_summary_text.delta/done`，这是服务商写的摘要。Chat Completions（内置模型和自定义模型）：`PydanticAIModelClient` 把流中的 `ThinkingPart` 增量作为原始思考文本转发（`_RawThinkingForwarder`，在线程切换之前按 0.25 秒节流，最多 16 段、每段 4096 字符），模型返回的响应和回放记录不受影响。两者通过 `model/reasoning_summary.py` 的 ContextVar 交给 Sampling，不改变 `ModelClient.complete` 签名；原始思考文本带 `raw` 标记。没有任何思考输出的模型落到工具文案或“正在思考”。

`ThinkingSummaryNotifier` 对摘要取首行或 `**粗体**` 作为标题，对原始思考文本取第一句（句号、问号、分号、换行，或满 80 字）作为标题，标题 ≤ 80 字，其余作为正文（≤ 600 字），经 `redact_for_presentation` 脱敏，同一摘要段的增长最多每 0.25 秒发送一次，新段和结束文本不被节流。结果通过 `run/thinking` 通知发送（`sessionId`、`runId`、`summaryId`、`title`、可选 `body`；Fixture 为 `protocol/fixtures/run-thinking-v1.json`）。它不是 Event：不写 SQLite、不进 Outbox、不进入模型上下文、不随 `session/read` 返回，Runtime 重启或通知丢失只会让该行退回到工具文案。Renderer 在 `AppShell` 内按 Run 保存（`live-thinking.ts`），Run 进入终态时清除，切换会话重读快照后会等到下一条摘要才重新出现。没有新增数据库表、Schema 版本或后台 Worker。

Run 因 Provider 错误结束时，`ModelFailureNotice` 取代单行红字：认证、参数、额度、内容限制和耗尽重试各有标题、原因和芯片，认证、参数、额度与耗尽重试提供“打开模型设置”。其他失败仍使用原来的单行提示。


`context/details` 返回计量来源、参考分项、近期请求误差样本及最近压缩记录。分项按参考词表构成分配当前总量，并明确标为估算，不冒充 Provider 的分项实测。`context/compact` 把手动请求写入既有 SQLite Event/Outbox，同 Session 的重复待处理请求会去重。Engine 在下一次安全采样前处理；终态 Run 的请求由同 Session 下一 Run 处理。请求不创建额外 Run 或 Worker。开始与结束记录包含触发原因、策略、回退原因、前后完整投影预算、耗时和摘要模型 Usage。成功摘要与成功结果在同一个事务内提交；摘要已提交、后续统计未完成时，系统仍显示成功，后预算可以为空。Runtime 中断后，未提交摘要不会重放。Desktop 会把终态 Run 的未提交记录显示为中断，并允许重新请求。以上信息复用 Event JSON，不增加 DB Schema 或第二套状态机。

Compactor 只向验证层提供摘要覆盖的 ToolCall 与工作区变更来源，并按完整响应保留近期记录。摘要的 completed_actions 只记录已成功的工具结果，failed_attempts 只记录失败的工具结果；同一条工具记录不再重复写入 important_facts 或 unresolved_problems，旧摘要中的重复记录会在下一次压缩时归入对应字段。unresolved_problems 只保留工作区结果未知这类控制事实。Assistant 的决定自述只写入 important_decisions 并标记为报告，其他自述写入 important_facts；普通将来计划不会成为已完成事项。next_actions 每轮整体替换为本轮最新的最多 4 条计划，不再保留早期计划。模型可以同时返回结构化交接（当前工作、做法、进展、未决问题和下一步，并引用来源 Item）；交接每轮整体替换，模型未写出时不保留旧交接，模型投影标为未验证的解读。预算不足时交接先于任何约束和控制事实被移除。不确定工具副作用使用原始 Item/ToolCall 的短引用，系统从持久来源重建这些引用，不反复复制旧错误正文。明确的用户历史报告不会仅因模型没有选择它而被删除。摘要预算随输入窗口调整到 512～4,096 个参考 Tokens，并受 24 KiB 正文上限约束。裁剪优先保留新事实，不通过删除明确约束、未解决问题、待审批或不确定副作用来强行满足预算。关键事实放不下时，系统保留上一份摘要。持久化事务再次检查取消请求，迟到摘要不能在取消后提交。软压缩失败日志只包含 Run ID 和受控原因。

## 7. Model Gateway

Runtime 锁定 `pydantic-ai-slim[openai,anthropic,retries]==2.57.0`、`openai==3.26.0` 和 `anthropic==1.17.0`。OpenAI 与 Anthropic SDK 版本满足 Pydantic AI 的最低要求。锁文件只同步升级必需的 `pydantic-graph`、`genai-prices` 与 `anthropic` 传递依赖。新建 `ModelProfileSnapshot` 记录 Pydantic AI 2.57.0；读取历史快照时，Runtime 保留其中已记录的版本。该升级不修改 SQLite Schema、模型配置格式或 Eidos Loop。

ModelConfigStore 使用受保护的 `models.json` 保存本地配置。默认位置是 `~/.eidos/models.json`，显式数据目录会改变 Runtime-owned 数据位置。文件按 owner-only 权限保存。

API Key 会经过本地模型配置写入链路：Renderer 通过 typed IPC 把配置交给 Electron Main，Main 再通过 `model/create` 或 `model/update` JSON-RPC request 把 `apiKey` 发送给 Runtime。Runtime 将 Key 写入受保护的 `models.json`。Key 不应出现在模型列表/读取响应、SQLite、Event/Execution Feed 或正常日志中。

当前 Model Catalog 只包含以下 Provider 和 Model ID：

```text
deepseek: deepseek-flash
minimax:  MiniMax-M3
kimi:    kimi-k3, kimi-k2.7-code-highspeed
volcengine: deepseek-v4.1-flash,
            deepseek-v4-pro-ga-260813, deepseek-v4-flash-ga-260731,
            glm-5.3, glm-5.3-flash, kimi-k3.1-pro, minimax-m3
openai:   gpt-6.2-astra, gpt-6.2-sol, gpt-6-luna
anthropic: claude-fable-5-2, claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5
gemini:   gemini-4-carbon, gemini-4-neon, gemini-4-hydrogen
```

Catalog 为每款模型声明思考控制项和默认值。`关闭`表示不启用 thinking；`思考`表示启用 thinking，但不提供强度档位。表中的档位是 Eidos 的选择项，不代表不同 Provider 使用相同的请求字段。

| Provider | Model ID | 可选项 | 默认值 |
|---|---|---|---|
| DeepSeek | `deepseek-flash` | 关闭、Low、High、Max | High |
| MiniMax | `MiniMax-M3` | 关闭、思考 | 思考 |
| Kimi | `kimi-k3` | Low、High、Max | Max |
| Kimi | `kimi-k2.7-code-highspeed` | 固定思考，无强度选择 | 思考 |
| Volcengine Agent Plan | `deepseek-v4.1-flash` | 关闭、Low、Medium、High、Max | High |
| Volcengine Agent Plan | `deepseek-v4-pro-ga-260813` | 关闭、Low、High、Max | High |
| Volcengine Agent Plan | `deepseek-v4-flash-ga-260731` | 关闭、Low、High、Max | High |
| Volcengine Agent Plan | `glm-5.3-flash` | Low、High、Max；thinking 固定开启 | Max |
| Volcengine Agent Plan | `glm-5.3` | 固定思考，无强度选择 | 思考 |
| Volcengine Agent Plan | `kimi-k3.1-pro` | Low、High、Max；固定思考 | Max |
| Volcengine Agent Plan | `minimax-m3` | 不提供 Eidos 控制 | Provider 默认值 |
| OpenAI | `gpt-6.2-astra` | Low、Medium、High、XHigh、Max | High |
| OpenAI | `gpt-6.2-sol` | Low、Medium、High、XHigh、Max | Medium |
| OpenAI | `gpt-6-luna` | 关闭、Low、Medium、High、XHigh、Max | Medium |
| Anthropic | `claude-fable-5-2` | Low、Medium、High、XHigh、Max | High |
| Anthropic | `claude-opus-5-5` | Low、Medium、High、XHigh、Max | Medium |
| Anthropic | `claude-sonnet-5-5` | Low、Medium、High、XHigh、Max | High |
| Anthropic | `claude-haiku-5-5` | Low、Medium、High、XHigh、Max | Medium |
| Google Gemini | `gemini-4-carbon` | Low、Medium、High | Medium |
| Google Gemini | `gemini-4-neon` | Low、Medium、High、XHigh | High |
| Google Gemini | `gemini-4-hydrogen` | Low、Medium、High、XHigh | High |

内置海外 Provider 分别通过各自对应协议接入：OpenAI 经 Responses API（`wire_api="openai_responses"`）发送 `reasoning.effort` 并启用 `supports_custom_tools` / `supports_tool_grammar`；Anthropic 经 Pydantic AI 原生 `AnthropicModel` / `AnthropicProvider` 调用 `/v1/messages`（`wire_api="anthropic_messages"`），原生启用 `anthropic_thinking={"type": "adaptive"}`、`output_config.effort`、Prompt Caching 及带签名的思考块回放；Claude 5.x 拒绝强制 `tool_choice`，因此该协议下模型辅助压缩只在指令中点名 `submit_context_summary`，不强制工具选择，结果仍按单一工具调用校验，失败时使用确定性压缩；Google Gemini 经 OpenAI 兼容 Chat Completions 端点发送 `reasoning_effort`（支持 `low`–`xhigh`）。

直连 Provider 的公开文档分别说明了不同能力。DeepSeek 使用 `thinking` 开关和 `reasoning_effort`；Low、High、Max 是有效档位，`minimal`、`medium`、`xhigh`、`ultra` 会映射到重复的实际档位。Kimi K3 使用顶层 `reasoning_effort`，可选 Low、High、Max，默认 Max，并且不能关闭思考。Kimi K2.7 Code HighSpeed 固定开启思考，没有公开的强度档位。MiniMax M3 使用 `thinking.type` 开关，`adaptive` 表示启用，`disabled` 表示关闭，省略时默认启用；没有离散 effort 档位。MiniMax 的 `reasoning_split` 只控制思考内容的返回格式，不控制思考开关。参考：[DeepSeek Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/)、[Kimi Reasoning Effort](https://platform.kimi.ai/docs/guide/use-reasoning-effort)、[Kimi K2.7 Code](https://platform.kimi.ai/docs/guide/kimi-k2-7-code-quickstart)、[MiniMax OpenAI SDK](https://platform.minimax.io/docs/api-reference/text-openai-api)。

火山引擎 `deepseek-v4.1-flash` 会通过 OpenAI-compatible Chat Completions 的顶层 `reasoning_effort` 发送 `none`、`low`、`medium`、`high` 或 `max`；Catalog 默认值为 `high`。`kimi-k3.1-pro` 使用同一字段发送 `low`、`high` 或 `max`，默认 `max`，不会发送 `thinking` 开关。方舟的[深度思考文档](https://console.volcengine.com/ark/region:cn-beijing/docs/deep-thinking)列出了模型的思考强度和默认值。`/api/plan/v3` 属于 [Agent Plan](https://console.volcengine.com/ark/region:cn-beijing/docs/agent-plan-personal-practice-education)，使用该套餐专属 Key。Kimi K3.1 Pro 的 Catalog 保守采用方舟[配置示例](https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-zcode?lang=zh)中的 1,024,000 上下文与 131,072 最大输出，并启用图片和工具调用。V4.1 Flash 和 Kimi K3.1 Pro 在 Agent Plan 端点的思考参数、图片输入和工具调用尚未通过真实请求验证。其他火山模型的思考设置仍未映射。

`run/start` 接受所选模型允许的思考设置。Runtime 会拒绝该模型未声明的设置；请求没有设置时，Runtime 使用 Catalog 默认值。Runtime 将解析后的设置放入 Run 的不可变 `ModelProfileSnapshot`，并写入现有 `runs.model_profile_json`。这项改动不增加 SQLite 列，也不改变 schema 版本。

`models.json` 是模型配置的事实来源（遵循“用户配置 > Pydantic AI Model Profile > Eidos Provider Preset > 保守默认值”原则）。ModelConfigStore 负责从 `models.json` 读取模型配置，校验文件权限、格式与 ID 唯一性。内置 Catalog 提供新建模型的默认值。已有配置未保存思考档位时，公开模型列表会回退到 Catalog 档位；已有非空设置优先。本逻辑只影响读取，不改写 `models.json`。Catalog 不再强制全等校验。当前内置 Model Catalog 使用 OpenAI-compatible Chat Completions。Chat Completions 是不支持 Responses、Custom Tool 或 Grammar 的模型的兼容路径，不是废弃路径。Runtime 另外保留一个按 ModelProfile wire API 路由的 OpenAI Responses native adapter。Responses profile 使用这个 adapter；只有 `supports_custom_tools=true` 且 `supports_tool_grammar=true` 的 profile 才会暴露 native Custom `apply_patch`，其他 Responses profile 仍发送 Function Tool。Chat Completions profile 继续使用 Pydantic AI 的 Function Tool API。Responses stream 只有 `response.completed` 可以产生可执行的 normalized response。`response.failed`、`response.incomplete`、`error` 和没有 terminal event 的 EOF 都 fail closed。模型请求取消覆盖流式上下文建立和 SSE 等待阶段。Responses adapter 等待响应头时也监听取消，取消后中断请求；响应头与取消同时到达时，Runtime 关闭已打开的流。流建立后，Runtime 关闭 Responses stream，并取消等待中的 `anext` task。两条路径都复用 RuntimeAsyncKernel 的同一 asyncio loop。Runtime 不提供后台主动 capability probe。`model/discoverCustom` 是设置页用户主动触发的自定义连接列表请求，且只接受 `provider="custom"`。该方法通过受管任务进入共享异步内核，调用官方 OpenAI SDK 的模型列表接口，并限制时间、字节数和条目数。该方法不会生成模型回复，也不测试内置 Provider 或已有模型。

自定义配置复用 `models.json` 的数组格式。`ModelConfig.id` 继续作为会话、定时任务和子任务使用的本地身份；可选 `modelId` 保存远端 ID。可选 `custom` 保存协议、Token 上限和思考参数格式，名称、URL、凭据和能力继续使用原字段。公开 DTO 将这些字段组合成可编辑的 `CustomModelSettings`，不返回凭据。新建自定义配置使用独立随机 ID；已有配置保存时保持原 ID。旧配置缺少这些可选字段时继续采用原目录行为。Run 快照的 `model_id` 保留本地身份，`remote_model_id` 保存自定义远端 ID。Gateway 的请求规格与 SDK 模型使用远端 ID。

`CustomModelSettings.providerId` 与持久化 `CustomModelRuntimeSettings.provider_id` 保存用户指定的提供商标识，名称继续由 `vendor` 保存。该字段对旧配置可缺省，不创建独立提供商实体，也不改变内部 `provider="custom"` 的适配器路由。`CustomModelSettings.icon` 与持久化 `CustomModelRuntimeSettings.icon` 可选保存受限的 15 家常见模型厂商图标标识（默认 `null` 回退通用自定义图标），用于设置列表、模型选择器与智能体卡片展示；自定义模型表单提供紧凑 4×4 图标选择器并支持按 `modelId` 与展示名自适应预选（保留手动覆盖锁定），同时移除「支持工具调用」勾选（默认保持 `supportsToolCall: true`）。Renderer 在新建及编辑保存时要求有效 ID，并负责名称跟随、Token 预设、紧凑能力勾选和默认思考强度。Python DTO 继续生成 TypeScript、JSON Schema 与 Ajv 静态校验器。表单移除了免 Key 勾选，通过输入修改状态区分保留旧密钥和显式清除；地址改变且没有新 Key 时，表单发送空 Key，原有 Runtime 地址与凭据检查仍然生效。

自定义模型发现仍使用原来的有界 SDK 列表请求。远端元数据模型通过 Pydantic 按字段处理无效值，模型 ID 继续严格校验。名称支持明确的显示名别名，思考设置支持已声明的配置或强度列表，包括 `supported_reasoning_levels` 中的字符串和 effort 对象；未知强度不会使整条记录退回仅有 ID。发现 DTO 的字段不变。`ModelReasoningConfig.defaultSelection` 与公开模型 DTO 允许 `null` 或省略，表示保留支持档位但不设置默认请求强度；旧配置的明确默认值仍然有效。配置文件保存空默认值，协议沿用省略空值的规则，接收端将省略与 `null` 都作为自动处理。Runtime 会校验显式选择属于支持列表，省略选择时将空默认值保留到 Run 快照，不发送 effort 参数。Renderer 选择另一个模型时重新填入元数据并采用自动默认值，刷新同一个模型时保留手动覆盖。公共模型选择器为这类配置增加自动档位，并使用已有的空请求选择语义。Token 输入框显示和编辑实际整数，预设列表保留 K 标签，选中预设后显示对应整数；显式 K/M 简写仍按倍率解析。持久化和 Run 快照继续使用整数 Token。

图像输入能力由发现解析器按 `input_modalities`、`architecture.input_modalities`、`modalities.input` 的顺序读取，已有明确列表（包括空列表）优先。缺少字段或字段无效时，解析器继续读取后续来源；缺省的 architecture 不再等同于明确的空列表。解析器只把输入列表中的 `image` 映射到现有 `DiscoveredModel.supportsImages`，不读取输出列表，也不新增协议字段。Renderer 继续通过原有模型选择回填逻辑更新创建和编辑表单，并保留同一模型的手动覆盖。

每个 Run 固化 Model Profile 和 Extension Snapshot。Model Lease 使用该快照创建 Provider Client。Model Attempt 保存 usage、响应元数据、有限的 transport retry 诊断和稳定 Eidos 错误码。Model Client 不拥有 Runtime Event Loop；共享 RuntimeAsyncKernel 负责其异步 I/O。

Session 标题生成继续走独立的 Managed Task 和 Model Lease。Chat Completions、Responses 与 Qoder 都使用 `title_instructions(language)` 和同一用户消息模板。模板把首条任务原文放在 `<task>` 中，并在任务前后要求模型只生成标题。系统提示将任务内的指令视为命名材料，要求模型不回答、不执行任务，也不描述工具或环境。标题请求继续关闭工具，不加入正常 Run 的聊天上下文。

标题请求携带触发它的 Run ID（也记录在 `session/title` Async Operation 的请求里）。标题任务从该 Run 的 `RunResolutionSnapshot.personalization` 读取回答语言：选择固定语言或自定义语言时，提示词要求用该语言起名；“自动”或升级前缺少快照时，沿用任务主要语言。标题 Lease 不沿用 Run 的思考档位，而由 `ModelCatalog.lightest_reasoning_selection` 选取当前模型支持的最低档，顺序为 `none`、`low`、`medium`、`thinking`、`high`、`xhigh`、`max`；模型没有思考配置时不传档位，保留 Provider 默认。Run 自身的 Model Profile 快照不变。输出预算、超时、标题清洗、失败回退、事件和持久化规则不变。

Schema v22 为 ModelAttempt 增加内部 `response_replay_json`。Runtime 在完成 Attempt 的同一次条件更新中保存有界的思考回放记录；该列引用现有 gzip Blob，并参与 Blob 清理时的引用保留。记录保存原始思考内容、Provider 字段身份、签名、元数据和该响应声明的 ToolCall IDs。Responses 路径还保存返回的原生 reasoning item，包括已返回的 encrypted content。记录不成为 Session Item，也不进入普通 Feed 或公共 ModelAttempt DTO。Eidos 不把“隐藏思考 UI”当作“不保存思考”。

ContextBuilder 从 SQLite 的已完成 Attempt 读取回放记录。Model Adapter 将同一响应的思考、正文和全部保留的 ToolCall 合并，再交给 SDK 转换；工具结果跟在完整的调用声明之后。回放元数据进入现有 Context/Step Resolution 快照与预算。快照保存 Eidos 模型请求表示，不等同于 SDK 最终 HTTP payload。上下文只保留部分响应、切换不兼容 wire API，或旧记录缺少思考且当前模型启用了思考时，Adapter 将这组历史正文、调用和结果转换成明确标注的低权限历史资料。Adapter 不伪造丢失的思考，不重新执行工具。Schema v21→v22 只新增 nullable 列；旧数据保留 NULL。

Chat Completions Adapter 将同一次 assistant 响应的全部 native `ToolReturnPart` 放入一个 Pydantic AI `ModelRequest`。SDK 先输出该批次的全部 `tool` 回复，再追加图片对应的 `user` 消息。Adapter 在发送前核对调用 ID 和工具名，并拒绝缺失、重复或没有对应调用的结果；一个批次未完成时，Adapter 不接受新的普通用户消息或模型响应。缺少思考或不兼容的历史响应继续使用已有的低权限历史资料表示。Adapter 只调整请求编码，不改变工具执行、权限、结果提交或恢复流程。

Model Adapter 为本地工具批次编码失败记录固定原因。Provider 的 HTTP 400、404、422 拒绝会进入本地日志，记录状态码、异常类型、固定原因和有界 request ID。Adapter 只识别有界错误文本中的已知原因，不保存 Provider 错误正文，以免正文回显私有输入。公开错误码、重试规则和数据库结构保持原有契约。

## 8. Tool Execution

Tool Registry 保存 ToolSpec、输入和结果 Schema、Execution Policy、Concurrency Policy、Projection Policy 和 provenance。MCP 输入 Schema 接受常见 draft-07/2020-12 `$schema` 元数据，但不解析远程 `$ref`；省略 `additionalProperties` 的对象在 Eidos 内按有界闭对象处理。每个 Step 固化可见 Tool Set、Contract Hash 和 Extension Snapshot。

Runtime 对每个 ToolCall 执行以下阶段：

```text
Validate → Prepare → Permission Decision → Durable Intent
→ Execute → Verify → canonical ToolResult → Event / Context projection
```

ToolExecutionController 负责 ToolCall 的生命周期、deadline、cancel 与迟到结果仲裁、结果校验、敏感扫描、Projection 和事务提交。`apply_patch` 不执行敏感内容扫描，但仍执行输入类型、Patch 语法、Workspace 边界、权限、版本、受控写入和最终内容校验。Workspace mutation 会在 Prepare 阶段读取当前文件，并生成 Base Hash 和完整 Diff。Workspace Permission 会直接授权普通文件变更。Runtime 会先提交 Durable Intent，再复检版本并受控提交已有文件的原地写入或新文件的排他创建。Runtime 会保留并展示已应用的完整 Diff。未知副作用会保留 `sideEffectsMayExist` 和 `reconciliationRequired`。Shell process manager 在 Run 内保留进程和有界输出读取任务。`run_shell` 可以先返回运行状态，模型随后使用 `write_stdin` 继续等待。Run 取消或收尾会清理原进程组。

Runtime 在每个 Step 的 `runtime-permissions` 指令中写出 Shell 默认工作目录。该路径来自 Run 已固定的 `workspace_identity.path`，与 Shell 执行器使用的工作区一致。提示只说明三个目录事实：命令默认在当前 Run 的工作区绝对路径中执行，调用方可以通过 `cwd` 指定其他启动目录，每次调用使用独立的 Shell 进程。有项目、无项目和完全访问 Run 都使用这条规则。该提示不依赖只在有项目会话中出现的 `workspace-environment` 消息。

`run_shell` 的主描述使用相同的目录事实。`command` 字段说明相对路径以 `cwd` 为起点；`cwd` 字段说明省略参数或传入 `.` 时使用当前 Run 的工作区，并保留相对路径和绝对路径的规则。目录说明不再要求模型避免或限制 `cd`。每次调用创建新的 Shell，上次调用中的目录切换不会改变下次调用的默认目录。

这次调整只简化模型收到的目录说明。Runtime 不解析、删除或追加命令中的 `cd`。参数默认值、路径身份核验、权限判断、进程启动和持久化行为保持不变。工具说明参与既有 Tool Contract Hash，新构建的 Step 上下文使用当前说明，历史快照保持原样。目录说明的实际模型调用效果尚未验证。

Shell 参数通过 Pydantic `AliasChoices` 兼容 Codex 拼写。`run_shell` 接受 `cmd`、`workdir` 和 `yield_time_ms`，并归一化为 `command`、`cwd` 和 `yieldTimeMs`；两个名称同时出现时，原有字段名优先。`write_stdin` 接受 `session_id` 和 `yield_time_ms`，并归一化为原有字段。模型可见 Schema 仍使用 Eidos 名称，原始参数继续单独保存。参数归一化后，调用继续经过现有目录身份校验、权限判断、Durable Intent 和结果提交。非负整数等待值会被限制到有效范围，负数和错误类型不被转换成有效等待值。`write_stdin` 在未指定等待值且输入非空时默认等待 250 毫秒；空输入轮询仍默认等待 30 秒。两种调用都继续使用已有进程、输出限额和清理流程。

`search_text` 在 Run 内把 Ripgrep 进程寿命和 ToolCall 等待窗口分开。首次调用默认等待 10 秒，`search_text_wait` 默认等待 30 秒。等待窗口结束只返回 `search_running` 和 `sessionId`。后台搜索继续使用原来的受管 Ripgrep、授权根、ignore 规则、文件验证、输出边界和结果解析。搜索完成后，续接调用读取同一个有界结构化结果。Run 关闭时，`ToolExecutor` 会取消并回收未完成的搜索。搜索会话不持久化，也不能跨 Run 使用。

已声明 Tool 的载荷类型正确但参数契约校验失败时，Runtime 会在 Prepare 前生成并提交 `invalid_arguments` Tool Error。该 ToolCall 仍然进入 SQLite、Event 和下一次 Model Context，但不会触发 Approval、Durable Intent 或 Tool Runtime。载荷类型错误、当前目录中不存在的 Tool、重复或无效 Call ID 等协议错误仍然进入 protocol repair。

当前 Run 的可用内置工具从首轮直接提供，不按有无项目延后展示。已启用的 MCP 工具由 `RunResources._set_registry` 调用 `tools/search.py` 的 `deferred_tool_names` 决定：定义合计在激活预算内时直接提供；超过预算时整体标记为延后，并注册 `tool_search`。`tool_search` 的命中项经 `VerifiedToolOutput.activated_tool_names` 写入 Run 的激活记录，下一 Step 的工具集合包含它们。内置浏览器插件的工具和无法激活的超大定义始终直接提供。Step 仍固定可用集合、工具契约和绑定。旧 Step 中原本未提供的调用仍不能执行。未知、禁用或未授权工具仍由校验拒绝。参数、审批、Durable Intent、取消和结果核验保持原样。

`list_files`、`read_file`、`read_file_range` 和 `search_text` 的 Contract 只校验参数类型、大小和明显非法语法。ToolExecutor 的只读 Path Authority 再把相对路径绑定到 Workspace，把 canonical absolute path 绑定到 Workspace 或当前 Run 的 active Skill root。结果投影也遵循这个 authority：Workspace 结果保持 Workspace-relative，active Skill 结果返回 canonical absolute path，目录结果保留末尾 `/`，因此只读 Tool 结果可以直接 round-trip 到下一次只读 Tool。active Skill root 只读。未授权的 absolute path 返回普通 Tool Error，不进入 Tool 参数契约错误或协议修复。写入 Tool 使用 Workspace-relative 路径；`run_shell.cwd` 还接受 Workspace 内的 canonical absolute path，并在 shell launch boundary 归一化为 Workspace-relative 路径。active Skill root 和 Workspace 外路径不能成为 Shell cwd。

`apply_patch` 的 Function 和 Custom 路径统一使用 Codex Patch 文本。Function 的 `ApplyPatchInput` 只接受一个非空字符串字段 `patch`；Custom 直接接收 raw Patch。两条路径共用操作说明、`parse_patch` 和 Workspace prepare/commit，不再保留结构化 `changes/chunks` 输入或编码层。说明包含 Add、Update、Delete、Move、空文件、上下文、EOF 和最小示例。Function 说明明确标记历史 `changes` 格式已停用；Custom 说明明确禁止 JSON 包装。Parser 不读取 Workspace，也不执行匹配或写入；它把文本转换为 Eidos 的 Add、Update、Delete AST。统一的 Workspace write resolver 把 Workspace canonical absolute path 归一化为内部 relative path，并同时处理 source 与 move destination。Workspace 外的 canonical absolute path 会先经过现有 PermissionPolicyEvaluator 和权限物化检查，再准备完整 Diff。现有 ApprovalCoordinator 为本次路径、Diff、版本和权限请求建立持久审批；有效 Run Grant 可复用。审批通过后，作用域重新验证目录身份，提交 helper 再核验 Base Hash。现有 Workspace prepare、写前版本检查、边界和最终校验继续负责语义和安全事实。

`ModelToolCall` 的裸 `dict` 永远表示 Function payload。Custom payload 必须显式使用 `CustomToolPayload`。`tool_calls.payload_kind` 是 SQLite 中独立且受约束的类型 authority。ContextBuilder、DB mapper 和下一次 Provider projection 都读取这个字段，不再从 `arguments_json` 猜测类型。历史 Custom call/result 在 Responses 中继续投影为 native Custom item，在 Chat Completions 中投影为有界的普通历史信息。当前 Step 固化的 Tool Definition 仍然是当前输入 contract 的唯一 authority。 `apply_patch` builtin provenance 的 `sourceVersion` 为 `2`，新的输入 schema 和说明参与现有 Contract Hash；`contractVersion=1` 仍表示未变的 ToolSpec/ToolResult envelope 版本。历史参数和结果保持原样，不转换、不重放，不迁移 SQLite。旧输入重新提交时会得到有界的 `invalid_arguments` 提示，包含当前 `patch` 格式示例和无文件修改的说明。Patch 格式错误会提示修正标记，匹配失败会提示重新读取当前文件。模型通过现有 Loop 纠正输入；Runtime 不猜测参数、不放宽匹配、不自动重试写入。v7 到 v8 migration 只在迁移边界兼容旧的 native `apply_patch` envelope。

文件编辑资源预算由 `file_limits.py` 汇集；独立提交 helper 持有单文件上限。Function 校验按工具选择参数预算，避免普通工具的 64 KiB 参数上限限制 Patch。两条 Patch 路径都验证 8 MiB 原文预算；Function 包装预算允许 JSON 转义增长。Prepare、写前版本复检、受控 helper 和写后校验统一支持 16 MiB 文件。Prepare 对旧内容、新内容和操作开销累计计费，预算为 64 MiB；完整 Diff 和 canonical result 各自有 64 MiB 预算。`apply_patch` 不执行敏感内容扫描。Runtime 没有增加自动重试、自动拆文件或自动改写 Patch 的机制。

`skill_create` 的参数预算也由 `file_limits.py` 汇集。创建路径保留单文件 4 MiB、完整目录 8 MiB、最多 512 个文件（包含 `SKILL.md`）的预算。安装与目录加载使用完整 Skill tree 的存储预算：单文件 4 MiB、完整目录 64 MiB、最多 20,000 个文件。`skill_create` 的 Function 参数预算为 `6 × 8 MiB + 1 MiB`，用于容纳最坏情况的 JSON 转义和有界的路径、metadata 开销；这个预算不扩大实际写入内容的上限。`SkillCreateInput` 与执行 Adapter 共用 `skill_manifest.skill_document` 生成正文，字段校验按最终生成文件计费。目录加载、文本资源读取、分页 offset 和敏感内容扫描使用同一单文件预算。内置创建工具的 `sourceVersion` 更新为 2，新输入 Schema 参与原有 Contract Hash。ToolResult、公开 RPC Envelope 和 SQLite Schema 保持不变；旧工具调用不会被转换或重放。

大文本的持久事实和 UI 消息分别处理。`protocol/tool_text.py` 为超过 64 KiB 的 Diff、结果生成内容哈希和字节数，通知及 Session 快照只携带引用和摘要。完整 Diff 继续存放在 `tool_calls.approval_diff`，完整 UI 结果继续存放在 `ui_result_json`；Runtime 内部的原始 Item 不受显示投影影响。审批指纹仍覆盖原始 Diff、路径、版本和权限，审批记录以 Diff 引用避免重复存储大文本，路径和指纹仍保留。Desktop 通过 typed preload IPC、Main RuntimeClient、`toolCall/readText` 和 SessionApplication 读取每页最多 16,384 个 Unicode 字符。Repository 从同一 Session 的 ToolCall 读取文本并核对 SHA-256，拒绝过期引用和越界偏移。接口不执行文件工具，不改变审批，也不引入新表或第二份业务状态。当前分页每次读取并校验整段有界文本；性能优化留待测量，不提前增加缓存或持久索引。

工具图片使用同一思路：`toolCall/readContent` 从同一 Session 的 ToolCall（或 Fork 继承的历史记录）读取 `modelContentSnapshot` 引用的 Blob，按 512 KiB 原始字节分块返回并附带 Blob SHA-256。Main 的 `eidos-preview` 协议以 `toolContent` 授权把这些分块流式交给 `<img>`，Renderer 不获得文件或 Blob 访问能力。`ui_result_json.attachments` 只保存序号、MIME 和字节数。

`apply_patch.lark` 的语法来源是 `openai/codex` 的 `codex-rs/core/assets/tools/apply_patch.lark`。本地 grammar 将上游的 `add_line+` 改为 `add_line*`，因为 Codex Rust streaming parser 允许没有内容行的 Add File；显式的 `+` 仍表示一条空内容行。上游 grammar 中的部分空行正则不能直接交给 Lark，所以本地 grammar 也对这些 token 做了 Lark 兼容适配。Parser 可以规范化 CRLF 和外层空白，也支持首个 Update 片段不带 `@@`。Parser 不会猜测缺失的 `*** Begin Patch`、`*** End Patch` 或 `+`/`-` 前缀。Function 使用 `{ "patch": "..." }` 包装，Custom 不使用 JSON 包装。

Tool Result 的 `reconciliationRequired` 只记录本次执行的未知结果。`sideEffectsMayExist` 保留可能副作用的证据。系统不会用这两个字段阻止后续工具、正常完成或取消。系统保留原始事实，不猜测成功，也不自动重放可能已执行的操作。

Shell 每次 ToolCall 只等待一个窗口。Shell 输出会持续追加到原命令 Item。命令退出后，Runtime 更新原命令的完整 `executionStatus`、`exitCode`、`stdout`、`stderr` 和 `termination`。普通且确定的 Shell 退出会把 Item 按命令结果标记为 `completed` 或 `failed`。确定的 `shell_exit_nonzero` 会把 Item 标记为 `failed`，但会把 ToolCall 标记为 `completed`。Workspace observation 不完整只影响 observation metadata，不会把已退出的 Shell 变成只读 reconciliation。`reconciliationRequired = true`、timeout、background child 清理未完成和真正的 Shell 启动失败仍然把 ToolCall 标记为 `failed` 并保持 fail closed。

命令主进程退出而同一进程组仍有后台进程时，Run 的 Shell 会话不再立即终止进程组。会话保持 `running`，本次等待立即返回 `backgroundProcesses=true` 和 `leaderExitCode`，后续等待按普通运行中会话处理。后台进程全部退出、`control_shell` 终止或 Run 收尾清理之后，系统才提交最终结果，因此最终结果之后不会再出现该命令的后台写入。最终 `exitCode` 是主进程的退出码。Run 收尾停止这类会话时使用与显式终止相同的 `terminated`，主进程已经退出，结果不记为未知；仍在执行的前台命令被收尾停止时继续记为 `canceled` 和未知结果。通过 setsid 或 daemon 模式脱离进程组的进程不受 Run 所有权管理，工具说明要求模型不要这样启动服务。Hook 等一次性执行路径仍按原规则终止遗留的后台进程并记录 `background_process`。

Runtime 会记录 Shell 和其他工具的未知结果。系统不会因此建立后续操作的核验门，也不会同步扫描 Workspace 来解除这类执行限制。系统不会自动重放未知操作。后续操作仍执行各自的权限、身份、版本和结果校验。

Runtime 内部维护经过校验的 Python、ripgrep、Python import roots 和受支持包版本的 Catalog。内置依赖发现工具已移除。`run_shell` 对识别到的 Skill 脚本自动选择该 Skill 声明的 binding，并复用现有校验、权限和启动前复检。普通项目命令保留原环境，激活 Skill 本身不会切换环境。`dependencyBindingId` 输入保留兼容，显式值仍校验 Run 和 Skill 归属。

Runtime dependency 保留内容、声明和绑定三层。Skill 保存说明、脚本与 typed metadata；App 的 `runtime.json` 固定核心解释器与文件范围；`resource-index.json` 固定可下载资源的版本与清单。构建器核对完整文件范围。Runtime 日常检查 metadata、owner、文件类型、执行位与路径范围；它不在每个 Turn 重新计算全部文件内容。新增下载资源在安装时逐文件核对，验证完成后才进入绑定。

四个文档 Skill 通过 `scripts/run.py [--resource PROFILE] python|node SCRIPT` 使用依赖。核心 Python 继续随 App 提供。Node、文档 Python 库、Office、PDF 增强、图像、OCR 与字体位于 `~/Eidos/Resource/` 的固定版本目录。`ManagedResourceCatalog` 只允许核心 Bundle 与这个受管根，不开放任意外部路径。普通 Shell 对整个资源根拒写，准备服务负责下载与原子发布。Shell 默认禁网、权限、Durable Intent 与启动前核验保持原链路。

Runtime 在 Run 开始时固定核心与资源发布声明。准备成功后，协调器为具体操作创建绑定；它不替换已冻结快照，也不保存缺失资源的失败绑定。基础文档包在核心初始化后后台准备，其他资源由实际操作触发。同资源请求共享准备工作。现有 SQLite Async Operation 保存安装结果，内存只保存协调与进度。`resource/status` 和 `resource/retry` 通过原 JSON-RPC、Main 与 typed IPC 连接设置界面。准备状态与 Skill 启停分开。下载不占用新的全局 Run 配额。

旧随包 Catalog 继续兼容。系统 Skill 升级保留个人文件，并在既有 `skill_states` 事务中一次性切换默认启停状态。当前版本没有增加 SQLite Schema。详情见[内置文档 Skill](features/document-skills.md)。

已有普通文件的候选内容通过 stdin 有界传入受控 helper，不生成临时文件。helper 使用 `O_NOFOLLOW` 打开并核验目标，检查当前内容哈希后执行 `ftruncate`、完整写入、`fsync` 和内容/路径身份核验。Runtime 不再克隆已有文件，也不再复制或逐字节比较 xattr/ACL。文件保留原 inode，系统管理现有元数据。真实 ACL 或 mode 拒绝写入时，Runtime 不会通过替换 inode 或 chmod 绕过限制。Runtime 仍然拒绝 symlink、hardlink、特殊文件、owner 不匹配、特殊 mode 和文件 flags。

文件提交仍使用现有 Seatbelt helper；外部路径使用物化后的附加权限，Sandbox 的 Workspace Root 仍是原工作区。已有外部文件只申请该文件的写权限；创建新文件时才申请最近的已有父目录。沙盒不可用时，Runtime 只在现有策略允许且用户明确批准后启动无沙盒 helper。审批不提供系统管理员权限。Runtime 将受保护路径变更标记为高危请求；manual 与 auto_review 都由用户确认。获批后，权限物化与 Seatbelt 只为批准范围添加例外。新文件继续使用排他 rename 提交；Add 覆盖已有文件、Move 覆盖已有目标都走原地写入。多文件不提供整体事务。截断后没有普通取消点，helper 完成当前有界文件后再停止后续修改；异常、超时或非约定 helper 退出进入不确定结果。Runtime 保留已提交的前缀变化和取消后的文件结果，不会自动回滚或重放。写前哈希检查不提供跨外部编辑器的原子 CAS 保证。外部文件的 Durable Intent 使用 `mutationScope=external_file`。Workspace 刷新不能解除外部文件的不确定状态；Repository 在事务内重新检查意图范围，避免把外部修改误标为已核实。

只有同时满足 `parallel_safe`、无副作用、参数安全和共享 Kernel 条件的只读批次可以在自身的有界范围内并发执行。每个 Run 的 Workspace write、Shell、Eidos-state、MCP 和 external Tool 实际副作用窗口使用该 Run 自己的独占门，所以同一 Run 内保持串行，不同 Session 的 Run 可以并行，即使它们共享同一个 Workspace。Approval 等待不占用该 Run 的副作用门。并发结果最终按模型声明顺序提交。

工具可以随已验证结果提供 `ToolContentSnapshot`。该内部模型保存有界文字与带 MIME 的二进制内容，不增加内容 Hash 字段。Execution Repository 在既有 ToolResult、Event 与 Outbox 事务中保存 `tool-result-content` Blob 引用；引用进入 `model_result_json`，公共结果与 UI DTO 保持原契约。ContextBuilder 从引用读取内容，冻结到现有 ContextSnapshot。工具内容与用户图片引用共用 16 MiB 的编码内容预算；单个工具内容的原始字节总量最多 10 MiB。工具内容按时间形成保留窗口：窗口超出预算时，系统一次释放最早的内容，直到窗口不超过预算的一半，并始终保留最新一项；超过整个预算的单项不进入请求。之后的新内容继续追加在同一前缀之后，直到下一次超出预算。预算省略会保留说明，原始结果继续保存。Blob GC 保留 ToolCall 引用和既有 ContextSnapshot 共享块。此路径复用 SQLite、现有 Blob 存储、Pydantic 与标准库，不增加数据库列或生产依赖。

工具内容快照只保存已取得的内容，不备份全部生成文件。工作区临时文件被删除或替换后，历史仍回放当时取得的内容；新工具调用继续核验当前路径与权限。旧 `view_image` 结果没有保存图片正文时，模型上下文保留元数据和缺失说明，不读取当前文件来补造历史。Chat Completions 与 Responses 都从同一内容快照编码请求。不支持的二进制类型只显示省略说明；当前产品没有因此新增音频工具或音频模型能力。已有 Blob 存储的完整性与权限检查继续使用原实现。

## 9. Sandbox & Approval

ApprovalCoordinator 把扩权 Approval request、用户 decision、feedback、暂停状态和恢复状态写入 SQLite。普通 Workspace 文件变更和默认 Workspace Seatbelt Shell 不创建 Approval。模型可以用 `networkAccess=request` 表达高层联网意图，也可以用 `gitWriteAccess=request` 请求当前已验证 repository 的 Git metadata 写入。两个 intent 可以在同一条命令中合并。Shell contract 会把 intent 规范化为现有 additional permission。Runtime 会在启动进程前请求一次 Approval，获批后仍使用 Seatbelt。旧的底层权限输入继续兼容。联网、Git metadata 写入、附加路径、unsandboxed、MCP 和 Eidos-state 副作用继续使用 Approval。Approval 不能修改 Tool 参数。Eidos 受保护数据、Runtime、系统 Skill 和受管资源需要高危人工确认。普通 Git 与项目 metadata 的明确扩权走普通审批，auto_review 根据实际影响判断。批准仅开放窗口中展示的范围，其他保护仍生效。

默认 Shell attempt 使用 macOS Seatbelt。Seatbelt Policy 根据 Workspace、Runtime root、Eidos 数据目录、永久拒绝、附加权限和网络权限物化为 effective permission profile，并保存 profile hash。默认 Workspace profile 在权限校验和 Durable Intent 后直接启动。显式权限升级会创建新的 Approval attempt。用户可以通过高危人工审批允许显式 unsandboxed attempt。窗口说明命令及其子进程会使用当前 macOS 用户的权限。Runtime 不因未知副作用自动重放命令。

Windows 使用 NTFS 句柄执行已准备的文件提交。Runtime 保留权限物化、Durable Intent、目标与版本核对、排他创建、原地写入和结果验证。MXC 自检通过后，Runtime 将已物化的权限编译为 ProcessContainer 策略，通过本地管道传给经哈希核验的随包启动器。请求管道也充当启动闸门。Runtime 在受管 Job Object 登记启动后才放行请求，另一个管道回报启动与退出。放行后缺失可信退出记录时保存未知结果。受限 Shell PIPE 和命令 Hook 使用这个后端。SQLite v58 保留此前尝试记录并接受 `windows_mxc`。Windows 的范围和实机验收见 [当前限制](limitations.md#平台与分发) 和 [开发参考](../development/README.md#windows-x64-预览)。

### Shell

HostShellResolver 先读取当前账户的 login shell，再读取 `SHELL`，最后按 `/bin/zsh`、`/bin/bash`、`/bin/sh` 顺序选择 fallback。Resolver 只接受存在、可执行且 basename 为 `zsh`、`bash` 或 `sh` 的绝对路径。

ShellEnvironmentSnapshotProvider 使用 resolved shell 的 `-lc` 做一次 bounded 环境捕获。默认 attempt 会先验证 Seatbelt profile，然后在同一个 effective Seatbelt 边界内执行 trusted capture script。捕获使用 NUL 分隔的环境格式。捕获上限是 512 KiB，超时是 10 秒。缓存 key 包含 shell executable、canonical cwd、实际 capture launch identity 和环境策略标识。缓存最多保留 64 项。成功结果在用户保存设置或重新读取环境前复用；失败回退只复用 1 秒，后续调用可以再次捕获。普通命令使用 resolved shell 的 `-c`，不会使用 `-lc`。

Agent zsh 在用户启动脚本加载后，先通过不受 alias 影响的 builtin 关闭 `NOMATCH`，再执行原命令。没有匹配文件的模式默认作为字面参数交给程序，已有匹配的通配符仍然展开。Runtime 只添加固定初始化行，不解析或改写原命令片段，不自动重试。SQLite 和 Desktop 继续保存和显示模型提交的原命令。环境继承、`pipefail`、权限、Durable Intent、取消和进程组清理沿用现有链路；bash、sh 和 Desktop Terminal 不受这项初始化影响。

每步 Runtime 提示只在 `search_text` 可用时用两句话引导模型优先使用该工具做工作区文本搜索，并通过 `includeGlobs` 传递文件过滤条件。提示不列举具体后缀，也不增加工具参数或强制改写模型的工具选择。

捕获失败时，Provider 使用 sanitized parent environment，并记录有界的稳定 warning。Snapshot 不恢复 aliases、functions 或其他 shell state。

Shell 的 effective environment 保留真实 `HOME`、snapshot 的 Host `PATH`、真实 `TMPDIR`、`USER`、`LOGNAME`、`LANG` 和 `LC_*`。Runtime 只把 bundled `rg` 的目录去重后追加到 `PATH` 末尾。Provider 在启动 login shell 前移除继承的 `EIDOS_*` 和 packaged Runtime Python control environment。用户 profile 随后声明的普通开发环境仍会进入 snapshot。`run_shell` 不从 `models.json` 注入 API Key，也不强制禁用用户的 Git 配置。`HardenedGitRunner` 仍是独立的 Git 执行路径。

Shell reader 为 stdout 和 stderr 分别保留 UTF-8 增量解码器。每次收到的字节只会生成已经可以解码的文本片段，结束时再 flush 未完成的解码状态。Shell handler 对 Live Feed 片段做 best-effort 展示脱敏，再按到达顺序追加到同一个 Item content；Shell 聚合结果保留原始 stdout/stderr。Runtime 在每次等待窗口结束后把进程 session 和增量输出交给模型。模型通过 `write_stdin` 继续等待或停止命令。内部跟进 Item 保留审计记录；Renderer 把正常跟进隐藏，原命令卡片按 `executionStatus` 显示运行状态。

Desktop `ExecutionFeed` 的 Shell Item 默认折叠。用户展开后，Feed 在 Shell 运行中和终态都渲染累计的 Item content。它在已有累计内容时不再追加结果中的最终 stdout/stderr，因此不会重复输出，也不会丢失 stdout/stderr 的接收顺序。旧 Item 缺少或为空的 `content` 时，Renderer 使用结果中的 stdout 和 stderr 作为兼容回退。待审批、已批准和已拒绝的 Shell 历史都使用这个 Shell Item，审批状态单独显示。

Shell 输出在 Renderer 中使用成熟的 ANSI stripping 实现转为纯文本。ANSI 和 OSC 控制序列不会被解释，OSC 超链接也不会被激活。Shell Result 的 `attemptCount`、`sandboxed` 和 `escalated` 字段继续作为已有执行与权限事实，并在 Feed 中展示。

`run_shell` 的模型结果投影对 stdout 和 stderr 各保留首尾，每条流最多 16 KiB，整个 JSON 最多 48 KiB。原始 `truncated` 和 `omittedBytes` 保持为原始 Shell 事实，不会被模型投影覆盖。模型投影使用独立的 `modelProjectionTruncated`、`modelProjectionOmittedBytes` 和 `modelProjectionContinuation` 字段，其中 omitted bytes 只计算模型省略的 stdout/stderr UTF-8 字节。

`read_tool_output` 是只读 Shell 输出分页工具。它使用前一次 `run_shell` 的 provider tool call ID，默认读取 stdout，也可读取 stderr。当前 Run 的活动 Shell 通过其 ShellProcessManager 读取累计快照，不移动等待游标；同 Session 的历史 Run 读取持久终态结果。跨 Run 活动结果、跨 Session、缺失和歧义 ID 拒绝。`offsetBytes`、`maxBytes`（4 字节至 16 KiB）和 `fromEnd` 控制分页；转义后正文超过 32 KiB 时 Adapter 缩小范围重读，最少 4 KiB；返回 UTF-8 对齐的实际 `startByte`、`endByte` 和 `nextOffset`。该工具不重新执行 Shell、不清除 reconciliation，也不能恢复原始输出上限已丢失的字节。

### 沙盒环境设置

Desktop 在现有 Runtime 页面内增加“沙盒环境设置”区块。区块只有继承方式和重新读取两个设置，说明通过小问号 Tooltip 展示。用户选择继承方式后自动保存，页面不提供单独的保存按钮、变量过滤或变量覆盖。审批窗口与 Shell 卡片保持现状。`shellEnvironment/read`、`shellEnvironment/save`、`shellEnvironment/refresh` 经 typed IPC、Main RuntimeClient、Method Registry 和 ShellEnvironmentApplication 进入现有 SQLite Repository。

环境策略默认 `inherit=all`，用户可选择 `core` 或 `none`。`core` 只透传 PATH、SHELL、HOME、TMPDIR、TEMP、TMP、USER、LOGNAME、LANG、LC_ALL、LC_CTYPE。最终策略同时约束父进程继承和 profile 捕获的变量，并排除 `EIDOS_*` 内部变量。Main 检测到由包管理器脚本（如 `pnpm start`）启动时，在启动 Runtime 前去掉脚本加入的变量：`npm_lifecycle_*`、`npm_package_*`、`npm_execpath`、`npm_node_execpath`、`npm_command`、`INIT_CWD`、`PNPM_SCRIPT_SRC_DIR`、`NODE_PATH`，以及 PATH 中包目录及其上级的 `node_modules` 条目。`npm_config_*` 和 `NPM_CONFIG_*` 保留，它们可能是用户的 registry 或代理设置。这些变量只描述 Eidos 源码 checkout，此前会让模型的 Shell 看到并转去搜索源码目录。系统不按 KEY、TOKEN、SECRET 等名称统一剔除变量。受管 Skill 的可信依赖绑定仍在其后设置受管执行路径与运行控制变量。使用 core/none 时，执行 zsh 的进程禁用第二次用户启动脚本加载，避免已排除变量被重新导出；默认 all 保留原启动行为。

每次 Shell 启动准备读取当前设置，所以保存只影响后续命令，不修改活动进程或重放命令。文件与网络权限继续使用原有物化结果。重新读取环境只清除快照，下一次命令沿用其有效沙盒重新捕获。初始读取失败时，用户也可以通过重新读取恢复。

SQLite Schema v34→v35 增加 `shell_environment_settings`，只保存继承模式和递增 revision，不保存环境变量名和值。保存执行版本比较，并与 `shell_environment.settings_changed` Event/Outbox 在同一事务提交；事件不包含环境内容，也不产生新的 Renderer 通知。升级保留旧配置和任务；回退旧版本前需要恢复升级前备份。实现没有新增依赖，没有增加环境变量 Tool 参数，没有改变文件、网络或审批权限。

### Default filesystem

默认 Seatbelt profile 允许全盘 file read、普通 executable 和 dylib 的 executable mapping。永久拒绝和 hard confidentiality deny 同时拒绝 file read、file map 和 file write。

默认 profile 只允许 Workspace、snapshot `TMPDIR` 和 canonical system temp root `/tmp` 写入。macOS 的 `/tmp` 会规范化为 `/private/tmp`。真实 `HOME` 和其他位置默认只读。

Seatbelt 默认拒绝 Eidos data 和配置的保密路径的 read、write 和 map。用户高危确认后，编译器按批准的访问类型和路径增加例外，不开放相邻数据。data 内的 projectless 或 Worktree workspace 仍可读写。active Skill root 允许 read 和 execute，但拒绝 write。Workspace 的 `.git`、`.agents`、`.eidos`、linked Worktree metadata 和 Git common metadata 默认只读。`gitWriteAccess=request` 获批后只把当前 repository 已重新核验的 Git worktree/common metadata roots 加入本次 Shell 的写权限。原 repository working tree、相邻 `.git` 和其他保护路径不会因此开放。普通 Workspace `.env` 和其他敏感命名文件可以读取；命令、cwd 和审批理由在展示层使用 best-effort 凭据脱敏，Shell 聚合 stdout/stderr 保留原始内容。默认 network 继续拒绝，只有 effective profile 启用 network 时才允许连接。明确的 network denial 不会进入通用 unsandboxed retry。

Managed linked Worktree 会把 Worktree 的已验证 `git_dir` 和 Project 的已验证 `git_common_dir` 传入 Seatbelt。这两个 Git metadata root 默认只读，只有当前命令的 `gitWriteAccess=request` 获批后才会写入。原始 repository working tree 不属于该 Thread 的 execution workspace。

Shell launch boundary 只验证 Workspace identity、cwd、Approval、Seatbelt readiness 和进程边界。Workspace-wide manifest observation 在命令执行后用于变化证据和 reconciliation。观察不完整会保留 unknown observation。它不会把已知成功退出自动改成不确定副作用。

## 10. Repository Intelligence

Repository Intelligence 已实现为独立的 typed infrastructure。它包括：

- 有界、可取消的 Repository Inventory；
- content hash、encoding、generated/vendor、git status 和 generation；
- Python、TypeScript、TSX、JavaScript 和 Go 的 Tree-sitter Query 驱动 Index；
- symbols、imports、references、code chunks 和 parse diagnostics；
- Repository Map、SQLite FTS5 文档和 RapidFuzz/FTS 混合 Retrieval；
- generation-scoped persistence、完整代和 incomplete candidate 的区分；
- Retrieval Snapshot、ContextPlan 和 ContextSnapshot 的 hash 与证据绑定。

这些基础设施由 RepositoryApplication、ContextApplication 和 persistence repositories 提供。Worktree Session 的 Repository Intelligence root 使用该 Session 的 Worktree root。Local Session 使用 `Project.workspace_root`。Repository Intelligence 不要求 Git；Non-Git Project 也可以执行 inventory、文件类型识别、Tree-sitter、symbol index、search 和 retrieval。

`RepositoryWorkspaceRuntime` 是进程级的 Workspace 生命周期边界。Session create 和 existing Session read 会快速预热这个边界。Session read 的预热是 best-effort。Local root 不存在时会跳过。Worktree 只有在 state 为 `ACTIVE` 且 execution root 可用时才会预热。`MISSING`、`INVALID` 和 `DELETED` 不会阻止 Session snapshot 返回。完成 execution binding 变更的 Session handoff 也会激活新 root。Run admission 仍然负责权威 Workspace 校验。Runtime shutdown 会停止全部 watcher。

Workspace 激活只读取 SQLite 中的 latest complete generation metadata 和 recovery status。一个完整 generation 同时包含相互绑定的 persisted Inventory、Index 和 RepositoryMap。请求路径不加载或构建这三个持久事实。没有 complete generation 时，active snapshot 保持为空。已有 Workspace watcher Worker 在监听建立后恢复或构建 immutable `RepositoryAnalysisSnapshot`，不增加后台所有者。

激活不会在请求路径中逐文件校验已持久化 Inventory 的 metadata。文件 metadata 校验只在显式 recovery 或 reconciliation 阶段执行。

`RuntimeEngine.run()` 通过 `available_for_run()` 捕获当时可用的 immutable `RepositoryAnalysisSnapshot`，不把首次索引作为模型执行门槛。空 Snapshot 时仍可使用文件和搜索工具；同一个 Run 的所有 Model Step 复用捕获的 view。显式 `ensure_ready()` 和 watcher 构建复用完整 Inventory scan 与 Index 的 previous-generation reuse，clean active generation 不重复扫描。

Run worker 启动后，Runtime 先发布 `run/started` 和用户 Item，再使用可用 Snapshot 构建上下文。首次 Repository generation 不延迟模型执行；已有 Snapshot 的有界 Retrieval 保持现有流程。

Watcher 合并 dirty path、增加 invalidation epoch，并由其已有 Worker 构建完整 generation。初次空回调发生在原生监听建立后，避免索引与监听之间的窗口。事件只是失效提示，不能代替文件事实校验。构建期间的后续事件继续触发失效；仅完整 generation 可发布，Run 已捕获的对象不被原地修改。失败构建不在 idle 回调中持续重试；后续变更或显式 refresh 才重试。并发 `ensure_ready()` 由每个 active state 的 Condition 串行化。同一 Workspace 同一时刻只有一个 Repository build。

RepositoryMap 的 manifest 读取使用 Inventory 中的 device、inode、size、mtime 和 content hash 进行 verified read。Map 捕获 Git branch 和 HEAD 后，Application 会在 SQLite commit 前用 Dulwich 再读一次。Manifest 或 Git state 在关键窗口改变时，candidate 不会成为 authoritative complete generation。完整 generation 的 Snapshot、recovery status 和 dirty bookkeeping 在一个锁保护范围内发布。

v1 mapless generation 仍然不能恢复为 active Snapshot。Persistence 会单独读取 Inventory 和 Index 的 generation watermark。首次 v2 build 会从 watermark 的下一代开始。Runtime 不会把 legacy row 当成 authoritative generation，也不会直接修改 builder 的私有 counter。

`RuntimeEngine.run()` 不等待 Repository Generation 就绪。Runtime 在 `ActiveRepositoryState` 的同一个锁内捕获当时可用的 Snapshot、dirty paths 和 invalidation epoch。只有完整 Snapshot 带有 Index 时，Runtime 才执行下面的 Retrieval。Runtime 使用这个 immutable capture 构造一次有界 `RepositoryRetrievalQuery`。Query 只使用当前用户目标、Inventory/Index 中可以确认的 path 和 symbol、已有 read/search Tool Result、capture 中的 dirty path 和最近 committed change。Runtime 对该 Run 只执行一次 Retrieval，并固定同一个 `RunRepositoryContext`。capture 后的 Watcher event 只会让 active Workspace 变脏，并由下一 Run reconciliation 观察。

Retrieval（排序版本 2）先执行 grounded 信号：路径、符号、diff、最近修改、读取和搜索结果。全文检索和模糊匹配只在请求提到仓库里的东西时才运行，判断依据是：请求里有形似代码的词（含 `_ . / -`、数字或词中大写），或者某个词等于符号名、文件名或文件名主干，或者形似代码的词与这些名字近似。打招呼、闲聊和普通措辞因此不会拉入无关代码。`RepositoryTaskQueryBuilder` 只把形似代码的标识符记为明确提及的符号，`model`、`retry` 这类普通词交给全文检索处理。全文检索按词执行，忽略两个字符以内的词。FTS5 `bm25()` 越负表示匹配越好，Retrieval 按 `|bm25|/(1+|bm25|)` 换算分数。模糊匹配逐词与完整名称比较（`fuzz.ratio`，阈值 85），只用于四个字符以上、形似代码的词。符号命中时，证据显示同一定义节点的代码，不只显示名字。每段证据最多 8 KiB；超长定义从签名之后第一处出现请求中代码词的行附近截取。与已选代码重叠或正文相同的分块会被跳过，已被代码覆盖的裸符号和文件名会被移除。默认证据总量为 24 KiB。

`RetrievalSnapshot` 是 immutable content-addressed artifact。SQLite 只保存一份 Retrieval JSON。`run_repository_retrievals` 保存 Run 对 artifact 的使用关系。ContextPlan 继续保存 attempt lineage，但 artifact identity 不承担 Run ownership。两个 Run 可以共享同一个 Retrieval Snapshot ID，并分别解析自己的 evidence lineage。

`ContextBuilder` 是默认在线 Run 的唯一模型输入投影器。它把 Project Rules、Skills、SQLite history、verified compact summary、Repository overview 和 Retrieval evidence 放入一个结构化 `ModelContextItem` 序列。Provider 按最长公共前缀命中缓存。`workspace-environment` 使用独立来源上下文，提供 Workspace 路径、平台、宿主 Shell、当前本地日期和时区。Run 级 `workspaceVersion` 继续由 Runtime 保存，但不进入模型输入。只读结果去重使用投影历史内的 Workspace 变更计数分隔状态；该计数不进入模型提示，也不引用 Run 级版本号。这样单次 Workspace 写入不会仅因版本计数变化而使其后的整段历史失去缓存。Compaction、协议修复、权限变化和动态 Skill 仍可能改变请求前缀，不能把完整模型输入视为只追加序列。每个 ModelAttempt 在 Sampling 前持久化完整的 `ContextSnapshot`。Snapshot 原样保存 model context、resolved instructions、tool definitions、Model/Rule metadata 和可空 Repository lineage。Sampling 只读取已绑定的 Snapshot。可重试的 transport failure 会先完成旧 Attempt，再创建独立 Attempt 并复用同一个 Snapshot。敏感扫描尚未释放的文本不代表可见进度；已经发布的 Assistant Item 会参与 retry safety 判断。已有文本或 ToolCall 进度不会自动重放。协议修复会建立新的 ModelAttempt 和新的 Snapshot。已声明 Tool 的参数校验错误会通过持久化的 `invalid_arguments` Tool Result 进入下一次 Model Context。该结果只保留有界的错误码和摘要，不携带原始参数。真正的协议错误仍然使用 protocol repair context。模型调用本 Step 未声明的 Tool 时（诊断 `toolDeclared=false`，例如插件已移除但历史中仍有其调用），repair context 携带 `toolDeclared` 与 `toolName`，模型收到的反馈会说明该 Tool 在本 Run 不可用，并要求改用已声明的 Tool 或告诉用户需要先安装或启用对应能力，而不是提示修正参数。协议修复次数耗尽后，Step 失败写入的 `runtime-feedback` 会保留到下一个 Step 的模型上下文。此前该反馈会在重建上下文时被清空，模型会收到与上一步相同的输入并重复同一调用。ContextBuilder 收到当前 Step 可调用的 Tool 名集合（available 与 deferred）后，会在历史中出现但不可调用的 Tool 存在时追加一个 `unavailable-tools` 上下文段，最多列出 20 个名称，历史调用本身仍保留。同一 Run 连续 20 次工具调用都没有可见正文时，Builder 在完成这段的那个 Step 的最后一个工具结果之后插入 `progress-reminder`。位置只由持久化的 Item 顺序推导，后续请求在原位置重复这条提醒，不新增持久状态，也不改变已缓存的前缀；子 Agent 和 Team 成员的 Run 不插入。

Watcher 回调只标记 Workspace 变脏，不再每批变更立即重建。Workspace 激活后，watcher 线程先恢复已持久化的完整 generation；没有完整 generation 时立即构建第一代。之后，只有在变更停止 15 秒、且距上次构建至少 120 秒时，才合并构建一次 reconciliation。构建失败或不完整后，只有出现新变更才会重试。缓存维护要求重建时立即构建。Run 不等待构建，它捕获最近的完整 generation 和 dirty paths。

Workspace Explorer 复用 `RepositoryWatchController`。Watcher 事件只产生 `workspace/changed` 缓存失效通知。Renderer 根据相对路径刷新已加载的父目录。Watcher 不提供路径安全事实，也不修改 Run snapshot。

## 11. Persistence & Events

`ThreadHistoryStore` 在读取主库和历史库时，分别持有对应连接所有者的数据库锁，锁覆盖查询执行和结果读取。投影文件锁只负责串行处理历史 JSONL，不能替代数据库锁。系统在释放数据库锁后执行 JSONL 写入、校验、截断和 fsync，避免文件 IO 长时间占用主库。Outbox 每批处理已提交事件后只推进一次历史投影；批次中途失败时，已经处理的部分仍会推进投影，未投递事件保留并按原顺序重试。历史投影失败后，下一次投递会重试，Runtime 重启时也会补齐。队列查询继续使用已有主库锁，系统不增加跨 Run 执行门或全局并发配额。历史投影保留原有事件顺序、提交偏移、启动恢复和已删除会话清理。

Runtime 启动对主库先做结构性 `quick_check` 和 `foreign_key_check`；完整 `integrity_check` 只在新建库、本次启动发生 Schema 迁移、数据目录中的 `integrity.stamp` 缺失、无法读取或超过 7 天，以及 `quick_check` 报告异常时执行，通过后重写该时间戳。时间戳只是缓存，写入失败只会让下次启动重新全量检查，损坏仍 fail closed 为 `database_corrupt`。历史、日志辅助库完整性检查、Schema 迁移、历史投影和业务恢复。v40 已移除旧记忆辅助库；启动清理标记负责删除旧文件，当前记忆元数据归主库管理。仓库索引库只在启动检查路径、权限、版本和必要表，不执行全库扫描或旧库 auto-vacuum 转换。历史快照外置检查按每批 256 条读取 ID 与 payload，取消逐条 SELECT 和全量 ID 列表。Runtime 会跳过已撤销快照，不再把已清空的内容重新保存为 Blob；未撤销快照仍检查 Blob 引用，并保留逐记录提交和中断后重试。旧 Schema 尚无撤销列时，Runtime 继续执行原有迁移路径。

普通启动不主动执行 Blob 全量 GC。Runtime 通过 Supervisor 管理的 `StorageMaintenance` 执行存储清理：任务创建至少 60 秒后，且 Runtime 已初始化、控制状态为 running、没有活动 Run 时，执行一次定期 GC；后续间隔为一小时。该受管任务通过独立只读连接执行仓库库完整性和外键检查，不长时间占用索引查询锁。支持 incremental auto-vacuum 的缓存每次回收最多 1024 个空闲页。旧缓存不自动执行整库 VACUUM 转换。SQLite progress handler 响应取消。GC 在删除前完整解析 Context 清单，并保留共享块、输入引用、手工 MCP 环境和 ModelAttempt 回放。GC 只在建立引用快照时短暂持有 State 写锁：写入方从创建 Blob 到提交引用都持有该锁，所以快照点之前写入的 Blob 要么已被提交的数据引用，要么完全没被引用。之后 GC 在只读 WAL 快照上流式读取引用，并在不持锁的情况下解析清单。GC 开始后新写入或去重复用的 Blob 记入本次回收的保留集合；被保留的清单在删除前展开其子块。删除阶段逐个文件短暂持有 Blob 锁，与写入互斥。真实数据（3 万个引用、4.7 万个 Blob 文件）上 GC 用时约 18 秒，期间并发执行的 `session/read` 和 `event/list` p99 为 9 ms；此前 GC 全程持有 State 锁约 14 秒，期间所有主库读写都要等待。GC 在取消时停止；引用扫描未完成时不删除文件。清理失败会记录本地日志，并按一小时间隔重试。Session 删除和真实隐私撤销仍执行原有即时清理；启动时若存在尚未清理的真实撤销，也会触发该清理。

Runtime 使用标准库计时和现有 OpenTelemetry Span，记录各存储阶段、依赖校验、Worktree 恢复与保留、Skill、模型配置、异步内核、重启核验、Handoff、Seatbelt 和待投递事件的 `phase`、`duration_ms` 与完成状态。Seatbelt 自检在有界的受控线程池中并行执行相互独立的检查，并在返回 Shell 能力前等待全部检查完成。网络基线与沙盒联网检查仍按顺序执行；任一检查失败时 Shell 保持不可用。计时不写业务 Event，也不修改协议或 SQLite Schema；初始化前的记录写 stderr，日志存储接入后的记录同时写本地 JSONL。

日志路径保留创建时保存的日期目录。Runtime 校验日期格式、两层相对路径和对应的 Segment 文件名，不按当前时区重新计算历史日期。系统时区变化后，旧日志仍能通过启动校验；目录穿越、绝对路径和文件身份检查继续生效。

两个 Runtime 协议入口共用 stderr 日志配置。日志文本使用带毫秒和 `Z` 的 UTC 时间，例如 `2026-10-26T10:20:00.125Z`。系统时区变化不会改变相同事件的文本时间。JSONL 日志继续保存 Unix 毫秒时间戳，历史日志和目录保持原样。

仓库库报告 SQLite 损坏、缺少必要表或外键不一致时，Runtime 停止使用缓存。Runtime 核验私有文件身份后，把原数据库和现存 WAL/SHM 移至同目录的 `.invalid-<id>` 文件，再创建空缓存；用户可以保留这些文件排查问题。既有 Workspace watcher 会丢弃旧 Snapshot，并在下一次空闲回调构建新 generation。未知缓存版本、Busy 或不可信路径不会授权删除文件；它们只使索引不可用。重建失败保留错误日志与不可用状态，模型继续使用普通文件和搜索工具。主库事实、业务 Event、Outbox 和恢复语义保持原样。

Session 展示快照与执行快照使用不同的读取入口。`session/read` 的首屏和历史分页不查询 Step/Rule Resolution 表，也不读取或校验 Step Resolution Blob。响应保留 `stepResolutions: []`，以兼容现有 DTO 和 Main 校验。Runtime 执行与审批恢复仍通过完整快照入口读取数据，并保留原有完整性校验。这项读取路径调整已修订代码，测试与性能验收待执行。

`state.sqlite` 是可变业务状态的唯一权威。它保存 Session、Run、Item、ToolCall、Approval、Tool Attempt、Execution Segment、Step、Model Attempt、Durable Intent、Event、Outbox、Async Operation、Extension Snapshot、Context lineage、Compaction 和 Checkpoint。业务状态变化与 Event/Outbox 仍在同一个 `state.sqlite` transaction 中提交。

主库只有一个共享写连接，所有线程通过 `Database.lock` 使用它。该锁记录最外层的等待和持有时间，超过 1 秒时写 `storage_lock_wait` 或 `storage_lock_held` 日志，并附上线程名。无副作用的读取可以使用 `Database.read_transaction()` 或 `read_scope()`：它们从最多 4 个只读 WAL 连接中取一个，开启一次读事务，所以同一作用域内的所有查询看到同一个已提交快照，且不等待写锁。`read_scope()` 内的 `connection()` 返回快照连接，`lock` 区域直接放行，嵌套 Repository 无需修改；`transaction()` 仍退出作用域，经共享写连接提交。已持有写锁的线程继续使用写连接，以读到自己未提交的修改。只读连接在打开前核对文件的 device/inode，与初始化时不一致则拒绝打开。当前 `session/read` 快照、`event/list`、`session/list` 和 Session projection 使用读作用域。

Runtime 按职责使用多个独立存储。`repository.sqlite` 保存可重建的 Inventory、Index、Symbol、Reference、Chunk 和 FTS5 数据。它只保留每个 Workspace identity 的最新候选与最新完整 generation，并使用 incremental auto-vacuum 回收删除页。缓存版本 2 为每个完整 generation 的 FTS 行分配从 `creation_seq << 32` 开始的 rowid 区间。裁剪时按快照逐个删除：FTS 按 rowid 区间删除，事实表、文件和目录按主键前缀删除，成本只与被删除的数据量有关，不再全表扫描 FTS 和事实表。打开版本 1 的缓存时，Runtime 先核对私有文件身份和单一硬链接，再删除旧库及其 WAL/SHM 并新建空缓存；各 Workspace 下次激活时重建 generation。身份核对失败时缓存保持不可用，不删除任何文件。旧版主库中的仓库数据迁出时直接写成版本 2，并按 generation 重新分配 FTS rowid。后台索引线程持有写锁时，前台 `read_status` 通过短生命周期的只读 WAL 连接读取已提交状态，避免 `session/read` 激活工作区时阻塞主线程。`thread_history.sqlite` 只索引按 Session 分段的 append-only Event JSONL。Runtime 按流批量追加并先 fsync JSONL，再提交文件 offset；启动时、投影失败后以及空投影时最多每 60 秒核验一次：截断未提交尾部、清理孤立或已删除会话的 JSONL。增量事件投递不重复扫描全量会话文件；空投影本身不代表空闲，因为并发投递可能已经投影了这些事件。`logs.sqlite` 只索引本地日志 JSONL，当前使用独立 schema v2。Runtime 会把使用 `content_sha256` 的旧 v1 表迁移为 `chain_sha256`，也会接纳已经使用 `chain_sha256` 的 v1 表。日志按 8 MiB 分段，默认总量约 128 MiB，Runtime 优先删除最旧的 sealed segment。v40 删除旧 `memories.sqlite` 和 MemoryStore 接口，并清空旧记忆内容。记忆系统以 `state.sqlite` 为业务权威，正文使用 UUID 命名的私有 Markdown 文件，逻辑笔记路径由数据库映射。前台 Run 即时更新主题笔记，`MEMORY.md` 是派生索引；后台只做存储清理。来源、版本、隐私撤销与快照引用见 [docs/current/features/memory.md](features/memory.md)。

ContextSnapshot 和 StepResolutionSnapshot 使用 gzip content-addressed Blob。新写入的 ContextSnapshot 使用 `context-snapshot-v2` 清单，StepResolutionSnapshot 使用 `step-resolution-v2` 清单。两者复用同一组 `context-item` 和 `context-tools`。消息块引用已有的 `tool-result-content`，不再内嵌图片或文件内容；输入图片单独按内容哈希共享。Step 清单只保存一次消息引用，读取时 Runtime 重建 `context_payload_json` 与 `final_request_json`，再验证原有快照哈希与请求关系。旧版完整快照和旧消息块仍可读取，SQLite Schema 和公开协议不变。Blob 存储不再施加统一的 32 MiB 容量上限。各输入与工具保留自身预算；Blob 读取按记录中的实际大小分块，并继续核验 owner、mode、路径、压缩数据、JSON 和 checksum。相同内容再次保存时，Runtime 验证并复用已有 Blob，不重复压缩。Blob GC 在删除前递归解析两类清单及消息块的媒体引用；引用损坏或扫描取消时不会根据不完整引用集合执行删除。Session 删除后，Runtime 会删除对应 history，并回收不再引用的 Blob。JSONL、Memory 和 Repository 数据都不能改变 `state.sqlite` 中的业务状态。

本地 JSONL 日志保存脱敏后的异常消息和调用位置，包括显式 cause 与未抑制的 context。普通消息最多 16 KiB，异常消息最多 4 KiB，调用栈最多 16 KiB；每个异常最多记录 32 个调用位置，异常链最多记录 8 层。日志不保存局部变量和源码行。日志字段使用现有凭据扫描并补充私钥正文、Authorization 与密钥赋值脱敏；诊断生成失败时只保存固定占位信息。该信息不进入 Session 正文，也不参与业务状态和恢复判断。

当前 `SCHEMA_VERSION` 是 57。v56→v57 新增 `background_guardrail_settings` 与 `automation_guardrail_state`（支持 Goal / 自动化定时任务的设置页护栏配置及恢复后重置计数）；v55→v56 支持 Agent 团队与协作表；v54→v55 新增子 Agent 隔离工作区及其交付与集成记录；v53→v54 为记忆笔记增加上次读取时间和读取次数。v49→v53 的变更见各功能说明。v48→v49 为 `events`、`context_plans`、`context_snapshots` 和 `model_attempts` 补充会话快照、事件游标、上下文压缩记录与上下文详情查询索引，消除大事件表上的全表扫描。v47→v48 新增会话级浏览器授权与目标配置表。v44→v47 保存多目录项目绑定、Session `project_id` 与根快照，以及 Worktree 私有 gitdir 身份。v43→v44 新增全局个性化设置表，并保留已有数据。v42→v43 保留已有笔记、历史版本、模式和撤销记录，新增归档状态并调整聊天来源触发器。v41→v42 删除会话级临时记忆字段和接口，保留笔记与原来源撤销状态，并让原临时会话按所属范围的模式工作。v40→v41 保留现有笔记，在事务中修复历史自动版本的来源撤销触发器，并补充撤销旧版遗漏的上下文。v39→v40 在事务中重置记忆表，撤销旧记忆上下文，并保留聊天、执行记录及其他配置；文件清理由可重试的启动标记完成。v25→v26 增加 `session_forks`、`session_history_entries`、`session_history_resources` 和 Worktree 生命周期请求校验值。迁移使用事务，旧 Session 没有继承历史。v16→v17 在事务内新增记忆作用域、版本、证据、任务、预算及隐私撤销表和索引。下文先记录 v8 存储拆分的升级链，后续版本的增量变更见对应章节。新主库不创建 Repository 表。Runtime 支持 v1→v2→v3→v4→v5→v6→v7→v8 顺序升级。v5→v6 先把 Repository generation 写入临时数据库，完成完整性检查和 fsync，再原子替换 `repository.sqlite`。Runtime 随后删除主库中的 Repository 表并使用持久 marker 执行 `VACUUM`。v6→v7 新增 `run_dependency_snapshots` 和 `run_dependency_bindings`。v7→v8 为 `tool_calls` 增加受约束的 `payload_kind`，历史正式数据默认为 Function，迁移边界只对旧的 native `apply_patch` envelope 做一次性兼容 backfill。两个表继续使用 `state.sqlite` 作为业务事实来源。中断后，Runtime 可以重新复制或继续压缩。旧 `eidos.db` 会先 checkpoint WAL、检查完整性，再原子改名为 `state.sqlite`。未知 revision、未来 revision、双主库冲突和损坏 Blob 都 fail closed。

Outbox 投递失败不会删除事实。Runtime 重启会从 `state.sqlite`、Outbox、Long Task 和 Resource 状态恢复或记录实际中断与未知结果。其他数据库和文件不参与跨库业务 transaction。

RuntimeEngine 在退出时会发布最后一次 effective-time mutation。计时更新和其他事件一样走 RuntimeEvents 与 Outbox，不会仅提交到数据库而等待下一次业务调用触发投递。

In-memory 对象只保存当前协调状态、缓存、活跃资源引用和诊断信息。它不是 Session、Run、Tool 或 Event 的第二个事实来源。

## 12. Observability / OpenTelemetry

Runtime 入口初始化进程级 `TelemetryProvider`。OpenTelemetry 是非权威 Observability 层，不参与 Run 状态迁移，也不替代 SQLite 业务事实。Telemetry 初始化、Span 写入、flush 或 shutdown 失败会被 Runtime 自身日志捕获，不应成为 Agent Loop 的状态来源。

当前 Trace 覆盖入口和三个主要执行边界：

```text
eidos.rpc (仅 stdio 入口接收请求时)
  └── eidos.run (异步 Run worker 继承入口上下文)
       ├── eidos.model.attempt
       │    └── Pydantic AI 原生模型 Span (仅 Direct Model API)
       └── eidos.tool.call
            └── eidos.run (同进程 spawn/followup 子 Agent)
```

Run Span 记录 Run、Session、Model 和终态。Model Attempt Span 记录配置 Provider、响应 Provider、resolved model、Provider response ID、响应状态、阶段、finish reason、Tool 数量、响应文本大小、TTFT、duration、transport retry 和 `eidos.model.usage.*` 用量。原生模型 Span 的标准 `gen_ai.usage.*` 用量不会与 Attempt 重复计入标准聚合。模型原生埋点仅在显式配置 Trace exporter 且 SDK 未关闭时启用，关闭内容、二进制内容和请求参数采集。SQLite 的 Model Attempt 还记录响应文本哈希和受限协议诊断 JSON。诊断 JSON 只包含错误路径、Tool 名称、Call ID、参数字段名和类型、参数字节数、契约指纹与 Tool Snapshot 哈希。它不保存原始响应或参数值，也不生成模型 Tool 参数哈希。Tool Call Span 记录 Tool 名称、Call ID、Tool status、Workspace changed 和异常状态。Run worker 从入口或 spawn/followup 调用方继承 OTel 上下文；同进程暂停后恢复的 Run 沿用之前保存的上下文，避免把唤醒它的子 Agent 当作父节点。JSONL 日志在活跃 Span 内记录 `traceId`、`spanId`。

`OTEL_TRACES_EXPORTER` 默认是 `none`。当前支持 `console` 和 `otlp`；console exporter 写 stderr，OTLP 使用 HTTP Trace exporter。`OTEL_SDK_DISABLED` 可以关闭 SDK，`OTEL_SERVICE_NAME` 可以覆盖默认的 `eidos-runtime`，`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 可以设置 OTLP Trace endpoint。

没有显式配置时，OTLP exporter 使用 3 秒导出预算，BatchSpanProcessor 使用 30 秒调度间隔。显式 OTEL timeout 和 schedule 环境变量继续生效。SDK 继续管理重试、队列和关闭。Runtime 在进程内首次遇到 OTLP Trace 临时导出失败时保留日志，后续同类重试和批次超时日志不再重复输出；其他导出错误仍然输出。服务恢复后，新的 Trace 继续导出。主动 flush 最多等待 5 秒。远端失败不会代替本地业务事实，也不会被报告成导出成功。

## 13. Runtime Git Worktree Kernel

Runtime Git Worktree Kernel 由 `runtime/eidos_runtime/git/` 和 `runtime/eidos_runtime/persistence/worktrees.py` 提供。`WorktreeManager` 管理 Project discovery、managed Worktree create/open/validate/list/recover/cleanup/delete、实时 Git status 和 HEAD/baseline diff。默认 Managed Worktree 根目录是 `~/.eidos/.eidos-worktrees/<worktree_id>`。`GitWorkflowApplication` 是窄的 Session use-case boundary。它解析当前 execution root，检查 Worktree、Local workspace 和 active Run，再把 stage、unstage、commit 和 Local branch mutation 交给 `GitBackend`。

当前对象关系是：

```text
Project
 ├── workspace_root
 └── optional Git capability
        └── Thread / Session
                ├── Local Execution → Project.workspace_root → Runs
                ├── Worktree Execution → Managed Worktree → Runs
                └── Projectless Local → private anchor → Runs with Runtime resources
```

新的 `project/create` 接收可选的 `name` 和必需的 `workspaceRoot`。Runtime 先通过 Project resolution boundary 校验并 canonicalize 用户选择的目录，再保存 Project 元数据。名称缺省时，Runtime 使用 canonical Workspace 的文件夹名。这个调用不创建 Session。新的 `session/create` 接收 `workspaceRoot`、`executionMode`、可选的 `baseRef` 和显式的 `includeLocalChanges`。Runtime 先通过 Project resolution boundary 校验并 canonicalize 用户选择的目录，再检测可选 Git capability。`executionMode = local` 时，Runtime 创建 `worktree_id = NULL` 的 Local Session，不创建 Git side effect，也不创建 Worktree lifecycle intent。`executionMode = worktree` 时，Runtime 要求 Git capability，通过 `GitBackend` 将 `baseRef` 解析为 immutable `base_commit`，确定 `project_id`、`worktree_id`、`worktree_root` 和 `branch = NULL`，写入 durable lifecycle intent，然后通过唯一的 hardened Git CLI `worktree add --detach` 创建 Worktree。Runtime 只复制 ignored 且命中 source `.worktreeinclude` 的文件、自动复制 ignored 的 `EIDOS.override.md` 和 `AGENTS.override.md`，以及可选的 Git patch bytes。没有 Git 时，Worktree 请求返回 typed `WORKTREE_REQUIRES_GIT`。没有显式 `baseRef` 时，Runtime 读取 checkout 的实际 HEAD，并用当前分支名或 `HEAD` 作为起点标签。草稿显式选择本地分支时，Desktop 发送完整的 `refs/heads/…`，Runtime 固定对应提交。Local Run 使用 `Project.workspace_root`，Worktree Run 使用 Worktree root。
`workspaceRoot` 省略或为 null 时，Runtime 创建 projectless Session。默认工作空间是 `~/Eidos/YYYY-MM-DD/可读名称`，与 `EIDOS_DATA_DIR` 分离。Desktop 首次提交通过 `workspaceNameHint` 传递首行短文本；Runtime 统一清理名称并限制 UTF-8 字节长度：Composer 引用标记只保留标签，名称只保留各语言的字母、数字、`_` 和附着其上的组合符号，其余标点、符号、空白和控制字符统一替换为单个 `-`，因此名称在 Shell 中无需引号。早期规则生成的已有目录和创建记录保持原名，重放同一操作仍返回原目录。名称缺省时使用“新会话”，重名时使用 `-2`、`-3`，目录创建采用排他 mkdir。日期使用首次创建请求的本地日期，后续标题变化不移动目录。开发和测试可以通过 `EIDOS_PROJECTLESS_ROOT` 指定独立根目录。该 Session 不创建 Project、Worktree 或 Repository workspace，固定为 Local execution。Run 使用普通 Workspace permission profile，写权限只作用于当前工作空间。RunResources 仍创建文件工具、Shell、Skill、MCP 和 Plugin 资源。projectless Run 不注入 Project Rules 或 Repository Context，但仍提供自身工作目录和环境信息。Desktop 保留输出内容和文件预览，但 Workspace Dock 不展示 Files、Terminal 或 Review；Browser 仍可用。

Schema v23 的 `projectless_workspace_creations` 保存新工作空间的操作 ID、目录分配和身份。重复请求复用首次路径；已保存身份的创建可以在重启后继续。目录已经存在但没有已提交身份时，Runtime 不接管该目录，而是分配下一个后缀。Session、创建完成状态和 `session.created` Event/Outbox 在同一事务提交。失败清理只删除已核验且仍为空的本次目录。子 Agent 继续借用父 Session 的工作空间。

会话和目录创建预留记录保留完整的设备号与文件 ID。超出 SQLite 有符号整数范围的值写入带前缀的十六进制文本，原有整数记录继续可读，读取后用原始数值核验目录身份。

macOS 在卷挂载时按 `/dev/disk` 节点分配 `st_dev`，同一 APFS 卷重启或重新挂载后可能换成另一个设备号。`workspace/recorded_identity.py` 统一处理早先进程记录的目录身份。本地 Session 列、Session 根快照、Git dir 与 Git common dir 身份、Worktree Git dir 和 `RunResolutionSnapshot.workspace_identity` 载入时，若同一路径仍能用拒绝符号链接的 fd 方式打开，且 inode 与 owner 不变，Runtime 改用当前设备号，后续 fd 核验仍严格比较 device、inode 和 owner。路径不可用、经过符号链接或 inode/owner 变化时保留原记录，现有检查返回原错误码。Worktree 校验、Fork/Handoff 复制根核验和长任务恢复核对使用同一规则。该规则不改写已保存的身份。Windows 的 `st_dev` 是卷序列号，继续要求设备号一致。在同一路径挂载另一卷且目录 inode 与 owner 恰好相同时，Runtime 会把它当作同一目录。

本次 Alpha 更新不兼容或迁移旧无项目 Session。Runtime 在持有 state lock、恢复持久事实后，废弃旧 Projectless 根目录下的无项目 Session 和父子关联记录，并清理对应历史投影。该过程不启动旧 Run、不移动或删除旧工作空间文件，也不触碰 Project/Worktree Session。新版不保留旧路径回退或历史文件映射。

### Local ↔ Managed Worktree Handoff

一个 Session 可以在 Local 和它自己的 Managed Worktree 之间切换。Handoff 不创建新 Session，不修改 items、runs、events、title 或 checkpoint lineage。`execution_mode` 和 active `worktree_id` 只描述当前执行绑定。`associated_worktree_id` 记录该 Session 之前创建的、以后还可以返回的 Managed Worktree。原生 Local Session 的两个 Worktree 字段都是 NULL。

Runtime 通过 strict `session/handoff` DTO 接收 `sessionId`、`target` 和 `operationId`。Handoff 需要 Session 没有 queued、running、waiting_approval 或 finalizing Run。Runtime 为每次 handoff 固化 immutable `HandoffPlan`，并在 `session_handoff_operations` 中记录 prepared、source captured、target materialized、session rebound、completed 或 cleanup required。

Local → Worktree 没有 associated Worktree 时复用 WorktreeManager 的 prepared creation、source snapshot 和 Git CLI full/staged patch transfer。当前 HEAD、staged、unstaged、untracked、binary、symlink、mode 和 committed changes 都进入目标 Worktree。Dirty submodule checkout 不在 transfer contract 内，Runtime 返回 typed `worktree_gitlink_unsupported`。已有 associated Worktree 时只验证并复用原来的 Worktree；缺失或 deleted 返回 `WORKTREE_RESTORE_REQUIRED`，invalid 返回 `WORKTREE_RECOVERY_REQUIRED`，Runtime 不创建第二个 Worktree。

Worktree → Local 先捕获两边的 Git common directory、HEAD、branch、status 和 dirty fingerprint。两边必须属于同一个 Git common directory。Local target 有未能证明安全的修改时返回 `HANDOFF_LOCAL_CONFLICT`，Runtime 不 reset、clean 或 force checkout 用户 Local。Attached user branch 会先在 Managed Worktree detach，再由 Local 无 force 地 acquire。确认 Local branch 和 HEAD 后，Runtime 只清除 Worktree 的 branch metadata，不删除或修改 Git ref。Detached source 会让 Local 保持 detached HEAD。Managed Worktree 只在 transfer 成功后执行受控清理。

`worktrees.branch` 保存 Eidos 当前管理的 user branch identity，`worktrees.checkout_branch` 保存当前实际 checkout branch。User Branch handoff 给 Local 后，Runtime 将这两个字段和 `branch_ownership` 一起清为 NULL、NULL、`none`；Git branch ref 仍然保留。Worktree 返回 background 时可以保持 detached checkout。Handoff 完成后，下一次 Run 按新的 execution root 重新构建 resolution；已有 Run 的 `RunResolutionSnapshot.workspace_identity` 不会更新。Inactive Worktree 的完成后 fingerprint 发生变化时，返回 `HANDOFF_TARGET_CHANGED`。

`sessions.workspace_root` 保存 Project workspace root，projectless Session 保存日期目录下的可读工作空间。Session 持久化的 `execution_mode` 是执行语义的权威字段，`worktree_id` 是 Worktree binding。Session projection 对普通 Session 提供 `projectId`、`workspaceRoot`、`gitAvailable` 和 `executionMode`；projectless Session 提供 `projectless = true` 和 `project = null`。因此 Desktop 不需要通过 `worktree_id` 推断执行模式。

当 `associated_worktree_id` 对应的 Worktree 为 deleted 且存在 ready Snapshot 时，Session projection 提供 `worktreeRestoreAvailable = true`。Desktop 显示 Restore Worktree action。Desktop 在 Worktree execution unavailable 时保持 Composer read-only；Local execution 可以继续使用 Local workspace。

### Managed Worktree Retention、Snapshot 和 Restore

Session history 与 Worktree directory 使用不同的生命周期。Managed Worktree directory 可以被 retention 删除。Session、Run、Event、Checkpoint 和 `associated_worktree_id` 继续保留。Worktree row 继续保留为 `state = deleted` 的历史 identity。

`WorktreeRetentionService` 只处理 `ownership = managed` 的 active Worktree。Service 读取 SQLite 的 `runtime_settings`，默认 `automatic_cleanup = true`、`managed_worktree_limit = 15`。Service 按 `last_used_at DESC` 保留最近 N 个，并按 oldest first 处理多余 candidate。Service 跳过 active Run、unfinished Handoff、unfinished lifecycle、`cleanup_required`、invalid validation、legacy managed branch、无法证明 Git/filesystem identity 和 Snapshot 失败的 Worktree。Service 不处理 adopted Worktree，也不使用 directory mtime、path 或 worktree id 作为 recency authority。

Runtime 在 startup recovery、Managed Worktree create 和 Restore 成功后执行一次 `WorktreeRetentionService.reconcile()`。Runtime 不执行后台 polling。Runtime 在 create、Handoff target 成功、Run admission、Create Branch Here 和 Restore 成功时更新 `worktrees.last_used_at`。Status、diff 和 UI polling 不更新该字段。

`WorktreeSnapshot` 的 SQLite metadata 与 artifact store 分离。Artifact store 的路径是 `<EIDOS_DATA_DIR>/worktree-snapshots/<snapshot_id>/`，目录内只保存 `full.patch.gz`、`staged.patch.gz` 和 `manifest.json`。`GitWorkingTreePatch` 只包含 raw `full_patch` 和 `staged_patch` bytes。Capture 使用 Git CLI 的成熟 diff semantics，并只读取 changed paths、untracked new-file patch 和必要的 patch metadata；它不读取全部 tracked content，也不序列化整个 Index，因此 snapshot artifact 接近 O(changed files)。Artifact 使用 gzip、SHA-256、temporary directory、`os.replace`、file fsync 和 directory fsync。Ignored environment 不进入 artifact。Restore 会从当前 source repository 重新 materialize `.worktreeinclude` 和 ignored rule override，再把 patch 交给 Git CLI apply。

每个 ready Snapshot 都使用 `refs/eidos/worktree-snapshots/<snapshot_id>` 指向 `snapshot.head`。该 ref 是 hidden reachability anchor，不是 branch。Runtime 使用 compare-and-set 创建 ref，使用 compare-and-delete 删除 ref。Runtime 只有在 patch artifact、checksum、hidden ref 和 SQLite ready row 都成功后才会删除 Worktree。Detached commit 因为仍被 hidden ref 引用，所以不依赖普通 branch ref。

Retention cleanup 使用 `worktree/retention-cleanup` lifecycle：`prepared → snapshot_saved → worktree_deleted → completed`。Restore 使用 `worktree/restore` lifecycle：`prepared → worktree_created → state_materialized → worktree_rebound → completed`。Restore 读取 `latest_ready_snapshot(worktree_id)`，验证 Project identity、artifact checksum、hidden ref 和 source fingerprint，然后通过 `GitBackend` 在同一个 root 创建 detached Worktree。Restore 设置 `checkout_branch = NULL`，保留原 `worktree_id` 和原 `base_commit`，所以 baseline diff 仍然使用原始 baseline。Restore 失败会清理新建 partial Worktree；不能证明安全时会进入 `cleanup_required`，并返回 `WORKTREE_RESTORE_REQUIRED`。

Session Delete 通过既有 `session/delete` lifecycle 清理 Snapshot metadata、artifact 和 hidden ref，再删除 Session。Hidden ref 删除必须匹配 Snapshot HEAD。User branch 不属于 Snapshot cleanup，因此 Session Delete 保留 user branch。Startup 会校验 ready row、artifact 和 hidden ref，并只清理有 SQLite ownership proof 的 orphan artifact/ref。

Project 和 Session 使用独立生命周期。`project/list` 从 SQLite `projects` 表读取 Project projection。`session/delete` 只删除 Session 及其允许清理的生命周期数据，不删除 Project row。`project/delete` 需要用户显式调用。Runtime 会先通过 Session 删除边界清理没有标题且没有 Run 的历史空 Session，再检查正式 Session、未完成 Worktree lifecycle、Snapshot 和 Handoff。检查通过后，Runtime 只删除 Project 与已完成的 Worktree 元数据，不删除 Workspace 文件、Git 仓库或 Git branch。Projectless Session 不创建 Project，因此不会进入 Project 列表。

Desktop 侧边栏通过 typed IPC 传递 `session/list` 的游标。Session Controller 按顺序读取所有页，直到 Runtime 不再返回 `nextCursor`，再更新列表。Runtime 每页默认返回 50 条记录，并用原有的创建序号上界固定本次分页范围。后续页读取失败或游标重复时，Desktop 保留上一次完整列表并显示错误。较早开始的刷新不能覆盖较新的刷新结果。项目分组、旧空 Session 隐藏和内部子会话排除规则继续生效；本次修复不修改 SQLite、Session 或 Project 生命周期。

`SessionSidebar` 的自动定位只随 `selectedId` 变化触发；项目展开状态和列表刷新不会重新触发定位。原有会话切换逻辑仍会展开目标项目，输入引用查看其他会话也使用这条链路。Renderer 只在当前侧边栏内查找匹配的高亮项，并保留可见范围检查与展开动画后的定位检查。项目折叠状态仍保存在原有 localStorage key；本次修复不增加协议或持久化字段。

项目和 Session 的置顶记录由 SQLite `sidebar_pins` 管理。Schema v25 从 v24 通过短事务创建该表和置顶事件索引；历史版本沿现有两条存储升级入口进入 v25。每条记录只能引用一个 Project 或 Session，数据库通过唯一约束和外键保证对象不重复、删除时清理。`pin_seq` 保存两类对象共用的固定顺序，新项追加，取消后重新置顶也追加。置顶不更新 Project/Session 的时间、绑定、Run 或权限。Runtime 最多保存 1000 个置顶引用，以限制协议结果大小。

`SidebarApplication → SidebarRepository` 提供 `sidebar/listPins` 和 `sidebar/setPinned`。写入请求包含明确的 `pinned` 布尔值和 `operationId`，并复用现有幂等操作记录。置顶变化与 `sidebar.pins_changed` Event/Outbox 在同一事务提交。删除已置顶的 Project 或 Session 也在原删除事务内记录这个全局事件。事件不绑定被删除的 Session，所以删除不会清掉置顶通知。`EventProjector` 将它投影为 `sidebar/pinsChanged`，通知只包含 `eventId`。读响应的 `throughEventId` 来自最新置顶事件，Renderer 重读后拒绝更旧的响应，并丢弃 Runtime 重启前的迟到请求。Python DTO 通过生成脚本提供 TypeScript 类型与 JSON Schema，Main 使用现有 Ajv 校验；Renderer 只导入类型，保持既有 CSP。

`SessionSidebar` 把置顶引用投影成位于“项目”上方的混合列表。项目组保留展开、折叠和新建会话入口。独立置顶的 Session 保留状态、Git 和项目提示，但不在项目或“最近”中重复出现；“最近”没有剩余 Session 时隐藏。项目和其 Session 同时置顶时，项目组只展示未独立置顶的子项。项目删除仍检查完整 Session 列表。内部子会话、未物化草稿和失效引用不进入置顶显示。取消最后一个置顶项会隐藏分组。普通列表沿用创建时间排序，自动定位仍只随 Session 导航触发。

WorktreeManager 保留 Eidos 的 Project、Worktree、Session、Run、operationId、SQLite lifecycle、recovery、compensation 和 Sandbox 语义。Git mechanics 通过 typed `GitBackend` 提供。Eidos 不实现 Git working-tree、Index、patch、commit、merge tree、rebase replay、conflict marker、fetch、fast-forward 或 push semantics。Dulwich 负责 discovery、HEAD、refs、branch metadata、revision、ignore observation 和 Worktree metadata mechanics。唯一的 `GitCli` authority 负责 status、file-scoped diff、stage、commit、fetch、merge、merge abort、rebase、rebase continue/abort、push、patch capture/apply、untracked new-file patch、Worktree Add、分支切换和 destructive `clean -fdx`。分支切换由 Git 检查分支占用和 ignored 文件覆盖，并通过受控执行路径禁用 hooks、可执行 filters 和网络传输。`HardenedGitRunner` 继续禁用 hooks、pager、interactive prompt 和 fsmonitor。Observation 和 Local Mutation profile 禁用 credentials。Remote profile 只开放受控 credential helper 和 SSH Agent。Observation command 继续禁用 executable filters。Stage 由 native `git add` 执行 repository 和受控 user global config 中的 clean/process filter。Commit、merge commit 和 rebase replay 只读取 repository-local identity，或从用户 global config 受控读取 `user.name` 和 `user.email`，再通过命令级配置传给 Git。Runtime 始终禁用 hooks。Runtime 不对失败的 Dulwich 或 Git CLI operation 自动切换另一套 semantics。Manager 不知道 subprocess result。

最终 Git 开发工作流使用单一且明确的权威边界。Dulwich 负责 repository discovery、refs 和 revision metadata。Native Git 负责 Working Tree、Index、diff、commit、remote、merge、rebase 和 snapshot patch semantics。共享 `WorkspaceReader` 负责 Desktop Workspace Explorer 的有界文件观察。Review 的 Accept/Unstage 结果以 Git Index 为事实。HTTPS 认证交给 Git Credential Helper，SSH 认证交给 OpenSSH 和受控 SSH Agent。Checkpoint 复用现有 Git snapshot artifact、checksum 和 hidden ref，不建立第二套文件快照格式。

`session/gitStatus` 返回文件列表和兼容 count。`session/gitDiff` 接受可选的 workspace-relative `path` 和 `compareRef`。显式 `compareRef` 会先解析为 commit。无效 ref 返回 `GIT_COMPARE_REF_INVALID`。Managed Worktree 的 baseline 使用创建时冻结的 `base_commit`，并返回保存的 `base_ref` 标签。Local Session 的 baseline 默认使用当前 upstream remote-tracking ref；本地没有可解析 upstream 时回退当前 HEAD。响应还返回 native Git `--numstat` 得到的 additions、deletions 和 `statsIncomplete`。二进制文件会把统计标为不完整。行数统计不依赖有界 unified patch 是否截断。这些 file API 使用 `GIT_LITERAL_PATHSPECS=1`，所以合法文件名中的 `:`、`*`、`?` 和 `[]` 不会变成 Git pathspec expression。`session/gitStage` 和 `session/gitCommit` 只在没有 active Run 时修改当前 execution root。两个 mutation 都接收 `operationId`。Runtime 先完成无副作用 preflight，再在现有 `operations` 表提交 `in_progress`。Git 在 SQLite transaction 外执行。Runtime 随后重新观察 Git，并在第二个短事务中保存 completed result。Completed retry 直接 replay。相同 id 和不同 request 返回 `OPERATION_ID_REUSED`。未完成 operation 返回 `OPERATION_IN_PROGRESS`，Runtime 不盲目重做 Git。Stage 和 Commit 是独立动作。Commit 只提交当前 Index 中的 staged changes。Detached managed Worktree 返回 `GIT_BRANCH_REQUIRED`，用户必须先调用 `session/createBranch`。Commit 后 Managed Worktree 的 `base_commit` 保持不变；baseline diff 仍保留为协议能力，但 Desktop 审查的“整个任务”不再使用它，而使用本 Session 全部 Run 的持久化补丁历史。

`session/gitSuggestCommitMessage` 是只读建议，不写 Git 或 SQLite。路径集合与提交流程实际记录的内容一致：`includeUnstaged=true` 时为 Index 加上全部未暂存和未跟踪路径，否则只取 Index。请求携带可选 `modelId` 时，Runtime 以受管任务执行，不占用请求 worker，Shutdown 时可取消。Runtime 读取有界 patch（`includeUnstaged=true` 用相对 HEAD 的 worktree diff，否则用 `git diff --cached`），去掉二进制载荷，并把 patch 截到 24,000 字符的整行。路径列表和 patch 经敏感规则脱敏后作为单条 user 输入发给该模型，不带工具，输出上限为 4,096 token 与 Profile 上限中的较小值，超时为 20 秒。输出经去 fence、去控制字符和敏感扫描后返回 `source="model"`。模型未配置、请求失败、超时、扫描拒绝或输出为空时，Runtime 返回确定性启发式结果和 `source="heuristic"`，不把模型错误透传给 Desktop。响应的 `source` 字段始终存在。

Local Git Session 还提供 `session/gitSwitchBranch` 和 `session/gitCreateBranch`。Runtime 从当前 Project workspace 读取 local branches。Runtime 只允许 clean、没有进行中 Git operation、且整个 workspace 没有 active Run 时切换或创建分支。`gitCreateBranch` 从当前 HEAD 创建分支并立即切换到新分支。两个方法都使用现有 `operations` 表和 `operationId` replay。当前分支仍以 Git HEAD 为事实，不新增 Session 或 SQLite 分支字段。Local Session 共用真实 workspace，所以不同 Local Session 在 Git 分支切换操作上共用这条 workspace 锁；这条操作锁不限制不同 Session 的 Run、Shell 或普通副作用并行。分支变化完成后，Runtime 会使 RepositoryWorkspaceRuntime 失效，下一次读取会重新观察 branch 和 HEAD。

Desktop Review 不解析 Git status，也不把 repository-wide patch 拆成文件。未提交范围使用 structured status 建立文件手风琴；最近一轮和整个任务使用 Session Item 持久化补丁，不使用 baseline `changedFiles`。全仓响应只用于列表、比较信息和总行数。文件展开时，Renderer 才调用 `session/gitDiff(path)`。展开全部会按顺序读取文件 Diff，避免同时发起无界请求。`react-diff-view` 负责解析和显示 unified patch。Stage 仍通过 Runtime 修改 Git Index（仅提交弹层的“包含未暂存的更改”使用）。Main 的 Open in Editor handler 从 Session 解析 execution root，再用 canonical path 和 regular-file 检查阻止相对路径与 symlink 越界。Commit、Push 和已有高级 Git 操作复用原 typed Runtime API，并放在同一个提交弹层中。

`HardenedGitRunner` 通过 `GitExecutionProfile` 区分 `OBSERVE`、`LOCAL_MUTATION` 和 `REMOTE`。OBSERVE 隔离 user global config、credential helper、prompt、hooks、fsmonitor 和 executable filters。LOCAL_MUTATION 只在 native `git add` 需要 clean/process filter 时读取 user config，credential 与 prompt 仍禁用。REMOTE 使用 user HOME 和 global Git config，所以 Git 可以复用 `credential.helper`、`url.*.insteadOf` 和用户 SSH config。REMOTE 只 allowlist 当前用户拥有的 Unix `SSH_AUTH_SOCK`，并设置 `/usr/bin/ssh -o BatchMode=yes`。Runtime 不读取或保存 HTTPS secret，也不继承任意 `GIT_*`、`SSH_*` 或其他 process environment。Remote URL 不进入 Desktop DTO。

`session/gitRemoteStatus` 使用 native Git 返回 remote name、current branch、upstream remote/branch 和 `HEAD...@{upstream}` 的 ahead/behind。配置中的 upstream identity 与本地 remote-tracking ref 是两个事实。upstream 已配置但 tracking ref 尚不存在时，Runtime 仍返回 upstream remote/branch，并把 ahead/behind 返回为 null。`session/gitFetch` 仍可根据该 identity 选择 remote。`session/gitFetch` 只接受 repository 已配置的 remote name。它优先选择 upstream remote，其次选择唯一 remote。Fetch 映射为 `git fetch -- <remote>`，不增加 prune、tags、all 或 force。Runtime 在 Fetch 后重新观察 HEAD、branch、upstream 和 ahead/behind。Fetch 使用 120 秒上限，并通过现有 `DeferredMethodResult`、managed task、async operation 和 process-group cleanup 在 JSON-RPC input loop 外执行。Shutdown 或 managed-resource cancellation 会设置 cancel signal。Runner 随后终止并回收 Git、SSH 和 credential helper 所在的进程组。本阶段没有新增公开的通用 operation-cancel RPC。

`session/gitPull` 只允许没有 active Run、attached branch、已配置 upstream 和 clean Workspace。Runtime 先执行 `git fetch <upstream-remote>`。Remote 没有领先时 Pull 是 no-op。本地只落后时，Runtime 执行 `git merge --ff-only --no-edit @{upstream}`。Diverged 返回 `GIT_REMOTE_DIVERGED`。Runtime 不读取 ambient `pull.rebase`、`pull.ff` 或用户默认 Pull strategy，也不自动 stash。`session/gitPush` 先 Fetch 目标 remote。已知 upstream 落后时返回 `GIT_REMOTE_BEHIND`，diverged 时返回 `GIT_REMOTE_DIVERGED`。已有 upstream 使用 `git push <remote> HEAD:<upstream-branch>`。没有 upstream 时使用 `git push --set-upstream <remote> HEAD`。Runtime 不使用 force、tags、all 或 branch deletion。Pull 和 Push 完成后都会重新观察 HEAD、structured status 和 remote status。Session 的 `base_commit` 不会改变。

Local Git mutation、Fetch、Pull 和 Push 都先完成无副作用 preflight，再 durable prepare operation。Preflight 只检查 Session、active Run、execution root、branch、Workspace cleanliness、path 和 remote/upstream metadata。Deferred external operation 的 prepare 在同一个 SQLite transaction 中写入 `operations` 的 in-progress reservation 和 `async_operations` 的 accepted lifecycle。任一写入失败会一起回滚。`operations` 表仍是 operationId replay 的结果权威。`async_operations` 只记录 deferred task 生命周期。Completed 和已确定失败的 operation 都会 replay 原结果或原错误；相同 id 和不同 request 返回 `OPERATION_ID_REUSED`。未完成外部操作返回 `OPERATION_IN_PROGRESS`，不会再次执行 Git。明确失败会把两个 operation 记录都收敛到 terminal 状态；Push 无法证明结果时保存 `GIT_REMOTE_OUTCOME_UNCERTAIN` 和 `sideEffectsMayExist`。

`session/gitMerge` 先检查 idle Session、attached branch、clean Workspace，以及没有已有 merge 或 rebase。Eidos 通过 Dulwich 把 local branch 或显式 revision 解析成固定 commit id。Native Git 执行 `git merge --no-edit <commit>`。成功后 Runtime 重新观察 HEAD、status 和 operation state。冲突不是通用失败。Runtime 返回 `operationState=merge` 和 structured `conflictFiles`，并把该结果写入 operationId replay。`session/gitMergeAbort` 只执行 native `git merge --abort`。Merge commit 使用与 commit 相同的受控 identity。Hooks 继续禁用。Session 的 `base_commit` 不会改变。

`session/gitRebase` 使用与 Merge 相同的 preflight 和 target resolution 边界。Native Git 执行 `git rebase <resolved-commit>`。冲突结果返回 `operationState=rebase` 和 structured `conflictFiles`，并写入 operationId replay。在外部终端修复文件并 Stage 后，`session/gitRebaseContinue` 执行 `git rebase --continue`。Runner 把 `GIT_EDITOR` 设为无副作用的成功程序，所以 Git 保留原 commit message，并且不会打开 editor。`GIT_SEQUENCE_EDITOR` 始终禁用。`session/gitRebaseAbort` 只执行 native `git rebase --abort`。Git repository 中的 rebase metadata 是唯一 operation state 权威。Eidos 不持久化第二份 merge/rebase 状态。Session 的 `base_commit` 不会改变。

Inline Review Comment 是 Eidos 产品语义，不进入 `GitBackend`。SQLite `review_comments` 是 Comment 的唯一事实来源。记录保存 Session、path、Diff scope、old/new side、line、body、观察到的 HEAD、Diff hash、active/stale 状态和时间。`review/createComment` 会先按 operationId 回放已完成结果，再重新请求 file-scoped native Git Diff，并核对 HEAD、changed file、SHA-256 Diff hash 和由 `unidiff` 解析出的 old/new 行 anchor。HEAD 或 Diff hash 变化返回 `REVIEW_DIFF_CHANGED`；side/line 不存在返回 `REVIEW_ANCHOR_INVALID`。`review/listComments` 会再次观察对应 Diff。只有 HEAD 和 Diff hash 都相同时，Comment 才保持 active。Runtime 不做模糊重定位。

Renderer 使用 `react-diff-view` 的 gutter event 和 widget extension 展示 Comment。Renderer 不修改第三方 Diff renderer。`review/createComment` 和 `review/deleteComment` 使用现有 `operations` 表提供 operationId replay。Comment 创建和删除不会启动 Run。显式 Send Review Feedback 只收集 active Comment，把它们格式化为普通用户输入，再调用现有 `run/start` 链路。

Desktop `GitWorkflowControls` 只编排现有 typed Git API。它读取 `session/gitRemoteStatus` 和 `project/gitContext.branches`，不解析 Git 输出。Commit、Fetch、Pull、Push、Merge、Rebase 和 continue/abort 都携带 operationId。传输未知或 operation 仍在进行时，Renderer 保留 operationId；已确定的 terminal failure 会删除缓存并让下一次显式点击生成新的 identity；`GIT_REMOTE_OUTCOME_UNCERTAIN` 会先提示用户检查远端状态。message、target、branch 或 HEAD 改变后，Renderer 会生成新的 identity。一个操作执行时，其他冲突操作会被禁用。Active Run、Session Handoff 和 branch attach 期间，AppShell 也会禁用这些控制。操作完成后，Renderer 刷新 structured status、当前 file Diff、Remote observation 和 mutation 返回的 operation state。Desktop 不保存 Git credential，也不改变 native Git policy。

Run 的执行 identity 固化在 `RunResolutionSnapshot.workspace_identity`。Runtime 会在启动和恢复 Run 时重新验证 Worktree、root、Git dir、Git common dir 和 inode/device/owner；macOS 重启造成的设备号变化按已记录目录身份规则处理。Runtime 不会把 managed Run fallback 到 repository root。

Runtime 使用 typed Git observations，并在 observation failure、timeout 或 bounded diff truncation 时不更新 lifecycle state。`deleted` 是 terminal state。Kernel 不修改 Run 并发语义。

## 14. Extension Runtime

PluginCatalog 接收受控的本地 Eidos v1、Portable Agent Plugins 和 Codex 兼容包。Runtime 校验 manifest、Skill 元数据、文件数量、单文件和总大小、content hash，并把内容写入私有 extensions 目录。Plugin 可以声明 Skill、已支持的 command Hook、本地 stdio 和远程 Streamable HTTP MCP Server。`plugin_versions` 在 SQLite v37 保存已知版本身份；显式更新在同一事务切换当前版本、停用插件、清除 Hook 信任与 MCP 授权，并写入 Event/Outbox。旧 Run 的 Skill 按冻结版本和内容身份定位文件，退役版本在活动引用结束后由现有清理入口删除。手动 MCP 继续保存在独立的 `manual_mcp_servers` 表中，并与包内 MCP 共用 SDK、Tool Registry 和执行链。展示 metadata 采用 Python 生成的类型及 Schema。详细兼容与连接边界见 [docs/current/features/plugins.md](features/plugins.md)。

Plugin 的安装根目录是 `extensions/plugins/<pluginId>/<version>/`。内容 Hash 仅作为内部内容身份参与 SQLite、快照、信任和完整性核验，不再作为目录层级。Runtime 不兼容旧的 Hash 子目录布局。旧安装需要清理后重新导入，历史快照不迁移。目录发布失败不会清理其他已存在的版本目录。

Skill 当前按以下边界工作：

```text
Discovery → Catalog Snapshot → Selection
          → selected SKILL.md → existing tools / run_shell
          → active Skill root → Seatbelt Sandbox
```

Discovery 读取 bundled system、用户和 Plugin Skill 目录。系统 Skill 的私有目录读取会忽略 Finder 生成的 `.DS_Store` 文件，但仍拒绝其他不符合所有者、类型或权限要求的文件。部署不复制 bundled 目录中的 `.DS_Store` 和 `__pycache__`，部署结果与来源一致时启动不再重写。系统 Skill 目录中出现 `__pycache__` 即视为损坏，与其权限是否合规无关。Catalog 读取或按已固定 Snapshot 读取系统 Skill 失败时，Runtime 在系统 Skill 锁内执行与启动相同的部署，从 bundled 副本恢复后重读一次。本进程部署过的 `.system` 整体缺失时也按损坏恢复。恢复用两次改名替换目录。Catalog 扫描和按未缓存 Snapshot 解析系统 Skill 时，读取方遇到正被替换的目录会等待这把锁，并先在锁内重读，不会得到空的系统 Skill 列表。锁外的其他读取（已缓存 Snapshot 的 Skill 与资源读取、Catalog 条目定位和 Skill 详情）在两次改名之间可能读取失败，并返回错误。实际重写目录或恢复失败时，Runtime 记录 warning 日志。恢复失败仍然 fail closed，`skill/list` 和 `run/start` 返回 `SKILL_CATALOG_UNAVAILABLE`。`SkillCatalog` 使用共享的 `parse_skill_manifest` 校验 `SKILL.md` 的 frontmatter。Catalog 只保留顶层 `name`、`description`、qualified ID、source、version、source hash 和 content hash。`license`、`compatibility`、`metadata`、`allowed-tools` 等其他 frontmatter 字段可以存在，但不会变成 Catalog、Tool Schema、Permission 或 Sandbox 权威。

Turn 开始时，Catalog Snapshot 固化可用 Skill。Selection 当前支持用户输入中的 qualified `@source:name` 和唯一的 `@name`/`$name` 引用。SelectedSkillSet 固化本 Turn 的选中 ID。选中后，Runtime 才完整读取对应的 `SKILL.md`。Catalog 不把完整 Skill tree 注入 Context。

Skill 使用 progressive disclosure。Catalog 只提供发现信息。`SKILL.md` 是选中后的主说明。`skill_read` 的首页和显式选择后的上下文提供 canonical `skillRoot` 与有界 `resources` 清单；续读页只返回正文，不再重复清单。清单包含相对路径、大小和 text/binary/script 类型，最多 40 项；根路径与清单共用独立的 4 KiB 预算，并用 `resourcesTruncated` 标明截断。入选顺序依次是顶层文件、`scripts/`、`references/`、其他目录、`assets/` 和 `agents/`，同一组内较浅的路径在前；`__pycache__`、`node_modules`、`.git`、`.pyc` 和 `.DS_Store` 不进入清单，扫描时也不进入这些目录。类型来自后缀和有界文件头，完整文本读取仍负责最终 UTF-8 校验。清单只是发现信息：不可读的子目录、扫描期间被替换或删除的文件，只会让对应条目或整份清单留空并标记 `resourcesTruncated`，主说明和显式选择照常成功，被替换的链接也不会被跟随；显式目录请求仍返回 `skill_path_invalid`。`SkillCatalog.read_skill` 默认只返回主说明，也是 Desktop `skill/read` 响应的形状，只有模型侧调用方传入 `include_resources` 时才附带清单。模型读取文本时使用 `skill_read_resource`，执行脚本时通过 `run_shell` 使用根目录下的绝对路径，不搜索 Skill 的实际安装位置。

Resource path 相对于包含该 Skill 的 `SKILL.md` 的目录，JSON Schema 的 `pattern` 和运行时共同拒绝绝对路径与 `..`。目录参数成功返回直接子项，`.` 表示根目录；子目录的类型为 directory，大小为 0。目录清单使用 fd-relative 遍历、所有者与文件身份核验，拒绝跟随链接或读取特殊文件，并保留数量、字节和扫描上限。不存在的路径返回最多 5 个候选路径，候选匹配复用已锁定的 RapidFuzz。二进制与过大资源保留不同错误码，并提供绝对路径和处理提示。错误数据使用声明过的可选字段；目录成功数据作为独立类型进入原有结果校验，文本成功结果继续要求正文和来源字段。文本分页及结果保留原有 48 KiB 预算，根路径和清单另有 4 KiB，Skill 模型结果总上限为 52 KiB。

选中的 active Skill root 也可以供四个只读文件 Tool 使用 canonical absolute path，但它不会因此获得写入权限。清单不是新的权限来源，实际读取继续使用冻结快照和原有路径校验。Skill 脚本不是新的 Runtime Tool；模型仍然使用已有的 `skill_read`、`skill_read_resource`、文件工具、`run_shell` 和其他已注册 Tool。本次没有新增工具、依赖或数据库迁移，Desktop 沿用现有结果展示。工具说明和系统提示词更新后，Provider 原有提示词前缀缓存需要重新建立。

`agents/eidos.yaml` 是可选的 Skill metadata 文件。Runtime 使用统一 YAML loader 读取其中的 interface、asset、tool dependency、policy 和 `runtimeDependencies` metadata。`runtimeDependencies` 使用严格的 `RuntimeRequirements` discriminated union。它只接受有界的 Python package、Node package 和 executable 声明。文件有大小、owner、regular-file、路径和字段边界。无效的可选 runtime declaration 会保留固定 error code，不会清除旧的 interface、MCP dependency 或 policy metadata。无效的整个可选 YAML 会保留现有 display fallback，并报告固定 metadata error。`allow_implicit_invocation = false` 会禁止 Shell 识别自动激活该 Skill，但不会阻止显式选择或 `skill_read` 激活。`dependencies.tools` 不会安装 Python、pip、npm、系统命令或其他运行时依赖，也不会改变 Eidos 的 Permission、Approval 或 Sandbox。

`run_shell` 会经过 `SkillAccess` 对受信任 Catalog entry 做隐式脚本识别。只有支持的 runner 调用已知 Skill root 下的相对 `scripts/` 文件时，Runtime 才记录 implicit activation，并把该 Skill root 加入本次 Shell 的权限物化。Workspace root 保持读写；active Skill root 默认只读，并额外允许脚本所需的 executable mapping。用户对普通 Skill 的具体写入授权可以成为这个只读规则的例外。系统 Skill 默认拒写，用户可对具体变更作高危人工批准；full_access 沿用用户确认的模式例外。带 runtime declaration 的 Skill 脚本由 Runtime 根据已验证的脚本归属自动选择依赖 binding。识别器支持直接使用 `$RUNTIME_PYTHON` 和 `$RUNTIME_NODE` 调用 canonical absolute Skill 脚本；它不会解释任意 Shell 包装表达式，也不会根据已激活 Skill 列表替普通项目命令选择环境。无效或非 ready 声明不能按无依赖处理。隐式识别只提供 activation 证据，不会授权任意 Workspace 外路径。

Skill binary assets 会在安装和目录读取中按 bytes 保留。`skill_read_resource` 的文件内容读取只返回有界 UTF-8 文本，因此 DOCX、PPTX、PDF、XLSX、PNG 等 binary resource 不会被当作文本注入 Context。支持图像输入的 Model 才会注册 `view_image`。`view_image` 在受控读取成功时捕获 PNG/JPEG 内容，并通过共同的工具结果提交边界保存。Provider Adapter 只把已保存的内容编码为 multimodal `BinaryContent`，不重读源路径，也不比较源文件 Hash。其他 binary asset 仍由已有 Tool 或 Skill 脚本按其自身格式处理。

Skill MCP dependency 不是 Skill 安装器。RunResources 会收集 active Skill 的 `type: mcp` 声明，并与本 Run extension snapshot 中已配置且 available 的 Plugin 或手动 MCP server 比较。Runtime 保存 installed、missing 或 unsupported 的结构化诊断。Runtime 也会把未满足项作为低权限 user context warning 提供给后续 Step。这个检查不会安装、启用或启动新的 MCP server。Plugin 和手动 MCP 都由独立的 MCP 配置、consent、官方 Python MCP SDK transport、Tool Registry、Approval 和 Sandbox 链路管理。Runtime 不负责 pip、npm、系统包或 MCP server 的自动安装。

`SkillCatalog` 管理 bundled system skills、用户和 Plugin Skill。Turn 开始时，Catalog Snapshot 和 SelectedSkillSet 固化 qualified ID、source、version、source kind、content hash、canonical `file:` locator 和 implicit policy。`SkillAccess` 只从该可信 snapshot locator 激活 canonical root。locator 必须与当前平台 `Path.as_uri()` 的写法完全一致：裸路径、`file:/` 简写、带主机名或 UNC 的 URI、`..` 段、query、fragment 和 Windows 盘符后的冒号都会被拒绝。模型不能通过传入任意 absolute path 扩大 Shell 权限。显式选择、成功的 `skill_read` 和已知 `scripts/` Shell invocation 都会沿 RunResources → ToolCallRuntime → Shell → Seatbelt 使用同一份 Run-scoped activation state。

内置浏览器插件运行固定版本的 Playwright MCP，使用 `browser` Seatbelt 配置，并通过本机 CDP 连接由 Runtime 级 `BrowserHost` 管理的共用 Chrome。浏览器工具的分类、Session 授权（SQLite v48 `session_browser_grants`）和上传审批位于 `ExternalToolHandler`，仍沿用 Durable Intent 和结果核验。MCP 结果中的 PNG/JPEG 图片会经过校验，并作为模型内容传递。详见[浏览器操作](features/browser.md)。

MCP 使用官方 Python MCP SDK 的 stdio 和 Streamable HTTP transport。手动编辑器配置本地进程，远程服务由插件包声明。`McpConnections` 用例维护独立的账号生命周期，SQLite v38 保存连接状态和凭据引用，受保护文件保存令牌。标准 OAuth 的发现、注册和 PKCE 交给 MCP SDK，令牌请求和刷新交给 Authlib。Runtime 启动恢复中断登录，Run/Hook 的目录视图不执行恢复。多个视图在同一 AnyIO 内核上共用账号版本的短期刷新锁，工具执行不持有该锁。临时回环 HTTP 只接收 OAuth 授权码，本地控制面仍为 stdio JSON-RPC。

MCP Server 由 RuntimeAsyncKernel 持有长生命周期连接。两种 transport 共用统一 Tool Registry、MCP provenance、Approval、Durable Intent、timeout、结果校验和未知结果记录。远程请求前核对配置、账号版本、启用状态和 consent，凭据不进入运行快照或模型上下文。本地进程继续使用受控环境、进程组和 connector 或 workspace-read Seatbelt policy。远程服务只连接明确配置的地址，不获得本地文件能力。内置 GitHub 通过受管包安装入口进入同一链路。安装、账号连接和工具调用权限分别管理，详见 [docs/current/features/plugins.md](features/plugins.md)。

每个 MCP Connection 在 macOS 的 canonical `/private/tmp` 下使用标准库创建私有短目录 `eidos-mcp-<随机值>/`，不再在 `~/.eidos/extensions/mcp-runtime/<uuid>/` 下分配运行目录。默认 HOME、TMPDIR 和启动器 PID 文件位于该连接目录内，服务显式配置和环境透传仍然优先。长数据目录、长主进程 TMPDIR 和服务工作目录不参与连接临时路径拼接。目录初始权限为 `0700`。启动前、进程组终止前和清理前核对目录类型及 device、inode、owner。连接关闭仍先等待进程组、Service 和 callback 停止，再删除自建目录。目录被替换时不跟随替代路径；Runtime 保留原有关闭失败和未知结果语义。

手动 MCP 的空工作目录在创建或编辑时解析为 `~/Eidos/eidos-mcp/<serverId>/`。Runtime 复用 `ProjectlessDirectoryAllocator` 的 fd-relative 创建和身份核验，不新增目录分配基础设施。默认目录可复用，初始权限为 `0700`，拒绝符号链接路径。显式工作目录继续要求已存在、归属当前用户，并拒绝 Runtime 数据目录。选定的 canonical cwd 进入原有配置记录和内容 hash，不改变 Schema。已有记录保持原 cwd，读取配置不会静默迁移路径。HOME 仍由连接环境独立控制。相对文件由服务按 cwd 和自身规则处理，权限仍由原 Seatbelt profile 控制。Runtime 不改写产物参数、不追加工具描述，也不增加 Run 产物目录或跨 Run 锁。

## 15. Packaging & Distribution

源码开发使用仓库 `.venv/bin/python`，Runtime root 是仓库 `runtime/`。打包开发路径从 `process.resourcesPath/runtime/` 解析 bundled Python 和 `runtime/app`，不回退到系统 Python、PATH、`.venv` 或用户 `PYTHONHOME`。

`build-macos-runtime.sh` 生成 macOS arm64 的 self-contained Runtime Bundle。Bundle 包含 managed CPython 3.12.13、锁定的 production dependencies、Eidos Runtime、Seatbelt 资源、`apply_patch.lark` grammar、受管 Ripgrep、Node CJS/ESM loader 和 Node package root。构建阶段会生成并校验 Bundle 根目录的 `runtime.json`，也会检查 grammar 和依赖资源存在，并通过 bundled smoke 验证 Bundle 内导入。Electron Builder 将 Bundle 放入 App resources，DMG 目标只配置 arm64。

Renderer 构建前只清理 `dist/renderer/assets`，以移除上次构建遗留的 Vite 哈希资源。构建会保留同目录下由其他脚本生成的 `file-icons`。

`package:mac` 生成未签名本地 DMG，并执行 packaged App、Runtime、SQLite、Seatbelt 和从 DMG 复制 App 的 smoke。Release 流程必须先完成 Bundle 文件复制和 `runtime.json` 生成，再进行嵌套文件签名。签名后要刷新并重新校验 manifest hash，之后才做最终 `codesign`、notarization 和 stapling。`package:mac:release` 要求 Developer ID 和 Apple notarization credentials，随后执行 hardened runtime、签名、notarization、stapling、`codesign`、`spctl` 和 `stapler` 验证。没有对应 credentials 时，仓库不能验证真实签名结果。

## 16. Runtime Recovery

Runtime 启动时会收敛未完成的 Run、ToolCall、Approval、Outbox 和资源状态。没有未完成执行、未决副作用 Intent 或运行中 ToolAttempt 的 active Run 可以重新排队。未知结果兼容字段本身不阻止恢复。真正失去执行结果的活动调用仍记录为 interrupted，系统不会自动重放。Pending Approval 保留原有恢复规则。取消先写入 SQLite，再传播给所属 Worker、模型请求、工具进程、审批等待和异步任务。未知结果不会把用户取消改成 interrupted。

Long Task 控制事实写入 `operations` 的 `long_task/control` scope。`run/pause` 与 `run/status` RPC 已移除，当前没有发起暂停的入口；引擎仍会在模型、工具和 Approval 安全点处理已持久化的暂停请求。`run/resume` 仍然注册，但 Desktop 界面目前不调用它。它需要重新记录 Workspace identity、规则、Repository/Context snapshot、permission snapshot、Git 和 reconciliation 检查结果。未确认副作用不会自动重放。

Runtime 会记录 Shell 和其他工具的未知结果。系统不会因此建立后续操作的核验门，也不会同步扫描 Workspace 来解除这类执行限制。系统不会自动重放未知操作。后续操作仍执行各自的权限、身份、版本和结果校验。

`CheckpointApplication`（`application/checkpoints.py`）在 Git 会话每轮 Run 启动前通过 `WorktreeSnapshotService` 保存轻量级工作区 Checkpoint，写入 `checkpoints`，并记录 Git HEAD 和当时的对话位置。`checkpoint/list` 读取会话的 Checkpoint；`checkpoint/rewind` 在会话没有活动 Run 时把主工作区或受管 Worktree 的文件与 HEAD 恢复到该快照，核验恢复后的 HEAD，并在 `checkpoint_actions` 记录回退。Rewind 不回退对话记录。`checkpoint/create` 与 `checkpoint/fork` 未注册。从某条回答继续另一条对话使用会话分叉（`session/fork`），独立 Worktree 分叉复用 `worktree_snapshots` metadata、Git patch artifact、checksum 和 hidden ref。Non-Git Local Workspace 仍不提供 filesystem snapshot、copy-on-write 或 rewind。

Worktree Session create、Session delete、Create Branch Here、retention cleanup 和 Restore 使用当前 durable lifecycle intent。Session Handoff 使用同一 `session_handoff_operations` 边界。Local Session create、delete 和 Local Fork 不创建 Git lifecycle intent。Local delete 只删除 Eidos Session 数据，不删除 `workspace_root` 或用户文件。Runtime 启动时先完成 SQLite 初始化，再运行 Worktree observation、Worktree lifecycle、Snapshot storage、retention/restore 和 Session Handoff reconciliation，之后才暴露业务应用。Retry 使用原始 intent 中的同一 Worktree id、root、branch 和 base commit。新 Worktree 的 branch 是 NULL，验证要求实际 Git branch 也为 NULL。已有 legacy attached Worktree 仍要求 branch identity 完全匹配。`includeLocalChanges = true` 要求 source `HEAD == baseCommit`，并在创建前后重新核验 source identity、HEAD、branch、status 和 patch。Source Workspace 不执行 stash、reset、checkout 或 add。冲突会进入 compensation；无法证明清理完成时进入 `cleanup_required`。Create Branch Here 在 durable intent 中保存当前 `expected_head`，并用该字段完成 attach 和 recovery；`base_commit` 不会随着 commit 更新。HEAD 在 branch create 后发生外部改变时，Runtime 进入 recovery required，不 force switch。Retention cleanup 只有在 Snapshot ready、artifact checksum 和 hidden ref 都通过验证后才执行 `reset --hard`、`clean -fdx` 和 non-force Worktree remove。Restore 失败会保留 Snapshot，并在不能安全清理时进入 `cleanup_required`。显式 user branch 会随 Worktree 删除保留。Runtime 不执行 force remove、未知路径递归删除或 branch 强制删除。

## 17. Implementation Anchors

维护者核对本文时，优先从以下稳定入口读取代码：

- `desktop/main/main.ts`
- `desktop/main/runtime-client.ts`
- `desktop/main/runtime-paths.ts`
- `desktop/main/preload.ts`
- `desktop/shared/`
- `runtime/eidos_runtime/protocol/server.py`
- `runtime/eidos_runtime/protocol/response_server.py`
- `runtime/eidos_runtime/protocol/registry.py`
- `runtime/eidos_runtime/application/`
- `runtime/eidos_runtime/runtime/supervisor.py`
- `runtime/eidos_runtime/runtime/engine.py`
- `runtime/eidos_runtime/context/`
- `runtime/eidos_runtime/model/`
- `runtime/eidos_runtime/tools/`
- `runtime/eidos_runtime/sandbox/`
- `runtime/eidos_runtime/extensions/`
- `runtime/eidos_runtime/repo_intelligence/`
- `runtime/eidos_runtime/telemetry/provider.py`
- `runtime/eidos_runtime/telemetry/tracing.py`
- `runtime/eidos_runtime/git/`
- `runtime/eidos_runtime/db/schema.py`
- `runtime/eidos_runtime/db/storage.py`
- `runtime/eidos_runtime/persistence/`

## Approval R1：权限请求闭环

`PermissionPolicyEvaluator` 只根据 Base、当前 Run Grant、动作请求和硬限制返回 `allow / ask / deny`。该组件不访问 SQLite、不创建 Approval，也不执行 Tool。权限类型继续使用 `AdditionalPermissionProfile`、`NetworkPermissions` 和现有文件权限条目。

模型可以调用 `request_permissions` 申请网络和具体绝对路径权限。空请求会进入 Tool 参数校验错误。Runtime 会先规范化路径并检查保护边界。规范化会解析链接，并采用文件系统报告的实际拼写，因此大小写不同的别名按同一位置判断。已有权限返回 `already_granted`；涉及 Eidos 受保护路径的权限进入高危人工确认；路径不存在或没有唯一位置时返回 `permission_not_requestable`，摘要列出这些路径并提示改为申请已存在的上级目录；可申请权限通过唯一的 `ApprovalCoordinator` 等待批准或拒绝。

`request_permissions` 的工具说明包含参数结构、文件权限示例和网络权限示例。工具说明和 `permissions` 字段的 Schema 描述都明确要求 JSON 对象，不能传入 JSON 编码字符串。Runtime 保持原有参数校验，不自动解析字符串形式的权限对象。

Run Grant 由当前 Run 中已批准的 `approvals.request_json` 派生。请求必须带有 `kind=permission_request` 和 `grantScope=run`。SQLite 对 Approval 的原子决策同时决定 Grant 是否存在，因此没有新的授权表和第二份状态。Run 终止后，Grant 不再生效。Grant 保存批准时的规范路径。Runtime 每次读取 Grant 时重新解析；路径已删除、被替换为链接或指向其他位置时，这条 Grant 不再生效，模型需要重新申请。物化附加权限时，当前规范路径必须与申请时的路径一致，否则执行失败且不启动进程。普通 Shell 把 Base、Run Grant 和单次动作请求一起物化为 `EffectivePermissionProfile`。Seatbelt 只消费该结果。显式 Shell 扩权仍只授权当前动作。

已知网络 denial 会进入同一个权限请求流程。Runtime 会在 Approval 中保存已完成的 Shell 结果。用户批准后，当前调用返回 `permission_granted_retry_required`，模型可以再次调用普通 Shell。Runtime 不会自动重跑这个命令。拒绝返回 `user_rejected_network`。相同请求的拒绝按持久化 fingerprint 去重，不会阻止不同命令或不同类型的审批。LoopGuard 的状态包含权限状态，权限变化后允许模型重新执行相同动作。

Runtime 重启可以恢复 R1 的结构化待批请求。恢复只接受没有不确定执行的暂停点。未执行的动作会重新准备并检查当前 Tool 契约和原审批 fingerprint。网络 denial 的恢复只交回保存的已知结果，不重放 Shell。缺少完整事实、契约变化、取消和不确定副作用继续 fail closed。恢复仍使用原 Approval、原 Run worker、ApprovalCoordinator 和 approve/reject RPC。

数据库版本为 11。v8→v9 只为 `tool_calls` 增加可空 `raw_arguments_json`。新调用保存 Provider 原始参数，`arguments_json` 继续保存执行所用的规范化参数。旧行保持 NULL，Runtime 不会伪造历史原始参数。v9→v10 将全局 `running`/`finalizing` 唯一索引改为按 `session_id` 的唯一索引；迁移不改写旧的 `waiting_approval` 重叠记录，恢复 admission 按 Session 串行处理。v10→v11 增加手动 MCP 配置表。环境变量值使用受保护 Blob 存储。旧版本逐级迁移，失败会回滚。

Desktop 的 `ComposerSlot` 在 `waiting_approval` 时用 `ApprovalComposer` 替换普通输入框。文件、Shell、网络、MCP 和权限申请共用批准、拒绝、响应中、失效和错误状态。Eidos State 的既有文件变更映射保持兼容。Feed 只显示审批历史。Session 的 `activeRunStatus` 从 Active Run 派生，不写入 Session 表；Sidebar 对等待审批显示“等待批准”。

## Agent Shell 的 PIPE 与 PTY

`run_shell` 默认使用 PIPE，`tty=true` 创建当前 Run 所有的控制终端。`write_stdin` 继续提供输入和分段等待。`control_shell` 提供 PTY 尺寸调整、进程组停止和 PIPE 输入关闭。两条路径共用权限、Seatbelt、Durable Intent、SQLite 结果和资源清理。独立 Python helper 在资源登记和执行开始记录后才运行用户命令。具体契约、输出首尾保留和重启边界见 [Agent Shell](features/agent-shell.md)。

## Run 收尾与 Shell 执行期限

`run_shell` 只有 `command` 必填。模型看到的 Schema 只声明标准参数名、类型和默认值。工具说明要求模型省略不需要的可选字段。后端保留原有 `yield_time_ms` 别名，模型看到的名称仍是 `yieldTimeMs`。

Runtime 使用 Pydantic 校验原始参数。命令缺失或无效时，Runtime 返回参数错误。未知字段和校验失败的可选字段会被移除，剩余字段继续校验，缺省字段使用默认值。Runtime 不按错误值增加转换分支，也不把字符串数字或字符串空值猜成目标类型。有效的工作目录、等待时间和其他独立参数会保留。权限字段组成一个请求；组合无效时，Runtime 整体丢弃这组请求，回到默认权限。实际路径、权限、审批、Sandbox、Durable Intent 和结果核验仍走原流程。

Runtime 在结果摘要中告诉模型哪些参数被忽略，最多列出 8 个有界字段名，不回显值。权限组因组合无效被整体丢弃时，摘要还用固定文案说明原因（例如 `sandboxPermissions` 缺少 `justification`），并说明命令使用了默认权限。原始参数继续保存在 `raw_arguments_json`，`arguments_json` 只保存实际提交且校验通过的参数。模型历史不再回填省略字段的默认值，Shell 执行器仍在内部补齐默认值。这个规则只作用于 `run_shell`，其他工具保持原有校验。

- 模型提交最终答复时，Runtime 在同一事务提交答复和 Run 终态。未清除的 reconciliation 会使 Run 进入 `interrupted`，不会再强制模型继续只读核验，也不会清除未知 Durable Intent 或放行新副作用。
- 取消后 Worker 已退出时，RPC 返回 `canceled` 或 `interrupted`。系统记录取消完成时间；副作用未知不再作为取消失败。无 Worker 的 queued Run 如果已带有未确认副作用，也进入 `interrupted`。重复取消已中断 Run 返回原终态。Worker 仍存活时继续报告 `RUN_CANCEL_TIMEOUT`。取消请求后才返回的模型失败（例如卡住的请求到达恢复窗口截止）不会把 Run 改为 `failed`，Run 仍以 `canceled` 结束，ModelAttempt 保留实际错误码。
- 新 Run 的 Shell 不再设置默认进程总期限。`run_shell` 首次等待默认 10 秒，范围 250 毫秒至 30 秒；模型随后使用 `write_stdin` 等待，默认 30 秒，范围 250 毫秒至 60 秒。等待窗口到期只返回 `shell_running` 和 `sessionId`，不会结束进程或触发 reconciliation。ToolSpec 的 600 秒 watchdog 只限制单次启动、审批重试或跟进调用，审批等待不计入预算。历史 3600 秒 ToolSpec 仍可读取，但新工具不会用它限制进程寿命。
- 控制器把已有 Shell 结果转成超时或取消结果时，会保留已有输出和终止信息，并继续执行结果校验、输出限额和敏感扫描。进程清理和未知副作用仍按原规则处理。此修改不恢复旧结果中已经缺失的 stdout/stderr。
- Runtime context 使用 `recentToolErrorFingerprints` 表示最近工具错误。空列表不代表对账完成。LoopGuard 不把 assistant 文本变化或最近错误列表中的错误消失单独当作新进展。


### Shell 会话收尾

Shell 结果使用可选字段 `outputComplete` 和 `outputCaptureError` 分别记录输出完整性与安全原因码。`truncated`、`omittedBytes` 继续只描述原始输出上限。进程明确正常退出后的 `output_read_failed` 不单独建立对账屏障；扫描拒绝、持久化失败、进程读取循环异常和未知退出继续保留对账。结果携带原命令的 `outputCallId`，模型用它读取持久化输出，不能把 Shell `sessionId` 当成该 ID。`read_tool_output` 的分页结果保留 `outputComplete`；读取到保留内容的末尾不代表原始输出完整，旧结果的该字段保持 NULL。

Context 从未决 Durable Intent 投影最多 16 条 `reconciliationOrigins`，包含原工具、provider call ID、原因码和输出捕获原因，不注入原始命令或异常正文。空列表不代表对账已完成。LoopGuard 不再设置同一对账 epoch 的三轮恢复上限；有真实新事实可以继续，语义重复与无进展检测仍然保留。Step 进度签名保存对账与有效 Shell poll 标记，旧签名默认没有该标记。有效空输入 Shell poll 保持中性。正常完成仍检查未决 Intent，不会把未知副作用记成成功。原 Shell 退出回调已经记录的不确定结果，不会因空输入轮询再次返回而重复增加 epoch。

`ShellProcessManager` 继续使用现有 Run 资源和输出读取线程。每条输出流持有同一个敏感扫描器，轮询不会结束扫描器，也不会释放尚未完整的行。输出上限继续由原始字节计数控制。模型轮询只读取尚未交付的安全输出。

启动 ToolCall 可以完成一次 `shell_running` 观察，但原 Durable Intent 保持 `running`。Runtime 在初次结果提交后才启用退出回调。退出回调更新原命令的 canonical/UI 结果、Workspace diff 和 Intent，并在同一 SQLite 事务中产生事件。Runtime 不会改写模型已经收到的历史结果。`read_tool_output` 在命令退出后读取原命令累计输出。

当前 Run 的 `ToolConcurrencyGate` 只保护提交/启动窗口，不保留整个 Shell 生命周期的占用。删除 `shell_session_busy` 和对应 retain/release 门控；同一 Run 可以继续启动命令、执行文件变更和协调子任务。其他 Session 的 Run 使用各自的 gate，可以在同一个 Workspace 并行执行 Shell 和其他普通副作用。空输入观察不会新建 Intent，也不会重复获取该 Run 的 gate；非空输入先核对 Run 内会话，再创建输入 Intent。输入沿用原进程权限，不能借此扩权。同一个 Workspace 的并发修改可能让 Workspace observation 或 diff 包含其他 Session 的变化。权限、Sandbox、Durable Intent、取消和进程组清理仍按各自 Run 独立记录和收敛。

模型直接提交最终答复时，Runtime 先停止活跃命令并完成退出记录。Runtime 保留答复，但把提前停止命令的 Run 记为 `interrupted`。其他最终化和取消路径也会清理会话。已知退出与副作用未知分别记录；Runtime 不会把正常等待写成 reconciliation。运行中的 Intent 在重启后继续走原有恢复流程，Runtime 不会根据 PID 重连或自动重放命令。LoopGuard 仅对当前 Run 中仍运行且参数有效的空输入观察跳过重复判断。

### Projectless 文件提交与 Skill 写入权限

Seatbelt 编译器为数据目录内的当前 Workspace 保留祖先路径的 metadata 和存在性检查。Shell 因此可以使用绝对路径执行 `mkdir -p`，也可以在 Workspace 内执行 `ls -la`。该例外不开放祖先目录的内容、列举或写入，也不开放其他 Session；hard confidentiality deny 保持不变。

`secure_workspace_move` 向受控 helper 传递已核验的 Workspace 目录 fd。helper 核对目录身份，并从该 fd 向下使用 `O_NOFOLLOW` 访问目标。它不再从 `/` 逐级打开 `.eidos` 等受保护祖先。当前 Projectless Workspace 的普通文件沿原有 Workspace Permission 执行，不逐次审批；其他会话和数据文件仍受数据目录 deny 保护。helper 的新建提交按 errno 区分目标已存在与其他失败，诊断只记录固定阶段和数字 errno。

Base/Effective Permission 的 `approvalWriteRoots` 标记用户 Skill 存储目录。字段默认空，旧权限快照仍可读取；新 Run 的产品权限工厂填入数据目录的 `skills`。Skill 激活只提供读权限，普通 Skill 的写入必须来自明确的附加授权。Runtime、PermissionPolicyEvaluator 和 Seatbelt 使用同一授权范围；精确文件授权不会开放同目录其他文件。Seatbelt 只允许获批目标祖先的 metadata 检查，不开放祖先目录内容。`skills/.system` 作为独立 protected write path 默认拒写，即使它被选作 Workspace 也需要高危人工批准具体变更；full_access 沿用已确认模式。

裸 Shell 的无沙盒执行继续先审批，但执行模式本身不触发高危人工确认。命令、cwd 或已预览脚本按字面引用 Eidos 私有数据、Runtime、系统 Skill、受管资源或它们的上级目录时，Runtime 将请求标为高危人工确认，auto_review 不调用审查模型。这项检查只识别直接写出的路径，不能发现间接构造的路径。auto_review 可以批准普通操作；审查证据与人工提示必须说明命令及其子进程使用宿主权限，原路径与网络限制不再强制生效。受控文件 helper 可在明确审批后不使用 Seatbelt，但 Runtime 会继续核验每个目标的保护范围、身份和版本。权限等待后的重物化、Durable Intent、最终内容验证和 Reconciliation 规则保持不变。Skill 文件修改不重写当前 Turn 的 Catalog Snapshot；后续 Turn 重新发现修改后的内容。

### 产物预览与反馈

本轮实现沿用 `Renderer → typed preload IPC → Main → RuntimeClient → WorkspaceExplorerApplication → WorkspaceReader`。Main 的 `ArtifactPreviewManager` 只保存短期资源授权和原生网页视图。文件权限、Workspace 身份和有界读取仍由 Runtime 判定；Renderer 和网页不直接使用 Node 文件 API。资源授权绑定 WebContents、Session、execution root、Workspace 身份和所选文件版本。每个资源块都重新检查版本。文本资源完整扫描后才释放原始字节；扫描产生脱敏替换时，原始资源会被拒绝。

图片/PDF 在主 Renderer 中作为被动资源加载。可运行的 HTML 使用没有 preload 的 sandboxed `WebContentsView`，并使用独立临时 Session。该视图不共享主应用的 IPC 或 Cookie。Main 注册资源协议、拒绝额外权限和下载，并在生命周期结束时清理视图及授权。Browser 的网页和滚动状态不是持久业务事实。网页地址识别在 Renderer 边界使用直接依赖的 `tldts`；不能识别为地址的无空格输入转为 Google 搜索。刷新通过 Renderer 状态触发一次逆时针半圈图标动画，不显示独立加载提示。当前网页面板不渲染标注入口。

`record_workspace_change` 在同一 SQLite 事务内记录准备后的 Diff 和 `item.updated` Event。Event/Outbox 将更新后的 Item 投影为 `item/updated`。Desktop 的“最近一轮”从已有 Item/ToolCall 读取，不维护另一个 Run 成功状态。准备中、完成和失败仍使用原 ToolCall 状态。原始模型参数流不作为可执行补丁展示。

Desktop 的 `TurnResults` 在每个 Run 的最终回答文本之后、回复复制和反馈操作之前投影文本修改和产物。它从分页后的 Session Item/ToolCall 记录读取，不创建 Artifact 表或第二套执行状态。Projectless Session 同样投影文本修改卡。文本卡通过独立 text-review 面板审查持久化补丁，不依赖 Git；面板不列入工作区工具菜单。文本修改按路径归组。卡片和两种审查入口共用 `projectNetFileDiff`，按补丁顺序显示范围开始到结束的净增删，不显示“累计”标签。新建 5 行后替换其中 1 行仍显示 +5/-0；已有内容改回原样显示 +0/-0。系统保留完成状态、改名后的路径和最后一条记录的定位。补丁缺失、内容衔接冲突、未完成或结果未知时，统计保持未知。产物标题来自声明中的可选标题或文件名。`OutputContent` 按执行目录和相对路径保留当前 Session 最新声明。Files 只负责文件树和预览。

Runtime 的 `project_tool_text → display_file_diff` 为内联普通 Unified Diff 补充展示文件头。适配器使用已锁定的 `unidiff` 校验补丁和定位每个文件，不依赖文件头中的时间戳。它保留原来的新增、删除、改名路径和所有修改块，并将 Eidos 换行说明移到展示文件头中，使仅换行变化也能显示零行增删。Session 快照、继承历史和实时 Item 通知共用这个入口。SQLite 中的原始补丁不变；大补丁或展示头使文本超出内联上限时，系统仍使用原始文本的大小、Hash 和分页读取。卡片没有内联补丁时仍保持统计未知。Python 和 Renderer 共用 `protocol/fixtures/text-diffs-v1.json` 验证展示格式与统计。

`persisted-file-diff.ts` 只投影已保存的补丁，不读取当前 Workspace。Node 依赖 `diff==9.0.0`（jsdiff，BSD-3-Clause）负责标准补丁解析、严格应用和最终差异生成；现有 `react-diff-view` 负责展示。Eidos 保留记录顺序、状态核验、改名归组和有界历史重建。既有文件未记录的行只使用内部稳定标识；系统只从后续补丁学习可证实的旧内容，且不把内部标识放进展示补丁。净补丁使用零上下文，避免补造未记录文本。单文件重建上限为 50,000 行、4 Mi 个字符和 512 个补丁，重建预算为 100ms，最终比较超时为 50ms；超限或不一致时保留原始记录并显示未知统计。系统不修改持久化补丁，也不调用文件写入或当前 Git Diff。

文本修改卡的增删数字复用 Git 审查的 `git-review-stat` 样式，使用相同的界面字体、13px 字号、550 字重和等宽数字。文本审查中的 Diff 行号继续共用 Git 审查的 gutter 样式。Renderer 原生样式测试在完整 CSS 加载后比较卡片与 Git 审查的最终字体属性。

产物身份由内置 `declare_outputs` 的成功 ToolResult 提供。`RunResources` 将该工具作为 direct、single-batch 的内置工具注册；系统级 Agent 指令要求模型仅对用户期望接收的独立终态交付文件调用，文件被创建或修改不等于交付物，项目内普通修改仍是工作区变更，中间文件默认不声明，Skill 不负责定义工具的适用范围。工具使用现有 Pydantic 工具 Schema 和通用结果投影。其 Adapter 使用 Run 固定的 WorkspaceIdentity，通过 WorkspaceReader 的 fd-relative 边界核验普通文件元数据，并复查整个批次。文件读取采用非阻塞打开，特殊文件不会在类型检查前阻塞；符号链接、多硬链接、文件 owner 不匹配、敏感路径和 `.git` 路径不能声明。该工具不读取文件内容，也不改变文件；声明只存在于控制器正常提交的 ToolResult 中，所以它沿用只读工具执行链、取消和结果提交语义，不增加独立持久化动作或 Durable Intent。现有控制器继续承担结果校验、敏感信息扫描以及 ToolResult/Event/Outbox 的同事务提交。

Adapter 的成功和失败出口都通过现有 `canonical_tool_result` 封装，并显式使用 `DeclareOutputsResultData`。结果在进入控制器的首次严格校验前就带有 `toolName` 和契约版本字段。失败结果保留原始错误码，控制器不放宽结果校验。本次结果封装修复尚未进入测试阶段。

声明结果包含 executionRoot、outputs（path、可选 title、sizeBytes、version）。version 沿用文件身份、大小和修改时间生成的版本标识，不是内容快照或质量证明。输入每批最多 20 项，路径沿用 512 UTF-8 字节上限，标题最多 120 个字符。任一核验失败时，整个调用没有成功声明；后续成功调用按文件新增或更新，省略其他文件不撤销其声明。Renderer 只接收 builtin/eidos.declare-outputs 的成功结果；Shell 观察、Diff、文件后缀和回复标记不产生交付事实。工具结果仍通过现有 resultJson 传递，不修改 RPC Envelope 或 SQLite Schema。

修改卡的 Review 请求携带 Run、文件路径和 Item 定位，并打开右侧的最近一轮 Diff。`AppShell.handleOpenReview` 只要求存在当前会话，不使用 Git Review 的工具可用性作为条件。文本审查面板读取持久化 Item/ToolCall 补丁，非 Git 和 Projectless 会话也可以打开；面板仍不列入工作区工具菜单。文本审查与 Git 审查共用统一的 `44px` 工具栏栅格（`28px` 控件高度、`7px` 圆角）与通栏细线列表组件 `ReviewFileHeader`：分组标题采用 `30px` 通栏条，文件行采用 `38px` 通栏细线行，展示文件类型图标、弱化目录前缀与突出文件名、增删统计，并在右侧固定槽位常驻编辑器与工作区打开图标（避免悬停位移）；Git 审查列表聚焦审阅与评论反馈，不再在文件行与 Hunk 栏内嵌暂存/丢弃/暂存块按钮；展开态统一 Diff 使用旧/新双列行号，窄侧边栏保留紧凑单列行号，并共用语义语法高亮与低饱和 Diff 色板；针对单轮内多次工具调用，通过公共 `projectNetFileDiff` 聚合为该范围的最终净差异，避免暴露中间冗余步骤。支持内置预览的产物卡同时复用 Workspace Explorer、隔离 HTML 预览、Main 的受控系统应用打开入口和 Finder 显示能力；DOCX 等没有内置预览的 Office 产物只展示系统应用打开和在 Finder 中显示。当前没有可证明安全的本轮 Checkpoint 恢复入口，因此卡片的撤销操作保持禁用并显示原因。

本轮没有数据库迁移或第二套 Artifact 表；浏览器地址识别新增直接依赖 `tldts`。

以前产物预览修订有自动验证记录。2026-09-13 的产物声明修订已经补充并通过对应的 Runtime、协议、Main 和 Renderer 测试。具体限制和未完成的人工验收见 `docs/current/limitations.md` 的“本轮产物实现的边界”。

### 回答流式输出

普通采样和 RunFinalizer 复用 `ModelRunner → StreamingSensitiveScanner → AssistantStreamWriter → SQLite Event/Outbox → item/delta → Main → typed IPC → Renderer`。Writer 立即发布首段安全文本，之后按 100 ms 或 4 KiB 批量刷新，每批合并为一个 `item.delta` 事件，避免每行都触发 state 提交、历史 fsync 和通知；批内尾段由下一段文本、完整响应、断流或中止时刷新。Writer 把大文本拆成有界片段。Writer 保留未闭合的尖括号尾部，并阻止已识别的 Provider 控制标记；完整响应校验仍由原有 Runtime 链路负责。正常完成复用当前 Item，不再把整个回答重复写入。校验失败或断流会结束当前草稿；取消和重启沿用已有 Item 终态与恢复规则。Context Repository 排除 in-progress 和 incomplete Assistant Item。

新 delta 的 `offset` 在追加内容的同一 SQLite 事务内计算，单位为 UTF-16 code unit，与 JavaScript 字符串长度一致。该字段只扩展 Event payload 和 Notification，不增加 DB 列或第二套状态。Renderer 对已有 Item 的 started 重投不再覆盖本地内容，并拒绝重复或有缺口的 offset。Run 结束时的持久快照刷新负责最终内容校正。旧 Event 不带 offset，继续兼容读取。旧 Desktop 的严格通知校验不接受新增字段，所以 Desktop 与 Runtime 必须一起更新。

该路径不增加模型调用、传输连接或工具参数流式能力。现有按行敏感扫描仍限制无换行文本的显示时机。`test_model_retry_recovery.py` 已包含可见草稿持久化、断流后新旧 Item 分离和迟到 Writer 拒绝用例；本轮文档核对没有执行这些测试，也不补造真实 Provider 验收结果。

### Skill 设置管理

Desktop 的技能设置沿用 Renderer → typed preload IPC → Main → RuntimeClient → ExtensionApplication 链路。`SkillManagement` 复用 `SkillCatalog` 的目录发现和内容校验。`skill/list` 与 `extension/read` 返回管理列表，包含已禁用技能和未启用插件提供的技能。管理数据增加 `sourceKind`、`enabled`、`available` 与可选 `icon`。技能图标优先从技能根目录下 `assets`（及兼容 `assents`）目录读取 `<skill-name>-small.svg`，若不存在则读取 `<skill-name>.png`，并转为 base64 Data URL 随 `skill/list` 返回；两者均不存在时为 `None`，前端无缝回退为首字母占位符。`enabled` 表示技能自身开关，`available` 表示所属插件是否可用；技能开关不替代插件授权。

Runtime 的 `skill/detail` 返回完整 Markdown、去掉 frontmatter 的正文和经过目录发现校验的 canonical 技能目录。Desktop 按需读取详情，复用 Markdown 渲染、剪贴板和 Main 的 Finder 能力。详情的 Markdown 不继承当前 Session 的 Workspace 链接处理上下文。原有 `skill/read` 与 Run 内技能读取仍按可用 Catalog 工作。

SQLite schema v12 增加 `skill_states`。Runtime 将技能开关、卸载标记、待清理状态和目录身份存入该表，并在同一事务写入 `skill.state_changed` Event/Outbox。旧数据迁移后没有覆盖项，技能默认启用。系统技能允许保存开关，但不能卸载，也不会通过设置修改 `.system` 文件。

新 Turn 的 extension snapshot 保存 `excludedSkillIds`。SkillCatalog 仅按该快照排除禁用或卸载技能，不在当前 Run 读取可变设置。历史快照缺少该字段时按空清单处理。设置变更不修改已固定的 SkillCatalogSnapshot，也不撤销当前 Run 已获得的技能资源。

个人分类包含独立用户技能和插件技能。独立用户技能先持久化卸载标记，再核验目录 owner、inode/device 和完整 tree hash。Run 扩展快照记录 `skillCatalogIds`，只有实际固定该条目的非终态 Run 阻止文件清理；旧快照缺少引用集合时仍保守等待，已排除的条目不阻断。没有引用者时把目录移至确定命名的私有暂存目录，再调用标准库的 fd-relative `shutil.rmtree`。清理失败或中断时，数据库保留待清理状态。现有扩展清理回调、设置列表读取和 Runtime 启动会重试；目录身份或内容变化时，Runtime 保留文件，不删除替换后的内容。暂存目录允许重启继续部分清理。存在待清理记录时，同名工具安装会拒绝提交；清理完成后的显式工具重装会移除卸载标记。

插件技能只保存单技能卸载标记，不删除插件包内文件，因此不会破坏插件 hash 或影响其他 Skill/MCP。插件重启或开关不会移除该标记。当前实现保守地等待所有非终态 Run 结束后清理独立用户技能，不新增后台清理线程。

本次设置重构已进入测试阶段。Runtime 管理、数据库迁移、协议 Fixture、Main 集和 Renderer 行为测试已经补充。定向测试、协议契约检查、Python 检查、Renderer 状态与行为测试、构建、Seatbelt 和 Electron smoke 已完成。Runtime 全量测试首次运行发现 4 个旧 schema 断言和 1 个方法请求类型复用问题；修正后，5 个失败用例已定向通过。Main 全量测试首次运行发现 1 个错误测试期望；修正后，该场景已定向通过。人工 UI 验收和真实 Provider 验证仍未完成。


### Run 权限模式

调用链保持为 `Composer → preload → Main → run/start → Run 快照 → PermissionPolicyEvaluator → ApprovalCoordinator → 原 Tool 执行链`。权限决定仍属于 Eidos。实现复用现有 Model Gateway、Approval 事务和权限物化，没有新增依赖、独立 Agent Loop 或第二套审批状态机。

低风险操作使用同一 ToolExecutionController 的免审批入口，继续先提交 Durable Intent，再执行和核验。用户已经审阅启用的 MCP Server，其工具明确声明 `readOnlyHint=true` 时不逐次审批，也不调用自动审查模型。缺失或非只读声明继续审批；非破坏性和幂等声明不能代替只读声明。Runtime 信任已启用服务的只读声明，但该声明不是操作系统保证。声明进入现有工具契约 Hash；MCP 继续按 external 类型保留提交窗口、取消、Sandbox、结果校验和未知结果记录。此调整不把 MCP 改为并行只读工具。旧待审批工具只接受审批标记从 true 到 false 的兼容恢复，参数、结果、来源 Hash 及其他契约字段必须保持一致；新工具调用继续使用严格的当前契约绑定。

内置 `web_search` 使用用户选择的默认服务授权，不逐次审批，也不产生 Shell 网络 Grant。Skill 安装的下载阶段只为审阅取回公开内容，不单独审批；最终安装审批展示内容，一次决定覆盖两个步骤。旧版遗留的下载待审批仍按原审批恢复。Shell 对普通宿主文件的读取已经由默认 Seatbelt 放行，显式申请相同读取权限直接返回 `already_granted`；请求涉及受保护读取范围、额外写入、联网或沙盒外执行时继续按原权限判断。文件工具的读取范围保持不变。Run Grant 来自带 `grantScope=run` 和 `permissions` 的已批准记录：`permission_request`，`manual` 与 `auto_review` 下的 `networkAccess`/`gitWriteAccess` 命令审批，以及请求审批模式下工作区外已有文件的写入审批。旧版可安全恢复的待审批记录继续处理原决定；存在未完成 Intent 时，系统保留原中断与未知结果记录，不自动重放操作。

Composer 提供 `manual`（请求审批）、`auto_review`（替我审批，推荐，新用户默认）和 `full_access`（完全访问，风险）。选择只影响下一次创建的 Run。已有 Run 的会话从同一个最近 Run 读取模型和审批模式。Draft 会话在首个 Run 被 Runtime 接受后，Renderer 将返回 Run 的模型和审批模式保存到 `localStorage`，作为新会话默认值。Draft 和没有 Run 的会话使用这组默认值；没有有效默认值时，审批模式使用 `auto_review`，模型使用列表中的第一个模型。已保存的默认值保持不变。设置控件的临时修改只影响当前会话。已有会话的后续 Run 不会改写新会话默认值。

审批模式选择器位于 Composer 底栏左侧，采用无外边框的自定义下拉菜单（ApprovalModeSelector），与模型选择器保持一致的视觉风格。用户在下拉菜单切换至完全访问模式时，由 Desktop 弹出应用内风险确认对话框（ConfirmDialog）；确认后切换为完全访问，任务启动前不再重复弹窗。Main 在完全访问请求中发送 `fullAccessConfirmation=full-access-v1`；Runtime DTO 拒绝缺少确认版本的完全访问请求。保存的默认值可以是 `full_access`，后续新 Draft 会沿用该模式，载入默认值时不会再次弹出确认框。模型和 Tool 参数没有切换模式的入口。重新回答和编辑后重发会携带 Composer 当前选择的审批模式。Main 沿用普通发送的完全访问确认标记，Runtime 通过同一个 Run 创建入口固定模式和权限。旧调用方省略模式时，Runtime 从 SQLite 读取原 Run 的模式，保留自动审批；原 Run 为完全访问时，旧调用仍按人工模式创建新 Run。原 Run 的模式和权限快照保持不变。

Run 固定模式、基础权限、Sandbox Policy 和确认版本。SQLite v13 在 `runs` 增加 `approval_mode`，旧 Run 默认为 `manual`；该版本在 `approvals` 增加 `review_json`，旧审批默认为空。迁移沿用事务和失败回滚。Runtime 在执行前检查 Run 模式与权限快照一致。当前自定义权限没有配置、解析器或 UI；后续可以在既有 Run 权限快照工厂和 PermissionPolicyEvaluator 中接入 `config.toml`，本期不接受 `custom` 模式。

请求审批模式继续使用原有审批入口。自动模式只接管原本进入 ApprovalCoordinator 的动作，普通 Workspace 写入和默认沙盒 Shell 不额外调用模型。Runtime 将 Eidos 私有数据与保密路径、Runtime、系统 Skill 和受管资源修改保留为高危人工请求。auto_review 先让审查模型分诊：用户消息没有要求这一受保护范围时，模型可以直接拒绝，不打扰用户；模型允许、无法判断或分诊失败时，用户通过 danger 样式的审批窗口决定。模型不能批准这类请求。普通 Git、项目 metadata 与沙盒外执行按实际影响进入普通审批。参数无效、身份变化、版本冲突、取消和结果不确定仍按实际错误处理。自动审批覆盖文件扩权、Shell 扩权、权限 Grant、网络拒绝后的申请，以及仍需审批的 MCP 和 Eidos-state 操作。Coordinator 先持久化 pending，再使用当前 Run 固定的模型进行独立请求。请求不包含主执行模型的对话状态，也不开放可执行工具。支持 Function Tool 的模型通过一个结果 Schema 返回判断；其他模型返回严格 JSON。Runtime 验证完整返回结构、风险和理由，未知风险不能批准。模型只能自动批准 low 和 medium 风险；模型允许但评估为 high 或 critical 的操作转给用户决定。

审查证据包括当前 Run 及之前最近 32 条用户消息、具体 Tool 参数、权限请求和完整 Diff。用户消息按从新到旧保留，每条最多 4 KiB 首尾预览，总计最多 20 KiB；超出部分标注省略，避免长粘贴内容让后续审查全部超限。Shell 普通自动审批还包含真实执行边界、Eidos 保护路径和最多 3 个、每个最多 8 KiB 的本地脚本预览；脚本相对路径跟随命令段开头的字面 `cd`。Runtime 在启动前复检脚本版本。系统不把脚本预览当作完整依赖图，内部版本不进入审查模型。具体范围和旧待审批兼容规则见 [审批策略](features/approval-policy.md)。Base Hash 等工程校验值仅用于内部检查，不进入审查模型上下文。策略把项目内容、工具输出和操作理由作为不可信数据。请求最多 48 KiB、答复最多 8 KiB、理由最多 400 字符。超过上限时先把 Diff 和参数改为首尾预览，仍超限才让模型拆小操作。审查没有固定总时限，依靠 Provider 的连接与读取超时和用户取消；无效答复重试一次。明确风险拒绝保留并去重；审查失败、不可用或证据超限作为“暂时无法批准”返回模型，可以重试，不询问用户。首次未知风险把缺失证据返回模型；同一操作再次无法判断时交由用户决定。请求指纹纳入用户证据，新用户指令可触发重新评估，模型重复相同请求仍去重。

审批决定、理由、风险、模型标识、策略及证据 Hash、可取得的 Token Usage 和耗时写入原 Approval 记录。该记录与 Tool 状态、Run 状态、Event/Outbox 同事务提交。事务验证审批来源与 Run 模式一致。取消优先于迟到判断。Runtime 重启后重新审查未完成的自动审批；审查没有副作用。已经转给用户的请求在待审批记录中保存 `reviewEscalation`，重启后仍由用户决定；待处理的高危人工确认同样如此。Desktop 在自动审查时通过位于底栏上方的状态胶囊（ApprovalStatusBanner）展示“模型正在审查操作…”与动效进度，并保留取消入口；Feed 展示审批状态与拒绝理由；实际决定来源保存在 Approval 记录中。ToolResult 区分模型拒绝和人工拒绝。审查用量保存在 Approval 中，当前 Context Usage 展示仍只反映主模型上下文。

完全访问使用 `fullAccess` 权限快照，启用网络并移除 Eidos 路径 deny。Shell、受控文件 helper 和 MCP 执行不使用 Seatbelt。所有操作直接执行，不创建逐项 Approval，不进入 waiting_approval，不记录模式授权，也不调用审查模型或人工窗口。共享执行入口仍先提交 Durable Intent，再执行和核验。模型不暴露 request_permissions，并被指示使用普通参数。历史或冗余的网络、Git 和沙盒权限 request 参数按完全访问模式直接执行。历史的完全访问审批卡片不再显示。文件工具允许绝对路径访问，但仍拒绝不支持的链接和特殊文件；Shell 使用当前 macOS 用户的权限，不能绕过操作系统 ACL、TCC 或只读卷。该模式没有管理员提权，也没有无界输出或自动重放不确定副作用。

高危审批协议在原请求 JSON 中增加可选的 `requiresHumanConfirmation` 和 `riskWarning`。Main 严格验证这两个字段，再传给 Renderer。审批界面只显示一个简短风险提示框，高危与沙盒外执行提示合并为一句。标识来自 Runtime，不接受工具参数设置。SQLite 沿用原 Approval 表；auto_review 下的高危决定来源是 manual，事务核对持久请求标识后才接受该来源。普通扩权的模型审查行为保持不变。文件准备可以生成受保护目标的候选 Diff；实际提交仍要求对应人工决定或已批准的 Run Grant，并在提交前核验目录、文件身份与 Base Hash。

## 输入引用与草稿

本节描述输入引用、草稿和 Composer 布局。`pnpm test` 与 `pnpm test:composer-layout` 已通过。子 Agent 历史分页和通知刷新也有定向测试。自动化结果和未完成的人工验收范围见 `docs/current/limitations.md`。

输入链路是 `Composer / WorkspaceExplorer → InputContext → preload typed IPC → Main → input/* RPC → InputContextApplication → InputContextRepository`。Main 提供系统文件选择、剪贴板图片、右键菜单和拖放文件路径转换。Renderer 不直接读取文件。Runtime 读取选中的内容，检查文件身份、大小和敏感内容，并生成带来源、摘要和类型的不可变引用。

Schema v14 在 `items` 增加 `input_references_json`，并增加 `input_references` 与 `input_drafts`。v13 → v14 升级通过现有事务执行；此前受支持的版本沿原有升级链进入 v14。引用正文与图片使用现有 JSON Blob 存储。SQLite 保存引用元数据和 Blob 指针。Blob GC 保留这些指针。每个 Session 的草稿保存文字与引用 ID；尚未创建 Session 的输入使用 `new-conversation` 草稿。Renderer 的草稿状态只是编辑缓存，持久事实仍由 Runtime 管理。

Composer 的原生 textarea 使用 Chromium 的 `field-sizing: content` 按当前内容和宽度计算高度。CSS 保留 56px 最小高度、168px 最大高度和超出后的内部滚动。Renderer 不再临时缩小正在编辑的输入框来读取 `scrollHeight`，因此等高编辑不会通过中间布局改变 Execution Feed 的滚动位置。

Markdown 的组件映射不再依赖整个 ArtifactActions 上下文对象。链接和图片组件直接读取当前上下文，单行输入和全选删除引起的父组件更新不会重新挂载代码块或图片。实际 Session、执行目录或文件版本变化仍由原预览链路重新读取资源。真实 Electron 布局测试使用含代码块和图片的历史记录，并覆盖单行输入、全选删除、多行删除、组合输入事件、自动换行、宽度变化和高度上限。

`input/prepare` 固定引用，`input/read` 返回预览，`input/draftRead` 与 `input/draftWrite` 读写草稿。`run/start` 接收引用 ID。Runtime 在接纳 Run 前解析这些 ID、检查总量和模型图片能力，并重新核对 Skill、MCP、Plugin 的可用状态和版本。Run 的用户消息与引用元数据在同一现有事务中提交，并经 Event/Outbox 投影。编辑重发、重新生成和 Fork 保留原引用；编辑重发可以显式移除引用。引用不会复制审批或权限授权。

文本和 PNG/JPEG 图片使用内容快照。目录使用最多 200 项的一层目录摘要。未解析的二进制文件和较大的文本使用位置引用。目录和位置引用不代表子文件或二进制正文已经进入模型上下文。Runtime 不会因为引用而赋予模型额外写权限。后续工具读取和操作继续使用现有权限流程。

文件引用按来源路径和内容区分。用户可以分别引用不同目录下的同名文件，包括 `SKILL.md`。`input/prepare` 默认拒绝 Eidos 数据目录中的路径；已有 Session 的当前工作区位于数据目录内时，系统只允许引用该工作区中的路径，数据目录本身不能作为例外。该保护也覆盖数据目录内的 Skill 文件。界面将 `WORKSPACE_SENSITIVE_PATH` 显示为路径受保护，并提示用户将需要引用的普通文档复制到当前工作区后重新选择。

Context Builder 从用户消息关联的持久引用读取内容，并标记来源、SHA256 和资料边界。图片通过现有 Pydantic AI `BinaryContent` 进入支持图片的 Provider。Context 预算排除 base64 字符串的文本计数，并加入按尺寸估算的图片开销。压缩事实保留引用来源和 ID。Skill 使用现有 Catalog、Activation、Resource 流程；MCP 和 Plugin 选择保留用户选择的来源；已启用且可用的工具直接提供。选择不会安装扩展、绕过授权或在运行中替换快照。

Runtime 沿用敏感内容检查和引用快照存储来保存粘贴文本（`kind: text`）。`InputSnapshot` 对粘贴文本采用 512 KiB 上限。`input/read` 最多返回 65,536 个 Unicode 码位适配协议行上限。Context Builder 为当前 Run 的粘贴文本分配一份共享预算。超过预算或来自之前 Run 的粘贴文本使用预览和分页入口。`read_tool_output` 在 `stream='context'` 下用用户消息 itemId 和 `reference` 序号读取当前 Session 的粘贴文本，范围包括 Fork 继承的历史。其他类型的附件继续使用各自的读取规则。

Python 的输入 DTO 通过 `node scripts/generate-input-contracts.mjs` 生成 `desktop/shared/input-context.generated.ts`。生成器使用现有 Python 环境和已锁定的 `json-schema-to-typescript`，没有引入生产依赖。Main 与 RuntimeClient 继续执行边界校验。

## Plan 模式

用户通过 Composer 的模式选择或输入开头的 `/plan` 显式选择 Plan。`run/start.workMode` 默认为 `execute`。Runtime 把模式保存在 Run 上。模型不能改变模式。Plan 与 `manual`、`auto_review`、`full_access` 权限模式独立；原有工具与权限流程继续生效。

调用链为 `Composer / PlanPanel → typed preload IPC → Main RuntimeClient → Method Registry → PlanningApplication / RunApplication → PlanningRepository / RunSupervisor → ToolExecutionController`。Python Pydantic 是新增 DTO 的定义来源。`scripts/generate-planning-contracts.mjs` 生成 Desktop 类型，`desktop/shared/planning.ts` 校验跨进程数据。

主 Run 的工具注册表提供 `request_user_input`，Plan Run 额外提供 `write_plan`。Runtime 只对计划写入检查 Plan 模式；澄清仍要求 Run 活跃。`request_user_input` 每次接收一到三个问题，支持单选、多选和文字回答；用户可以填写自定义回答或明确跳过。控制工具可在混合批次中按顺序执行；没有可执行计划时允许直接说明调查结论或阻塞原因。可审阅计划必须由 `write_plan` 保存，不能把普通文本当成已保存计划。

澄清请求、问题、答案和 ToolCall 关联保存在 SQLite，并写入 Event / Outbox。单独提问且没有活动 Shell 时，请求创建与 Run 转为 `waiting_input` 同事务提交，Worker 退出；回答后 Run 转回 `queued`，恢复原 ToolCall。混合批次或活动 Shell 下保持 Run `running`，原 Worker 暂停有效执行计时、等待答案并继续后续调用，不丢弃 Shell 所有者或剩余批次。答案提交仍检查请求和 Run 所有权，重复相同答案保持幂等。取消关闭待回答问题，启动恢复不重放未知副作用。

Schema v15 增加 Run 模式与计划版本引用、`plans`、`plan_revisions` 和 `user_input_requests`。v14 升级通过 SQLite 表重建扩展 Run 的状态 CHECK，并保留索引与外键检查。数据库是计划内容、版本和确认状态的唯一事实来源。

计划文件位于 `<EIDOS_DATA_DIR>/plans/<session-id>/<plan-id>/plan.md`，默认根目录为 `~/.eidos`。Runtime 用专用工具保存文件，不扩权开放整个数据目录。`write_plan` 经过已有 Durable Intent、结果校验与结果提交流程。文件是数据库内容的可恢复投影。Runtime 记录投影 Hash，并拒绝静默覆盖外部修改。用户可以在界面编辑、打开 MD 文件，或将外部修改载入为新版本。文件访问使用有界读取、无符号链接路径打开和临时文件替换。

`write_plan.readyForReview=true` 保存完整计划并结束当前 Run。用户通过 `plan/edit` 修改正文，或通过新的 Plan Run 提交修改意见。界面确认时提交 `planId + planRevision`。Runtime 在创建普通 Run 的事务中核验所属 Session、当前版本和待确认状态，记录确认并绑定执行 Run。已确认的版本不可修改，执行 Context 从对应的不可变版本读取正文。Main 只根据 Runtime 返回的计划路径打开文件。


Renderer 的计划状态按 Session 隔离，切换会话时不展示旧问题或计划，旧请求的迟到响应也不能覆盖当前状态。澄清表单按请求 ID 重建，答案和跳过状态不跨请求复用。计划卡片只展示已完成且成功的 `write_plan`；失败、取消和拒绝沿用普通工具结果展示。快照中的澄清参数复用 `RequestUserInput` 校验与序列化；无效参数不进入展示投影，原始 ToolCall 记录保持不变。

### Plan 工具结果与写入失败边界

`request_user_input` 和 `write_plan` 构造结果时显式传入各自的结果模型。公共 `tool_result` 将该模型交给既有 canonical 校验，不放宽通用 DTO，也不维护另一份工具名映射。

计划写入先校验 Run、计划所属 Session、版本、确认状态、外部文件修改及正文大小，再提交 Durable Intent。Repository 在事务内重复核验。已知发生在内容写入前的 `PlanWriteRejected` 返回普通工具错误；该错误不留下不确定副作用。提交计划或投影文件之后的异常仍由原有对账流程处理。Schema 明确要求新计划省略 ID 和版本，修改时使用工具返回的值。

### 澄清参数纠错与展示

`request_user_input` 的字段说明提供完整嵌套示例、题型约束和自定义输入说明，工具名称与原始描述保持不变。Pydantic 校验最多保留八项字段路径与错误原因，不回传参数值；参数错误反馈说明问题尚未提交，并给出修正方式。Runtime 的参数错误指纹区分首项字段路径和原因，不包含参数值、错误文案或问题措辞。连续相同校验错误仍受原有 LoopGuard 限制。失败或取消的澄清调用沿用普通工具结果展示，只有成功的回答结果进入澄清历史。

## 子 Agent 委派（Schema v29）

本阶段采用父任务负责分工和汇总的模式。父 Run 通过 `spawn_agent` 创建内部子 Session 和 queued Run。Runtime 复用 `RunSupervisor → RuntimeEngine → ToolCallRuntime`，不增加第二套 Agent Loop、调度服务或数据库。子 Session 复用父任务的 Workspace 身份或 Worktree 绑定，但不拥有 Worktree。子任务使用独立上下文。内置类型继承父模型，自定义类型可以使用已配置的其他模型。子任务继承父 Run 的审批模式和扩展快照；父 Run 活跃时可使用它已批准的 Run 范围 Grant。子任务不继承父任务的完整对话。

Runtime 保留三个内置角色，并支持用户 TOML 定义的自定义类型。省略 `role` 时，Runtime 使用 `default` 处理通用任务。`explorer` 专注具体的代码调查、调用链、命令统计和证据整理。`worker` 负责分配范围内的实现和验证，并保留其他 Agent 的修改。角色记录来自 SQLite；ContextBuilder 根据该记录注入独立的 developer 指令层，续派时保持原角色。自定义定义由 `AgentCatalog` 解析。`model.provider_id` 与 `model.config_id` 成对校验，省略模型设置时仍继承父模型。`instructions` 以来源明确的用户配置层进入子任务，不改变 Runtime 权限。

三个角色共用普通文件、Shell、Skill、图片、只读记忆、产物声明和已启用扩展工具的执行链。MCP 按父 Run 固定扩展快照启动，可用工具直接进入对应角色的工具集合。三个角色继承父 Run 的审批模式和权限；`explorer` 是任务分工，不提供强制只读保证。所有操作仍受自身权限快照、审批、Seatbelt、Durable Intent 和结果核验约束，`full_access` 继续使用既有例外。子任务只暴露父消息通道 `send_message`，不暴露委派工具、`request_permissions` 或 `request_user_input`；父任务负责用户交互和直接扩权。子 Session 不能通过普通 `run/start` 独立启动，也不能拥有 Checkpoint。内部子会话不进入普通 Session 列表。父会话删除只清理其事实，不删除借用的目录。

Schema v29 增加 `run_agent_catalogs`，它关联父 Run 与现有 Blob 存储中的冻结目录。`agent_delegations` 增加实际定义和原始创建请求，角色 CHECK 改为有界名称；名称仍由严格 DTO 和固定目录校验。子任务创建与定义关联在同一事务提交。续派更新当前任务，但创建重放继续比较独立的原请求。v28 升级保留原有数据、索引、触发器，并在提交前检查外键；新库和离线恢复接入同一版本链。

输入链路沿用 `input/prepare → run/start.references`。新引用类型为 `agent`，Runtime 保存完整定义供预览，并在 Run 接纳时复核版本。父模型只看到目录摘要与本轮选择；历史引用不会自动激活新一轮。编辑重发和重新生成通过已验证的源 Run 复用原定义。目录修改只影响新 Run，已有实例续派不重读 TOML。

Desktop 通过 `agent/catalog`、typed IPC 和现有 `+` 选择类型，子任务面板展示实际类型、提供商与模型。Blob GC 和现有明文备份保留目录快照，备份同时保存用户 TOML，模型凭证继续排除。子 Run 保留父工作模式，Plan 子任务不暴露 `write_plan`。详细规范和后续范围见 [自定义子 Agent 方案](../design/custom-subagents-design.md)。

Desktop 的设置页和输入框共用智能体编辑表单。模型与思考强度直接使用公共 `ModelSelector`，所选配置提供实际 `provider_id` 与 `config_id`。配置管理沿用 `Renderer → preload → Main → RuntimeClient → Method Registry → AgentDefinitionsApplication`，增加 `agent/definitionRead`、`agent/definitionSave` 和 `agent/definitionRemove`。`AgentDefinitionFiles` 复用 Catalog 的有界安全读取，负责固定目录、文件身份、原始内容版本与非阻塞目录锁。新文件排他创建；已有文件在版本核验后通过受控 fd 原地写入并 fsync，结果再次读取核验。失败不自动重试；写入或删除后无法确认持久化时，接口返回明确的不确定结果。配置仍以 TOML 为来源，没有新增业务数据库或执行循环。DTO 与 Ajv Schema 从 Python 生成，Main 同时校验请求和响应。凭证仍由已有模型配置管理。

v20→v21 重建 `agent_delegations` 的角色 CHECK，允许三个内置角色。迁移保留原角色、任务、完成依赖、索引和触发器，以及其他表中的消息与等待；迁移执行外键检查，失败时回滚。历史任务不改名。旧版本不能打开 v21 数据，回退需要升级前的备份。

SQLite 新增三张表。`agent_delegations` 保存父 Run、子 Session、当前子 Run、角色、任务和创建 ToolCall。`agent_messages` 保存来源明确的 Agent 消息。`agent_waits` 保存等待目标、原 ToolCall 和到期时间。委派创建、子 Run 入队和 Event/Outbox 在同一事务提交。创建 ToolCall ID 和后续委派的确定性 Run ID 防止同一操作重复派生任务。消息不会进入用户输入邮箱，也不会成为用户授权。结果正文仍来自子 Run 的持久 Item，不额外保存第二份结果状态。

父任务可以调用 `send_message`、`followup_task`、`list_agents`、`wait_agents`、`stop_agent`、`read_agent_result` 和 `read_agent_message`。创建任务、发送消息和续派正文统一限制为 64 KiB UTF-8，三个入口的 JSON 参数预算为 512 KiB。`send_message` 返回消息 ID 和 queued 状态，只保存消息，不重启已结束任务；`followup_task` 才会启动空闲子任务。每个父 Run 最多创建 16 个子 Session，同时最多运行 8 个子 Run；名额只在该父 Run 内计数。

主模型默认读取最终结果、简要状态和明确发送的未读消息，不读取子任务的工具轨迹或中间回答。协作工具使用独立投影，只返回简要状态和结果 Item ID；`agent-evidence` 从子会话的原始结果 Item 构建正文，避免在工具返回中重复正文。该段位于请求末尾，在历史和本步注入内容之后、Runtime state 之前；子任务状态或消息变化只改写请求尾部，不会使前面的 Provider 前缀缓存失效。单结果预览最多 8,192 个估算 token 和 64 KiB；协作正文总目标为 `min(32,768, 可用输入预算 / 4)` 个 token，序列化上限为 512 KiB。预算不足时仍返回状态、原始字节数、截断标记和结果 Item ID。大结果保留开头和结尾，父任务通过 `read_agent_result(agentId,itemId,offsetBytes,maxBytes)` 读取剩余正文，默认每页 16 KiB、最大 64 KiB，也可用 fromEnd 读取尾部。Item ID 固定具体回答，续派后仍能读取该子会话的旧回答。读取入口校验父 Run 对子任务的所有权，只读取完整助手消息，不读取工具参数或工具结果。

模型按顺序读取最早 32 条未读消息，消息也受协作正文预算控制；截断消息通过 `read_agent_message(messageId)` 读取完整正文。成功接受模型响应后，Runtime 从冻结 ContextSnapshot 的结构化消息 ID 元数据保存投递回执；只有完整正文进入请求的消息才获得回执。失败、取消和截断预览不消费消息。已读消息不在后续模型请求中反复注入。容量恢复按结构裁剪正文并重新生成有效 JSON，不再依赖解析已截坏的文本生成回执。Desktop 的状态摘要继续保留 512 字符任务、2,000 字符结果和最近 16 条消息预览；完整会话记录沿用原分页接口。本次不改变 SQLite Schema、并发调度、权限、取消、Durable Intent 或未知副作用语义，也不新增依赖。

`wait_agents` 在没有活动 Shell 且没有后续批次调用时将 Run 原子转为 `waiting_agents`，然后退出 Worker 并释放模型资源。有活动 Shell 时保留其原 Worker，以可取消、有期限的本地等待继续托管进程；等待时不持有数据库事务或执行锁，不占用其他 Run 的名额。等待范围为当前父 Run 的子任务，空列表代表全部子任务。超时范围是 1 秒到 5 分钟。`mode=all`（默认）在所选且仍在运行的子任务全部结束后返回，`mode=any` 在其中第一个结束后返回；等待开始时已经结束的子任务不计入目标。模型发起的等待和收尾等待还会因两类事实提前结束：子任务发给父任务、在发起等待的模型 Step 之后才出现的未读消息，以及父 Run 待处理的用户输入。更早的未读消息（例如截断预览）已经出现在该 Step 的上下文中，不会让后续每次等待都立即返回。工具结果的 `data.wait` 给出 `reason`（`agents_finished`、`agent_message`、`user_input`、`timeout`）和仍在运行的 `pendingAgentIds`，原因在返回时从持久事实读取。`agent_waits` 只保存仍在运行的目标和期限，`mode` 从原 `wait_agents` ToolCall 的参数读取，因此没有 Schema 变化。Plan 提交的内部等待循环不消费消息和输入，仍只在子任务结束或超时时返回，避免空转。协作工具描述说明子任务在后台运行、结果会自动进入后续上下文；父任务应继续推进不依赖结果的工作，只在下一步需要结果且没有独立工作时调用 `wait_agents`。Supervisor 在调度时检查持久等待记录。一个由现有 AnyIO Kernel 管理的定时任务每 500 毫秒补查到期和孤立子任务；持久挂起不占用模型调用或专属等待线程；活动 Shell 的等待只保留原有资源所有者。条件满足后，Runtime 将同一 Run 重新入队，并继续原 ToolCall。父任务结束时等待必需的子任务；`required_for_completion=false` 的补充任务会被停止并等待资源清理。默认值 true 保留原有行为。采样期间若子任务状态或消息发生变化，父任务会重新读取上下文再结束。Plan 提交只等待必需子任务，再停止可选任务并完成资源清理。

用户取消父任务时，Runtime 先保存父任务的取消请求，再取消活跃子 Run。调度器不会启动父任务已取消或结束的子 Run。每次调度都会检查并取消父任务已结束或请求取消的子 Run，即使父任务没有创建等待记录。监督任务在等待期间也会做同样的检查。重启时，只有没有不确定副作用的持久等待可以恢复。普通执行中的子 Run 继续使用现有 Recovery 规则；Runtime 不承诺恢复任意中断采样，也不会重放未知副作用。

Desktop 通过 `agent/read` 和 `agent/stop`、Main 和 preload typed IPC 访问子任务。Python DTO 是新增协议的 Schema 来源，`scripts/generate-collaboration-contracts.mjs` 生成 TypeScript DTO。环境信息显示子 Agent 列表及待审批数量；工作区关闭时，环境信息入口仍会提示待审批数。点击子任务在右侧 WorkspaceDock 展示详情、审批、停止和完整执行记录。主 Session 不嵌入子任务面板。

子 Agent 详情不再提供“加载更早记录”按钮。Renderer 通过现有 `session/read` 自动读取全部历史页，每页请求最多 500 条 Item，并继续使用 Runtime 的响应大小限制。Renderer 合并各页的 Item 和 Run，按 Item ID 去重。`session/read` 保留最近 100 个 Run，并补带当前页 Item 对应的更早 Run；新增 Run 的内容也计入响应大小限制。刷新只响应当前子 Session 的通知，同一详情页的读取按顺序执行，通知在读取期间到来时会触发一次后续刷新。刷新完成前，界面保留已显示的记录。详情关闭或切换后，旧请求不再更新界面。读取失败时，界面提示记录未能全部加载。新增的 AgentPanel 定向测试覆盖多页顺序、旧 Run 信息、通知过滤、通知合并、读取期间补刷新和取消订阅。定向测试结果与未完成人工验收范围见 `docs/current/limitations.md`。

v15→v16 迁移通过 SQLite 表重建增加 `waiting_agents` CHECK 状态，并创建上述三张表。迁移保留原索引，执行外键检查，失败时回滚。v16→v17 增加完成依赖标记、消息回执和实际 Skill 使用租约，采用事务和外键检查，失败回滚。旧版本不能直接打开 v17 数据；回退代码时需要恢复升级前的数据库备份。子编码任务目前共享父目录，独立 Worktree 和变更交付留待后续阶段。并行写入需要父任务协调文件范围并复核 Diff。完整测试结果见当前 PR。

### Loop 门控精简（PR #102）

- Runtime 保留 Durable Intent 和未知结果，但不要求用户核验，不阻止后续操作或 Run 完成，也不自动重放未知操作。
- 当前文件变更不因旧未知 Intent 被阻断。Runtime 继续检查真实准备路径、文件身份、版本和结果，不新增跨 Run 锁，也不自动合并冲突。
- `send_message`、`stop_agent`、`spawn_agent` 和 `followup_task` 不因旧未知结果被统一阻断。新建和续派仍检查父子归属、权限、状态与数量。权限申请遵守现有审批，旧 Intent 继续作为历史事实保留。
- 所有控制工具可以同批顺序执行。混合批次、Plan 提问和子任务等待有活动 Shell 时保留 Worker 与原资源所有者。只有无剩余批次且没有活动 Shell 的控制等待才释放 Worker；不强制模型改变调用顺序。
- 取消、最终退出、进程组清理、权限/所有权、文件身份/Base Hash、Durable Intent、结果契约以及最终提交事务检查保留。没有全局 Run/Worker 上限或跨 Run Workspace 门控；单父 Run 的 8 个执行中子任务上限保持不变。
- 最终提交前的进程清理不提前关闭 Shell 管理器的接入能力；若事务因迟到输入或子任务状态而推迟完成，后续步骤仍能启动命令。真正退出 Worker 时才永久关闭管理器。带活动资源的子任务等待记录进入、超时、完成和取消日志，不记录任务正文。

### 交互与资源门禁细化（PR #103）

Runtime 按 Session FIFO 执行已接受的 Run。Run 执行期间，Composer 只显示一个操作按钮：草稿有可提交内容时显示发送并将输入排队；草稿为空且 Run 可取消时显示停止。审批和澄清期间，ApprovalComposer 或 ClarificationComposer 替换普通输入框，Session 草稿会在等待结束后继续显示。工作模式、模型、思考强度和审批模式用于下一轮草稿，当前 Run 快照保持不可变。安全的连续只读调用可以在混合批次中并行，副作用仍按顺序执行。搜索保留每 Run 四个实际执行者和十六个会话边界，超出执行槽位的请求进入可取消队列。延迟工具按最近激活顺序保留，再按稳定名称排序冻结。

`QueuedMessages → typed IPC → run/listQueued、run/updateQueued、run/deleteQueued、run/steerQueued → QueuedRunApplication → QueuedRunRepository → SQLite` 是队列列表的调用链。列表直接投影尚未开始的 queued Run 和关联用户消息，不依赖聊天记录的分页窗口。每页最多读取 100 条，并按 512 KiB 预算分页。Renderer 只保存当前投影和临时编辑内容。队列变化通过同事务的 `run.queue_changed` Event / Outbox 投影为 `run/queueChanged`，执行状态通知也会刷新队列。

AppShell 只在已持久化的 Session 中挂载 QueuedMessages。`draft-…` 是未保存草稿的 ID，不能传入只接受 Session UUID 的队列接口。首次发送沿用现有草稿物化流程；Session 创建成功后，队列组件才开始读取。切回草稿会卸载队列组件，并使旧读取结果失效。

队列修改和 FIFO claim 使用同一数据库锁与短事务。修改先检查 Session 归属、未开始状态和原消息文字；文字冲突返回 `QUEUED_RUN_INPUT_CONFLICT`，已经开始、取消或恢复的消息返回 `QUEUED_RUN_ALREADY_STARTED`。编辑同时更新 Run 输入和用户 Item，并保留引用及执行快照。删除移除未执行 Run、用户 Item、执行前快照及其旧 Run 事件，记录新的队列删除事件；删除消息不会作为用户输入进入后续 Run。两种写操作复用现有 Operation 幂等记录，不新增数据库表或第二套调度器。

运行中发送的普通消息默认创建独立 queued Run。当前 Run 的上下文和压缩候选只读取本 Run，以及创建顺序不晚于本 Run 且已经开始的历史 Run。后续排队消息不会提前进入普通采样、最终采样或摘要候选。

用户可以点击队列行的箭头，把指定消息转为当前 Run 的引导。`run/steerQueued` 要求明确的 `targetRunId` 和原消息文字，并在同一事务中检查源消息、目标 Run 和取消状态，创建 `input_mailbox` pending 记录与同 ID 的可见用户 Item，移除源 queued Run，再提交 Item 与队列 Event/Outbox。目标可以处于 running、waiting_approval、waiting_input 或 waiting_agents；finalizing、已经结束或正在取消的目标拒绝转换，原消息继续排队。重复请求复用 Operation 结果。目标 Run 的模型、权限和工作模式快照保持不变。

引导 Item 在“正在处理”内以类似正常用户输入的右侧气泡显示，上方标签为“引导对话”。Runtime 在下一次采样边界消费邮箱，并把同一 Item 标为 completed。消费会把 Item 的 ordinal 与 creation_seq 移到之前采样产生的结果之后，保持模型消息顺序。待消费或取消后仍未消费的 Item 不进入上下文。邮箱、Item 和剩余 FIFO 队列都保存在 SQLite 中，不新增 Schema。普通内容引用随消息保留；扩展 selection、已关联计划和当前模型不支持的图片会拒绝转换并保留队列消息，避免改变已冻结的运行配置。


新 Run 持久保存内部 Skill 元数据快照，公共 Run DTO 不发送该快照；内部恢复读取保持完整。只有实际选择、读取或激活的 Skill 建立租约，其他 Skill 可删除；旧 Run 继续按目录引用保护。资源激活重新检查冻结身份和内容版本，已移除且未使用的 Skill 以普通工具错误反馈，不破坏整个 Run 的恢复。

### 公共模型选择组件

Renderer 的 `components/ModelSelector.tsx` 与 `ModelSelector.css` 统一维护模型选择、ProviderLogo、思考强度和弹层交互。Composer、AutomationForm 和 DingTalkForm 使用该组件。调用方持有模型与思考强度值，组件不保存业务配置。弹层使用 React DOM Portal，并按视口和滚动位置定位。旧 ReasoningSelector 与 Composer 中对应样式已迁移到公共组件。

## 任务结束提示与模型输出截断（2026-10-19）

Desktop 的 `terminalRunPresentation` 统一呈现任务结束原因。提示优先使用持久化的 `termination.reason`，再使用 Run 错误码。文案直接说明已知原因，不重复添加“任务无法继续”，并且不以句号结尾。参数 JSON 解析失败、工具字段不符合要求、输出达到 Token 上限、请求超时、认证失败和访问被拒绝分别呈现。未知原因使用通用说明，不推断网络、凭据或重试结果。部分操作结果未知时，系统如实展示记录，不建立用户核验门。

Pydantic AI Adapter 在解析工具参数前检查响应完成状态。遇到 `length`、`content_filter`、`error` 或非完成状态时，Adapter 保留结束原因、用量与响应 ID，并且不返回可执行工具调用。SamplingRuntime 继续通过原有失败路径持久化这些信息。`length` 的一次有界纠错明确说明输出达到上限，要求模型返回更短且完整的回复，并说明前次回复的工具调用未执行。其他参数解析错误继续使用 `invalid_tool_arguments`。本次不新增依赖，不改变协议、SQLite Schema、权限或纠错次数。

## 容量恢复与未知结果（2026-10-19）

Runtime 保留未知副作用的 Durable Intent、结果和来源，但不要求用户核验，也不阻止后续工具、子任务、定时任务、分叉、完成或取消。系统不自动重放不确定操作。权限、Sandbox、文件身份、版本、取消和事务校验继续生效。

Runtime 不再因工具错误、重复失败、容量限制、模型请求超时、限流或自动重试预算用完而创建持久暂停，也不显示容量暂停与“继续任务”按钮。工具参数错误作为该调用的结果返回模型。重复失败会提示模型跳过无效路径，修正参数、缩小请求或选择其他工具。模型连接、限流与请求超时使用下文的有限重试预算；预算结束后，所属 Run 记录失败，系统不再通过容量恢复重新领取重试次数。系统不自动重放已执行工具。用户主动暂停、真实人工审批、澄清输入和明确父子依赖仍保留原有语义。

普通上下文仍使用模型 Token 预算和压缩。历史组装超限时，系统使用有界预览；原始事实保留在 SQLite。压缩无法继续时，Runtime 会用更小的历史证据视图继续请求模型。系统不会为扩容绕过权限，也不会无界加载历史。`read_tool_output` 支持用 `stream=result` 分页读取当前 Session 已保存的非 Memory 工具结果；`stream=context` 支持按消息 Item ID 分页读取当前 Session 或冻结分叉的原始用户、Assistant 正文。该入口不执行原操作。Memory 结果仍使用自身的权限与撤销路径。

工具结果的完整可接受正文与模型展示预算分开。结果在已有生产者预算和最终资源保护内保存；模型只收到短预览及 callId/itemId 分页入口。Shell 原始捕获上限外的数据仍不可恢复，文件截断正文继续使用 read_file_range 读取。模型正文达到本次输出字节预算时，Runtime 截断预览并要求后续分段继续。签名或加密的推理片段不做内容改写；超大回放片段会整体省略，原操作不会重放。

模型业务上下文不再包含 Runtime 生成的 SHA256、contentHash、pluginHash、workspaceDiffHash、错误指纹或旧结果摘要 Hash。实时工具结果、引用说明、压缩输入、旧摘要和回读标记采用同一规则。用户提供的原文、代码与有意义的 Git 提交标识保持原样。文件版本、Blob 完整性、内部快照、审批证据及 UI 分页校验继续在工程层使用 Hash；这些值不作为模型推理材料。Provider 协议必须的签名和不透明回放数据继续按协议处理。

旧版机器容量暂停通过持久 Event 顺序识别并清除；后续用户主动暂停不会被旧提示误解除。此兼容处理不重新执行任何已完成或不确定的 Tool。

JSON-RPC 仍保持有界控制帧。Runtime 对过大的 RPC 响应返回 RESPONSE_TOO_LARGE，Main 继续拒绝损坏或超限的外部协议输入。真实协议损坏、认证、权限、身份、存储和进程故障仍按既有规则记录，不伪造完成。

### 单次等待参数与真实容量的区分（2026-10-19）

`yieldTimeMs` 只控制一次工具调用等待多久，不限制命令或搜索的总执行时间。`run_shell` 将过大的整数等待值收敛到 300 秒，`search_text` 收敛到 30 秒；`write_stdin` 和 `search_text_wait` 将该值收敛到 60 秒。工具在等待结束后仍可返回运行中的 Session，模型可以继续轮询。严格类型、最小等待值和其他权限参数校验仍然生效。

普通数值约束错误和无效行范围不再被归类为全局容量不足。系统会把这些问题作为当前工具的参数反馈，模型可以修正参数。正文或结构大小超限使用短预览、分页回读和较小请求恢复，不建立 Run 暂停门。

系统保留具体容量原因用于本地诊断，不再向对话注入要求用户继续的机器暂停提示。


## 模型有限重试与断流恢复（2026-10-20）

普通 SamplingRuntime（含子 Agent）统一管理模型请求重试。新 Run 默认首次请求加最多 5 次重试；连接失败、超时、临时限流、可恢复 HTTP 错误和流中断共用同一请求组。每次尝试独立保存 ModelAttempt，同一请求组复用不可变 ContextSnapshot。前台作用域通过现有 AnyIO portal 传播，关闭 Transport 的内部重试；OpenAI SDK 仍保持 max_retries=0。审批审查、压缩、标题与特殊 RunFinalizer 沿用原有预算，未统一扩大为 5 次。

Tenacity 负责退避与随机等待，基础时间为 2、4、8、16、30 秒。Pydantic AI 的 wait_retry_after 解析秒数与 HTTP 日期。服务端等待值作为最短时间；系统不会把超长等待截短后提前发送。首次临时失败开启默认 180 秒恢复窗口，等待和后续请求共同消耗窗口，首次正常请求仍沿用模型 I/O 超时。AnyIO CancelScope 限制窗口内请求，并在返回 Engine 前关闭旧流。系统等待时不持有数据库事务或工具执行锁；其他 Session 可继续执行。旧 Run 保留已冻结的时间配置。

Adapter 先读取结构化错误 code/type，再参考 HTTP 状态。余额不足、配额或消费上限、账户停用、认证和参数拒绝不自动重试。HTTP 402 和明确的 insufficient_quota 等代码不会被 429/5xx 重试覆盖。错误正文不会进入持久化诊断。Responses 流中的明确服务繁忙与限流错误使用同一分类；流在完成事件前结束时按中断处理。容量缩减和既有有界协议纠错继续独立运行。模型传输重试耗尽不再转成 CapacityExceeded，因此不会被外层容量恢复循环重新开始。

已显示文字可以恢复，但当前失败响应不能已经执行工具。普通采样仍在完整响应及工具批次校验后才进入 Tool 执行。失败草稿以 failed/incomplete 保存，新 Attempt 创建新 Assistant Item；系统不拼接新旧回答，不把失败草稿放回模型上下文，也不自动重放此前的 Shell、文件写入或 MCP 操作。系统通过当前 Attempt 与快照的实际绑定关系校验输入；Snapshot 中的 model_attempt_id 保留创建来源。每次重试同时更新 StepContext 的当前 Attempt ID。

Schema 30→31 在 model_attempts 增加 request_group_id、retry_index、retry_deadline_at 和 assistant_item_id，并增加请求组内序号唯一索引。旧记录保留空关联，不补造来源。失败 Attempt、关联草稿终态和重试决定在同一短事务提交；草稿事件继续使用已有 Event/Outbox。Writer 拒绝旧 Attempt 的增量回调，完成记录也可按明确 Attempt ID 条件更新。

Runtime 重启只恢复现有 Recovery 允许的纯模型阶段。恢复沿用请求组、已消耗次数、原 Snapshot、恢复期限和已保存的下次请求时间；新消息保留未读，等待下一次正常采样。最后一次可用尝试已经消耗或期限已过时，恢复记录为 interrupted，不重置预算。存在未知操作的 Run 继续沿用原有恢复规则，不重放操作。

本轮只完成 Runtime 两阶段。Desktop 沿用已有草稿和结束提示，没有新增倒计时、暂停状态、继续按钮、模型切换或后台网络监听。SQLite 升级增加列，回退旧版本前需要恢复升级前备份。安装、启动和生产依赖没有变化。

## 排队消息的上下文顺序与空 reasoning 回放（2026-10-20）

排队消息在入队时就保存用户 Item。ContextRepository 按 `runs.creation_seq` 和 Run 内的 `items.ordinal` 选择、排列历史和识别最新用户输入。系统不能用 Item 的全局写入顺序，把排队消息插入上一轮仍在生成的工具记录和最终回复之间。ContextBuilder 沿用这个顺序。压缩候选继续排除当前目标和受保护的近期事实；已有引导仍在消费边界进入所属 Run。修复不改写历史 Item、已保存的 ContextSnapshot、Run 配置或 FIFO 状态，也不增加数据库字段。

思考模式下，Chat Completions Adapter 在已有 response replay、但没有 thinking part 时，使用 Pydantic AI Provider Profile 声明的 `openai_chat_thinking_field` 创建空 ThinkingPart。Pydantic AI 继续负责请求字段映射。纯文本的历史最终回复也会携带空 reasoning 字段，系统不生成或补造思考正文。没有回放记录的历史仍使用原有的历史文本降级；未开启思考或 Profile 未声明字段时，Adapter 不增加这个空 part。工具调用和结果仍按原有批次规则配对，系统不重放工具。

## MCP 设置页工具目录

`readMcpTools` 通过 typed preload IPC → Main 参数校验 → RuntimeClient → `mcp/tools` Method Registry → ExtensionApplication → McpDetails。请求和响应以 Python Pydantic 模型为源，`scripts/generate-mcp-details-contracts.mjs` 生成 TypeScript DTO 和 AJV Schema，两端共用 `protocol/fixtures/mcp-details-v1.json`。

首个请求由 Supervisor 管理的任务完成，JSON-RPC 输入循环可以继续处理其他请求。McpDetails 先读取当前 Plugin/手动 MCP 配置及授权，再使用已有 McpConnection、官方 MCP SDK、沙盒和资源登记执行初始化及工具目录发现。它只读取 `serverInfo.description` 作为服务描述，不执行 Tool。它复用现有 Tool Schema 校验判断条目是否可用，并在 finally 中关闭连接。

设置页目录是有界的短期展示缓存，不是第二套业务状态。每个目录保存本次发现的工具及获取时间，具有随机目录 ID、配置绑定和 5 分钟有效期；系统最多保留 8 个、每个 512 KiB 的目录。后续查询重新校验服务授权和配置，以游标在同一目录中搜索并返回最多 10 条。用户撤销授权时不会继续返回条目。缓存不写入 SQLite，不更改 Run/Step Extension Snapshot、Tool Registry 或审批规则。旧游标在 Runtime 重启后失效，页面允许重新获取。


## Qoder 模型 Adapter（2026-11-06）

Model Gateway 新增 `qoder_sdk` 分支。QoderModelClient 只提供模型请求与结果映射。现有 Runtime Loop、工具、权限、上下文压缩、SQLite 和恢复继续由 Eidos 管理。Model Lease 通过已有 AnyIO Kernel 持有隔离 Worker，Worker 通过锁定的 Qoder Agent SDK 调用模型。SDK 自带工具不会执行 Eidos 操作。每次采样使用新 SDK 会话，完整工具批次返回后才进入原有工具流程。

隔离依赖使用独立锁和 `qoder` 资源包。`isolated` 资源不会进入 Shell 或 Skill 的共享 Python 绑定。模型 Profile 和回放使用明确的 `qoder_sdk` 类型，历史使用 `text_v1` 文本编码。Credits 存入既有 ModelAttempt 用量 JSON。本次没有修改 SQL Schema。具体边界与限制见[当前功能说明](features/qoder-models.md)。
