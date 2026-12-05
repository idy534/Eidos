# Eidos 当前能力

## 任务执行时防止休眠（2026-12-01）

Desktop 默认在有任务工作时阻止系统因空闲自动休眠。屏幕仍可关闭或锁定。用户可以在“设置 → 运行环境 → 电源”关闭该功能，开关状态保存在本地 Desktop 偏好中。排队、运行、收尾、等待子 Agent 和自动审批都算工作中。等待人工审批或回答问题的任务不会单独阻止休眠。所有工作中的任务共用一个防休眠锁；没有任务工作、用户关闭开关、Runtime 退出或应用确认退出时，Desktop 会释放锁。

## 步骤清单（2026-11-30）

Desktop 中的顶层执行 Run 可以调用 `update_todos` 写出 1～12 个步骤，每次整表替换。Runtime 只校验结构，不校验执行顺序，模型可以不按序推进、同时进行多步或随时改计划。清单只保存在 ToolCall 结果中，不新增表。Desktop 在输入框上方的托盘里展示进度，这是唯一展示进度的地方，Feed 不显示这些调用。上一 Run 停止、失败或中断时，它的未完成步骤以 `previous-todos` 交给新 Run；压缩后以 `current-todos` 补回当前清单。`EIDOS_TODO_TOOL=off` 可以关闭该工具。详见 [步骤清单](features/todos.md)。

## 上下文阈值、容量恢复与写入反馈（2026-11-13）

- 上下文清理和提前压缩的阈值随模型的可用输入预算变化。128K 窗口的清理触发点保持 65,536；更大的窗口按可用输入预算的一半清理旧工具正文，上限 262,144。提前压缩在剩余一个工作集（可用输入预算的 1/8，最多 32,768）时触发，输出预留很大的模型也能在预算用尽前压缩。
- 模型反复达到输出上限时，Run 保留完整上下文并收到缩短回复、拆分写入的说明，不再切换到缩减的恢复视图。
- 输入容量恢复不再持续到 Run 结束。完整上下文重新符合预算并明显小于失败时的大小后，Run 回到完整上下文。
- 记忆短索引在一个 Run 内保持不变，Hook 反馈放在对话历史之后。两者的变化不再让 Provider 前缀缓存整体失效。显式隐私撤销和关闭记忆读取仍然立即生效。
- `apply_patch` 的成功结果会附带本次补丁新引入的语法错误提示（Python、TypeScript、TSX、JavaScript、Go），模型可以在下一步直接修正。

## Agent 团队（2026-11-20）

用户可以通过“＋ → 团队”或 `/team` 让主 Agent 组建团队。Lead 先提出编制，用户在输入框位置确认、删减成员或切换工作区后，Lead 在自己的 Durable Intent 下创建成员。成员是跨轮存在的内部 Session，空闲时不调用模型，只在被点名、分派任务、任务解锁、需要审查或成员结束时唤醒；每个团队最多同时运行 8 个成员 Run。团队通过看板、私聊和带依赖、证据、审查与里程碑关口的任务板协作，Git 项目的成员可以使用独立 Worktree，由 Lead 用 `team_integrate` 整合。系统提供 `feature`、`research`、`milestones` 三个内置模板和 `teams/*.toml` 用户模板，团队可以与目标模式同时使用，并接入 `TeamMemberIdle`、`TeamTaskCompleted` 两个 Hook 事件。右侧工作区的“团队”标签提供看板、成员和任务三个视图。行为、协议与限额见 [Agent 团队](features/teams.md)。

## 目标模式（2026-11-07）

用户可以通过 `/goal` 设定持续目标。Runtime 在每轮正常结束后接纳新的普通 Run，直到模型按要求声明完成、系统记录受阻或用户暂停、清除目标。Desktop 通过输入框的“＋”菜单和 `/goal` 开启目标模式。目标标签位于访问模式右边，并与 Plan 互斥。用户在输入框中直接填写目标，状态区域展示完成证据。目标的权限、取消、工具执行、未知结果和恢复继续使用现有链路。当前 P0 边界见[目标模式](features/goals.md)。

Eidos 支持多目录项目、一个主要文件夹和侧栏项目编辑。会话固定创建时的目录绑定。Files 和 Review 分别选择文件夹与 Git checkout。主仓库 Worktree 映射其源 checkout 内的目录，其他目录继续共享。系统在 Git 会话每轮 Run 启动前自动保存轻量级工作区 Checkpoint，支持在对话流通过 `checkpoint/rewind` 回退主工作区或受管 Worktree 文件与 HEAD；删除会话时一并释放它的 Checkpoint 快照、隐藏 ref 和快照文件，无法立即清理的快照解除会话引用后交给启动核对。多目录次级文件夹的快照回退尚未纳入。具体行为和限制见 [多目录项目](features/projects.md)。

用户可以在“设置 → 网页搜索”配置 DeepSeek Search、LangSearch 和豆包搜索 Custom 版，并手动勾选默认服务。三家可以同时保存，用户也可以全部取消。没有默认服务或可用本地 Key 时，新 Run 不发布 `web_search`。系统不会自动切换服务。Run 固定创建时的配置。用户选择默认服务后，搜索不再逐次审批，仍保留 Durable Intent、取消和有界结果投影；请求可能计费。实现已接入，真实账户 Key 验证仍未进行。配置、持久化和验证边界见[当前网页搜索](features/web-search.md)。

Eidos 支持钉钉、飞书和企业微信文字消息。用户可以在“设置 → 助理”为各平台配置凭证、模型、项目和审批模式。各渠道按平台的群机器人提及规则接收消息，不设置额外用户和群白名单。渠道支持经 Desktop 确认并保存的完全访问模式。Runtime 使用普通 Session / Run 执行，并向原会话回复。现有记录包含钉钉真实收发验证；飞书、企业微信与长期重连仍需真实平台验收。配置和验证边界见 [当前渠道接入](features/channels.md)。

本地定时任务已接入 Runtime、automation 工具与侧栏管理页面。计划默认使用替我审批，支持已有 Session 或每次新 Session。时间限制、持久化、来源、权限和验证边界见 [当前本地定时任务](features/automations.md)。

> 权限模式范围：manual 与 auto_review 默认保留路径和 Seatbelt 保护。Eidos 私有数据读取与修改、Runtime、系统 Skill 和受管资源修改继续要求高危人工确认。普通 Git、项目 metadata 与沙盒外执行按实际操作走普通审批，auto_review 可以判断。沙盒外进程使用宿主权限，系统不能继续承诺 Seatbelt 路径保护。full_access 直接执行，不创建逐项 Approval。所有模式仍保留身份、版本、取消、Durable Intent、结果核验和未知结果记录。详细范围见 [审批策略](features/approval-policy.md)。

本文描述当前源码中的能力。每项能力都对应生产代码；尚未验证的修改会单独标注。能力存在但没有进入默认 Run 的部分会明确标注。

Eidos 提供回答级聊天分叉。用户可以在已结束 Run 的完整最终回答下点击“从这里分叉”。新 Session 保留截至该回答的消息、工具结果和输入引用，并等待用户输入。Local 和 Projectless 会话可以在当前目录继续；Git 会话也可以选择独立 Worktree。Managed 会话的分叉使用独立 Worktree。独立 Worktree 保存分叉时的 HEAD、staged、unstaged 和 untracked 状态。用户选择历史回答不会回退来源文件。

Runtime 使用 `session/fork`、必填 `operationId` 和不可变历史清单完成分叉。相同请求重试返回同一个 Session。分叉可以再次从继承回答创建。来源删除、重启和 Blob GC 不会删除仍被分叉引用的历史、附件或私有模型回放。历史不会创建可执行 Run，也不会复制 Approval、Run Grant、Worker 或子 Agent。模型继续遵守现有上下文预算和压缩规则。

Session 正文最上方已移除“加载更早的记录”按钮。当存在更早记录分页时，向上滚动到靠近顶部会流式自动获取下一页历史，无需手动点击，并在追加更早历史时保持视口阅读位置。来源按钮会打开原 Session，并加载包含原回答的页面。界面保留当前消息与状态，不让迟到的历史页覆盖其他 Session。

分叉创建时，Runtime 会保存原 Session 的名称。新 Session 会立即出现在侧栏，并保留该名称。首次对话不会触发新的自动命名。侧栏在名称末尾常驻显示分叉图标。旧版未命名分叉会在 v26 → v27 升级时补齐名称，已有名称保持不变。

侧栏、回答操作栏和分叉弹窗共用同一个分叉图标。分叉名称的悬停气泡会显示“来源会话”和直接来源 Session 的当前名称。用户可以点击这个名称打开来源 Session。嵌套分叉显示直接父会话；来源不在当前列表中时，气泡显示“来源会话不可用”，不提供跳转按钮。

Runtime 已移除额外模型完成审查。普通工具任务的最终答复不会再因为内部评估失败或答复去重被停止；原生继续信号、输入、协作和最终事务检查继续生效。旧审查 Event 与 ModelProfile 仍可读取。

Runtime 按实际执行事实记录结果。准备失败和未启动命令不会产生未知副作用；未知结果保留在 SQLite，但不建立执行屏障。完全访问 Shell 可以使用已核验的 Workspace 外 cwd。新操作仍核对当前路径、身份和版本。

文件内容已经相同时，单文件或多文件 Update Patch 返回成功的 `no_changes`。Runtime 不为这次无改动操作创建审批、Durable Intent 或未知副作用屏障。manual、auto_review 和 full_access 都支持随后继续执行 Shell，并正常完成 Run。同批次和下一轮调用遵循相同规则，模型无需补做只读核验。

## 聊天搜索与当前文件查找（2026-10-20）

侧栏品牌行右侧的放大镜和 `⌘K` 打开全局搜索。用户没有输入关键词时，弹层按最近活动时间显示最多 10 个普通会话。每行显示标题、项目名称和会话时间。时间与侧栏悬停卡片一致，使用“刚刚”“30 分钟前”“今天 01:21”“昨天 18:30”等格式，悬停时间文字可以查看完整时间。项目和无项目筛选同样生效。用户可以直接点击或用方向键和 Enter 打开会话。系统搜索当前数据目录中所有普通 Session 的标题、用户消息和助手消息，范围包括各项目、无项目、Local、Worktree 和分叉继承历史。系统每个会话显示一条结果，标题完整匹配和前缀匹配优先，然后按最近活动排序。用户可以按项目或无项目过滤。项目名称匹配单独显示，点击后进入该项目的搜索范围。系统不受侧栏已加载条数限制。搜索框和项目下拉框位于同一行。后台索引刷新保留现有结果，界面不显示索引说明行。

用户在聊天区按 `⌘F` 查找当前 Session 的全部持久消息。系统按消息加载命中附近的记录，并高亮命中文字。用户可以用 Enter / Shift+Enter、`⌘G` / `⌘⇧G` 和上下按钮切换命中。用户在已打开的文本、代码、Markdown 或 HTML 源码内按 `⌘F` 查找当前文件。文件查找支持区分大小写、全字和正则表达式。Escape 关闭查找并恢复焦点。聊天与文件查找没有可见入口按钮。两个查找条都使用一行悬浮布局，不占正文空间。聊天查找条位于标题栏下方，宽度最多为 25rem；输入框聚焦时不显示蓝色外框。两个查找条的关闭按钮常态使用浅灰色，悬停和按下时使用深灰色，叉号保持浅色。聊天、文件查找和图片全屏预览使用较小的居中图形关闭图标，按钮点击区域保持原大小。

文件查找在普通预览截断时，通过版本绑定的只读接口补读最多 2 MiB。界面会说明仍然截断的文件。单文件最多显示 2,000 处命中；正则计算在可终止的 Worker 中运行。文件名搜索、跨文件内容搜索和其他面板查找尚未实现。详细边界见 [当前限制](limitations.md)。

## Desktop

- 主任务与子 Agent 共用中文结束原因提示。模型超时、访问被拒绝、工具输入不符合要求和普通中断按持久事实解释；未知原因使用通用提示。Session 正文不展示诊断信息区块，Runtime 继续保留错误码和请求标识。操作结果未确认单独提示，不把中断当作进程重启，也不默认建议重放操作。

- Eidos 提供 macOS Electron Desktop。
- Renderer 样式按公共基础、应用布局和功能模块分别维护，并通过单一入口固定加载顺序。公共按钮与审批、计划按钮共用交互状态；菜单、Composer 选择器和滚动条共用基础外观。同类列表项与选择卡使用相同选中背景，已选中项在悬停时保持该背景。危险审批继续使用红色。聊天专用排版、非聊天 Markdown、代码字号、Composer 自动高度和既有内容宽度保留。
- Renderer 滚动条使用透明轨道与角落，不显示边框、阴影和箭头，只保留 6px 灰色滑块。代码与 Diff 保留悬停时显示滑块的行为；标签栏仍可隐藏滚动条。
- Renderer、Preload 和 Main 之间使用 context-isolated typed IPC。
- Main 可以启动、健康检查、通知和关闭 Python Runtime。单个 RPC 超时会作为请求级错误返回，迟到响应不会因为找不到已完成的请求而终止 Runtime。Runtime 进程真正意外退出时，Desktop 会显示启动错误，并提供“重新启动 Runtime”恢复入口。
- Desktop 可以选择 Workspace，读取 Runtime 提供的 Git context，并在 Session Composer 中选择 Local 或 Worktree execution。Git Worktree execution 可以选择 starting branch。Source dirty 且 starting branch 是 current branch 时，Desktop 默认勾选 `Include current changes`，但 Runtime 只接受显式的 `includeLocalChanges`。Non-Git Workspace 只启用 Local，Composer 不显示 execution mode 和 branch。Desktop 也可以创建不绑定 Project 的会话；这类会话默认使用 Local。
- Desktop 可以列出、读取、重命名和删除 Session。Session 删除不会删除所属 Project。
- Desktop 侧边栏会连续读取 Session 列表的所有分页。总数超过 50 的 Session 不会因位于后续页而从项目下消失。分页失败时，Desktop 保留上一次完整列表并显示错误。
- 用户展开或收起项目时，侧边栏不会重新滚到当前高亮会话。Desktop 切换到另一个 Session 时仍会定位目标；用户通过输入引用查看其他会话时，Desktop 也会展开目标项目并定位。目标已在可见范围内时，侧边栏不会主动滚动。
- Session 首屏和历史分页的读取代码不再构建 Step Resolution Review。响应保留空的 `stepResolutions` 字段。Items、Runs 和事件游标继续使用原有读取路径。本项代码修订尚未进入测试和性能验收阶段。
- Desktop 可以通过 `project/create` 显式创建并保存 Project 名称和 Workspace。名称可以省略，Runtime 会使用 Workspace 文件夹名。项目选择器支持搜索、选择和“新建项目”。Desktop 可以列出已创建的 Project。用户可以手动删除没有正式 Session 的 Project。Project 删除只删除 Eidos 的 Project、Worktree 元数据，不删除 Workspace 文件或 Git 仓库。
- 点击“新建会话”或项目下的新增按钮时，Desktop 只创建本地草稿，不写入 Session。用户第一次提交输入时，Desktop 才调用 `session/create`，然后调用 `run/start` 创建正式 Session、Run 和任务标题。Runtime 会根据首条任务请求异步生成标题，优先使用“动作 + 主要实体 + 目标或次要实体”的格式，并保留关键技术实体。提示词要求标题长度为 3–6 个词。标题请求把原始任务放在 `<task>` 中。系统和用户提示词都要求模型只命名，不回答或执行任务，并输出一行无 Markdown 的标题。Chat Completions 和 Responses 使用同一模板。Run 启动失败时，Desktop 会删除本次物化的空 Session。没有标题且没有 Run 的历史 Session 会在删除所属 Project 前清理。
- 新建 Session 时，用户通过侧边栏、首页入口或项目选择器选择 Project 或无 Project。草稿状态的 Composer 输入框上方显示 Project/无 Project 上下文、execution mode 和 branch，并允许选择或移除 Project。非 Git 项目只显示 Project。用户第一次提交后，Composer 隐藏整条上下文栏，不再允许调整 Project 或 execution mode。Workspace Dock 的 Review 只对 Git Project 展示，Terminal 和 Files 只对有 Project 的会话展示，Browser 对所有会话展示。Projectless Session 的 Runtime 仍使用当前 Session 的私有 Workspace。
- Desktop 的“更改工作环境”弹窗使用中文展示“本地”和“新建本地工作树”。当前环境是本地时，用户也可以在弹窗中切换本地分支。切换到本地工作树时，Runtime 会创建或复用这个 Session 已关联的工作树；切换回本地时，Runtime 会安全迁移当前 Git 状态。整个过程不会创建新 Session。环境切换期间，Desktop 会禁用输入、创建分支、删除和 Session 导航；完成后只刷新当前 Session 的执行绑定和 Git 审阅状态。
- Desktop 的 Review Dock 会按 Dock 自身宽度切换布局。窄 Dock 会把分支观察、Git 操作、Diff 范围和审阅操作分成稳定的行。分支与比较目标保持单行省略。空范围只显示一个可读空状态，不再显示零文件分组。
- Review 的 Git status、diff 和 project context 刷新会合并进行中的请求，并只保留最新的后续刷新，避免同一个 Git 观察周期长期堆积 RPC。
- Desktop 可以在 Session 对应的 managed Worktree 被 retention 清理后显示 Restore Worktree 提示。Restore 会调用 `session/restoreWorktree`，并继续使用同一个 Session 和同一个 `associatedWorktreeId`。当前 execution mode 是 Worktree 且 Worktree 已删除时，Composer 会保持只读。
- Settings 可以读取和修改 `automaticCleanup` 与 `managedWorktreeLimit`。Worktree limit 的有效范围是 1 到 100，默认值是 15。“Git 工作树”设置页只包含自动清理开关和保留上限步进框；开关下用一句说明告知清理前会保存改动、可在会话中恢复。页面不展示状态徽标、摘要卡片、数量预设或机制说明区。自动清理关闭时，保留上限置灰且不可编辑，已保存的上限不变。
- Execution Feed 可以展示用户消息、模型文本、ToolCall、Tool Result、Approval、终态和恢复后的历史。
- 聊天正文使用独立的 `.eidos-chat-prose` 样式。用户消息、过程文字和最终回答优先使用系统字体；正文保持 14px，代码块保持 12.5px，标题和行内代码也保留原字号。正文行高为 23px，相邻段落间距为 14px，列表缩进为 24px，列表项间距为 4px。标题和加粗文字使用 600 字重，代码保留等宽字体与原始空白。现有颜色、背景、消息宽度和气泡结构保持不变；文件预览、计划面板、技能详情和其他 UI 不启用这组样式。侧栏中的项目名称（`.workspace-name`）、Session 名称（`.session-title`）与悬停详情标题（`.sidebar-hover-card__title`）统一使用正文字体（`--font-prose`），字号、行高与字重等其他样式保持不变。
- Composer 可以选择已配置 Model，并显示当前选中 Model 最新 ContextSnapshot 对应的持久化 Context Usage。Runtime 直接查询关联 Plan 的预算和 ModelAttempt usage，不加载快照正文。该 Snapshot 有正数 Provider `input_tokens` 时显示 Provider 值，否则显示该 Plan 的 `projected_input_tokens` 估算值。快照正文撤销或清理后，这些统计仍可查询。
- Desktop 支持上下文使用率的 Provider 来源和 estimated 来源展示。同一 Session、同一模型的新 Run 在产生自己的有效统计前，圆环和详情保留上一轮读数；等待期间的无数据响应或读取失败不会清空读数。新 Run 提供有效统计后，界面恢复正常刷新，无数据响应会清空读数。切换 Session、模型或移除 Run 时，界面清空旧读数。Context compaction 完成后，Desktop 会重新读取当前 Context Usage。
- 用户可以点击上下文圆环或执行 `/status` 查看上下文用量总量与分项构成；详情弹窗不展示缓存命中率与压缩按钮，手动压缩通过 `/compact` 安排。圆环与详情共用当前投影，分项合计与总量相等，窗口分母来自 Run 配置。系统在压缩后发布新投影，百分比允许反映超出设置上限的实际用量。切换模型或 Run 后，迟到统计不能覆盖当前选择。
- 用户可以手动安排上下文压缩。系统会在下一次安全采样前处理；当前任务已结束时，系统会在下次发送后处理。系统保留原始历史。在线摘要会请求当前模型提供结构化、带来源引句的说明，并保留确定性关键事实和失败回退。
- 处理过程按压缩开始的时间插入静态记录。压缩时显示“上下文正在压缩”，完成后在原位置显示“上下文已自动压缩”或“上下文已压缩”。跳过、失败、取消与中断使用各自文案。记录没有展开箭头或详情区。会话重新打开和加载更早历史时，系统从持久事件恢复这些记录。
- Quit 流程会先处理活动 Run，再关闭 Runtime 和窗口资源。

## Session / Run

- Project 表示 filesystem workspace。Project 保存用户可见的 `name`、`workspaceRoot`，并用 `gitAvailable` 表示可选 Git capability。
- Project 与 Session 使用独立生命周期。显式创建 Project 后，即使没有 Session，Project 仍保留在 Project 列表中。Project 删除需要用户显式操作；删除前会清理没有标题且没有 Run 的历史空 Session。有正式 Run 的 Session 或未完成 Worktree recovery 时，Runtime 会拒绝删除。
- Non-Git directory 可以使用 `executionMode = local` 创建 Local Execution Session。Runtime 将 `worktreeId` 保持为 NULL，Run、Tool、Shell cwd、Project Rules 和 Repository Intelligence 使用 Project workspace root。
- Git directory 可以使用 `executionMode = local` 创建不绑定 Worktree 的 Local Session，也可以使用 `executionMode = worktree` 创建 Managed Worktree Session。Worktree Session 的 Run、Tool、Shell cwd、Project Rules 和 Repository Intelligence 使用 Worktree root。
- `session/create` 的协议默认 `executionMode` 是 `local`。Desktop 只在首次提交时调用它。Worktree 请求会先解析可选 `baseRef` 为 immutable `baseCommit`，并接受显式的 `includeLocalChanges`。缺省 `baseRef` 使用当前 branch；repository 处于 detached HEAD 时使用 `HEAD`。不存在的 ref 返回 `BASE_REF_NOT_FOUND`。
- `session/create` 允许省略或传入空的 `workspaceRoot` 来创建 projectless Session。Projectless Session 只接受 `executionMode = local`，不创建 Project 或 Worktree binding。
- Runtime 创建的 Projectless 工作空间默认位于 `~/Eidos/YYYY-MM-DD/可读名称`。新建目录的名称主体最多为 48 个 UTF-8 字节，对应最多 16 个常见汉字或 48 个 ASCII 字符；重名时，系统额外追加数字后缀。已有目录与创建记录保留原名称。Desktop 首次输入通过 `workspaceNameHint` 提供命名提示，标题变化不移动目录。名称只保留各语言的字母、数字和 `_`，其余标点、符号和空白统一变成单个 `-`；`[$ppt-master](ref:…)` 这类引用标记只保留 `ppt-master`。早期版本创建的目录保持原名。`EIDOS_PROJECTLESS_ROOT` 可以隔离开发和测试目录。Managed Worktree 根目录仍位于 `EIDOS_DATA_DIR` 内，默认是 `~/.eidos/.eidos-worktrees/<worktree_id>`。
- 本次 Alpha 更新会在启动时废弃旧无项目 Session 及关联历史，不做旧目录迁移或兼容。旧工作空间文件原地保留。有项目的 Session 不受该清理影响。
- Projectless Run 使用日期目录下的可读工作空间作为执行 workspace。Run 仍提供文件工具、Shell、Skill、MCP 和 Plugin 资源。Projectless Run 不提供 Project Rules、Repository Intelligence、Git status 或 Git diff。Desktop 保留环境信息中的“输出内容”和文件预览，但 Workspace Dock 不展示 Files、Terminal 或 Review；Browser 仍可用。Projectless 对话可以展示文本修改卡和产物卡。用户通过文本修改卡打开持久化补丁审查。
- Local Session 和 Worktree Session 都是正式 Session projection。Worktree Session 默认使用 detached HEAD，`worktree.branch` 为 NULL。Git Project 的 Local Session 通过当前 Local checkout 提供 Git status 和 Git diff。
- Worktree 创建只会从 source repository root 的 `.worktreeinclude` 复制同时命中 `pathspec.GitIgnoreSpec` 且由 Git ignore 判定为 ignored 的 local files。Tracked files 和 untracked non-ignored files 不由 `.worktreeinclude` 复制。Runtime 只在 matched concrete path 上执行 `.git`、target boundary、source symlink、target parent、atomic replacement、fsync 和 permission safety；Runtime 不重新限制 Git pattern grammar。Managed Worktree 内的 `.worktreeinclude` 不具有 authority。Ignored 的 `EIDOS.override.md` 和 `AGENTS.override.md` 会自动 materialize；tracked override 只使用 Git checkout 内容。
- `includeLocalChanges = true` 要求 source `HEAD == baseCommit`。Runtime 使用 hardened Git CLI capture/apply full patch 和 staged patch，覆盖 tracked modified/deleted、staged、unstaged、binary、symlink、mode 和 untracked state。Source Workspace 不执行 stash、reset、checkout、add 或其他写入。Local-change state conflict、source change 和 materialization failure 会 rollback Worktree，无法安全清理时进入 `cleanup_required`。Dirty submodule checkout 不属于当前 transfer contract，Runtime 返回 `worktree_gitlink_unsupported`。
- `session/handoff` 在不创建新 Session 的情况下切换同一个 Session 的 execution binding。Session 保存 `associatedWorktreeId`，因此 Worktree → Local → Worktree 会回到同一个 Worktree。Handoff 会保存 current HEAD、committed movement、staged、unstaged、untracked、binary 和 dirty fingerprint，并拒绝 active Run、Local conflict、source/target drift、Git common directory mismatch 和缺失 Worktree。
- `session/restoreWorktree` 只恢复 Session 的 `associatedWorktreeId`。Deleted Worktree 会返回 `WORKTREE_RESTORE_REQUIRED`，invalid Worktree 会返回 `WORKTREE_RECOVERY_REQUIRED`。Restore 成功后，Run admission 可以重新使用原 Worktree；Runtime 不创建第二个 Worktree。
- Runtime 可以创建、排队、执行、取消、暂停、恢复和查询 Run。
- 运行中发送默认排队，当前 Run 不读取后续 queued 输入。队列行的箭头可以把单条消息转为当前 Run 的引导，其余消息继续按 FIFO 执行。“正在处理”会显示引导内容、等待读取和已加入状态。
- Git 观察、标题生成和其他 Managed Task 共用的入口已把执行与清理统一放到 AnyIO worker。该修订移除了任务清理在事件循环上等待 Supervisor 锁的路径，保留资源登记、协作取消和异常传播，并发提交/取消防死锁已通过 `runtime/tests/test_async_kernel_deadlock.py` 定向回归验证。
- Run 按 Session 分别使用持久 FIFO。同一 Session 同时只运行一个 Run，因此一个 Session 可以排队多个 Run。不同 Session 的 Run 可以并行，且不区分 Workspace、Local checkout 或 Managed Worktree。普通 Run 没有并发上限。每个 Run 有独立的 `ToolConcurrencyGate` 和 `ShellProcessManager`，所以不同 Session 可以在同一个 Workspace 并行执行 Shell 和其他普通副作用。同一 Run 的长 Shell 不再占有执行门控，其他文件变更、命令和协作调用可以继续；`write_stdin` 继续管理原 Shell。等待 Approval 不会占用其他 Run 的执行资源。
- Run 状态、Item、Step、ToolCall、Approval 和终态写入 SQLite，并通过 Event/Outbox 投影到 Desktop。
- 取消会传播到 Model、Tool、Shell、Approval 和 Async Task。取消会停止执行，并将可取消的 Run 置为 `canceled`；历史未知结果继续保留，不改变该取消状态。Worker 已退出时，取消 RPC 正常返回。`sideEffectsMayExist` 只是历史证据。已取消 Run 不会被迟到模型结果改成成功。
- Model Step Count、Segment Step Count 和 effective time 可以作为持久 telemetry 读取。
- 健康 Run 不受固定 model-step、Run duration 或 fixed repeated-call counter 限制。Segment rollover 不会把 Run 变成终态。

## Model

- 普通采样和无工具收尾调用会把敏感扫描已释放的文本写入同一个 `in_progress` Assistant Item，并通过 SQLite Event/Outbox 和 JSON-RPC `item/delta` 更新界面；首段文本立即显示，之后按 100 ms 或 4 KiB 批量更新。完整响应校验成功后，Runtime 才确认该 Item。失败草稿使用现有 incomplete 状态，并从模型上下文排除。
- 新 `item/delta` Event 包含 UTF-16 文本偏移 `offset`。Renderer 只在本地内容长度与偏移一致时追加，避免重复投递和已含增量的快照造成重复文字。旧 Event 没有 offset 时仍按原协议读取。Run 结束后，现有 Session 快照刷新负责校正缺失内容。Desktop 和 Runtime 应一起更新。

- `models.json` 是模型配置的事实来源（遵循“用户配置 > Pydantic AI Model Profile > Eidos Provider Preset > 保守默认值”原则）。内置 Catalog 提供 DeepSeek、MiniMax、Kimi、火山引擎 Agent Plan、OpenAI、Anthropic 和 Gemini 的 23 个推荐模型预设模板，不再强制全等校验。已有模型配置缺少思考档位时，`model/list` 会回退到对应 Catalog 档位，不会改写 `models.json`；已有非空档位仍优先。
- 内置多模态支持模型包括 `deepseek-v4.1-flash` 和 `kimi-k3.1-pro`（火山引擎 Agent Plan 图像理解）、`glm-5.3-flash`（智谱原生多模态）、`minimax-m3` / `MiniMax-M3`（MiniMax 原生多模态）、`kimi-k3` 与 `kimi-k2.7-code-highspeed`（Kimi 原生多模态）。纯文本/代码目录项包括 `glm-5.3` 和 `deepseek-flash`。
- 火山引擎 Agent Plan 的内置 Catalog 指向 `https://ark.cn-beijing.volces.com/api/plan/v3`，包含 `deepseek-v4.1-flash`、`deepseek-v4-pro-ga-260813`、`deepseek-v4-flash-ga-260731`、`glm-5.3`、`glm-5.3-flash`、`kimi-k3.1-pro` 和 `minimax-m3`。Kimi K3.1 Pro 使用 OpenAI-compatible Chat Completions，目录声明 1,024,000 上下文、131,072 最大输出、图片输入与工具调用；该端点需要 Agent Plan 专属 Key。
- Model 配置保存在 `models.json`。默认位置是 `~/.eidos/models.json`。本地文件使用 owner-only 权限。
- API Key 通过本地 Model 配置写请求链路传到 Runtime：Renderer typed IPC → Electron Main → `model/create` / `model/update` JSON-RPC request → ModelConfigStore。Runtime 在模型列表、创建和编辑响应中返回本机保存的 Key，供设置表单回显。Python 响应 DTO 与 Main 严格校验均接受字符串 `apiKey`。Key 不进入 SQLite、Event/Feed 或正常日志，配置对象的文本表示隐藏 Key。
- Runtime 支持 OpenAI-compatible Chat Completions、OpenAI Responses 和 Anthropic Messages 三种 wire API，Qoder 模型另走 Qoder SDK。内置 OpenAI 模型使用 Responses，内置 Anthropic 模型使用 Messages，其余内置 Provider 使用 Chat Completions。Chat Completions 是兼容路径，不是废弃路径。Responses profile 只有在同时声明 `supports_custom_tools=true` 和 `supports_tool_grammar=true` 时才使用 native Custom `apply_patch`；其他 Responses profile 和所有 Chat Completions profile 使用 Function Tool。
- Runtime 使用 Pydantic AI Model API 处理 Chat Completions 的 Provider 构造、流式 Model Response、Usage 和 ToolCall 归一化。Responses adapter 只有在收到 `response.completed` 后才返回可执行 response。`response.failed`、`response.incomplete`、`error` 和意外 EOF 都会失败。Runtime 的模型取消会中断仍在等待响应头的 Responses 请求，关闭 Responses stream，取消等待中的 `anext` task，并把结果映射为 `sampling_canceled`。
- 每个 Run 固化 Model Profile、Model capability declaration 和 Extension Snapshot。活动 Run 不会被后续 Model 配置编辑或删除改变。
- 回复中的模型优先显示当前配置的名称。配置不存在时，界面显示 Run 的 Model Profile 中保存的远端模型 ID；旧快照没有远端 ID 时仍显示内部模型 ID。新分叉会保留远端模型 ID。旧分叉在来源 Run 仍存在时可以读取该 ID；来源 Run 已删除且旧分叉没有保存 ID 时，界面继续显示内部 ID。现有 Run 快照不保存自定义展示名。
- Runtime 记录 Model Attempt、usage、response metadata、transport retry 诊断和稳定错误码。
- Runtime 可以声明和保存 reasoning capability，但不会把 Provider reasoning 或 chain-of-thought 当作普通 Feed 内容展示。
- Runtime 保存 Provider 返回的思考内容及回放元数据。记录绑定 ModelAttempt/Step，重启后仍可重建。Chat Completions 使用 SDK 回传同一响应的思考、正文和全部工具调用；Responses 保留原生 reasoning item。Session 对话只显示正文和工具结果，当前不增加轨迹 UI。
- Composer 使用一个模型与思考强度入口。可调档模型先显示强度滑块，点击模型名称后显示模型列表；选中另一个可调档模型后回到该模型的默认或已保存档位。没有多个可选档位的模型直接显示模型列表，不显示滑块。入口复用 Catalog 的选项和默认值。模型名称和列表只显示提供商 Logo，不显示提供商名称。直连 DeepSeek、MiniMax M3、Kimi K3 和火山 Agent Plan `deepseek-v4.1-flash`、`kimi-k3.1-pro` 的选择会映射到 Provider 请求。两个火山模型使用顶层 `reasoning_effort`；实际端点的接受情况尚未经过受控请求验证。
- 设置中的已保存模型列表会把提供商名称显示在模型名称后面。添加、编辑模型对话框会在提供商选择器旁显示 Logo 和提供商名称。用户点击窗口外空白时，窗口和未保存输入会保留；用户可以通过取消、Escape 或保存成功结束编辑。Logo 作为 Renderer 静态资源打包。删除已保存模型时通过破坏性确认对话框（ConfirmDialog）进行二次确认，避免误删。
- `run/start` 会按所选模型校验可选的思考设置。请求省略该设置时，Runtime 使用该模型的默认值。Runtime 把解析后的值固化到 Run 的 `ModelProfileSnapshot`，并保存在现有 `runs.model_profile_json` 中；SQLite 不新增列。
- Catalog 的 Provider 参数映射仍需按端点分别核验。Volcengine Agent Plan 的 `/api/plan/v3` 对 V4.1 Flash 与 Kimi K3.1 Pro 思考参数的实际接受情况尚未经过受控请求验证；代码已发送顶层 `reasoning_effort`，但这不代表 Provider 已验证接受该参数。

### 自定义模型提供商

- 用户可以在添加模型时选择“自定义（OpenAI 兼容）”，填写提供商 ID、名称、接口地址、API Key 和远端模型 ID。提供商 ID 与名称在常规窗口中并排显示；名称先跟随 ID，用户手动改名后保留该名称。新表单不预填通用提供商名称，接口地址示例值显示为 `https://api.example.com/v1`。用户可以选择 Chat Completions 或 Responses。完整请求地址会转换为对应的 Base URL。已保存的自定义模型在列表项中支持“复制”（位于“编辑”按钮左侧），点击后以“添加模型”模式打开表单，仅复制提供商连接信息（提供商 ID、提供商名称、接口地址、接口协议），模型 ID、展示名、Token 上限等模型设置留空供用户重新配置。
- “测试连接”只使用当前自定义连接获取 `/models`，不会发送生成请求，不会测试内置 Provider、已有模型或思考能力。Runtime 通过官方 OpenAI SDK 获取列表，使用共享异步内核和受管任务。请求最多等待 12 秒，响应最多 1 MiB，列表最多 500 项；Runtime 退出时使用受管任务的取消信号。表单地址改变或关闭后，界面丢弃旧响应，请求仍受 12 秒上限约束。缺少列表接口、空列表、鉴权失败和不可达状态有不同提示，用户仍可手动填写模型。
- 用户添加模型时可以直接留空 API Key。表单不再显示免 Key 勾选或选填标注。API Key 的显示隐藏图标在输入框内垂直居中，输入框占满左侧宽度并紧邻测试连接按钮，移除独立的清空按钮；用户编辑模型时，未改动的 Key 保持原值，清空已编辑的输入框即可清除 Key。用户改变地址且没有填写新 Key 时，表单会发送明确的空 Key；Runtime 不会把旧地址的凭据自动发送到新地址，也不会继承环境中的 OpenAI 凭据。
- 系统读取明确的名称、上下文、输出、图像、工具和思考档位元数据。系统支持基础 OpenAI 列表、已有的 DeepSeek/OpenRouter 字段，以及 `display_name`、`displayName`、`contextWindowTokens`、`maxOutputTokens`、`reasoning` 和 `reasoningSelections` 等明确字段。系统也会读取 `supported_reasoning_levels` 中的字符串或 `{"effort":"low"}` 对象。一个可选字段无效时，系统只忽略该字段；未知思考档位不会连带丢失其他已知档位、名称和 Token 上限。上下文窗口与最大输出不是必填项，未填写时自动使用默认值（上下文 128,000，输出 8,192）。保存时严格校验上下文窗口必须大于最大输出，若上下文窗口小于或等于最大输出，会提示“上下文窗口必须大于最大输出。”并阻止保存。
- 模型 ID 列表在 ID 后显示接口返回的名称。用户选择模型时，展示名和支持的思考强度会回填；若接口提供了有效默认档位则直接采用，否则按确定性优先级从已声明档位中选择明确默认值（如 `medium` / `high` / `low`）。切换到不同模型会重新填入该模型的信息，刷新同一个模型会保留手动修改。接口没有提供名称时，列表显示“未提供名称”，展示名先使用 ID，用户可以编辑。
- 上下文窗口与最大输出的输入框显示实际 Token 数值，未填时显示缺省占位符（`默认 128K` / `默认 8K`）。用户直接输入数字时，系统按实际 Token 数量保存。下拉选项保持上下文 256K、512K、1024K 和输出 32K、64K、128K；1K 对应 1024 Tokens，选中后输入框显示对应整数。用户仍可输入 K/M 简写，确认或离开输入框后会显示实际数值。保存时系统校验整数与上限。下拉框只为鼠标或键盘当前指向的一项显示浅色高亮，已保存的值用勾号标记；输入自定义值后按 Enter 会保留该值。接口返回的整数不会被改成最接近的预设值。
- 自定义模型的本地配置 ID、提供商 ID 与远端模型 ID 分开，因此同一个远端 ID 可以保存到多个接口。提供商 ID 保存在 `custom.providerId`，不改变已有会话引用的模型配置 ID。配置继续保存在 owner-only 的 `models.json` 数组中，缺少提供商 ID 的旧配置仍可读取和运行，编辑保存时需要补充 ID；本次不修改 SQLite schema。模型配置在桌面设置界面支持回显和查看已配置的 API Key，默认态为密文掩码，点击眼睛图标可切换查看明文；移除原“留空表示保持原值”逻辑，编辑保存时完整提交当前值。网页搜索 API 密钥、消息渠道 Client Secret 与手动 MCP 环境变量同样支持回显、密文/明文切换与查看真实值。
- 思考区只显示一个标题、支持强度勾选（`关闭思考`、`低`、`中`、`高`、`超高`、`最高`）以及在已勾选至少一档时显示的默认强度选择。`关闭思考` 使用 `none` 档位，低到最高使用 `low`、`medium`、`high`、`xhigh`、`max`。全部取消勾选时，默认强度选择隐藏，配置回到未配置状态（`provider_default`），请求不发送思考参数；勾选任意档位时不再强行注入 `none`，且必须有明确的默认强度（移除“自动”档位）。公共模型选择器与 Qoder 思考强度设置同样移除“自动”/“模型默认”，滑块仅展示已配置的档位。新设置使用通用 OpenAI 参数，页面不再显示思考参数格式或输出 Token 参数的高级设置。Runtime 继续读取旧配置中的兼容字段，并在加载旧 `models.json` 中 `defaultSelection: null` 时自动归一化为有效默认档位。用户声明的档位和默认值会进入 Run 快照，此配置声明不等于接口已验证接受。
- API Key 与连接按钮共用一行，显隐使用输入框末尾垂直居中的图标。连接按钮在请求前后保持相同的文案和宽度，不插入临时旋转图标；请求期间按钮禁用并设置忙碌状态，请求超过 200 毫秒才显示进度。请求进度和已获取模型数显示在测试按钮上方；错误和空列表提示仍完整显示。自定义表单的五个必填输入使用 `*` 与可访问性属性标记，上下文窗口与输出为选填项。文本、图像和工具调用共用一行。表单不再显示重复的协议说明、能力用途说明或无请求时的连接声明。
- 输入能力只开放当前已经编码的文本和图像。模型发现依次读取 `input_modalities`、`architecture.input_modalities` 和 `modalities.input` 中的输入类型；列表包含 `image` 时，创建和编辑表单会勾选“图像”。系统不会把输出图像能力当成输入图像能力，也不会根据模型名称猜测。刷新同一个模型会保留手动勾选；切换模型时会回填新模型的声明。音频、视频和原生 PDF 输入不在本次范围。模型选择器会使用 Runtime 返回的上下文上限显示自定义模型信息。
- 定向测试使用本地模拟传输。真实第三方 Provider 仍需使用用户自己的地址和凭据验收。

## Agent Loop

- 正常完成在同一 SQLite 写事务内复核取消请求、待处理输入、活动子任务与采样时的协作快照。迟到输入和子任务结果触发下一次上下文构建；取消不能被成功终态覆盖。已有不确定副作用与被清理的活动 Shell 仍按 interrupted 处理。这个检查不判断任意自然语言任务的业务完成度。
- 有效的 assistant-only follow-up 会先提交当前 Item/Step 再进入下一步，不进入空响应修复。受管活跃 Shell/search 的合法轮询不计作任务进展，也不触发无进展停止。

- `RuntimeEngine` 驱动 Context → Model Attempt → normalized response → ToolCall / Tool Result / next Sampling 或 assistant-only completion 的循环。
- Runtime 接受同一模型响应中的文本和有效 ToolCall。已校验的文本可以先作为普通 `assistant_message` 写入 Feed，Tool 执行完成后 Run 继续。
- Provider context pressure、`context_exceeded`、projection overflow 和 compaction progress 会参与下一次决策。
- Protocol validation failure 会被转换为受控的 protocol repair context。normalization 的 `protocol_error` 和 `length` 都进入同一条已有的有界 protocol repair，连续错误合计最多触发一次。对于已声明且载荷类型正确的 Tool，参数契约错误会在执行前持久化为 `invalid_arguments` Tool Error，并进入下一次模型 Context。这个结果只包含安全的错误码和摘要，不包含原始参数。`content_filter`、cancel 和 authentication failure 不进入该 repair，直接终止当前模型流程。空响应有独立的重复响应处理。
- 确定的 Tool Error 会作为 ToolResult 进入 Context，并触发下一次模型决策。模型可以修正参数或选择替代 Tool。一次失败不会单独终止 Run。
- 已明确 `termination = exit` 且有 `exitCode` 的 Shell 会把退出事实、stdout 和 stderr 返回给模型。非 0 退出会让 Item 为 `failed`，但会让 ToolCall 为 `completed`。Workspace manifest 或 index observation 不完整只会标记 observation metadata，不会建立只读 reconciliation barrier，也不会阻止后续 Shell 或其他 ToolCall。Runtime 不自动重放原 Shell。
- Cancellation、Approval、Reconciliation 和 operational segment rollover 都在安全点处理。
- LoopGuard 使用 ToolCall、Workspace version、reconciliation epoch、Context fact frontier 和 active error 的 semantic fingerprint。普通 Run 没有固定步数限制。首次重复会注入恢复提示；后续若再次回到同一未推进状态或协议恢复耗尽，Runtime 保持普通交互 Run 可取消并执行指数退避恢复循环（`1s`～`30s`），不直接强停整个 Run。未解除对账不另设固定恢复轮数；有新事实时可以继续，未知副作用仍不会被记成成功。
- Timeout、background child 清理未完成、unsandboxed 或 additional permission 失败，以及 MCP、external、Eidos-state 的未知结果继续 fail closed。Runtime 没有固定的模型步数、Run 时长或 repeated-call counter 生命周期规则。

## Context

- ContextBuilder 从 SQLite facts、当前 Run、Model Profile、Project Rule Snapshot、Selected Skill、历史 Item、Tool Result、Workspace state 和额外上下文构建模型 Context。
- Context Budget 记录 active tokens、模型窗口、百分比和 `provider`/`estimated` 来源。
- Runtime 使用随应用提供的 cl100k 词表和 tiktoken 进行离线参考计数。校准只使用同一已完成请求的冻结估算和 Provider usage，并可在重启后恢复。旧估算器不会混入新校准，思考回放按模型响应只计一次。
- ContextBuilder 在摘要前尝试清理旧的大段成功读取、搜索和已结束 Shell 结果。系统保留近期完整交互、结果状态、来源和回读入口；原始事实仍在 SQLite。
- `read_tool_output` 新增 `stream="result"` 和可选 `itemId`，支持分页读取当前 Session 和分叉历史中的允许工具结果。系统不会为了恢复旧输出再次运行工具。`stream="arguments"` 读取已保存的调用参数，用于回读被清理的写入参数。
- `search_history` 按字面文本搜索当前 Session 已保存的消息和工具调用，包括已摘要或已清理的部分，返回片段和回读参数。`scope="project"` 搜索同一项目其他会话的用户与 Assistant 消息，跟随记忆读取模式。
- 旧工具结果清理覆盖 MCP、网页搜索、补丁和输出回读结果，以及成功写入调用的较大参数；占位约为原来的一半，批次大小随窗口增大。
- 压缩摘要每条工具记录只写入一个字段，下一步计划每轮替换；模型可以返回带来源的工作交接，单条无效说明不再使整份模型摘要回退。窗口压力、Provider 拒绝、投影超限和手动压缩保留最近完整响应。
- Runtime 会在预计输入达到可用输入预算减去一个工作集时尝试自动摘要压缩；工作集是可用输入预算的 1/8，限制在 1,024～32,768。系统已移除固定 64K、新增 32 条历史和窗口 85% 的触发条件。系统按 Token 预算保留完整近期响应、用户消息和 Skill 正文。手动压缩、请求输出预留、内部投影超限和 Provider 超限保护继续生效。原始证据仍保存在 SQLite 和 Context Snapshot 中。
- 在线历史与每批摘要候选使用不同的读取预算。在线历史受 8 MiB / 2,000 条资源保护，768 KiB / 200 条只限制摘要候选批次。系统按实际 JSON 大小优先保留近期事实，并让旧历史溢出进入既有恢复路径。分叉历史使用同一套预算。
- Provider Usage 只有提供正的 input tokens 时才作为 active Context truth。Provider Usage 缺失或返回 0 时，Runtime 使用有界 estimated fallback。
- ContextBuilder 尽量只追加请求尾部，以保持 Provider 前缀缓存可复用：子 Agent 证据位于历史之后；记忆短索引在一个 Run 内固定，Hook 反馈位于历史之后；旧工具正文按 64 KiB 原始历史批次清理；历史工具图片等内容超出 16 MiB 预算时一次释放到预算一半，不在每次新增图片时替换一张旧图。
- ContextBuilder 对 Workspace state 未变化时完全相同的部分只读 Tool Result 做去重。内部去重计数只由投影历史本身决定，不进入模型提示，也不随 Run 级 `workspaceVersion` 漂移。
- `workspace-environment` 只包含 Run 内不变的 Workspace 路径和 platform。Run 级 `workspaceVersion` 不进入模型输入，因此 Workspace 写入不会只因版本计数变化而使后续历史失去缓存。
- ContextCompactor 使用 deterministic bounded extraction 保存任务目标、约束、动作、证据、修改、失败尝试、决定、待处理 Approval、未解决问题和下一步。
- 摘要按窗口使用 512～4,096 个参考 Tokens，正文最多 24 KiB。摘要不再把 Assistant 的计划直接记为已完成动作，也不会裁掉明确约束和运行控制事实来强行满足预算。系统核对实际摘要来源，并在提交时拒绝已经请求取消的 Run。
- Compaction Summary metadata 与主体一起持久化。原始历史不会被摘要替换。
- 默认在线 Run 会在每个 ModelAttempt Sampling 前持久化并绑定精确 ContextSnapshot。该 Snapshot 原样保存结构化消息、resolved instructions 和 tools。协议修复使用新 Snapshot，Provider transport retry 复用原 Snapshot。可重试的 transport failure 即使已显示文字，也会先结束当前 Attempt 与失败草稿，再创建独立 Attempt、新草稿并复用同一 Snapshot。首次请求加最多 5 次重试共用持久预算，首次临时失败后默认最多恢复 180 秒。系统不拼接旧草稿，不执行残缺工具调用，也不重新执行已有工具操作。明确余额、配额、认证与参数错误不重试。HTTP 200 之后在流里出现的错误对象没有状态码，按提供商侧的临时失败（`stream_interrupted`）重试；其内容明确指向上下文、余额或限流时保留对应的具体含义。日志只记录异常类型链、消息长度和命中的固定原因，不写入提供商消息原文。预算耗尽后记录失败，不重新进入容量恢复。重试进行中，界面显示重试阶段、原因和倒计时，详见[当前架构](architecture.md#模型重试过程显示)。

## Project Rules

- 设置页提供“个性化”，包含语言与表达、关于你和自定义指令。Runtime 把全局偏好保存在 SQLite，并在创建 Run 时固定到指令来源快照。后续修改不会改变已创建的任务，子 Agent 继承父任务配置。具体范围见[个性化说明](features/personalization.md)。

- ProjectRuleResolver 支持 `EIDOS.override.md`、`EIDOS.md`、`AGENTS.override.md`、`AGENTS.md` 和 `CLAUDE.md`。
- Resolver 从 Workspace root 到 effective cwd 逐目录解析；本 Run 读写过文件的目录链在 cwd 链之后加载，最多 8 个规则文件。
- 每个目录只选一个最高优先级的非空候选。
- Resolver 使用共享 64 KiB byte budget，先分配给最深的目录，截断点在行边界并注明继续读取的行号；Resolver 记录 shadowed candidates、warning、原始 hash、包含字节数、directory level 和 effective cwd。
- InstructionResolver 将 System Safety、Base Agent、Runtime Policy、Project Rules 和 Selected Skill 组成有来源的 immutable instructions。Skill Catalog 使用 developer capability context，实际加载的第三方 `SKILL.md` 使用 user context。 模型目录只显示唯一调用名称、用途和入口路径，不显示 Hash、qualifiedId、source 或 sourceVersion；Runtime 冻结快照继续保存完整身份和核验信息。当前权限层按审批模式独立生成，full_access 不包含普通沙盒扩权指引。
- Step Resolution 保存 resolved instruction hash。Project Rules 不会改变 Runtime Permission、Approval 或 Sandbox 的真实执行约束。

## Repository Discovery

- `list_files` 和 `search_text` 可以使用 Workspace-relative path，或使用 Workspace 与当前 active Skill root 内的 canonical absolute path，执行有界文件发现和文本搜索。`read_file` 和 `read_file_range` 也支持这两种只读路径形式。Workspace authority 的结果路径保持 Workspace-relative；active Skill authority 的结果路径返回 canonical absolute path，目录结果保留末尾 `/`，所以发现结果可以直接作为下一次只读 Tool 输入。Skill 激活本身不授予写权限；普通 Skill 的写权限需要单独审批。未授权 absolute path 返回普通 Tool Error。
- 普通 Workspace 读取、列目录和文本搜索不按敏感文件名或可识别敏感内容拒绝。`.git`、`.agents` 和 `.eidos` 默认发现时隐藏，但显式只读路径仍可列举、搜索和读取；这三个目录默认受到写入保护，只有获批的 `run_shell.gitWriteAccess` 可以写当前 repository 的 Git metadata。
- `apply_patch` 的 Function 和 Custom 输入都接受 Workspace-relative path 和 Workspace 内的 canonical absolute path。Runtime 会在统一的 Workspace write resolver 中把模型 absolute path 归一化为内部 relative path。Move 的 source 和 destination 分别参与路径授权。Workspace 外普通路径及普通 Skill 路径可以经审批或有效 Run Grant 授权写入。数据目录内 `skills/.system` 始终禁止工具修改。
- Workspace discovery 使用根目录 `.gitignore` 与 `.eidosignore`，并把发现规则和安全权限分开处理。
- Desktop 提供按 Session execution root 浏览的 Workspace Explorer。Files 只对有 Project 的会话显示。已选择 Project 的 draft 在 Session 物化前也可以浏览 Files。Projectless 会话不显示 Files。Files 可以显示在右侧 Dock，也可以展开到整个工作区。文件树通过 `workspace/listDirectory` 延迟读取一层目录，并使用 `react-arborist` 虚拟化。目录条目在 Runtime 侧默认按先文件夹后文件排序，同组内采用不区分大小写的自然数字序（普通文件先比基名再比扩展名，并以原始名称作确定性兜底；目录截断前已应用同一排序键）。多目录项目的顶部根切换器复用全局共享 `Select` 组件，采用无框顶栏与底部分割线样式及统一磨砂玻璃弹出层。文件树按常见扩展名显示类型图标，未知类型使用通用文件图标。侧栏布局默认给预览区更多空间，文件树与预览区之间的分隔条仍可以拖动。预览区保留打开文件的 Tab，不额外显示当前路径、文件大小或手动刷新入口。Session 对话的回答和提问框共用固定最大宽度并保持居中；回答右边与提问框右边对齐，窗口变宽时不会继续拉伸。用户单击文件后，UTF-8 text/code 和 Markdown 使用有界 `workspace/readFilePreview`。Markdown 复用现有 Renderer，代码由 Shiki 高亮。图片和 PDF 使用有界资源预览，HTML 默认直接高亮展示源码并在预览区右上角提供悬浮「打开交互预览」入口（打开隔离网页面板）；其他二进制、Office、archive 和 database 文件返回 typed unavailable preview。Session execution binding 变化后，Explorer 会清空旧预览，并丢弃旧请求的迟到结果。Conversation 的文件打开请求经过路径格式检查，再由 Runtime 核验当前 execution root、文件身份和实际存在性；缺失文件使用已有打开失败提示。
- Workspace Explorer 与 Agent 文件工具共用 `WorkspaceReader` 的路径边界。外部文件变化复用 `RepositoryWatchController`，只刷新已加载的受影响目录。
- Desktop 的 Conversation 会保持挂载。Session header 右侧的环境信息入口在 Git 项目下展示当前执行方式（“本地”或“本地工作树”及更改工作环境）、分支、对比分支和增删行数；无项目或非 Git 项目不展示“本地”执行环境项及 Git 选项。环境信息同时展示当前会话的输出产物、计划与子智能体。每个 Run 的产物卡和文本修改卡位于最终回答文本之后、复制和反馈操作之前。产物卡只展示成功的内置交付声明，标题使用声明标题或真实文件名。支持内置预览的产物卡会直接进入对应预览：图片使用全屏预览，HTML 直接打开隔离网页面板，PDF 进入 Files 的内置预览；系统应用打开入口保持可用。点击其他位置会关闭环境信息浮层。右侧 Workspace Dock 只保留一个固定在右上角的开关按钮。Dock 提供 Review、Terminal、Files 和 Browser Tab；Browser Tab 顶部不显示环境信息按钮，Dock 打开时环境信息入口仍保留在 Session header，Dock 展开后入口显示在 Dock header。Review 和 Files 各只有一个工具 Tab，Terminal 和 Browser 可以同时打开多个 Tab，Files 可以同时预览多个文件。用户可以通过“＋”或空状态列表打开窗口，可以切换或关闭窗口，关闭最后一个 Tab 时会自动折叠右侧工作区，也可以把 Dock 展开到整个工作区，并拖动分隔条调整宽度。
- Desktop Review 提供三个范围：未提交使用 `session/gitStatus` 和 `session/gitDiff(scope=head)` 建立文件手风琴，反映当前分支相对 HEAD 的待提交改动，同一 execution root 下各 Session 看到一致；最近一轮展示最近一次 Run 的持久化文件补丁；整个任务展示本 Session 全部 Run 的持久化补丁历史，后两者不依赖 Git baseline。三者共用同一套文件手风琴：文件名 + 增删行数，点开展开绿增红删的统一 Diff，大补丁经 `ToolTextView` 分页读取。Renderer 在文件展开时才请求 `session/gitDiff(path)`，并用 `react-diff-view` 显示 native Git patch。Review 支持展开全部差异和折叠全部差异。文件列表为只读审查；Stage 只在提交弹层中用于“包含未暂存的更改”后再提交。Open in Editor 只把相对路径交给 Main，Main 会按当前 Session execution root 重新验证真实路径。
- Review 支持在 Diff gutter 上创建行级 Review Comment。Comment 绑定 Session、path、scope、old/new side、line、观察到的 HEAD 和 Diff hash。Diff 变化后，Runtime 会把无法精确证明仍有效的 Comment 标成 stale。用户点击 Send Review Feedback 后，Desktop 只把 active Comment 格式化成普通用户输入，并复用现有 Run 启动链路。创建 Comment 本身不会启动 Agent。
- Review 的提交弹层经 Portal 浮于整个窗口之上，不属于右侧 Dock，不需要打开 Dock。环境信息中的“提交或推送”直开该全窗口弹层。弹层展示当前 branch 与对应未提交 diff 的增删行数（并随“包含未暂存的更改”开关实时切换）。点击“提交”“提交并推送”或“更多”中的“推送”后弹层立即关闭，操作在后台执行。Renderer 的 AppShell 持有这些后台任务，所以任务不随弹层或 Review 面板卸载而中断；每个 Session 同时只运行一个任务，两个入口（环境信息和 Review）共用进度，运行中入口显示转圈，重新打开弹层时提交按钮不可用。后台任务按 Stage（按开关）→ 生成提交信息 → Commit → 可选 Push 执行：先 Stage 把内容固定在点击时刻；提交信息留空时再用输入框当前选中的模型调用 `session/gitSuggestCommitMessage`（只看 Index），模型不可用、超时或输出为空时回退为按路径生成的启发式提交信息。完成后用全局 Toast 报告结果，自动生成时带上提交信息首行；失败时说明哪一步失败、此前哪些已完成（如“已提交，推送失败”），结果不确定时写“结果未知”。失败后下次打开弹层会恢复提交信息草稿与开关并显示错误；Commit 结果不确定时恢复实际使用的提交信息，重试复用同一 `operationId` 由 Runtime 回放。获取、拉取、合并、变基及其中止/继续仍在弹层内同步执行；主视图默认聚焦“提交”和“提交并推送”，点击操作行右侧“更多”可展开 Fetch、fast-forward-only Pull、Push 以及基于 typed local branch observation 的 Merge/Rebase 与对应 abort/continue（冲突卡片自动弹出）。每个操作复用现有 typed Runtime API 和 `operationId` 语义。Detached managed Worktree 可以继续使用 Create Branch Here。
- Desktop Terminal 使用 Main-owned PTY 和 xterm。Main 会从 Session 重新解析 Local workspace 或 active Managed Worktree root，并把它作为 `/bin/zsh -l` 的 cwd。PTY 输入、输出、resize 和退出只经过 context-isolated typed IPC。PTY 会按 WebContents 和 Session 清理。Projectless Session 不提供 Terminal。
- `search_text` 使用随 Runtime 管理、manifest 校验和 SHA256 校验的 macOS arm64 Ripgrep 资源。Runtime 分开管理搜索进程寿命和单次等待窗口。`search_text` 默认等待 10 秒，可设置 250 毫秒至 30 秒；等待窗口结束会返回 `search_running` 和 Run 内 `sessionId`，不会结束 Ripgrep。模型可以用 `search_text_wait` 继续等待，默认 30 秒，范围 250 毫秒至 60 秒。Run 结束或取消时，Runtime 会取消仍在运行的搜索。单次搜索进程的安全上限是 600 秒。
- Repository Intelligence 基础设施已经实现 Inventory、Repository generation、Tree-sitter Query 驱动 Index、symbols/imports/references/chunks、Repository Map、SQLite FTS5、RapidFuzz retrieval、Retrieval Snapshot 和 ContextPlan。
- Repository Intelligence 的不完整 generation 不会替换上一个完整 generation。完整 generation 原子保存相互绑定的 Inventory、Index 和 RepositoryMap。Workspace 激活只读取 generation metadata 和 recovery status，不会加载三者，不会读取当前 manifest、Git branch 或 Git HEAD，也不会重新运行 builder。`ensure_ready()` 会在 Run worker 中恢复三者并完成首次 generation build 或 reconciliation。
- `RepositoryWorkspaceRuntime` 为每个 Workspace identity 保存一个 active immutable Snapshot、recovery status、dirty paths、invalidation epoch 和 watcher。`ensure_ready()` 会在 Run 第一次模型执行前完成首次 generation build 或一次 reconciliation。Run 会在一个锁内一次捕获 Snapshot、dirty paths 和 epoch。Clean Run 不 scan。同一个 Run 的模型 Step 复用该 capture。Watcher 只提供失效信号，不改变当前 capture，也不在 Run 内自动 build 新 generation。Watcher 线程在变更停止 15 秒且距上次构建至少 120 秒后才合并重建一次，不再每批变更重建并重写整个 generation。
- Repository Generation 发布会验证 Inventory-bound manifest 内容，并在 commit 前用 Dulwich 再次验证 Git branch 和 HEAD。并发 readiness 只允许一个 build。build 期间的新 watcher event 会保留 dirty 和 reconciliation required。
- v1 mapless generation 通过独立 generation watermark 推进新 builder counter。首个 v2 complete generation 使用更高 generation，不会把 legacy row 当成可恢复 Snapshot。
- Existing Session read 的 Repository prewarm 是 best-effort。缺失 Local root 和 `MISSING`、`INVALID`、`DELETED` Worktree 不会阻止 Desktop 读取 Session snapshot。Run admission 仍执行权威 Workspace 校验。
- Session create、existing Session read 和完成 binding 变更的 handoff 会激活真实 execution workspace。Run admission 和 RuntimeEngine start 提供 authoritative fallback。Runtime shutdown 会停止 watcher。Cold start 会保留 reconciliation requirement，因为旧 Inventory 不能排除停机期间新增路径。
- Runtime 在每个 Run 固定 Repository Generation 后自动构造一次 grounded Retrieval Query，并执行一次 Retrieval。ContextBuilder 会把 Repository overview 和有界 evidence 加入规范模型 payload。同 Run 的后续 Model Step 复用这份 Retrieval view。
- Retrieval Snapshot 使用 content-addressed ID。多个 Run 可以共享同一个 immutable artifact。`run_repository_retrievals` 单独保存 Run usage lineage。Verified Compaction 通过该 lineage 解析 evidence IDs。

## Runtime Git Worktree Kernel

- Runtime 可以从任意已验证的 filesystem workspace discovery Project。Git repository root 和 Git common directory 是成对可空的 optional Project capability。
- Desktop 支持在 Project 和 Session 右键菜单中置顶或取消置顶。用户也可以通过 Shift+F10 打开菜单。侧栏在存在有效置顶项时显示位于“项目”上方的混合置顶区，顺序按置顶先后固定。项目仍能展开和新建会话，独立置顶的 Session 保留所属项目和状态，但不重复出现在项目子列表或“最近”中。空项目、无项目 Session 和正在运行的 Session 都可置顶。SQLite Schema v25 保存引用和顺序，应用重启后保留；删除对象会同时清理记录。该功能不改变 Workspace、权限、Run 或普通列表排序，也不支持置顶未物化草稿或内部子会话。
- Runtime 对 Non-Git Project 提供 Local Execution Session。Git Project 可以选择 Local 或 Managed Worktree Execution。
- Runtime 提供 `project/gitContext`，通过现有 `GitBackend` 返回 Git 可用状态、当前分支、HEAD、本地分支、未提交改动和文件数。草稿按项目 ID 和主要目录 ID 请求，Runtime 同时返回 checkout 路径、切换受阻原因和其他 Worktree 已检出的分支。现有按路径读取的调用继续可用。
- Runtime 可以创建、打开、验证、列出、恢复、清理和删除 managed Worktree。新 Worktree 使用 Runtime-controlled root 和 detached HEAD，不创建 `eidos/*` branch。`baseRef`、immutable `baseCommit` 和 nullable `branch` 会进入 Worktree projection。
- Runtime 提供 managed Worktree retention。Retention 只处理 `ownership = managed` 的 active Worktree，并按 durable `last_used_at` 保留最近 N 个。Runtime 默认保留 15 个，且可以关闭自动清理。active Run、unfinished Handoff、unfinished lifecycle、invalid identity、legacy managed branch 和无法完成 Snapshot 的 Worktree 会被跳过。
- Runtime 提供 durable Worktree Snapshot、safe cleanup 和 Restore。Snapshot 使用压缩的 Git CLI full/staged patch bytes、Pydantic manifest、SHA-256 artifact checksum 和 `refs/eidos/worktree-snapshots/<snapshot_id>` hidden ref。Artifact 只保存 `full.patch.gz`、`staged.patch.gz` 和 `manifest.json`，不保存完整 Index、unchanged blob 或 structured repository state，所以 capture 和 artifact 大小接近 O(changed files)。Snapshot 不保存 ignored environment。Restore 会重新 materialize `.worktreeinclude`，再由 Git CLI apply patch，并恢复原 Worktree id、原 Worktree root、Snapshot HEAD 和原始 `baseCommit`。
- Runtime 可以实时查询 Worktree 的 HEAD、detached/attached branch、dirty、staged、unstaged、untracked 和 conflict 状态。`session/gitStatus` 同时返回 `stagedFiles`、`unstagedFiles`、`untrackedFiles`、`conflictFiles` 和对应 count。Detached durable identity 与 observed branch 都为 NULL 时才有效；legacy attached Worktree 仍要求 branch identity 匹配。
- `session/createBranch` 可以在 active、valid、detached Worktree 中执行 `Create Branch Here`。Runtime 在 durable intent 中冻结当前 HEAD 为 `expected_head`，然后创建 branch 并再次验证该 HEAD。`base_commit` 仍是 Worktree 创建时的 immutable baseline，不参与 branch attach HEAD 判断。Runtime 不创建第二个 Worktree，不改变 HEAD 或 working-tree changes。成功后 Worktree 持久化 `branch_ownership = user`。User Branch handoff 到 Local 后，Runtime 只在确认 Local branch 和 HEAD 后清除 Worktree 的 `branch`、`checkout_branch` 和 `branch_ownership` metadata，不删除或修改 Git ref；该 branch 之后属于普通用户 Git 资源。Session delete 会移除仍由 Eidos 管理的 Worktree，但保留 user branch。已存在或在其他 Worktree checkout 的 branch 会拒绝。Branch attach 后 HEAD 改变会进入 recovery required，Runtime 不 force switch。
- 本地草稿和正式 Local Session 支持在当前 checkout 的本地分支间切换。草稿需要明确确认，Runtime 会比较确认时看到的分支和 HEAD。正式 Local Session 还可以从当前 HEAD 创建分支并切换。Runtime 会拒绝有未提交改动、正在进行 Git 操作或有活动 Run 的 checkout。切换也会拒绝分支占用和 ignored 文件冲突。分支切换和 Run 接纳共用实际 checkout 的短时生命周期锁。已启动 Run 的 Shell 和普通工具仍可并行。
- Runtime 可以返回 HEAD diff 和 baseline diff。Managed Worktree 的 baseline 使用创建时 immutable `base_commit`。Local Session 的 baseline 默认使用可解析的 upstream remote-tracking ref；没有可解析 upstream 时回退 HEAD。调用者也可以显式传入 `compareRef`。无效 ref 返回 `GIT_COMPARE_REF_INVALID`。Diff 包含 tracked 和 untracked files，并支持单个 workspace-relative path。响应使用 native Git `--numstat` 返回总 additions、总 deletions 和每个文件的 additions、deletions。二进制文件会设置对应文件的 `statsIncomplete`。这些统计不受 unified patch 截断影响。Diff 不修改真实 Git Index 或 object store；untracked 批量经系统 tmp 内一次性 `GIT_INDEX_FILE` 完成，失败回退有界逐文件路径。未指定 `path` 且 untracked 超过 200 个时，`changed_files/file_stats` 取前 200 并置 `truncated/statsIncomplete`，单文件 `path` 请求不受该上限影响。
- Runtime 提供 typed `session/gitStage` 和 `session/gitCommit`。File path 通过 `GIT_LITERAL_PATHSPECS=1` 交给 Git。Stage 使用 path-scoped `git add --all -- <paths>`，并保留 native Git 的 repository/user clean filter 语义。Commit 只提交 staged changes。成功结果会重新观察并返回 `head`、`branch` 和 structured status。Commit 还返回等于当前 HEAD 的 `commit`。Active Run 会返回 `GIT_WORKFLOW_BUSY`。Detached managed Worktree 会返回 `GIT_BRANCH_REQUIRED`。
- Runtime 提供 `session/gitRemoteStatus`。它只公开 remote name、branch、upstream remote/branch 和 ahead/behind，不公开 remote URL。ahead/behind 来自 native `git rev-list --left-right --count HEAD...@{upstream}`。upstream 已配置但本地 tracking ref 不存在时，upstream identity 仍会返回，ahead/behind 为 null。Fetch 可以使用该 upstream remote，并在 tracking ref 建立后恢复 numeric ahead/behind。
- Runtime 提供 deferred `session/gitFetch`。Remote 选择顺序是 upstream remote、唯一 remote、`GIT_REMOTE_REQUIRED`。请求只能引用已配置 remote name。Fetch 使用 native `git fetch -- <remote>`。Fetch 后 HEAD、branch 和 remote status 会重新观察。Fetch 不修改 Working Tree 或 Index。
- Runtime 提供 deferred `session/gitPull`。Pull 要求 attached branch、upstream、clean Workspace 和 idle Session。它执行 Fetch，然后只允许 no-op 或 native `git merge --ff-only --no-edit @{upstream}`。Dirty Workspace 返回 `GIT_WORKTREE_DIRTY`。Diverged 返回 `GIT_REMOTE_DIVERGED`。Runtime 不自动 merge、rebase 或 stash，也不继承用户的 ambient Pull strategy。
- Runtime 提供 deferred `session/gitPush`。Push 要求 attached branch 和 idle Session。它先 Fetch 目标 remote。已知 upstream behind 或 diverged 时分别返回 `GIT_REMOTE_BEHIND` 或 `GIT_REMOTE_DIVERGED`。已有 upstream 使用明确的 `HEAD:<upstream-branch>` refspec。没有 upstream 时使用 `--set-upstream <remote> HEAD`。Push 不允许 force、tag、all 或 delete semantics。
- Runtime 提供 `session/gitMerge` 和 `session/gitMergeAbort`。Merge 要求 attached branch、clean Workspace、idle Session，且没有已有 merge 或 rebase。Runtime 把 local branch 或已解析 revision 固定为 commit id，再执行 native `git merge --no-edit <commit>`。冲突返回 `operationState=merge` 和 structured `conflictFiles`。Abort 只执行 native `git merge --abort`。Merge commit 使用受控 Git identity。Hooks 和 editor prompt 保持禁用。
- Runtime 提供 `session/gitRebase`、`session/gitRebaseContinue` 和 `session/gitRebaseAbort`。Rebase 要求 attached branch、clean Workspace、idle Session，且没有已有 merge 或 rebase。Runtime 把 local branch 或已解析 revision 固定为 commit id，再执行 native `git rebase <commit>`。冲突返回 `operationState=rebase` 和 structured `conflictFiles`。在外部终端修复文件并 Stage 后，Continue 执行 native `git rebase --continue`。Runtime 用受控 editor policy 保留已有 commit message。Abort 只执行 native `git rebase --abort`。Runtime 不自动解冲突，也不实现 commit replay。
- `GitExecutionProfile` 把 Git command 分为 OBSERVE、LOCAL_MUTATION 和 REMOTE。REMOTE 读取受控 user global Git config，允许已有 Git Credential Helper，并只 allowlist 有效且属于当前用户的 `SSH_AUTH_SOCK`。SSH 使用系统 OpenSSH BatchMode。Runtime 不保存 credential，不开放 Terminal prompt，不继承完整环境，也不支持 `ext::`、custom remote helper 或未知 URL scheme。
- Remote Fetch、Pull 和 Push 复用 `DeferredMethodResult`、Runtime managed task、`async_operations` 和 process-group termination。Remote timeout 是 120 秒。Cancellation 会终止并回收 Git 子进程组。当前没有新增通用 Desktop operation-cancel API。
- 只读 `project/gitContext`、`session/gitStatus`、`session/gitDiff` 同样经 `DeferredMethodResult` 与 managed task  offload，不再占用 JSON-RPC 输入循环；排队中的 `session/read`、`model/presets` 等便宜调用不再被慢 Git 队头阻塞。Draining/重配时调度失败会同步回退，保持读可用。
- 所有业务请求都经 `RequestDispatcher` 在 Async Kernel 上并发执行，不再占用输入循环。Git 变更共用一个写锁并按到达顺序执行；其他 Session 的 `session/read`、`event/list` 不等待它们。规则见[当前架构](architecture.md#4-runtime-transport--application-layer)。
- SQLite v1 基线保存 Project、Worktree ownership、branch ownership、`worktrees.last_used_at`、`runtime_settings`、`worktree_snapshots`、Checkpoint 的 `git_snapshot_id`、lifecycle state、`sessions.execution_mode`、`sessions.worktree_id`、`sessions.associated_worktree_id`、`worktrees.checkout_branch` 和 managed lifecycle intent。基线测试验证完整表结构、Worktree FK、Run、nullable branch、retention defaults 和 Worktree lifecycle fields。
- Session create、Session delete、Create Branch Here、Local branch mutation 和 Session Handoff 支持同进程 operation serialization、durable prepare、restart reconciliation 和同 operationId retry。Git stage、unstage 和 commit 也使用现有 `operations` 表。Runtime 在 Git 前后使用两个短 SQLite transaction。Completed 或明确 failed 的 operation replay 原结果或原错误。未完成的 Git operation 返回 `OPERATION_IN_PROGRESS`，不会重复执行不确定的外部 side effect；外部结果无法证明时返回 `GIT_REMOTE_OUTCOME_UNCERTAIN` 并保留副作用标记。Retry 不会重新生成 Worktree identity。Branch attach recovery 和 Handoff recovery 不会 force switch、force checkout 或创建第二个 Worktree。
- Git mutation、Fetch、Pull 和 Push 在写入 `in_progress` 前执行无副作用 preflight。Session、active Run、execution root、branch、Workspace cleanliness、path 或 remote 校验失败不会污染 `operations` 表。Remote operations 复用现有 operations table、request hash 和 replay 规则。Deferred prepare 在单个 SQLite transaction 内同时创建 `operations` reservation 和 `async_operations` lifecycle。失败会完整回滚。
- `GitBackend` 把 Git mechanics 与 Eidos Worktree lifecycle 分开。Eidos 不实现 Git working-tree、Index、commit、merge tree、rebase replay、conflict marker、fast-forward 或 push semantics。Dulwich 负责 discovery、HEAD、refs、branch metadata 和 revision resolution。唯一的 `GitCli` authority 负责 status、diff、stage、commit、fetch、merge、merge abort、rebase、rebase continue/abort、push、patch mechanics、Worktree Add、分支切换和 destructive clean；它不作为 Dulwich failure retry path。Commit、merge commit 和 rebase replay 读取 repository-local identity，或只从用户 global config 读取 `user.name` 和 `user.email`。Hooks 始终禁用。Credentials 只在 REMOTE profile 开放。Observation command 禁用 executable filters。分支切换禁用 executable filters 和网络传输。Stage 允许 native Git 执行 clean/process filter。
- 所有 Git CLI 调用都经过 `HardenedGitRunner`。Runner 负责 argv、stdin bytes、bounded output、timeout、process group cleanup、isolated environment、hooks/fsmonitor/credential/askpass/pager 和 external diff/textconv/filter hardening。Status、diff、capture、apply、Worktree Add 和 destructive clean 不会无意执行 configured helper。
- Git CLI diff 可以观察 Gitlink/submodule commit 变化。Dirty submodule checkout 不能由 patch apply 完整恢复，因此 capture 对 changed gitlink 返回 typed `worktree_gitlink_unsupported`，不自己创建 nested Repo、Blob 或 IndexEntry。
- Linked managed Worktree 的 `git_dir` 和 `git_common_dir` 可以在默认 Seatbelt 中只读访问。获批的 `run_shell.gitWriteAccess` 可以为本次命令写入这两个已核验 root。原始 repository working tree 不在该 Workspace 的访问范围内。
- Git lifecycle 不经过 Model Tool。Desktop 以 Session 为单位读取 branch、status 和 diff。Sidebar 不轮询所有 Thread；dirty indicator 使用已有的 Session status cache。

Non-Git Project 不提供 Git status、Git diff、Managed Worktree 或 Git-based Fork。它仍然提供文件、Shell、Skill、MCP、Context、Long Task、Sandbox 和 Checkpoint。Local Checkpoint Fork 创建共享同一真实目录的新 Session；它不创建 filesystem snapshot。

## Tools

- Tool Registry 统一保存 ToolSpec、Schema、Execution Policy、Concurrency Policy、Projection Policy 和 provenance。
- MCP Tool Schema 接受常见 draft-07/2020-12 `$schema` 元数据。Runtime 不解析远程 `$ref`；省略 `additionalProperties` 的对象仍按 Eidos 的有界闭对象规则处理。
- 内置只读 Tool 包括 `list_files`、`read_file`、`read_file_range` 和 `search_text`。这些 Tool 接受 Workspace-relative path，或接受 Workspace 与当前 active Skill root 内的 canonical absolute path。
- Workspace mutation Tool 只向模型暴露 `apply_patch`。`write_file` 和 `delete_file` 不在模型 Tool Registry 中。
- `apply_patch` 的两种传输共用 Codex Patch 文本。具备 `supports_custom_tools=true` 和 `supports_tool_grammar=true` 的相应 ModelProfile 收到 native Custom / FREEFORM Tool，并直接提交 Patch 原文；其他 ModelProfile 收到只含字符串字段 `patch` 的 Function 参数。模型不再构造 `changes/chunks/oldLines/newLines/endOfFile` 对象。普通 Workspace 写入沿用当前 Workspace Permission；外部路径或无沙盒执行仍需扩权审批。
- Function 和 Custom 的 payload 类型来自 Provider protocol 和持久化的 `payload_kind` discriminator。Runtime 不根据 Function arguments 的 JSON 内容推断 Custom。两条路径在同一个 Patch AST、Workspace prepare、写前版本检查、Durable Intent、受控文件提交、final validation 和 canonical Tool Result pipeline 汇合。
- `apply_patch` 为长文本保留独立资源预算。Function 参数校验、Custom 输入和 Parser 共用 8 MiB 原文上限；Function JSON 包装另有转义余量。`apply_patch` 不再对 Patch 参数、变更内容或结果 Diff 执行敏感内容拒绝。读取和提交 helper 共用 16 MiB 文件上限，Prepare 限制累计准备内容为 64 MiB。工具支持单文件、多文件和多 hunk；模型自行决定文件组织和编辑范围。Responses 流按片段累计输入和字节数，在完成时合并文本，避免每个片段都复制和重新编码全部历史输入。
- Desktop 的通知和快照对大 Diff、结果提供大小及内容哈希。审批、执行详情和文本审查可以按页读取 SQLite 中的完整文本。`toolCall/readText` 校验 Session、ToolCall、文本字段、SHA-256 和字符偏移；接口保持只读。控制通道仍保留原有消息上限。工具结果中的图片（如浏览器截图）通过 `toolCall/readContent` 分块读取，并在执行流中显示缩略图。文件写入成功与界面单条消息容量不再共用同一个大小判断。
- 两条输入路径共用 `parse_patch`、操作说明和最小示例。Runtime 不再使用结构化 Patch encoder。`apply_patch.lark` 以 `openai/codex` grammar 为来源，Lark 负责解析；空 Add、CRLF、外层空白和首个 Update 不带 `@@` 的兼容行为不变。Runtime 不自动补齐 envelope、marker 或行前缀。参数错误会给出当前 Function 输入示例；语法或上下文错误会提示修正方式。以上失败都在文件写入前返回，由模型在现有 Loop 中纠正。
- Patch 路径预检查与 Prepare 共用错误格式。Function 和 Custom 调用都会保留解析器给出的错误行号、目标文件和具体原因，并说明本次没有修改文件。缺少 Add 行前缀等格式错误不再被替换为路径或权限准备失败。
- 历史 `changes` 调用继续作为原始历史保留；当前工具说明明确标记旧格式已停用。新的输入契约通过 builtin `sourceVersion=2` 和现有 Contract Hash 标识。Runtime 不改写历史、不重放旧调用、不变更 SQLite Schema。
- 文件工具在 Prepare 阶段读取当前文件，并生成 Base Hash 和完整 Diff。`apply_patch` 支持 Codex 风格的 Add、Update、Delete、Move、多文件、多 chunk、首个 Update 不带 `@@`、裸 `@@`、`@@ context` 和 `*** End of File`。Update 匹配按 Patch chunk 顺序向前查找。工具仍会复用版本复检、路径授权、Seatbelt 和最终内容校验。
- 已应用的文件 Diff 会进入 ToolCall 持久事实，并在 Execution Feed 中展示。
- 已有普通文件通过 stdin 把有界候选内容交给受控 helper，原地写入并保留 inode；这条路径不创建候选临时文件，系统管理 xattr 和 ACL。Runtime 不再克隆、复制或逐项比较元数据。helper 在截断前检查普通文件、owner、链接和 Base Hash，写入后执行 fsync 和最终验证。hardlink、symlink、特殊文件、异常 owner、特殊 mode 和文件 flags 仍然 fail closed。
- 工作区外的普通文件写入复用现有扩权审批和 Run Grant。审批包含目标路径、权限范围、完整 Diff 和版本；审批通过后重新核验身份和版本。沙盒不可用时，无沙盒写入需要单独明确批准；受保护路径需要高危人工确认后才可扩权。
- 内置工具从首轮直接提供。已启用的 MCP 工具在激活预算（16 个工具、128 KiB）内直接提供；超过预算时整体改为通过 `tool_search` 查找后提供，内置浏览器插件的工具除外。规则见 [系统提示词](features/system-prompts.md#工具与-skill)。
- 模型调用尚未提供的 MCP 工具时，Runtime 返回 `tool_not_activated`，并提示用工具全名调用 `tool_search`，在后续 Step 重试。当前 Run 没有 `tool_search` 时，该错误只说明这是历史调用，不要求重放。该调用不会执行工具、申请审批、创建 Durable Intent 或建立结果未知状态，也不会消耗协议修复次数或单独终止 Run。未知、禁用和未授权工具继续按原有检查拒绝。重复调用仍受现有 LoopGuard 限制。
- `skill_create` 和 `skill_install` 使用受控的 Eidos-state Tool 路径，并经过现有 Approval/Tool contract。
- `skill_install` 接受 `url`（公开 GitHub tree）或 `path`（本地 Skill 目录，例如其他工具安装在 `~/.agents/skills/<name>` 的 Skill），二者只能提供一个。本地导入不需要联网审批：Runtime 从规范路径开始逐级 fd-relative 读取完整目录，拒绝链接、有多个硬链接的文件、特殊文件、其他用户的文件、超过 32 层的目录、超限内容和位于 Eidos 数据目录内或包含它的目录；目录名必须与 `SKILL.md` 的 `name` 一致。安装审批的清单注明来源目录，批准后复制到 `~/.eidos/skills/<name>`，原目录不变。Eidos 仍不直接扫描 `~/.agents/skills`。
- 当前 Step 提供 `skill_install` 或 `skill_create` 时，Skills 提示要求模型通过它们添加 Skill，不去查找 Eidos Skill 目录，也不用 Shell 或文件工具复制 Skill 文件。系统 `skill-installer` 描述覆盖本地目录导入，`skill-creator` 只用于新建。
- `skill_create` 使用独立的参数预算，不再受普通工具的 64 KiB JSON 参数上限限制。创建路径保留单文件 4 MiB、整棵 Skill 8 MiB、最多 512 个文件的边界；512 个文件包含自动生成的 `SKILL.md`。安装与目录加载允许更大的完整 Skill tree：单文件 4 MiB、整棵 64 MiB、最多 20,000 个文件。`skill_install` 的整次工具超时为 300 秒。Runtime 将 YAML、标题和正文一起计入 `SKILL.md` 大小，将文件路径、metadata 和 JSON 转义计入独立参数预算。工具可以一次提交完整文本资源，无需为了旧的 64 KiB 上限省略文件。`skill_read` 与 `skill_read_resource` 每页仍最多返回 24,000 UTF-8 bytes，offset 可以覆盖整个 4 MiB 文件。审批、Durable Intent、取消、路径保护和 Run 固定目录快照保持原有语义。
- ToolCallRuntime 和 ToolExecutionController 会按工具类型执行输入校验、准备、Intent、执行、验证、敏感扫描、结果投影和事务提交。普通读取和 Shell 聚合输出不因可识别敏感内容阻断；展示层只做 best-effort 脱敏。
- Runtime 可以在共同的工具结果提交边界保存已取得的文字和二进制内容。`view_image` 已使用该边界保存读取时的 PNG/JPEG；后续请求与重启恢复从保存的内容组装，源文件删除或替换不会触发重新读取或源文件 Hash 比对。内容快照没有新增 Hash 字段。公共 ToolResult 与 UI 契约保持不变，模型内容引用只进入内部持久投影。
- 确定的 Tool Error 会持久化为 ToolResult，并回到模型循环。敏感或超大的结果在 projection 重建为错误时，会保留显式的 `reconciliationRequired=false`，不会把它改成 unknown。Runtime 不会自动重放有副作用的 Tool。未知结果不会阻止成功终态。
- 普通 Tool Error 不会单独终止 Run。模型可以根据错误事实修正参数或选择替代 Tool。
- 只有安全只读的 `parallel_safe` Tool 批次可以在自身的有界范围内并发。每个 Run 的 Workspace write、Shell、MCP、external 和 Eidos-state Tool 使用自己的提交/启动窗口门；同一 Run 的活动 Shell 不持续占有该门，不同 Session 也可以在同一 Workspace 并行。等待 Approval 不占用该 Run 的门。结果按模型声明顺序提交。同一个 Workspace 的并发修改可能让 Workspace observation 或 diff 包含其他 Session 的变化。

## Shell

- Desktop 在现有 Runtime 页面内提供“沙盒环境设置”区块。区块只有继承方式和重新读取两个设置。用户修改继承方式后自动保存，说明通过小问号悬停和键盘焦点展示。页面没有变量过滤、变量覆盖或保存按钮。审批窗口和 Shell 卡片没有变化。
- Shell 环境可以继承全部、仅基础环境或不继承。系统默认继承宿主机变量，不按 KEY、TOKEN、SECRET 名称统一排除，仍排除 Eidos 内部变量。SQLite 只保存继承方式与版本，不保存实际变量。并发保存使用 revision 检查。保存影响后续启动的命令；重新读取环境清除快照，后续命令重新捕获。配置不增加文件或网络权限。

- Runtime 在每一步的提示中说明三个目录事实：命令默认在当前 Run 的工作区绝对路径中执行，调用方可以通过 `cwd` 指定其他启动目录，每次调用使用独立的 Shell 进程。有项目、无项目和完全访问 Run 都使用这条规则。
- `run_shell` 的工具和字段说明使用相同的目录事实。模型省略 `cwd` 或传入 `.` 就使用当前 Run 的工作区。目录说明不再要求模型避免或限制 `cd`。每次调用创建新的 Shell，上次命令中的目录切换不会影响下次调用。Runtime 不解析或改写原命令片段；Agent zsh 只在原命令前执行固定的 `NOMATCH` 初始化。目录说明的实际模型调用效果尚未验证。
- Agent zsh 在用户启动脚本加载后关闭 `NOMATCH`，避免 `--include=*.tsx` 等没有文件匹配的参数被 Shell 提前拒绝。正常匹配的通配符继续展开，程序仍返回自己的真实退出码。该行为适用于各审批模式和环境继承方式，不改变 Desktop Terminal。
- 当 `search_text` 可用时，每步 Runtime 提示用两句话引导模型优先使用该工具搜索工作区文本，并通过 `includeGlobs` 传递文件过滤条件。提示不列举具体后缀。真实模型选择比例的变化尚未验证。
- Shell 结果提供 `outputComplete`、`outputCaptureError` 和 `outputCallId`。模型可以区分不完整输出与原始输出截断，并使用原命令 ID 读取保留的终态输出。普通读取失败只有在进程已明确退出时才不单独触发对账；持久化失败仍保留未知结果记录。
- Runtime 会投影未决 Intent 的对账来源。未知结果不设核验门；有效 Shell 空输入等待保持中性。系统不会通过删除缓存、申请新权限或换一条命令解除未知 Shell Intent。

- Agent Shell 同时支持 PIPE 和可选 PTY。`run_shell(tty=true)` 提供控制终端，`control_shell` 提供尺寸调整、停止和 PIPE EOF。PTY 合并 stdout/stderr；Runtime 保持原有权限和恢复规则。工具示例和限制见 [Agent Shell](features/agent-shell.md)。
- 长 Shell 可以转为后台任务：`run_shell` 默认像终端一样等待 2 分钟（PTY 10 秒），PIPE 命令届时仍在运行就自动转入；模型也可以用 `runInBackground` 直接在后台启动，用户可以在 Feed 点「转入后台」，模型可以用 `control_shell` 的 `background` 转入运行中的会话。后台命令运行期间，轮询会在工具里等到命令结束，读取运行中输出和单纯的 `sleep` 会被拒绝并提示直接结束本轮等待。结果作为上下文末尾的来源标注区块送达模型，成功请求后才算送达。模型可以并行继续其他工作；它结束本轮时，Run 保留 Worker 等待，命令结束、用户引导、子任务结果或取消会唤醒同一个 Run。任务仍属于启动它的 Run，Runtime 重启后结果记为未知、不接回进程。具体规则见 [Agent Shell](features/agent-shell.md#后台任务)。
- Desktop 的 Workspace Dock 在会话有后台任务时提供“后台任务”工具：按本轮和更早分组，运行中的在前，可按全部、运行中、已完成筛选；详情用命令框显示命令（可复制），并显示时长、结果和输出，运行中的任务可以停止。环境信息浮层列出运行中的任务和最近 2 条已完成任务，有运行中任务时入口图标显示圆点。Feed 的后台 Shell 行带“后台”标记，前台等待超过 10 秒的 PIPE Shell 行提供“转入后台”；Run 等待后台任务时，回答下方显示“等待后台任务 · 说明 · 已运行时长”，点击打开面板。等待期间发送的消息进入队列后会自动引导当前 Run 并立即唤醒它，后台任务继续运行。
- `HostShellResolver` 先使用账户 login shell，再使用 `SHELL`，最后使用 `/bin/zsh`、`/bin/bash`、`/bin/sh`。Resolver 只接受有效的绝对可执行 shell 路径。
- `ShellEnvironmentSnapshotProvider` 按 shell executable、canonical cwd、capture launch identity 和环境策略标识缓存 `-lc` 环境捕获。缓存最多 64 项，捕获失败的回退结果只复用 1 秒。默认 attempt 会在同一个 effective Seatbelt 边界内运行 trusted capture script。捕获使用 NUL 分隔格式，限制为 10 秒和 512 KiB。
- 普通 `run_shell` 命令使用 resolved shell 的 `-c`。Snapshot 捕获失败时使用 sanitized parent environment，并记录有界的稳定 warning。Snapshot 不恢复 aliases、functions 或其他 shell state。
- Runtime 分开管理 Shell 进程寿命和工具等待窗口。模型收到 `shell_running` 后，可以用 `write_stdin` 的空 `chars` 继续等待和读取新输出，也可以发送输入，或使用 `control_shell` 明确停止命令。PTY 的 Ctrl-C 允许程序处理后继续运行。Runtime 持续读取 stdout/stderr，并把做过 best-effort 展示脱敏的片段追加到原命令 Item；聚合结果保留原始 stdout/stderr。内部会保存每次跟进 ToolCall；Desktop 不显示正常的 `write_stdin` 和 `control_shell` 跟进卡片。跟进失败会显示中文错误提示。
- Shell stdout 和 stderr 使用 UTF-8 增量解码。Runtime 按片段到达顺序将展示脱敏后的内容累积到 Item content，实时预览合计最多 256 KiB。Desktop 在预览不足时使用终态结果中保留的首尾；其他情况继续保留片段顺序。
- Desktop 处理过程中相邻的两个及以上工具调用会折叠为一个工具组，默认只显示一行摘要，例如“读取 4 个文件 · 搜索 3 次 · 运行 6 条命令”，含失败时附“N 失败”标记。组内有进行中的工具时，摘要显示该工具的实时动作并带转圈图标。展开后以紧凑行列出各工具，超过 8 项时限高滚动；每行仍按原样展开详情。待审批的工具和会话内搜索命中的条目会让所在工具组自动展开。工具组只是展示层聚合，不改变 Run、Item 和 ToolCall 的持久事实；单个孤立的工具调用和助手叙述文字保持原样，叙述文字会把工具组分开。
- 相邻的两个及以上 `view_image` 调用会从工具组中分出来，显示为一个图像组：标题为“已查看 N 张图像”，默认折叠，可展开；展开后显示一排方形缩略图，窄窗口下横向滚动。失败的调用显示为失败格并计入“N 失败”；执行中的调用显示为加载格。点击缩略图打开放大预览，用户可以用左右按钮或 ←/→ 键在本组图片之间切换，到首尾停住，失败的调用不进入切换序列。单个 `view_image` 保持原卡片；它留在普通工具组里时，摘要显示为“查看 N 张图像”。图像组同样只是展示层聚合，`view_image` 仍是每次一个路径。
- `search_text` 与 `search_text_wait` 的结果按文件分组显示。文件行显示文件名、所在目录和命中数；目录过长时从左侧省略。命中行显示右对齐的行号和去掉缩进的代码预览，并高亮搜索词。命中位置靠后的长行会从命中前的词边界开始显示，前面加省略号。所有命中都是同一目录下的绝对路径时，公共目录只在顶部显示一次。每个文件默认显示 5 处，可单独展开；其余文件在可见命中达到 30 处后折叠为“显示其余 N 个文件”。字面量搜索按忽略大小写高亮；正则搜索只在模式是字面量备选项时高亮，其他正则只按 Runtime 报告的列定位，不在界面中执行正则。完成的搜索在标题中显示“N 处 · M 个文件”，结果被截断时为“N+ 处”。`search_text_wait` 通过 Run 内 `sessionId` 找回发起搜索时的关键词，标题显示“已搜索 关键词”；找不到时仍显示“已获取搜索结果”。点击文件行打开文件，点击命中行跳到对应行列。
- `list_files` 结果显示为路径列表，默认显示前 50 项，超出时可展开全部。目录项不可点击；文件项能解析到当前 Workspace 或 Skill root 时可点击打开。
- `read_file_range` 完成后的只读行显示行范围（“第 N–M 行”），点击文件从起始行打开。
- `search_history` 结果显示会话标题、日期和命中片段，并用“提问”“回答”或工具名作为标签。跨会话命中按会话分组，点击会话或命中条目跳转到对应消息；当前会话内只有用户和助手消息的命中可以定位。
- `update_goal` 显示目标图标和摘要（“已声明目标完成”“已声明目标受阻”或“已更新目标状态”），展开后显示声明的状态和摘要。
- 工具结果 `outcome` 不是 `success` 时，调用按失败显示。`outcome` 为 `success` 时，`code` 不再单独把调用标为失败；缺少 `outcome` 时，仍按非 `ok` 的 `code` 判断。
- 图片放大预览由公共组件 `ImageLightbox` 提供，`view_image` 卡片与图像组、MCP 与浏览器截图、产物卡片和输入引用图片都使用它。只有一张图片时它是单纯的放大层；传入多张图片时才显示切换按钮和“文件名 · 序号 / 总数”。
- Desktop Shell Feed 默认折叠 Shell Item。用户展开后，Feed 将 Shell 输出按纯文本展示，并移除 ANSI 和 OSC 控制序列，不激活终端格式或链接。旧 Item 缺少或没有 `content` 时，Feed 回退到结果中的 stdout 和 stderr。待审批、已批准和已拒绝的 Shell 历史都使用这个 Shell Item，审批状态单独显示。
- Feed 先按完整 Item 顺序区分过程消息和回复，再隐藏正常的 Shell 跟进卡片。隐藏 `write_stdin` 不会把它前面的进度文字变成最终回复。Run 仍在执行时，回复不显示最终操作栏；Run 进入终态后，只有最后一个消息段中的最后一条回复显示该操作栏。跟进失败仍显示中文错误提示。
- Shell Result 存在 `attemptCount`、`sandboxed` 或 `escalated` 时，Execution Feed 会展示这些已有执行和权限事实，包括扩权重试信息。
- `run_shell` 的模型结果投影对 stdout 和 stderr 各保留首尾，每条流最多 32 KiB，首尾约按 1:3 分配，尾部更多；Shell 结果整个 JSON 最多 64 KiB，其他工具仍为 48 KiB。两条流同时很长时，系统按比例收缩较长的一条。原始 `truncated` 和 `omittedBytes` 事实不会被模型投影覆盖。模型投影另用 `modelProjectionTruncated`、`modelProjectionOmittedBytes` 和 `modelProjectionContinuation` 标记模型省略的 stdout/stderr UTF-8 字节和继续读取方式。
- `read_tool_output` 是只读工具。它要求前一次 `run_shell` 的 provider tool call ID，默认读取 stdout，也可以读取 stderr。当前 Run 的活动 Shell 可读取非消费式累计快照；当前 Session 的历史 Run 可读取已持久化的终态结果。跨 Run 的活动 Shell、跨 Session、缺失或歧义 ID 会拒绝。调用方可以用 `offsetBytes`、`maxBytes`（请求范围 4 字节至 16 KiB）或 `fromEnd` 分页读取。普通文本按请求值返回整页；如果正文经 JSON 转义后超过 32 KiB（例如大量控制字符），Runtime 会缩小读取范围重新读取，最少 4 KiB，使模型投影不再截断已返回的页。结果返回 UTF-8 边界对齐的实际 `startByte`、`endByte` 和 `nextOffset`，单页可能小于请求值，调用方必须按 `nextOffset` 继续。活动输出会返回 `outputRevision`，后续分页应传回该值；快照变化时返回 `output_snapshot_changed`。该工具不会移动 `write_stdin` 的增量游标、重新执行 Shell 或清除 reconciliation；Shell 原始输出上限已经丢失的字节无法恢复。
- 模型仍可使用 `write_stdin` 分段等待、读取增量输出和发送输入。存在未确认副作用时，新的非空输入无法证明其影响与旧操作隔离，仍保守阻断；空输入和 Ctrl-C 保持可用。不同 Shell ID 不足以证明文件和外部影响不冲突。
- Shell effective environment 使用真实 `HOME`、snapshot 的 Host `PATH`、真实 `TMPDIR`、`USER`、`LOGNAME`、`LANG` 和 `LC_*`。Bundled `rg` 目录只追加在 `PATH` 末尾并去重。Provider 会在启动 login shell 前移除继承的 `EIDOS_*` 和 packaged Runtime Python control environment。用户 profile 随后声明的普通开发环境仍会进入 snapshot。Runtime 不会强制设置 `LC_ALL`。
- `run_shell` 不从 `models.json` 注入 API Key，也不强制禁用用户 Git 配置。`HardenedGitRunner` 仍使用独立的 Git 执行路径。
- 数据目录内的当前 Workspace 支持 Shell 创建子目录和读写普通文件。Seatbelt 只为其祖先补充 metadata / 存在性检查；其他会话、数据文件和父目录内容继续受保护。
- 默认 Seatbelt 允许全盘 read、普通 executable 和 dylib mapping。Workspace、snapshot `TMPDIR` 和 canonical `/tmp` 可写。真实 `HOME` 的其他位置、Workspace 的 `.git`、`.agents`、`.eidos` 和 linked metadata 只读。Eidos 数据与凭据默认受路径保护，高危人工批准可开放具体范围。data 内 projectless 或 Worktree workspace 可读写。active Skill root 默认可读和执行；普通 Skill 的具体写入范围可经审批开放。系统 Skill 默认拒写，具体变更需要高危人工批准；full_access 不保留这些路径限制。Workspace `.env` 和其他敏感命名文件可读；命令和审批信息展示使用 best-effort 凭据脱敏，Shell 聚合 stdout/stderr 保留原始内容。默认 network denied。
- `run_shell` 的默认 Workspace Seatbelt attempt 不需要 Approval。模型可以用高层 `networkAccess=request` 表达命令的联网需求，也可以用 `gitWriteAccess=request` 请求当前已验证 repository 的 Git metadata 写入。两个 intent 可以组合，所以 `git push` 可以用一次审批同时获得 Git metadata 写入和 network。Runtime 使用现有 GitBackend 重新解析并核验 `git_dir` 与 `git_common_dir`，模型不能提交路径。获批后的命令仍在 macOS Seatbelt 中运行；尚未授权的项目 metadata、Runtime 和系统 Skill 继续拒写。项目 metadata 的独立明确扩权走普通审批。旧的 `sandboxPermissions` 和 `additionalPermissions` 输入继续兼容。其他 additional write 需要 Approval。显式裸 Shell unsandboxed 请求走当前模式的审批；auto_review 可以按实际影响批准普通操作，系统不会仅因关闭沙盒就强制人工确认。受控文件 helper 的无沙盒写入仍可单独审批，但它必须逐目标检查写入权限。
- Runtime permission 投影会分别说明默认 Shell 网络状态和网络是否可通过 Approval 请求。创建项目、安装依赖和下载源码等任务不要求用户先明确说“联网”。默认 network denied 不再被投影成网络能力不存在。
- Shell launch boundary 验证 Workspace identity 和 cwd。`run_shell.cwd` 接受 Workspace-relative 路径或 Workspace 内的 canonical absolute 路径，并在执行前归一化。manual 与 auto_review 拒绝 Workspace 外的 absolute cwd；full_access 允许该路径，但仍核验目录身份。post-execution observation 记录 Workspace diff、退出状态和 reconciliation 需要性。
- Tool Result 明确返回 `reconciliationRequired = false` 时，普通非零退出不会仅因为 `code = shell_exit_nonzero` 建立 barrier。此时 Item 状态是 `failed`，ToolCall 状态是 `completed`。结果仍会保留退出码、终止原因和可能副作用证据。系统仍如实记录真正未知的执行结果。
- 默认 sandboxed attempt 出现明确的 network denial 时，Runtime 会保留首次 attempt 和 denial 证据，但不会把它升级成 unsandboxed retry。Runtime 也不会自动重放可能已经产生 Workspace 副作用的命令。
- Runtime 保留 Durable Intent 和未知结果，但不要求用户核验，不阻止后续操作或 Run 完成，也不自动重放未知操作。
- Workspace manifest observation 不完整时可以产生 `unknown` observation。已知成功退出不会仅因为观察不完整而被改成不确定副作用。

## Approval / Sandbox

- 普通 File change 使用 Workspace Permission。Runtime 会先保存完整 diff 和 Durable Intent，再重新验证版本，提交并验证最终内容。已有文件原地写入；新文件继续排他创建。写入中断可能留下部分内容，Runtime 会如实记录不确定结果。
- 自动执行后的完整 diff 会显示在 Execution Feed。普通 File change 不创建假的 Approval 或用户 decision。
- Command Execution Approval 展示 command、cwd、timeout、network 和 effective sandbox permissions。
- MCP external Tool 使用同一 Approval、Sandbox、Tool Result 和 reconciliation 语义。
- Seatbelt Policy、Workspace boundary、Eidos data/runtime protection、sensitive scanning 和 resource cleanup 失败时 fail closed。
- Durable Intent 记录已授权但可能有副作用的执行。未知结果会进入 reconciliation，Runtime 不会猜测成功或失败。

## Response Actions

- 已完成的 assistant response 支持 `up` 和 `down` feedback。
- 最新可见的终态 Run 支持 regenerate。
- 最新可见的用户输入支持 edit resend。
- Response Action 通过 `responseAction/state`、`item/setFeedback` 和 `run/revise` 持久化到 `response_feedback` 与 `run_revisions`。
- Revision 会创建新的 Run，并保存 source Run 与 revision kind。Source Run 的历史不会被当作新的可见 Run 重复参与后续 Revision。
- 重新回答和编辑后重发会使用输入框当前选择的审批模式。用户已确认的完全访问模式沿用普通发送的确认流程；新 Run 会保存对应模式和权限快照。

## Plugin / Skill / MCP

- Settings 的 MCP 名称按钮可以打开单列工具详情弹窗。弹窗展示工具名称、描述、输入参数、必填项和原始 Schema，并支持按名称或描述搜索。Runtime 每页固定返回 10 条，页面滚动接近底部时自动追加下一页。弹窗没有“完成”按钮，用户可以通过右上角关闭、Esc 或背景关闭，并回到原名称按钮。标题下方读取 MCP 初始化响应的 `serverInfo.description`；服务缺失或提供空白描述时，页面显示实际启动命令，不把 `instructions` 当作描述。
- PluginCatalog 支持本地 Eidos v1、Portable Agent Plugins 和 Codex 兼容包的导入、更新、启用、禁用和移除。v37 保存版本身份；旧 Run 继续读取冻结版本的文件。v38 保存远程连接状态和受保护凭据引用。插件可以声明 stdio 或 Streamable HTTP MCP，设置页支持 PAT、标准 OAuth 和 GitHub Device Flow 的连接、取消、断开和失效状态。应用随附可安装的 GitHub 插件和 Skill；浏览器登录需要发行方提供注册过的 Client ID，当前未配置时使用 PAT。更新默认停用并撤销旧账号、Hook 信任和 MCP 授权。详见 [docs/current/features/plugins.md](features/plugins.md)。
- Plugin manifest 可以声明 Skill 和 MCP Server。安装内容有文件数量、大小、路径、manifest、版本冲突和 content hash 校验。
- Plugin 安装目录使用 `~/.eidos/extensions/plugins/<pluginId>/<version>/`，不附加 Hash 目录。完整 Hash 继续用于内容核验、运行快照和 Hook 信任。本次调整不兼容旧目录，需要清理旧安装后重新导入。
- Plugin 卸载后允许重新导入相同 ID、版本和内容。Runtime 恢复历史安装记录，保持未启用，并清除旧 Hook 信任和 MCP 授权。非终态 Run 仍引用该版本时，Runtime 拒绝同版本重装。不同版本可以显式导入切换，活动旧版本继续保留。同版本不同内容和未知来源的已占用目录继续冲突。私有数据和历史调用继续保留。
- 设置页按所属插件管理资源。用户点击插件名称后，可以查看该插件的 Skills、MCP Servers、Hooks 和兼容信息。插件 Skill 可以在插件详情中打开正文和调整启用状态；界面不提供单独卸载插件 Skill 的入口。打开插件开关时，Desktop 在一个确认框中列出当前版本待信任的 Hook 和待授权的本地 MCP，确认后由 `plugin/activate` 一次启用插件和这些资源。插件 MCP 也可以在详情中查看工具，并单独授权启用或撤销启用。Hook 继续使用内容版本绑定的信任流程。
- 独立技能页只列出个人和系统技能。独立 MCP 页只列出手动配置的服务。侧栏数量与各自的列表一致。设置页的分类不会过滤 Runtime Catalog 或聊天引用选择器，模型继续按原快照、激活和授权规则使用插件资源。
- Skill 采用三层边界：Catalog 负责 Discovery 和 immutable Catalog Snapshot；Activation 负责 Selection、`SkillAccess` 和 Run-scoped activation；Resource 负责按需读取 `SKILL.md`、`references/`、`scripts/`、`assets/`，再进入现有 Tools 和 Sandbox。Skill 内容、产品依赖和 `runtime.json` 彼此分离。Discovery 读取 bundled system、用户和 Plugin Skill。Catalog 只使用 `SKILL.md` frontmatter 的顶层 `name` 和 `description`，并保留 source、version、source hash 和 content hash。`license`、`compatibility`、`metadata`、`allowed-tools` 等其他字段不会改变 Tool、Permission 或 Sandbox。
- Selection 当前支持 qualified `@source:name` 和唯一的 `@name`/`$name` 引用。选中后 Runtime 才完整读取 `SKILL.md`。Skill 使用 progressive disclosure：`references/`、`scripts/` 和 `assets/` 只按说明通过相对路径读取，不能把完整 Skill tree 注入 Context。
- `agents/eidos.yaml` 是可选 metadata。Runtime 使用统一 YAML parser 读取 interface、asset、dependency、policy 和有界 `runtimeDependencies` metadata。Runtime 使用严格的 `RuntimeRequirements` discriminated union 保存 Python package、Node package 和 executable declaration。缺失 declaration 保持旧行为。无效 declaration 会保留固定 error code，并保留旧的 interface、MCP dependency 和 policy metadata。无效的整个可选 YAML 会保留 display fallback，并报告固定 metadata error。`allow_implicit_invocation = false` 会禁止 Shell 识别自动激活，但不影响显式选择和 `skill_read`。Skill 不管理 pip、npm、系统命令或其他运行时依赖。
- Skill 脚本复用已有 `run_shell`。受信任的 Catalog Skill 下的相对 `scripts/` 调用可以产生 implicit activation，并把 active Skill root 放入权限快照。Workspace root 是读写；active Skill root 默认只读并允许 executable mapping。普通 Skill 的获批写权限只覆盖审批展示的具体文件或目录。系统 Skill 默认拒写，用户可对具体变更作高危人工批准；full_access 沿用已确认模式。插件脚本的系统依赖不进入 Skill 目录。
- Skill binary asset 在安装时按 bytes 保留。系统 Skill 私有目录读取会忽略 Finder 生成的 `.DS_Store` 文件。`skill_read_resource` 的文件内容读取只返回有界 UTF-8 文本。支持图像输入的 Model 才能使用 `view_image`，它可以从 Workspace root 或 active Skill root 读取受信任 PNG/JPEG，并回放读取时保存的 multimodal binary content。DOCX、PPTX、PDF、XLSX 等其他 binary asset 不会被当作文本读取。
- `skill_read` 的首页返回已激活 Skill 的 canonical 绝对路径 `skillRoot`，以及最多 40 项的 `resources`；用 `offset` 续读的后续页只返回正文。每项包含相对根目录的 `resourcePath`、`sizeBytes` 和 `text`、`binary` 或 `script` 类型。Runtime 使用文件后缀与最多 4,096 bytes 的文件头判断类型；实际文本读取仍校验完整 UTF-8 内容。清单不包含主说明 `SKILL.md`。入选顺序依次是顶层文件、`scripts/`、`references/`、其他目录、`assets/` 和 `agents/`，较浅的路径在前；`__pycache__`、`node_modules`、`.git`、`.pyc` 和 `.DS_Store` 不进入清单。根路径、清单和 `resourcesTruncated` 共用独立的 4 KiB 序列化预算；数量、大小或目录扫描达到上限时，结果标记截断。清单扫描失败（例如不可读的子目录，或文件在扫描期间被替换、删除）时，清单留空并标记 `resourcesTruncated`，`skill_read` 和显式选择仍然成功，被替换的链接不会被跟随。显式选择后自动加载的 Skill 上下文也提供相同信息。返回路径不增加权限，脚本仍通过原有 `run_shell` 和绑定链路执行，模型无需在文件系统中寻找 Skill。Desktop 的 `skill/read` 响应仍只包含主说明，不含清单。
- `skill_read_resource` 的 `resourcePath` 指向目录时，结果成功返回该目录的直接子项。子目录使用 `directory` 类型，`sizeBytes` 为 0；所有返回路径仍相对于 Skill 根目录。模型可以用 `.` 查看根目录。目录清单沿用 40 项、4 KiB 和 `resourcesTruncated` 限制，不读取链接或特殊文件。路径不存在时，工具返回 `skill_resource_not_found` 和最多 5 个候选相对路径；二进制或无效 UTF-8 返回 `skill_resource_not_text`、绝对路径和处理提示；超过单文件 4 MiB 限制时，工具返回 `skill_resource_too_large`、实际大小和上限。PNG/JPEG 可以在工具可用时通过 `view_image` 查看，其他二进制文件按 Skill 说明通过脚本处理。错误的非空 `data` 与目录成功结果都经过类型校验。
- `skill_read` 和 `skill_read_resource` 的文本读取接受 UTF-8 字节 `offset` 与 `maxBytes`，默认及上限为 24,000 bytes。结果返回 `startByte`、`endByte`、`totalBytes` 和可选 `nextOffset`；模型按 nextOffset 续读。工具保留完整资源的 contentHash，并拒绝字符中间的 offset。分页还为 JSON 转义预留空间，避免分页正文再次被通用投影截断。模型结果投影单独允许这两个工具的正文达到 24,000 bytes，其他字符串仍使用原来的 16 KiB 上限。原有结果预算为 48 KiB，根路径和资源清单另有 4 KiB，不挤占正文和续读字段；Skill 结果的模型投影总上限为 52 KiB。其他工具的预算不变。`qualifiedId` 和相对路径规则同时进入 JSON Schema 的 `pattern` 与运行时校验。
- Skill provenance、Plugin hash、Skill content hash 和 activation snapshot 进入 Run/Step 边界。Runtime dependency catalog 还会固定 `runtime.json` 的 manifest hash、Bundle snapshot hash 和 requirement hash。每个已声明 Skill dependency 的 binding 使用 `dependencyBindingId` 标识。Runtime 为识别到的 Skill 脚本选择对应声明的 binding，模型无需获取 ID。Runtime 在准备和启动前校验依赖；缺失或无效依赖会阻止启动，普通项目命令保留原环境。
- RunResources 会收集 active Skill 的 MCP dependency，并与本 Run extension snapshot 中 available 的 Plugin 或手动 MCP server 比较，生成 installed、missing 或 unsupported 诊断。未满足项会进入低权限 user context warning。Runtime 不会静默安装、启用或启动 MCP server。Plugin 和手动 MCP 都使用独立的 server consent、官方 Python MCP SDK transport、Tool discovery、Tool call、Approval 和 Sandbox 链路。
- `SkillCatalog` 为每个 filesystem Skill 固化 canonical `file:` locator、source kind、content hash 和 implicit policy。`SkillAccess` 只从该 snapshot 激活 root。显式选择、成功的 `skill_read` 和已知 Skill script invocation 共用 Run-scoped activation state，并通过 ToolCallRuntime 进入 Shell 和 Seatbelt。模型只能把 Catalog 给出的 canonical absolute root 用于已激活 Skill 的只读文件 Tool；任意 absolute path 不能扩大读写或 Shell 权限。Skill consumer 应使用 Catalog 给出的 canonical absolute root 作为脚本路径，使用 Workspace-relative 或 Workspace 内 canonical absolute cwd，并从 active binding 集合选择对应 Skill 的 binding。它不能使用顶层默认 binding。
- MCP 支持 stdio 和插件声明的 Streamable HTTP Tools。Settings 的手动 MCP 编辑器仍只配置本地进程。保存或编辑后的本地 Server 默认未授权，需要重新审阅。远程账号连接会验证初始化和工具目录；后台工具请求不触发浏览器登录。两种 transport 共用 Server consent、Tool discovery、Tool call、timeout、结果 schema 和 Tool List Changed。令牌不进入服务列表、事件或日志。
- 已经审阅启用的 MCP Server，其工具明确声明 `readOnlyHint=true` 时免逐次审批。缺失或非只读声明仍走原审批流程。系统信任该服务的声明，不根据名称、非破坏性或幂等声明猜测只读。进程权限、外部 Tool 的 Durable Intent、提交窗口、结果校验和未知结果记录继续保留。
- Skill 安装的下载阶段只取回公开内容供审阅，不单独审批；已有当前 Run 网络权限时记录为复用该权限。最终安装仍需审批。Shell 申请默认已允许的普通宿主文件读取时直接返回已有权限，受保护读取和其他扩权仍按原规则处理。审批 UI、记忆逻辑和 Run Grant 的作用域不变。
- MCP Connection 由唯一 RuntimeAsyncKernel 持有，不为每个连接创建专用 Event Loop。
- MCP Connection 的默认 HOME、TMPDIR 和 PID 文件使用 `/private/tmp/eidos-mcp-<随机值>/` 下的短路径，不随数据目录或服务工作目录变长。连接在进程和异步资源停止后核对身份并清理自身目录。显式 HOME、TMPDIR 配置继续优先。
- 手动 MCP 的工作目录留空时，Runtime 创建并使用 `~/Eidos/eidos-mcp/<服务 ID>/`，不同服务分开保存，初始权限为 `0700`。已有配置不自动迁移。cwd 控制相对参数和产物路径，HOME 仍单独配置，原有沙盒权限继续生效。工具描述和文件名参数不追加或改写。

## Persistence

- 当前 state schema 是 v57。v56 → v57 新增后台执行护栏配置与周期计数表，v55 → v56 新增 Agent 团队与协作表，v54 → v55 新增子 Agent 隔离工作区及其交付与集成记录，v53 → v54 为记忆笔记增加上次读取时间和读取次数。v42 移除临时记忆模式，v43 新增记忆归档并移除普通聊天来源的连带撤销。v40 重建文档记忆并清除旧记忆，v41 修复历史自动版本的来源撤销。v37 保存插件版本身份，v38 保存远程连接状态和凭据引用，v39 保存 Hook 配置来源和后台接收记录。v32 → v33 增加可重建的聊天搜索正文、FTS5 trigram、待处理队列和索引版本。v25 → v26 增加聊天分叉来源、历史清单、资源引用和 Worktree 操作请求校验值。旧 Session 默认没有继承历史。Runtime 包含旧版本逐级迁移代码。旧 `eidos.db` 会经过 WAL checkpoint 和完整性检查后改名。未知 revision 和未来 revision 会进入 `health_only`。
- `state.sqlite` 保存 Session、Run、Item、ToolCall、Approval、Step、Model Attempt、Execution Segment、Durable Intent、Event、Outbox、Async Operation、Extension、Context lineage、Compaction、Checkpoint、Response Feedback、Run Revision、Project 和 Worktree。业务事实变化与 Event/Outbox 在同一 transaction 中提交。
- `repository.sqlite` 保存可重建的 Repository generation、Index 和 FTS5，并只保留最新候选与最新完整 generation。`thread_history.sqlite` 索引 Session Event JSONL。`logs.sqlite` 使用独立 schema v2 索引有总量上限的日志 JSONL。Runtime 会兼容迁移使用 `content_sha256` 或 `chain_sha256` 的两种 v1 日志表。记忆正文使用私有 Markdown 文件，作用域、版本与撤销状态由 `state.sqlite` 管理；旧 `memories.sqlite` 在 v40 升级后删除。
- ContextSnapshot 与 StepResolutionSnapshot 正文使用 gzip content-addressed Blob。新 ContextSnapshot 将重复的模型上下文项和工具定义保存为共享块，顶层清单保留顺序和快照元数据；旧版完整快照仍可读取。主库保存带 checksum 和大小的顶层引用。缺失、替换或损坏的 Blob 会按持久化损坏处理。
- 每个 SQLite 数据库都使用私有目录、WAL、busy timeout 和完整性检查。`state.sqlite` 继续使用单实例锁和 health-only 失败状态。跨库数据只作为 projection、artifact 或可重建缓存，不建立第二个业务状态权威。

## Recovery

- Runtime 重启时会从 SQLite 恢复 Run、ToolCall、Approval、Outbox 和 Long Task。未知结果兼容字段本身不阻止恢复。真正未完成的副作用调用仍进入 interrupted，系统不会自动重放。
- Runtime 启动时会读取 Worktree lifecycle intent、Snapshot metadata、Snapshot artifact、hidden ref 和 Session Handoff operation，并在业务应用暴露前执行 bounded reconciliation。Worktree Session create、Session delete、Branch attach、retention cleanup、Restore 和 Session Handoff 可以在 restart 后恢复或进入 cleanup required。Managed 和 Local Checkpoint Rewind 会保留 durable lifecycle；同一 `operationId` 在 Runtime restart 后可以继续收敛，且不会重复记录 Checkpoint action。
- Runtime 支持 cancel、pause、resume 和 restart verification 的 typed boundary。
- Resume 前会检查 Workspace identity、规则、Repository/Context snapshot、permission snapshot、Git 和 side-effect reconciliation 字段。
- Cancel、Tool timeout、Shell cleanup、MCP shutdown 和 Runtime shutdown 都有资源跟踪和有界等待。
- Runtime 保留 Durable Intent 和未知结果，但不要求用户核验，不阻止后续操作或 Run 完成，也不自动重放未知操作。
- 不确定副作用不会自动重放。需要核验的事实会进入 reconciliation。

## Checkpoint

- Git 会话在每轮 Run 启动前自动保存轻量级工作区 Checkpoint，底层复用 Worktree Snapshot，并记录 Git HEAD 和当时的对话位置。
- `checkpoint/list` 列出会话的 Checkpoint；`checkpoint/rewind` 把主工作区或受管 Worktree 的文件与 HEAD 恢复到该 Checkpoint，并在 `checkpoint_actions` 记录这次回退。Rewind 不回退对话记录；Session 有活动 Run 时返回 `SESSION_ACTIVE`。
- `checkpoint/create` 与 `checkpoint/fork` 未注册。从某条回答继续另一条对话使用会话分叉（`session/fork`）；独立 Worktree 分叉复用 Worktree Snapshot。
- 删除会话时一并释放它的 Checkpoint 快照、隐藏 ref 和快照文件；无法立即清理的快照解除会话引用后交给启动核对。
- 多目录项目的次级文件夹、Non-Git 项目和 Projectless 会话不支持回退。

## Distribution

- `pnpm build:runtime:mac` 可以构建 macOS arm64 的 self-contained Runtime Bundle。
- Bundle 使用 managed CPython 3.12.13、锁定的 production dependencies、Runtime 资源、`eidos_runtime/workspace/apply_patch.lark` grammar 和受管 Ripgrep。Bundle 根目录的 `runtime.json` contract 固定 `schemaVersion: 1`、Bundle version、相对资源路径和 SHA-256 inventory。Node 资源的 contract 包含固定 Node 版本、`node_modules` 和 CJS/ESM loader。构建脚本会生成并校验这个 manifest，再把 Bundle 放入 App resources。构建与发布执行完整 Bundle 文件 Hash 和 inventory 校验。日常 Runtime 只读取清单并检查版本、必要文件与路径；Shell 启动前复查清单和执行路径，不重复计算依赖文件 Hash。Catalog/Binding 中的文件 Hash 是构建声明。
- Packaged Electron 使用 `Contents/Resources/runtime/`，不回退到系统 Python、PATH、`.venv` 或用户 `PYTHONHOME`。
- `pnpm package:mac` 生成未签名的本地 arm64 DMG，并执行 packaged smoke。
- `pnpm package:mac:release` 接入签名、hardened runtime、notarization、stapling 和 Gatekeeper 验证。正确时序是先完成 Bundle 文件和 manifest hash，再签名；签名改变嵌套文件后，需要 refresh 并重新校验 `runtime.json`，再做最终 Gatekeeper 检查。Release 需要构建机提供 Apple credentials。没有 credentials 时，仓库不能验证真实签名结果。

## Observability / OpenTelemetry

- Runtime 入口初始化进程级 OpenTelemetry Trace Provider。默认 `OTEL_TRACES_EXPORTER=none`，因此默认不会向外部后端导出 Trace。stdio 入口请求拥有 `eidos.rpc` Span，同进程 Run worker 和子 Agent 继承调用方上下文。
- 当前支持 `console` 和 OTLP HTTP Trace exporter。`OTEL_SDK_DISABLED` 可以关闭 SDK，`OTEL_SERVICE_NAME` 可以覆盖服务名，`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 可以配置 OTLP Trace endpoint。
- Runtime 创建 `eidos.run`、`eidos.model.attempt` 和 `eidos.tool.call` Span。
- Model Attempt Trace 可以记录 Provider、resolved model、finish reason、TTFT、duration、transport retry、input/output token 和 cache token usage。
- Agent Loop 在 normalized response 需要 follow-up 时继续采样。没有 ToolCall 且不需要继续时，assistant-only response 可以完成当前 Turn，即使 MessagePhase 是 `None` 或 `unknown`。
- Tool Trace 可以记录 Tool 名称、Call ID、终态、Workspace changed 和异常；Run Trace 可以记录 Run、Session、Model 和最终状态。
- 显式启用 exporter 时，Pydantic AI Direct Model API 使用其原生 OTel 模型 Span，默认不采集消息、二进制内容和请求参数；Runtime JSONL 日志在活跃 Span 内保存 traceId 和 spanId。
- OpenTelemetry 只提供 Observability，不参与 SQLite 事实、Run 状态迁移、Approval 或 Reconciliation 决策。

## Diagnostics / Tests

- Runtime stdout、stderr、JSON-RPC 行大小、未知 response id、非协议 stdout 和协议错误都有边界检查。
- `GitBackend` contract tests 覆盖 discovery、HEAD、branch、status、diff、untracked、conflict、linked Worktree、Unicode path、binary、symlink、mode、staged/index transfer 和 Pydantic snapshot manifest。配置 marker tests 验证 hook、fsmonitor、textconv、external diff、clean/process/smudge filter 和 worktree hook 不会执行。
- Local branch workflow 测试覆盖分支切换、基于当前 HEAD 创建分支、operation replay、dirty workspace 拒绝、共享 workspace 的 Run 阻断和 RepositoryWorkspaceRuntime 失效。
- Native Seatbelt tests 使用真实 linked Worktree 验证 Git read、普通 Worktree write 和 Git metadata write denial。Local Workspace 使用没有 Git path 的独立 Seatbelt profile。
- Phase 3D focused tests 覆盖 retention limit、`last_used_at`、protected Worktree、dirty Snapshot、binary/untracked/deleted/staged patch、detached commit anchor、ignored environment、same identity Restore、Run admission、Session Delete cleanup 和 cleanup/restore restart recovery。
- `pnpm test` 覆盖 Runtime、contracts、Renderer state、Main 和 Renderer behavior。
- `pnpm check:python` 覆盖 Ruff、deptry、Runtime tests 和 Python dependency audit。
- Seatbelt native、Electron startup/shutdown、bundled Runtime、packaged App 和 packaging config 都有独立测试入口。
- Runtime dependency focused tests 入口包括 `runtime/tests/test_skill_runtime_requirements.py`、`runtime/tests/test_skill_manifest.py`、`runtime/tests/test_system_skills.py`、`runtime/tests/test_runtime_dependency_catalog.py`、`runtime/tests/test_dependency_shell_environment.py` 和 `runtime/tests/test_runtime_dependency_persistence.py`。Node CJS/ESM loader 与 manifest packaging 使用 `runtime/tests/test_dependency_runtime_loader.mjs` 和 `scripts/runtime-dependency-packaging.test.mjs`。这些入口的当前通过状态要以实际运行结果为准。
- Repository、Project Rules、Context、LoopGuard、response actions、schema baseline、long task、MCP 和 telemetry 都有 focused test files。

## Implementation Anchors

- `desktop/main/main.ts`
- `desktop/main/preload.ts`
- `desktop/renderer/src/components/ExecutionFeed.tsx`
- `desktop/renderer/src/components/ContextIndicator.tsx`
- `runtime/eidos_runtime/protocol/response_server.py`
- `runtime/eidos_runtime/runtime/engine.py`
- `runtime/eidos_runtime/runtime/loop_guard.py`
- `runtime/eidos_runtime/context/`
- `runtime/eidos_runtime/model/config.py`
- `runtime/eidos_runtime/tools/`
- `runtime/eidos_runtime/sandbox/`
- `runtime/eidos_runtime/extensions/`
- `runtime/eidos_runtime/repo_intelligence/`
- `runtime/eidos_runtime/telemetry/provider.py`
- `runtime/eidos_runtime/telemetry/tracing.py`
- `runtime/eidos_runtime/git/`
- `runtime/eidos_runtime/application/worktree_retention.py`
- `runtime/eidos_runtime/git/snapshot_artifacts.py`
- `runtime/eidos_runtime/persistence/worktree_snapshots.py`
- `runtime/eidos_runtime/db/schema.py`
- `runtime/eidos_runtime/persistence/`

## Approval R1

- 模型可以通过 `request_permissions` 申请当前 Run 的网络或具体路径权限。用户只作批准或拒绝决策。重复申请已有权限不会再次审批。
- Feed 使用盾牌问号图标展示权限申请。运行中的文案为“正在申请权限 权限名”，完成后的文案为“已申请权限 权限名”。权限名不加方括号，可以包含网络访问、文件访问类型和路径。正常申请显示为静态行；失败、拒绝和取消保留状态与详情。已处理的权限申请不再显示重复的审批标题，审批反馈仍然保留。其他工具的审批标题不变。历史快照通过现有权限参数模型校验后保留展示参数，无效参数不直接复制到展示快照。
- 普通 Shell 会继承 Run Grant。显式 `networkAccess=request`、`sandboxPermissions`、`additionalPermissions` 和 `justification` 保持兼容，显式动作审批不会建立 Run Grant。
- 普通 Shell 遭遇可识别的网络 denial 后可以进入审批。批准后，模型收到 `permission_granted_retry_required`，再自行决定下一次调用。Runtime 不会自动重跑 Shell。拒绝只阻止同一审批请求的重复打扰。
- R1 结构化待批请求可以在重启后恢复。Runtime 保留原审批，并重新核对 Tool 契约和待执行动作。网络 denial 的已完成结果可以恢复。不确定执行、契约变化和取消仍保持原有安全边界。
- 人工审批使用底部 ApprovalComposer 替换普通输入框；澄清等待也由 ClarificationComposer 替换普通输入框。等待结束后，Session Composer 会恢复并保留原草稿。模型加载、执行收尾或工作区暂不可执行时，普通 Composer 仍可编辑已载入的草稿，但提交受当前执行状态限制。Feed 显示审批历史。Sidebar 会显示“等待批准”。
- SQLite 同时保留原始 Tool 参数和规范化参数。旧数据的原始参数保持未知。

## Run 收尾与 Shell 执行期限

- 模型提交最终答复时，Runtime 在同一事务提交答复和 Run 终态。未清除的 reconciliation 会使 Run 进入 `interrupted`，不会再强制模型继续只读核验，也不会清除未知 Durable Intent 或放行新副作用。
- 取消后 Worker 已退出时，RPC 返回 `canceled` 或 `interrupted`。系统记录取消完成时间；副作用未知不再作为取消失败。无 Worker 的 queued Run 如果已带有未确认副作用，也进入 `interrupted`。重复取消已中断 Run 返回原终态。Worker 仍存活时继续报告 `RUN_CANCEL_TIMEOUT`。取消请求后才返回的模型失败（例如卡住的请求到达恢复窗口截止）不会把 Run 改为 `failed`，Run 仍以 `canceled` 结束，ModelAttempt 保留实际错误码。
- 新 Run 的 Shell 不再设置默认进程总期限。`run_shell` 首次等待默认 10 秒，范围 250 毫秒至 30 秒；模型随后使用 `write_stdin` 等待，默认 30 秒，范围 250 毫秒至 60 秒。等待窗口到期只返回 `shell_running` 和 `sessionId`，不会结束进程或触发 reconciliation。ToolSpec 的 600 秒 watchdog 只限制单次启动、审批重试或跟进调用，审批等待不计入预算。历史 3600 秒 ToolSpec 仍可读取，但新工具不会用它限制进程寿命。
- 控制器把已有 Shell 结果转成超时或取消结果时，会保留已有输出和终止信息，并继续执行结果校验、输出限额和敏感扫描。进程清理和未知副作用仍按原规则处理。此修改不恢复旧结果中已经缺失的 stdout/stderr。
- Runtime context 使用 `recentToolErrorFingerprints` 表示最近工具错误。空列表不代表对账完成。LoopGuard 不把 assistant 文本变化或最近错误列表中的错误消失单独当作新进展。

- Projectless 文件提交从 Runtime 已核验的 Workspace 目录 fd 开始，helper 只向下进行 fd-relative 访问。当前 Session 的 Workspace 默认可新建、更新和删除普通文件，不开放整个 `.eidos` 或其他 Session 目录。新建提交只把目标已存在的错误归为版本冲突；其他系统错误保留失败分类，并记录不含路径和内容的阶段与 errno。

## 产物入口与预览（本轮代码，待真实 Desktop 验收）

本次后续修复让 `declare_outputs` 的成功和失败结果都先经过标准结果封装，避免缺少 `toolName` 导致 `TOOL_RESULT_CONTRACT_VIOLATION`。本次只修改生产代码和文档，测试代码和验证等待用户确认；下述既有测试记录不代表本次修复已通过验证。

本节描述当前代码。2026-09-13 的 `declare_outputs` 修订涉及 Runtime 和 Desktop。对应的 Renderer、Runtime、协议和 Main 测试已经补充，并已通过 `pnpm test:fast` 和 `pnpm test:full`。`large_repository` 独立规模测试和真实 Desktop 人工验收仍未进行。

- 本轮结果卡只在 Run 进入终态且当前回答不再生成后显示，位置在最终答复之后。运行中、等待审批和收尾阶段不显示；失败或取消且没有最终答复时，系统仍展示已经产生的结果。文本修改卡从 Session 快照中的 Run、Item 和持久化 ToolCall 投影，支持单文件紧凑卡、多文件折叠列表、删除记录、失败状态和对应 Run/文件的 Review 入口。卡片不把整个仓库当前差异当成本轮修改。
- 文本修改按本轮路径归组。Runtime 会为普通内联 Unified Diff 补充展示文件头，所以旧记录和实时记录无需 Git 文件头或时间戳，也能显示增删行数。系统支持新增、删除、改名、多文件和仅换行变化。重复修改且各次补丁完整、内容衔接一致时，卡片和审查面板显示范围开始到结束的净增删，不重复计算中间编辑。新建 5 行后修改其中 1 行仍显示 +5/-0；修改后恢复原样显示 +0/-0。缺少可用内联补丁、只有大补丁分页引用、存在内容冲突或未核验的操作时，系统显示“行数未完整统计”。Shell 只有路径观察而没有可靠 Diff 时不会生成虚假的行数。
- 内置工具 `declare_outputs` 始终随 Run 注册，系统提示要求模型仅对用户期望接收的独立终态交付文件在终版就绪后、最终答复前调用，不依赖系统或第三方 Skill。文件被创建或修改不等于交付物；项目内普通源码、文档、配置等修改仍是工作区变更，除非用户明确要求作为独立文件接收；依赖、缓存、构建产物、源码引用、QA 中间输出默认不声明；拿不准时默认不声明，交付物修订后需再次声明。每次接收 1–20 个 `outputs`，每项包含 `path` 和可选 `title`。路径允许 Workspace 相对路径或当前 Run Workspace 内的绝对路径。工具只核验普通文件的路径、身份、大小和版本，不创建、不修改、不校验文件内容，也不证明作者、内容质量或测试通过；操作是原子的，任一文件失败则整批不声明，重复声明更新同一文件的声明。
- Runtime 对整个声明批次核验后，通过现有 ToolResult、Item 和 Event/Outbox 事务保存结果，不新建产物表。同一批次有任一文件失败时，该批次不声明任何产物；同一路径重复出现时采用最后一项标题。每次调用只新增或更新指定文件，省略的文件保持原记录，文件修改后需要再次声明。
- 产物卡只读取内置 `declare_outputs` 的成功结果。后缀、Shell 文件变化、普通 Markdown 链接和 `purpose="output"` 文本均不再自动产生卡片。系统对明确交付的任意文件格式提供卡片，PPTX、XLSX、ZIP 和 Markdown 不受原后缀白名单限制。声明过的 HTML 或 Markdown 有文本修改证据时仍可同时进入文本卡。
- 产物卡支持文档（DOC、DOCX）、PDF、演示文稿（PPT、PPTX）、表格（CSV、TSV、XLS、XLSX、XLSM）、图片（PNG、JPG、JPEG、GIF、WEBP、SVG）和网页（HTML、HTM），后缀匹配不区分大小写；其他格式仍使用通用文件卡。卡片双行显示，首行展示标题或文件名，次行浅色展示文件实际格式及文件名（如“JSON · hooks.json”或“DOCX”），不再显示“文件/文档/表格”等分类前缀；多产物卡默认展示 1 个，其余通过展开按钮一次性展开。演示文稿及表格复用文件树对应图标。DOC/DOCX、PPT/PPTX、XLS/XLSX/XLSM 提供系统应用打开与在 Finder 中显示，CSV/TSV 提供文本预览、系统应用打开与在 Finder 中显示。CSV/TSV 有修改证据时仍可进入文本审查，分类不会将它们当作二进制而丢弃。
- 用户点击卡片时，系统通过已有受控文件预览读取当前文件信息。图片使用全屏预览，HTML 使用隔离网页，PDF、文本和 Markdown 进入 Files；不支持内置预览的文件使用受控系统应用打开。卡片标题使用声明标题或文件名，不再读取当前 HTML 的 `<title>`。系统显示打开失败或版本变化提示；声明文件所属执行目录与当前目录不同时，卡片禁止打开，避免读取另一个同名文件。
- 环境信息浮层在存在输出、加载中或读取失败时提供“输出内容”；当前没有任何已声明输出且不在加载或报错时自动隐藏该栏，不占用空位。系统跨当前 Session 分页读取声明，按执行目录和相对路径保留最新声明。紧凑行左侧直接使用 Eidos 真实文件类型图标，不额外显示右侧后缀标签；已声明文件被删除或无法访问时，在点击校验后将该项图标和标题置灰并加删除线、禁用点击，不显示内联红色报错文案；所属执行目录不同的产物置灰并标注“其他目录”。Run 后续失败或取消不会移除此前已经成功提交的声明。Projectless Session 同样支持声明和输出入口。Files 继续提供文件树和预览。
- 旧会话没有交付声明时，不再凭后缀生成历史产物卡；原始工具记录、回复链接和 Files 入口保留。系统不会补造旧交付事实。
- 历史修改卡打开记录中的 Run 和文件 Diff。文件名和“审核”按钮都打开独立文本审查面板，入口不要求项目具备 Git 能力，非 Git 和 Projectless 会话也可以打开。产物卡打开当前 Workspace 文件，文件版本变化由已有预览版本和刷新提示处理。当前没有足够证据时，“撤销”按钮显示不可用原因，不调用当前整文件 Discard。
- 最终回复中的 Workspace 文件链接、工具卡片中的文件名和 Files 中的文件共用文件打开入口，不建立第二套执行状态。
- `apply_patch` 工具展开后不再重复显示 Diff 上方的文件链接。Diff 标题使用补丁中的实际文件路径，新增文件不显示 `/dev/null b/...`；标题路径保留打开当前文件的动作。多文件补丁和分页补丁沿用相同入口，Diff 的字体、颜色、行号、增删统计和复制按钮保持原样。
- Session 中连续点击不同文件链接时，Desktop 会复用已有的“文件”工具 Tab，并在其中添加或选中对应的文件预览 Tab。用户先从工具菜单打开“文件”后，文件链接也会复用该面板。用户关闭“文件”后，再次点击链接会重新打开一个面板。
- Files 展开时，文件列表默认沿用展开前的侧栏宽度，窗口空间不足时会限制列表宽度。用户仍可以拖动分隔条，Desktop 会保留展开布局中调整过的宽度。未选择文件时，预览区显示“选择文件以查看预览”；实际读取文件时，预览区才显示读取提示。
- 有项目的 Session 会收到独立的文件引用提示词。提示词提供文件、行号、行列号的标准 Markdown 格式和示例，要求模型使用当前 execution root 内已经确认的绝对路径，并用尖括号包住链接目标。无项目的 Session 不加入这段提示词。标准示例为 `[app.ts (line 42)](</workspace/My Project/src/app.ts:42>)`；列号示例为 `[app.ts (line 42, column 5)](</workspace/My Project/src/app.ts:42:5>)`。示例路径只说明格式，模型必须替换为实际路径。
- Conversation 只把显式 Markdown 绝对路径链接作为文件跳转入口。系统从链接目标提取路径和位置，显示标签不参与寻址。裸文件名、行内代码和相对文件链接保持文字。文件链接复用现有图标和蓝色文字样式，不依赖扩展名白名单，也不按文件名搜索或猜测子目录。系统支持 `:line[:column]`，并兼容显式链接中的 `#Lline[Ccolumn]`；行列号从 1 开始。普通文本和代码预览会滚动到目标行，并选中该行或指定列的字符；同一文件再次点击不同位置时会重新定位。带位置的 HTML 链接会打开源码。渲染后的 Markdown 按源文本位置滚动到对应块，文档内相对链接仍按文档所在目录解析。目标行超出当前预览时，系统会显示提示。Renderer、Runtime 自动化测试和构建已通过；完整结果见 `docs/current/limitations.md`。人工 Desktop 验收尚未执行。
- Files 支持 PNG、JPEG、WebP、GIF、SVG、PDF 和 HTML，Markdown 支持 Workspace 内的相对图片和文件链接。界面提供加载失败提示和有界预览。预览版本来自文件身份、大小和修改时间，不是内容快照。
- 最终回答可以图文混排。基础提示词要求模型用 `![说明](<绝对路径>)` 把需要给用户看的工作区图片嵌在相关段落里，并说明远程图片不显示；有项目和无项目会话都会收到这条要求。Renderer 先按当前执行目录解析图片，绝对路径不在执行目录时再匹配 Session 的其他根目录，并把对应根目录交给现有 `workspace/readAsset` 核验；相对路径只按当前执行目录解析。所有根目录之外的路径显示“不在当前工作区，无法显示”，不发起读取。远程 `http(s)` 图片不会自动加载，显示为带域名的占位按钮，用户点击后才在浏览器面板打开。回答图片按块级显示，聊天中最大高度为 `min(32rem, 70vh)`，点击进入 Files 预览；解码失败时显示失败说明。图片只在距滚动视口 1200px 内时持有预览授权，离开后释放授权并保留已测量的占位尺寸，避免长会话超过 Main 的 256 个预览授权上限。图片仍按当前文件版本显示，不是回答时的内容快照；历史回答仍按当前执行目录解析。
- Desktop 会把预览请求中的 `WORKSPACE_FILE_NOT_FOUND` 转成“暂无预览”，不再让该错误触发 Electron IPC handler 异常日志。其他错误仍按原有路径返回。`view_image` 卡片和图像组的缩略图优先显示结果提交时保存的图片（`ui_result_json.attachments`，经 `prepareToolContentPreview` 读取），因此源文件被删除或位于 Skill 目录时仍可预览。没有该字段的旧结果只对成功调用且位于当前 Workspace 内的路径请求预览；历史文件删除后，这类卡片不会恢复原文件。图像组的缩略图只在接近视口时持有预览授权，离开后释放；放大预览会让当前图片和相邻两张保持加载。
- PDF 预览使用已打包的 PDF.js 和本地 worker 绘制页面。页面外侧沿用预览区的 `--surface-muted` 底色，不再显示 Chromium 内嵌查看器的黑色外框。加载和失败状态也沿用同一底色，系统「预览」打开入口保留。底部工具栏不显示“PDF 预览”文字；多页文件保留页码，页码和打开按钮始终单行显示。总页数直接读取当前 PDF 文档，滚动条复用统一样式。主 Renderer 不再保留 PDF iframe 样式或 iframe 加载许可。
- `workspace/readAsset` 每次最多读取 192 KiB，总文件上限是 32 MiB。文本资源必须完整通过敏感扫描，文本上限是 2 MiB。Main 通过短期 `eidos-preview` 授权地址提供资源，Runtime 在每次读取时重新核验 Workspace 和文件版本。
- Review 提供“最近一轮”范围，严格按 `runId` 过滤持久化 ToolCall 文件补丁，空轮保持空，不回退到全量；“整个任务”展示本 Session 全部 Run 的补丁历史。长任务可以分页加载更早记录。文件工具在 Prepare 后提交 `item.updated` Event，并通过 Outbox 推送 `item/updated`。界面不会把准备中的补丁标记为已写入。
- 右侧审查面板的文件行支持右键及行尾 `···` 菜单，菜单打开时高亮目标行。未提交视图按 `已暂存`、`修改`、`未跟踪`、`冲突` 分组动态提供单文件 `暂存更改`、`取消暂存`、`暂存文件`、`标记为已解决`，以及经破坏性二次确认的 `放弃更改…` / `删除未跟踪文件…`（复用 `session/gitStage`、`session/gitUnstage`、`session/gitDiscard`；Run 进行中或草稿态自动禁用）；未提交与历史补丁视图共同提供 `在工作区中打开`、`在编辑器中打开`、系统文件管理器定位、`引用到对话`、`复制相对路径`、`复制绝对路径` 及 `复制 Diff`。
- 最近一轮反馈包含 Run、ToolCall、文件、行位置和已有 Base SHA。
- Agent 可以通过内置浏览器插件操作 Google Chrome：打开网页、读取快照、点击、输入、填写表单、切换标签页、截图，以及在每次批准后上传 Workspace 文件。所有 Session 共用 Eidos 专用 Chrome profile；用户也可以选择自己日常使用的 Chrome。页面操作按 Session 授权，下载被拒绝。详见[浏览器操作](features/browser.md)。
- Browser 使用 Electron `WebContentsView`，支持本地 HTML、HTTP/HTTPS 页面和开发服务。网页面板提供新标签页空状态、地址输入、刷新和隔离网页预览。地址栏使用 `tldts` 识别域名、IP 和本地地址，支持完整 HTTP/HTTPS 地址和常见无协议地址；输入框保持左对齐并可在已打开页面后继续编辑，其他输入会转换为 Google 搜索。刷新只在按钮图标上播放一次逆时针半圈动画，不额外显示加载文字。一个 Workspace 可以同时打开多个独立 Browser Tab。网页面板不提供标注或开发终端按钮；开发终端仍由独立工作区工具提供，Projectless 仍不提供手动 Terminal。
- 本地 HTML 资源仅来自当前 Workspace，页面不能访问 Eidos preload、Node 或其他文件协议。Browser 使用临时隔离分区，拒绝权限申请、新窗口和下载。窗口关闭、Session 删除、Handoff 和 Worktree Restore 会清理对应网页和预览授权。

- 本轮结果卡与环境输出列表复用 Eidos 的暖白、灰绿、语义增删色及字号变量。结果卡使用紧凑间距，审核与撤销复用小号 Button。Renderer 行为测试和构建已通过，真实 Desktop 视觉验收仍需单独进行。

- 文本卡的标题、审核按钮和文件行可以打开独立文本审查面板，支持 Git、非 Git 和 Projectless 会话。面板只提供“最近一轮”和“整个任务”；前者绑定被点击卡片的 Run，后者展示当前 Session 的补丁历史。面板没有 Git 操作，也不在工作区工具列表或环境信息中提供入口。原有 Git 提交入口保留。本次修改未运行测试或 Desktop 验收。

- 环境信息始终属于左侧 Session 标题栏。右侧工作区独立顶格显示，打开后工作区开关位于 Dock 标题栏；关闭时开关回到 Session 标题栏。工作区全宽展开时覆盖左侧标题栏，环境信息不迁入 Dock。按钮统一尺寸、圆角和悬停色，不再使用独立的右上角绝对定位。环境信息浮层采用固定顶栏（含待审批计数胶囊）、按内容自动显隐的分段列表、内聚 Git 工作环境卡片（复用 `LocalIcon` / `WorktreeIcon` 与分支对比条）、统一白底抬升样式的“提交或推送”固定底栏、补全 `verifier` 与自定义角色胶囊样式，以及在无任何环境项时展示紧凑空状态。本次变更未运行 Full Suite 或真机 Desktop 视觉验收。

- Session 与 Dock 标题栏统一为 2.75rem 高度。左侧导航通过列宽和位移折叠；右侧工作区通过宽度和位移推入推出，全宽切换沿用相同过渡。右侧工作区无打开标签页时展示副标题和带双行功能说明的行动卡片列表（窄栏单列，展开或宽容器下切换为双列网格）。右侧关闭后在 280ms 过渡结束时卸载内容；快速重新打开会取消卸载。拖动分隔条时关闭过渡，减少动态效果设置下直接切换。

### 技能设置页面

- 设置页铺满当前应用窗口。项目侧栏、侧栏折叠按钮和浮动导航在设置期间隐藏；侧栏快捷键不会展开侧栏。用户退出设置后，侧栏恢复此前状态。设置分类导航继续保留。设置页顶部标题栏高度（2.75rem）与标题字体规格（0.85rem / 600）与 Session 标题栏保持对齐。
- 技能页面提供搜索、个人/系统分类和双列列表，窄窗口改为单列。页面不展示插件 Skill，插件 Skill 由插件详情管理。列表使用首字母图标、名称、简短说明和技能自身启用勾选，不展示 ID、只读、来源或版本。
- 技能详情展示描述、状态与可滚动 Markdown 正文。左上角开关控制技能自身状态；右上角菜单提供“在 Finder 中显示”和“复制 Markdown”。复制内容包含原始 frontmatter。所属插件未启用时，详情会说明该限制，保存技能开关不会自动启用插件。技能详情弹窗与 MCP 详情弹窗通过 Portal 挂载到 `document.body`，从消息流中的 `skill_read` / `skill_read_resource` 工具行或行内引用标签打开只读预览时不会被工具分组或容器查询裁剪，关闭后焦点恢复到触发按钮。
- 个人技能目录的文件树 Hash 只作为来源记录。脚本在个人 Skill 目录里生成缓存或输出，不会使已固定的 Run 快照失效；快照仍用 `SKILL.md` 内容 Hash 核验指令，`SKILL.md` 在 Run 固定快照后被改动时，Runtime 不再让 Run 失败：该 Skill 不注入本轮指令，Run 继续，`skill_read` 向模型返回错误，下一个 Run 使用新快照。系统技能和插件技能保持整树核验。设置页读取技能详情只读取 `SKILL.md`；技能列表按文件元数据复用整树 Hash，目录变化后重新计算。新建 Run 的扩展快照同样按文件元数据复用整树 Hash，目录变化后重新计算；卸载仍做完整读取。扩展快照对每个插件包只读取并哈希一次。Run、Step、规则和上下文快照在创建时不再对刚算出的 Hash 重复自校验，从存储读取时仍完整校验，篡改会被拒绝。
- 个人技能支持二次确认卸载；系统技能只有启用/禁用能力。独立技能文件清理只等待实际固定该 Skill Catalog 条目的非终态 Run。快照缺少条目列表时按旧快照和排除记录保守处理，不因无关 Run 阻断清理。插件 Skill 在插件内启用或禁用，插件移除继续保留历史来源记录；底层原有 Skill 状态和卸载协议保持兼容。
- 技能状态保存在 SQLite，后续 Turn 使用新状态，已开始的 Turn 保留原快照。

## 权限模式

- Composer 底栏左侧已接入请求审批、替我审批（推荐）和完全访问（风险）。选择器采用与模型选择器一致的无外边框 Popover 样式。新会话默认使用请求审批，模式在每个 Run 创建时固定。
- 替我审批只审查原本需要审批的操作。模型批准后沿原执行链继续；明确风险拒绝返回理由。审查失败、超时、不可用或无法确定风险时转为人工决定，保留原因和最终审批来源。相同请求的拒绝去重包含用户授权证据；模型自行重复不会重开审批，新用户指令可以触发重新评估。审查期间底栏上方展示状态胶囊（ApprovalStatusBanner）。
- 完全访问在用户下拉切换至该模式时弹出风险确认对话框（ConfirmDialog）。确认后的 Run 关闭执行沙盒，使用当前 macOS 用户的文件和网络权限，并跳过逐项审批；任务启动前不再重复弹窗。
- Runtime 保存模式、审批来源、判断和审查元数据。旧 Run 和旧快照继续按请求审批模式解释。数据库新增 v12 → v13 迁移。
- 权限模式已覆盖组件单元与交互行为测试（包含 ApprovalModeSelector 行为、ApprovalComposer 状态胶囊、Composer 交互以及 Runtime 协议测试）。

## 输入入口与引用

用户可以通过输入框左下角 `+` 选择文件、文件夹、Skill、MCP、Plugin 和历史对话。选择器提供分类、搜索、可用状态和扩展设置入口。`@` 打开统一引用选择，`$` 选择 Skill，`/` 提供 model、skills、mcp、plugins、status 快捷入口。选择器支持方向键、Enter、Escape，并避开中文输入法的组词确认。

用户可以从 Finder 向对话区域拖入文件或文件夹，也可以粘贴剪贴板图片。输入框使用 macOS 原生剪切、复制、粘贴、撤销、重做和全选菜单。拖入内容只进入草稿，不自动发送。正在运行的 Run 不会因新草稿而改变。

粘贴时，剪贴板如果带文件路径，先按普通文件引用处理。图片文件（png、jpg、gif、webp、tiff、bmp）被文件检查以 `INVALID_PARAMS` 拒绝时，Renderer 改用 `input:pasteImage` 携带该路径重试。Main 在 macOS 从 `NSFilenamesPboardType` 或 `public.file-url` 读取文件路径，在 Windows 通过系统剪贴板读取 `CF_HDROP`，也兼容单文件格式 `FileNameW`。Main 只读取剪贴板确实列出的文件，按解析后的真实路径比对，拒绝 Eidos 数据目录内的文件，打开后核对文件身份，限制 10 MiB，再把副本写进临时目录，以 `origin: clipboard` 交给 Runtime。macOS 打开文件时继续使用 `O_NOFOLLOW`。Windows Runtime 从经 NTFS 句柄核验的附件字节解码图片，并在已核验的目录上生成文件夹摘要。Runtime 只对剪贴板来源把 WebP、GIF、TIFF、BMP 重新编码为 PNG；用户选择的文件仍保留原始字节和 Hash，格式不符时继续拒绝。HEIC 不在转换范围内。拖入文件、非图片文件和其他错误码不重试，重试失败时显示原始错误。Runtime 拒绝引用时在 `eidos.input` 日志写入原因码（如 `invalid_image`、`unsafe_path`、`ENOENT`），不写路径和内容。

用户在输入框中粘贴超过 10,000 字符或 200 行的纯文本时，Desktop 通过 `input/prepare` 创建 `text` 类型的附件。用户可以点击“粘贴文本 N.txt”卡片预览，或使用 `Ctrl/Cmd+Shift+V` 把文本粘贴到消息正文。每份文本最多 512 KiB（UTF-8）。转义后的请求还须符合 1 MiB 协议行上限。超出限制时，输入框提示用户先保存为文件再添加。粘贴文本与其他引用共用快照存储、清理和 Fork 继承规则，正文保存在 Eidos 数据目录中。

当前 Run 的粘贴附件共享内联预算，上限为 20,000 个估算 token 和可用输入预算四分之一中的较小值。Runtime 将预算内的正文交给模型。超过剩余预算的附件和之后 Run 中仍随历史消息进入上下文的附件，最多展示前 20 行和 2 KiB 的预览。模型可以通过 `read_tool_output(callId=<用户消息 itemId>, stream='context', reference=<序号>)` 分页读取已保存的文本。

引用采用双区域分层展示：
- **顶部附件架（Attachment Shelf，位于输入框上方与已发送消息气泡上方）**：承载 `image`（正方形缩略图卡片，点击打开全屏预览）、`file`（近正方形文档微缩预览卡片，顶部展示真实文本微缩页或类型扩展名角标，底部展示分类色彩图标与文件名，点击在 Finder 中定位）、`directory`（双行文件夹卡片，展示文件夹名称与“文件夹”副标题，点击在 Finder 中定位）、`text`（粘贴文本，使用与 `file` 相同的文本微缩卡片，点击打开只读预览）以及统一的 `excerpt` 引用区：
  - **输入框草稿态**：所有 `excerpt`（含模型回复划词批注、右键引用、网页摘录）统一渲染为等宽网格卡片条，每条左侧带 Eidos 浅绿色序号，右侧支持移除；点击卡片在原位上方弹出「所选文本 / 用户评论」浮层（复用 `EditIcon`、`TrashIcon` 与 `PlusIcon`，支持原地添加/修改评论及多条翻页，并在打开期间高亮原模型回复对应文本）。
  - **模型输出划词批注**：在已完成的模型文字输出中划选文本，会显示纯文字悬浮按钮「添加到对话」（不干扰正常复制）；点击或通过右键「引用到输入框」添加后，常态仅在选区右上方悬浮带序号小气泡、不改变原文背景色与下划线，并弹出带 Eidos 圆形确认按钮的可选评论框；仅在点开小气泡评论框或点击底部引用卡片查看窗口时，以按文本节点切片计算的森林绿背景高亮标示对应选区（无下划线）。
  - **已发送消息气泡态**：消息发送后自动清除原模型回复上的草稿态小气泡，并在已发送用户消息气泡顶部以统一卡片列表直接露出每条引用的浅绿序号、原文摘要与用户评论；点击卡片打开只读详情浮层并在打开期间按需在原模型回复上点亮定位高亮，编辑重发时保留批注引用并允许继续修改评论或移除。
- **行内提及标签（Inline Mention Tokens，在光标位置插入并内嵌于输入框与已发送消息气泡正文任意位置）**：承载 `skill`（琥珀色，点击打开只读 `SkillDetailDialog`）、`agent`（青绿色，点击打开只读 `AgentDefinitionDialog`）、`mcp`（翠绿色，点击打开 `McpDetailDialog` 或快照预览）、`plugin`（紫罗兰色，点击打开只读详情预览弹窗）和 `history`（群青色，点击跳转到原会话）。通过 `@` / `$` / `/`、左下角 `+` 选择器、将左侧会话栏中非当前且已落库的会话拖拽到输入框卡片内，或通过左侧会话右键菜单「引用到当前输入框」添加时（均禁止将当前会话引用到自身），标签直接插入对应位置并将光标置于新标签右侧，与前后普通文字流式共排（不展示悬停 `×` 移除按钮）；光标紧贴标签前后时按 `Backspace` / `Delete` 可将整个标签作为原子文本删除，方向键整块跳过标签。草稿与提交正文通过内联引用标记持久化精确位置，旧消息未带位置标记时兼容回退至句首展示。
- 工作区文件树提供引用按钮。历史选择器可以选择具体消息；消息区域也提供单条引用。非编辑区域的选中文字可以通过原生右键菜单加入草稿。

Runtime 保存每个 Session 的草稿。界面恢复完成前不允许覆盖草稿。文件、目录和扩展引用按来源替换同目标旧快照，剪贴板图片与选中文本摘录按内容 ID 去重并支持在草稿中保留多条不同内容。提交时，界面只清除已经成功提交且没有继续修改的那一版输入。用户可以只发送附件。界面和 Runtime 都会拒绝向不支持图片的模型提交新的图片引用。消息流展示已发送引用，编辑重发保留引用并允许移除。

Runtime 在构建模型上下文时，会把当前消息引用集合中唯一匹配的内联标记转换成简短提及。例如，`[$github](ref:内部引用ID前缀)` 在模型正文中显示为 `$github`，其他内联类型显示为 `@名称`。转换使用已保存引用的名称；Runtime 不按标记中的显示名称猜测目标。完整 ID 或至少 8 位的唯一前缀可以匹配，未匹配、有歧义和附件类型的标记保持原文。每条消息只使用自己的引用集合。引用说明单独保留正文提及、类型和来源，因此同名 Skill、Plugin 和 MCP 仍可区分。原始消息、Run 输入、草稿和引用快照继续保存原值，数据库与 Desktop 协议没有变化。

当前消息、未压缩的历史消息和恢复请求使用同一转换规则。新建的确定性摘要和模型辅助摘要也使用可读提及。摘要证据仍接受原始正文，以及由该条消息已保存引用确定转换后的正文；两者都不能引入额外事实。既有已验证摘要和模型请求快照不被重写。普通文本、代码、未绑定标记及引用资料正文不做全局替换。上下文构建器只在本轮声明记忆工具时传入记忆访问说明，不再读取已移除的临时记忆字段。


## Plan 模式

- 用户可以通过模式选择或输入 `/` 呼出快捷指令选择 `/plan` 显式进入 Plan 模式。系统不会自主切换模式。
- Plan Run 可以调用 `request_user_input`，一次询问一到三个问题。普通模式不会注入该工具。澄清问题不占用 Session 消息流，底部 `ClarificationComposer` 会替换普通输入框；它支持单题聚焦展示、多题 Tabs/步骤切换、卡片式选项选择、推荐徽标、自定义文字补充、跳过以及在 Session 历史中查看已完成的澄清记录。混合工具批次或活动 Shell 下提问保留 Worker 和进程所有者，回答后顺序继续；单独提问且没有活动 Shell 时仍使用持久挂起。
- Runtime 保存 Markdown 草稿与版本。文件位于 `~/.eidos/plans/`；自定义 `EIDOS_DATA_DIR` 时使用该目录下的 `plans/`。
- 用户可以编辑计划正文、载入外部文件修改、让模型按意见修改计划，然后确认具体版本并启动普通执行 Run。
- 澄清等待、答案、取消和安全恢复使用现有 SQLite、Event / Outbox 与 Run 调度流程。Plan 沿用现有权限模式。
- 澄清界面隔离不同会话和不同请求的状态。计划写入失败或取消时，过程展示保留工具结果，不显示成功计划卡片。


Plan 工具已补充经过真实 Dispatcher、ToolExecutionController、Repository 和结果投影的回归用例。用例覆盖澄清答案恢复、计划成功保存、错误 ID 后修正重试、Intent 后版本冲突，以及内容提交后文件投影失败的对账保护。这些用例不调用真实 Provider，也不操作用户数据目录。

澄清工具的 Schema 提供题型规则与完整参数示例。参数校验失败时，模型会收到有界的多项诊断与修正提示；界面显示工具错误，不把失败当作用户跳过。不同校验原因可以被循环检测区分，相同错误重复发生时仍保留原有恢复与停止机制。

## 子 Agent 委派

- 父任务可以创建 `default` 通用任务、`explorer` 代码调查、`worker` 实现与验证任务或 `verifier` 核查任务、发送消息、继续已结束的子任务、等待和停止子任务。`verifier` 与 `explorer` 一样只是任务侧重，不是只读权限；它成为保留名称后，同名的自定义定义会显示为不可用。省略角色时使用 `default`。用户可以通过数据目录下的 `agents/*.toml` 增加自定义类型，并用 `role` 指定该名称。
- Runtime 复用现有 Session、Run、模型调用和 SQLite/Event/Outbox。子任务有独立上下文。父任务负责核对证据和最终汇总。
- 每个父 Run 最多有 16 个子 Session，其中最多 8 个子 Run 同时执行。三个角色使用普通文件、Shell、Skill、图片、产物声明和已启用扩展工具，角色通过持久记录生成的独立指令表达分工。`explorer` 不提供强制只读保证。内置类型继承父模型；自定义类型可以通过 `model.provider_id`、`model.config_id` 和 `reasoning_selection` 选择已有模型配置。子 Run 暂不获得记忆工具或自动索引。所有子 Run 继承父 Run 的审批模式、权限和扩展快照；父 Run 有效时可使用其已批准的 Run 范围 Grant，但不能派生后代、直接向用户提问或直接申请新 Grant。
- 父任务等待在没有活动 Shell 且没有剩余批次时使用持久 `waiting_agents` 状态。混合批次或活动 Shell 下保留 Worker，满足条件后顺序继续。等待默认在所选子任务全部结束后返回，`mode=any` 在第一个结束后返回；子任务发来的新消息、用户插话或超时也会结束等待，结果说明原因和仍在运行的子任务。工具描述引导父任务在子任务运行时继续推进不依赖其结果的工作。忙碌子任务的 `followup_task` 作为消息送达；空闲子任务才创建新 Run。任务和消息正文支持 64 KiB UTF-8。模型优先读取最早 32 条未读消息，只有完整正文进入成功请求后才保存投递回执；失败、取消和截断预览不消费消息，已读消息不重复注入。可选子任务通过 `required_for_completion=false` 声明，收尾时停止并清理；必需任务仍需完成。
- 主 Agent 默认读取子任务最终结果和简要状态，不加载子任务的过程工具和中间回答。每份结果默认最多提供 8,192 个估算 token、64 KiB 的预览；总量按模型预算控制。长结果保留头尾、原始长度和固定 Item ID，主 Agent 可通过 `read_agent_result` 分页读取完整回答。被裁剪的明确消息可通过 `read_agent_message` 读取。过程记录仍保存在子会话，Desktop 可以查看。
- Desktop 在环境信息中展示子 Agent 列表和待审批数量；右侧工作区关闭时，环境信息入口仍提示待审批数。点击可在右侧工作区查看状态、记录、审批和停止操作。父任务取消会同时发起子任务取消；父任务异常结束后，正常调度也会取消其孤立子任务。
- 子 Agent 详情已移除“加载更早记录”按钮。详情页会通过现有分页接口自动读取全部执行记录，并保留各页记录对应的真实 Run 信息。后台刷新保留已显示的历史，只响应当前子 Session 的通知，并按顺序执行读取。全量自动化测试和 AgentPanel 定向测试已通过。真实产品窗口中的长历史展示和性能仍待人工验收。
- 本阶段没有新增依赖。生产 DTO 从 Python Schema 生成。完整验证结果以当前 PR 记录为准。

### 独立 Worktree、交付与整合

- `spawn_agent` 的 `workspace` 默认为 `shared`，子任务继续共用父工作区。Git 项目中可以传入 `worktree`：Runtime 以父工作区的快照（包含未提交修改和未跟踪文件）创建受管 Worktree，并按 `.worktreeinclude` 复制声明的被忽略文件。非 Git 项目返回 `agent_worktree_requires_git`。模型请求创建时不逐次审批，与用户创建 Worktree Session 一致；子任务的 Seatbelt 工作区就是它自己的 Worktree。
- 创建复用 `session/create` 生命周期。基准树固定在 `refs/eidos/agent-workspaces/<agentId>/base`。启动时 Recovery 删除没有提交委派的 spawn Worktree，以及父 Session 已不存在的子任务 Worktree。子任务 Worktree 不参与自动保留清理，也不计入受管 Worktree 上限；删除父 Session 时先删除它们。
- 子任务空闲后，父任务用 `review_agent_changes` 查看相对基准的文件列表和分页 Diff，结果不含 Git 对象 ID 或指纹。`integrate_agent_changes` 是父 Run 的工作区写入工具，复用 `apply_patch` 的权限、Durable Intent、版本核验和未知结果记录：父工作区未改动的文件直接取子任务版本，双方都改过的文本文件用 `git merge-file` 合并；任一请求的文件冲突、是二进制或不在当前工作区内时，整个调用不写入并列出这些路径，父任务可以用 `paths` 整合其余文件。
- 放弃子任务 Worktree 后，该子任务不能再被续派或接收会启动新 Run 的用户消息。
- Desktop 子任务详情页显示变更列表、Diff 分页和二次确认的放弃操作；整合由父任务通过工具完成，Desktop 暂不提供直接整合。

### 用户消息与用量

- 子任务详情页可以直接给子任务发消息（`agent/message`，必须带 `operationId`）。子任务运行中时，消息以 `senderKind=user` 送达，作为该任务内的用户指示，不增加权限；子任务空闲而父 Run 仍活动时，消息以 `User instruction to this agent` 开头启动一次新 Run；父 Run 已结束时返回 `agent_parent_inactive`。父任务的证据段显示最近一条用户指示的预览。
- Desktop 读取的子任务摘要包含累计用量（输入、输出、缓存读写 token 与有效时长），缺少用量的模型尝试会把汇总标为不完整。用量不进入模型上下文，也不参与引擎判断协作状态是否变化。

### 自定义智能体

- `instructions` 多行字段保存独有约束和任务背景。Runtime 在父 Run 接纳时固定目录，并在子 Run 中注入实际定义。正文不进入父 Agent 的类型目录摘要。
- 设置页增加“智能体”，支持创建、编辑、复制、启停、查看配置和删除。手工 TOML 与桌面管理使用同一目录。内置类型保持只读，用户可以复制为自定义智能体。
- 输入框的 `+ → 智能体` 提供“创建并引用”和“管理智能体”。创建只保存配置并准备引用，不发送当前草稿。表单默认继承父任务模型；指定模型与思考档位复用公共 `ModelSelector`，并从所选配置记录实际提供商 ID 和模型配置 ID。
- 配置编辑和删除校验文件原始内容的 SHA-256。外部修改、重复名称、符号链接、硬链接或不属于当前数据目录的路径会阻止对应操作。修改不影响已有 Run 的冻结定义。
- Session 输入框的 `+` 支持 Agent 分类。引用保存版本与完整预览，父 Agent 继续通过现有 `spawn_agent` 调用；Runtime 不自动派发。
- 提供商与模型配置 ID 必须成对填写。Runtime 校验实际提供商和思考档位，错误时不静默使用其他模型。现有模型存储仍以配置 ID 唯一索引。
- 续派与恢复保留定义和子任务模型快照。备份保存 TOML 与目录快照，模型凭证继续排除。Schema v28→v29 保留历史角色并增加定义、创建请求和目录快照存储。
- 子 Run 保留父 `work_mode`，Plan 子任务返回调查和草稿，主 Session 负责 `write_plan` 与确认。父模型已支持分页读取完整结果；引用传递仍待补充。
- 配置规范、完整示例和验证边界见 [自定义子 Agent 方案](../design/custom-subagents-design.md)。

### Loop 校验与协作放行（PR #102）

- Runtime 不要求“先只读核验”，旧未知结果也不建立后续执行屏障。新操作仍检查当前权限、身份和版本；系统保留历史事实，不自动重放或合并。
- 所有控制工具允许与其他工具同批顺序执行；有剩余批次时原 Worker 保持等待，避免剩余调用丢失或重放。消息、停止子任务和忙碌子任务的续派消息不受已有不确定副作用屏障阻断；未知结果不再阻止创建任何已授权角色的新子 Run。

### 执行门控整体整改

- Run 启动捕获当前可用 Repository generation；首次索引由已有 Workspace watcher 所有者构建，缺少索引时模型可使用文件和搜索工具，不等待索引就绪。
- stage、commit、fetch、push 不再因当前 Session 有活动 Run 而禁用；切换分支、创建分支、merge、rebase、pull 仍保留工作树生命周期互斥及 Git 原有版本和锁检查。
- Plan 可以直接说明调查结论或阻塞原因，无需为了结束答复伪造计划。提交可审阅计划仍由 `write_plan` 保存，必要的子任务依赖由 Runtime 等待。
- Run 正常收尾仍终止其自有进程。清理成功后，Run 和执行段均按完成提交；系统不再因为停止了存活命令而记为中断或失败。命令终止情况和未知结果保留在工具记录中，真实清理失败仍返回错误。启动恢复会按已提交的完整答复修正旧版仅因 `active_shell_stopped` 中断的记录，并保留取消、未完成任务和未知结果事实。
- 全部保留、调整和移除项见 [执行门控清单](execution-gates.md)。

### 交互与资源门禁细化（PR #103）

- Runtime 按 Session FIFO 执行已接受的 Run。Run 执行期间，Composer 只显示一个操作按钮：草稿有可提交内容时显示发送并将输入排队；草稿为空且 Run 可取消时显示停止。审批和澄清期间，专用面板继续替换普通输入框。模型、思考强度、工作模式和审批模式可为下一轮调整，当前 Run 保持原快照。主执行模式也可请求必要澄清。
- Session 输入框上方显示待执行消息列表。列表按发送顺序排列，并独立于聊天记录分页读取。用户可以在列表中编辑消息文字、取消编辑或删除消息。编辑保留引用、模型、工作模式、审批模式和队列位置，也保留主输入框中的草稿。消息开始执行后会离开列表；后端拒绝对已开始或恢复中的 Run 进行队列编辑和删除。修改与删除会持久化，重启后继续生效。
- Desktop 启动后直接进入无项目草稿页。新建会话也显示同一欢迎页，页面原样复用原欢迎页的 Logo、文案、样式和悬停效果，并在下方接入现有 Composer。欢迎区与输入框整体靠上，输入框上边沿按窗口高度中线对齐；矮窗口优先保留内容所需空间，避免重叠。空白与短文本使用普通 Composer 的相同高度；长草稿保持上边沿不动，向下增长到普通对话的底部留白位置，之后在文本区内部滚动。删除文字后，输入框会收回；窗口缩放和引用区域变化会重新计算可用高度。草稿隐藏顶部任务标题和执行记录空提示。用户可以选择项目、模型、思考强度和审批模式。首次发送沿用现有的 Session 创建与 Run 启动流程，输入框平滑移到底部；系统启用减少动态效果时跳过位移动画。创建失败，或启动失败且原有回滚流程成功后，页面恢复草稿欢迎布局并保留输入。已有记录的 Session 保留原有消息流、排队、审批和澄清流程。
- 未保存的草稿 Session 不显示队列，也不调用队列接口。首次发送创建持久 Session 后，界面才读取该 Session 的队列。用户切回新草稿时，界面移除原 Session 的队列。
- 连续安全的只读调用可在混合批次中并行。普通读取和协调不等待整库恢复扫描；冲突文件与未知副作用继续受保护。搜索执行槽位满时排队，取消和退出仍负责清理。
- 延迟工具优先保留最新激活项，仍受工具定义大小预算约束。新 Run 的 Skill 删除保护基于实际使用租约和冻结元数据；旧 Run 继续保守保护目录引用。
- CI 按改动范围选择 Runtime、Desktop 与原生检查，质量和安全检查独立执行；最终汇总保留必需检查，失败不会被其他成功结果掩盖。数据库升级至 Schema 17，Runtime 和 Desktop 应一起更新。

## 记忆

Eidos 使用全局/项目范围的 `MEMORY.md` 索引和主题 Markdown 笔记。模型在当前 Run 中通过 `memory_read`、`memory_search`、`memory_edit` 即时读取和保存，正文支持分页与版本 CAS。Runtime 自动记录来源和更新版本，自动模式允许更正用户笔记。普通整理采用可恢复归档；彻底遗忘和关闭记忆继续执行隐私撤销。聊天来源变化不再连带撤销笔记。v42 已移除会话级临时记忆模式，所有会话按所属范围的记忆模式工作。记忆页只保留范围、模式、笔记编辑、来源/版本及整个范围的 Markdown 导出，完整备份移至运行时的本地数据区。v40 按用户要求清除旧记忆，不转换旧内容；后台模型整理、候选确认、历史回填和预算任务已移除。详见 [docs/current/features/memory.md](features/memory.md)。

审批支持高危人工确认。manual 与 auto_review 遇到受保护数据、Runtime、系统 Skill 或受管资源的扩权，以及按字面引用这些路径的沙盒外命令时，展示 danger 样式和具体范围，由用户决定。其他沙盒外命令按当前模式审批。批准后系统执行对应操作；相邻路径、身份和版本核验继续生效。full_access 不请求或记录逐项审批，模型使用默认工具参数直接执行。

## 容量恢复与未知结果（2026-10-19）

系统保留未知执行结果，但不要求用户核验，也不以此阻塞后续工具、子任务、定时任务、分叉、完成或取消。系统不自动重放不确定操作。工具错误和容量限制通过参数反馈、替代路径、短预览、分页和可取消重试恢复，不创建机器容量暂停或要求用户继续。权限、身份、版本和真实结果校验继续生效。模型上下文移除工程校验 Hash；原始结果、内部完整性和 UI 分页校验仍保留。详细规则见[当前架构](architecture.md#容量恢复与未知结果2026-10-19)。

## 本地插件与 Hooks（2026-10-24）

用户可以导入 Eidos、Codex 兼容清单和 Portable Agent Plugin 本地目录。Desktop 提供内容版本审阅、信任和撤销。Runtime 已接入 Codex 的 12 个 Hook 事件，并支持同步命令、后台命令和已连接服务的 MCP 处理器。Runtime 也支持个人、项目的 hooks.json 与 config.toml；内容变化后需要重新审阅。参数改写继续经过校验、权限和审批。PermissionRequest 可以决定普通请求，高危人工确认继续保留。后台结果只提供信息，不会重新启动已结束的 Run。SQLite v39 保存配置来源和后台接收记录，旧调用与输出继续保留。聊天显示状态和警告，插件详情提供历史分页。Runtime 提供有界 transcript 投影，但不保证完整复刻 Codex 文件格式。prompt/agent、Codex App 账号映射，以及官方仍保留的输出字段继续不执行。详细规则见 [docs/current/features/hooks.md](features/hooks.md)。


Qoder 模型入口通过隔离 SDK 使用本地浏览器登录账号，支持文字与 Function Tools。现有 Eidos Runtime 继续管理工具和任务。具体入口、依赖和验证范围见[Qoder 模型接入](features/qoder-models.md)。
