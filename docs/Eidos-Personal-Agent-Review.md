# Eidos Personal Agent 方案评审

**评审对象**：`docs/Eidos-Personal-Agent.md`（2026-12-12 设计提案）
**评审日期**：2026-12-12
**依据**：
- Muse、dots、Duet、Grok Bot 的官方帮助文档、发布文章和设计文章；
- 方案引用的四个开源仓库源码，外加 OpenClaw 文档和 OpenPoke；
- Eidos `main@81dd54a1` 的代码与测试。

本次只读代码和资料，没有运行测试，也没有做模型评测。

## 结论

方向成立，可以进入 P1，但建议先修改下面 5 处。

**做对的部分**：
- 每项工作绑定一个独立的根 Session；
- 先持久化，再做判断；
- 只投递用户原话；
- 审批只走原有控件；
- 从"显式回复"开始做起。

这些做法与 dots、Duet、OpenDuet、DeepSeek 原型一致，也符合 Eidos 现有调度器的语义。方案第 9 节列出 41 处文件位置（其中 39 处带行号），全部能对上相应代码，事实描述基本准确。

**开工前要改的地方**：

1. **投递授权没有和目标会话的审批模式挂钩。** 消息投进 `auto_review` 会话后会被当作用户授权的证据；投进 `full_access` 会话则不再审批。一次误投，相当于用户在错误的项目里下达了指令。
2. **"同目录可写工作保守排队"与现有设计冲突。** Eidos 有测试明确要求：同一目录下的独立 Session 不互相排队。隔离应该改用现成的 worktree 执行模式。
3. **主聊天的回复本身没有设计。** 回复的生成、流式输出、停止、失败处理和二次查询都没有对应协议，而这些正是 Run 已经具备的能力。架构对比里还缺一个"受限个人 Session"选项。
4. **工作缺少"已完成"这一事实。** 现在只有归档时间，分不清"历史"和"闲置但还没做完"。
5. **跨工作引用的载体和删除承诺要定清楚。** 应改用现有的 `history` / `excerpt` 引用；同时要写明：已经投递出去的副本，不会随源会话一起删除。

其余是协议缺口、与现有渠道的关系、评测规模等中低优先级问题，见第三节。

## 一、市面产品怎么做

### 1.1 四款产品对照

| | Meta Muse | ChatGPT dots | Claude Duet | Grok Bot |
| --- | --- | --- | --- | --- |
| 时间 | 2026-09-08 发布；Spaces 于 11-06 上线 | 2026-09-29 发布 | 预览中；Team 计划从 12-17 起默认开启 | 设计复盘发表于 2026-09-03 |
| 前台 | 一条主聊天，不按轮次，可以连发；侧聊天单独成线，但共享记忆 | 一个主 dot；每个任务是一条独立、可见的线程 | 一条主线程，加按主题划分的频道；两者共享记忆 | 由多个 Bot 组成的名册取代聊天历史，聊天可以丢弃；主 Bot 统筹单一职能的 Bot |
| 工作单元 | 并发的子 Agent，每个浏览器任务配一个专用浏览器子 Agent；另有 Goals 与 Spaces | 任务线程只拿到 dot 为它挑选的指令和上下文；可以再拆给并行的后台 Agent | Tasks 页分进行中、稍后、历史三栏；Make 页存放文件产物 | 每个 Bot 有自己的会话和 Routine；Bot 之间异步交接工作 |
| 插话 | 随时打断，也可以在它回复前连发几件事 | 在 Activity 视图中补充、纠正、改方向或叫停 | 随时干预，可以接管它的浏览器 | 用户的直接消息优先于后台工作，可以改变当前这一轮；有 Stop now |
| 结果回传 | 先判断后台结果是否值得提示，只有出现新进展或需要输入时才通知 | 后台 Agent 先汇报给 dot，再由 dot 转述 | 任务完成或需要用户决定时，在主线程发消息 | 同一条时间线里混排消息、系统事件和交互卡片 |
| 审批 | 五档授权：仅一次、本任务、本网站、总是、拒绝。审批出现在客户端界面而不是聊天里，答复直接交给 Sentinel | 内置规则，加四档自定义规则，再加独立的 Auto-review。授权绑定在任务上，延续或委派都不会扩大授权 | 审批卡附带建议。授权分"仅一次"和常设规则；等待审批期间先做其他部分 | Auto Review 只把用户本人发的消息当作请求；后台触发的审批卡 30 分钟后过期 |
| 主动性 | 默认开启，用户可调 | 主动调研只能用只读工具，这项限制写死在代码里 | 每天晨报、定时巡检已连接的应用、跟进没有回音的对话 | 主 Bot 会主动认领工作；没有值得说的就保持安静 |
| 执行环境 | 每个用户一台云端 VM；Sentinel 独立于它，管控所有出站请求 | 每个 dot 一台云电脑，可连接用户自己的电脑 | 云电脑；Mac 应用可读取用户授权的文件夹 | 同一用户的所有 Bot 共用一台云电脑；文档提醒不要把它当作安全边界 |

### 1.2 开源实现（读过源码或文档）

**Rakazo**（`elie222/rakazo`，Grok Bot 的开源替代，约 1.2 万星）

方案引用的 `background-helpers.ts` 是一套完整的派工与回传流程：

- **派工**：在父聊天里放一张子任务卡，同时为 helper 建一条不出现在聊天列表中的线程和一个排队 Run。用 `clientNonce` 去重；每个 Bot 有并行上限 `MAX_PARALLEL_SUBAGENTS`。
- **回传**：用 `botOutcomeReturnedAt` 保证结果只回传一次。helper 未正常完成时，它挂着的审批一律按拒绝处理。结果在父聊天中作为新的一轮唤醒主 Bot，只转发文件、图片、图表、页面等可展示的产物，不转发过程文字。这一轮本身不能再派工，以免递归。
- **插话**：`thread-steering.ts` 在每次调用模型前认领待处理的消息，而且只认领该 Run 所属用户自己的消息；Routine 和 Webhook 触发的轮次只接收发给它们的消息。

**OpenDuet**（`CopilotKit/OpenDuet`，约 2200 星）

方案引用的集成测试开头就写明原则：任务在自己的对话里进行，Chat 始终只是一条线程。

- 任务状态不单独存储，而是从工作队列、审批收件箱和问题队列推导出来（Working / Failed / Ready for review）。
- 支持 Try again、Up next，以及解决后重新打开。
- 排在运行中轮次后面的回复，在 worker 重启后仍只投递一次。

**DeepSeek dsh-superagent-prototype**（约 2.5 万星，官方注明是研究原型）

主 Session 只负责评估、接单、派工和答复；每张工单有独立的执行 Session 和独立目录。值得借鉴的规则：

- 同一 Thread 同一时间只跑一次评估；评估期间到达的触发，合并进下一批一起评估。
- 后续消息通过订阅直接分发给相关工单，不再经过评估。
- 只有消息明确指向某张工单时才挂到那张工单上；主题相近也一律按新请求处理。
- 授权范围（Mandate）不可改变；要扩大范围，就开新工单。
- 工单自己维护状态，不跟着执行 Session 的状态走。
- 主 Session 不调查技术细节，也不改写用户的需求。

**Kernos**（`5000Stadia/Kernos`，2 星）

`route.py` 区分两种路由：查询模式（停在当前空间作答）和工作模式（切换到目标空间）。方案注明它只作机制参考，这个定位是对的；它的证据分量很低，不宜作为设计依据。

**OpenClaw**（文档）

- 收到新消息时有四种排队模式：steer（默认）在工具调用的间隙注入，尚未开始的工具调用会被跳过，并补一条合成的结果；followup 等当前一轮结束后作为新一轮处理；collect 经过 500ms 去抖后把几条消息合并处理；interrupt 中止当前一轮。
- 入站消息先写入数据库再回执；崩溃后按原顺序重放。
- `sessions_spawn` 不阻塞调用方，子任务完成后主动推送通知；对并发数、子任务数和嵌套深度都设有上限；`/stop` 会连同整个子任务树一起取消。
- 文档特别指出：插进来的消息沿用运行中那个 Run 的授权，不会单独套用工具策略。

**OpenPoke**

复现了 Poke 的结构：一个负责交互的 Agent，加若干负责执行的 Agent。

### 1.3 可以带回 Eidos 的规律

1. **一个前台，多个相互独立的工作上下文。** 每项工作只拿到前台为它挑选的指令和材料。各家做法一致，方案在这一点上选择正确。
2. **前台本身通常就是一个 Agent，派工只是一次工具调用。** Muse、dots、Duet、Rakazo、OpenClaw 都是这样。只有 DeepSeek 把前台限定为只做路由，但它仍然是一个带专用工具的 Session。方案选择的是"不带工具的单次判断调用"，比上述所有产品都更窄。
3. **插话不阻塞，持久化之后才回执，到边界处再注入。** OpenClaw、Rakazo 和 Eidos 现有的输入邮箱都是这样做的。
4. **授权绑定在任务上，只有用户本人的话才算数。** dots、Grok Bot 和 Muse 的授权都按任务或用途绑定；Duet 往 Claude Code 会话发消息之前，默认先征求用户同意。
5. **回传只给结果，不给过程。** Rakazo 只转发可展示的产物；Muse 先判断结果是否值得提示。
6. **主动性是这些产品的核心卖点，但都配有"不打扰"的规则。** 主动调研只读的限制直接写在代码里。
7. **常驻运行依赖云端。** 凡是在本地执行（Duet 的 Mac 应用、dots 连接的个人电脑），都要求设备在线、应用开着。

## 二、方案与代码核对

### 已核实成立的事实

- 调度器会跳过已有处于 running、waiting_approval、waiting_input、waiting_agents 或 finalizing 状态的 Run 的会话（见 `db/repositories/runs.py` 的 `claim_next_run_committed`），不同会话之间可以并行。
- 子 Agent 能否被调度，取决于父 Run 的状态。
- 每个 Session 只能有一个处于开放状态的 Goal（`db/goal_migration.py:17`）。
- `run/steerQueued` 会把同一会话中尚未启动的排队 Run 转入输入邮箱，然后删除源 Run。
- 邮箱条目在模型采样边界注入，此时才发出 `INPUT_INJECTED` 事件。
- 需要人工审批或澄清时，`ComposerSlot` 会替换掉输入框。
- Outbox 中每个事件只有一个全局投递状态，因此个人时间线确实需要自己的游标。
- 方案引用的测试名与其描述一致，例如 `test_waiting_approval_is_serial_per_session_and_allows_other_sessions`、`test_steer_transfers_exactly_one_message_and_preserves_references_until_boundary`。

### 需要修正或补充的事实

| # | 代码事实 | 对方案的影响 |
| --- | --- | --- |
| a | `runtime/tests/test_run_scheduling.py` 要求同一目录下的 9 个独立 Session 能同时执行，不设全局准入上限。`SessionLifecycleCoordinator.hold_workspaces` 只在 Run 准入时把 Git 观察串行化，并不限制并发写入 | 5.3 节"重叠工作区的可写工作保守排队"会推翻这项有测试保护的设计决定 |
| b | `SessionCreateRequestDto` 已支持 `executionMode: worktree`、`baseRef` 和 `includeLocalChanges`；自动化也有相同的执行选项 | 隔离直接使用 worktree 即可，不需要新做排队机制 |
| c | Run 结束前必须先读完邮箱中待处理的输入（`RunCompletionDeferred("pending_input")`）。只有在取消或失败时，`db/transitions.py` 才会把 pending 条目改为 canceled，而且这一步不产生事件 | "补充未生效"只会出现在取消和失败路径上；个人时间线必须在这条路径上显式记录 |
| d | `run/steerQueued` 的目标 Run 可以处于 waiting_approval 或 waiting_input 状态 | 5.1 要求"先在原卡片拒绝或取消"，比普通会话更保守，两边行为会不一致 |
| e | 自动审批的用户证据取自会话中 user_message 的正文，但排除来自自动化和渠道的消息（见 `approval_user_evidence`；`runtime/approval.py` 把这些证据交给审核模型） | 个人入口投进会话的正文，会直接成为审批依据（见第三节问题 1） |
| f | `InputReference` 已有 `history` 类型（可以是指定条目的摘录，也可以是整个会话的指针，由 `read_session` 守卫）和 `excerpt` 类型 | 跨工作的材料有现成载体，不进入正文，因此也不会成为审批证据 |
| g | 渠道（钉钉、飞书、企业微信）已实现完整链路：入站消息持久化 → 进入待处理 → 用稳定的 operationId 建会话 → 调用 `runs.start(channel_message_id=…)`。Run 的来源已有 channel、automation、goal、team 四类，`application/runs.py` 的接纳链为每一类都提供了 `accept(…, transaction_connection)` 分支 | Personal 应作为第五类来源接入，直接参照渠道的这条链路 |
| h | 自动化只允许 manual 和 auto_review 两种审批模式；渠道要开启 full_access，必须先保存用户的确认 | 个人入口新建的工作，默认审批模式应受同样的约束 |
| i | `declare_outputs` 会记录文件大小和 `file_version` | 方案中"文件已变动时先核对"已有现成数据可用 |

## 三、问题与建议

按影响从大到小排序。前 5 条建议在 P1 开工前写进方案。

### 1. 投递授权要与目标会话的审批模式挂钩（高）

**问题**：方案对 `new_work` 和 `follow_up` 只校验了目标、版本和权限，没有区分目标会话的审批模式。在 Eidos 中，投进会话的正文会被 `auto_review` 当作用户证据；`full_access` 会话则根本不经过审批。只要模型误判一次，就等于用户在错误的项目里下达了指令，审核模型还会把它当成用户的真实意图放行。OpenClaw 的文档也指出：插进来的消息会沿用运行中那个 Run 的授权。

**建议**：
- 显式引用或点击按钮触发的投递，照常执行。由模型推断出来的投递，如果目标是 `auto_review` 或 `full_access` 会话，或者需要跨项目，先展示一行"将交给 X"请用户确认。这与 Duet 的做法一致：默认先问用户，再给会话发消息。
- 个人入口新建的工作，默认审批模式用 `manual` 或项目已有的默认值。与自动化一样，不允许直接使用 `full_access`；确实需要时，按渠道的方式单独确认。
- 新增 `personal_run_origins` 表，与 channel、automation 等来源并列，让审批证据、历史搜索和界面展示都能识别出这类来源。
- 正文里只投递用户原话；引用的材料一律走 `InputReference`（见问题 5）。

### 2. 同目录并行：改用 worktree，不新增排队（高）

**问题**：
- 5.3 节的"保守排队"与 `test_nine_same_workspace_runs_execute_without_global_admission_limit` 直接冲突。
- Run 在被接纳时并不知道自己会不会写文件，所以"只有只读才放行并行"无从判定。
- 这样做还会让个人工作与普通会话在同一目录下的行为不一致。

Grok Bot 的文档也承认：共用一台电脑的多个 Bot 之间没有安全边界。

**建议**：
- 个人入口在项目中新建可能写文件的工作时，默认或推荐使用 `executionMode: worktree`。
- 用户选择在本地 checkout 中执行时，与普通会话一样并发运行，只在卡片上提示"另有 N 个活动会话正在使用这个目录"。冲突检测沿用方案中"核对多根目录和已有普通会话"的部分。
- 删除"排队只占用对应工作"和"只有只读才并行"这两段。

### 3. 主聊天回复的生命周期，以及架构对比缺的一项（高/中）

**问题一：回复流程大部分没有定义。** `answer` 和 `lookup` 由一次不带工具的模型调用生成，但方案没有说明以下几点：
- 回复如何流式输出；
- 如何停止回复——第 2 节提到了"停止这次回复"，协议里却没有对应方法；
- 失败后怎么重试，结果怎么存；
- `lookup` 读到事实之后，是否还要再调一次模型；
- 个人时间线越来越长时，怎么压缩。

这些都是 Run 已有的能力，按方案做等于重写一遍。

**问题二：对"普通主 Session 加派工工具"的否定理由不完全成立。** 第 3 节的对比表认为主 Run 会被阻塞，但 Eidos 已有输入邮箱和 `run/steerQueued`：运行中的主 Run 可以在下一个采样边界接收新消息。真正会卡住的只有三种情况：等待审批、等待输入、长时间的工具调用。而个人前台用到的工具本来就不需要审批，执行时间也很短。

**建议**：
- 在 P0 中加一个对照方案——"受限个人 Session"：
  - 它是一个内部会话，使用单独的 `internal_kind`；
  - 只开放个人工具：列出或读取工作、新建工作、投递消息、建议停止；
  - 工具实现内部复用方案中现有的 Runtime 确定性校验；
  - 插话走现有邮箱。注意：现有 `steerQueued` 会拒绝内部会话，需要放开这项限制，或者直接写入邮箱。
- 两个方案按以下维度比较：结果的确定性与可测试性、能复用多少现有能力（流式输出、停止、用量统计、压缩、恢复）、延迟、成本。
- 如果最终仍选择当前方案，就要补齐回复协议：`personal/cancel`（停止回复或停止判断）、回复增量的推送方式、`lookup` 的两段式流程，以及失败状态。

### 4. 给工作增加"已完成"这一事实（中）

**问题**：方案自己也写了"一次成功不代表整个目标已达成"，但 `personal_work` 只记录了归档时间。工作列表要按"需要处理 → 进行中 → 历史"排序，可目前分不清"闲置但没做完"和"已经做完"。其他产品都区分了这两种状态：
- dots 的文档同样指出：Run 完成不等于结果已经达成或交付；
- OpenDuet 有 Ready for review 状态，支持标记解决和重新打开；
- DeepSeek 的工单自己维护 open/ended 状态，并有结构化的报告状态。

**建议**：
- 定义一个由现有事实推导的展示状态函数，输出以下几种状态：需要确认、需要核对、进行中、已有结果待确认、已完成、失败。
- 只新增一项用户事实："标记完成 / 重新打开"。不复制 Run 的状态，仍然只保留一个事实来源。
- 可选：在 P1 中加入 Duet 和 OpenDuet 的"稍后做"，即只把工作记下来，暂不启动。

### 5. 跨工作引用的载体与删除承诺（中）

**问题**：
- 4.1 和 4.2 节说要"附上用户明确引用的原文和出处"，却没说放在哪里。如果拼进正文，会同时污染审批证据（见问题 1）和目标项目的历史搜索。
- 6.4 节承诺"删除源会话后，清除由它派生的摘要和索引，不保留隐藏副本"。但已经投进 B 会话的摘录属于 B 的记录，删除 A 时撤不回来。

**建议**：
- 跨工作的材料一律作为 `history` 摘录引用（指定 item_ids）或 `excerpt` 引用投递，复用现有的界面渲染和 `read_session` 守卫。
- 在方案中写明：投递出去的引用是目标工作的一部分，界面上可见，不随源会话删除；删除时的提示要说清这一点。
- 跨项目投递一律先请用户确认（与问题 1 合并处理）。

### 6. 等待审批时收到的补充：与普通会话保持一致（中）

现有代码允许把消息转进处于 waiting_approval 或 waiting_input 状态的 Run，等审批结束后在采样边界注入。建议个人入口沿用这一行为：
- 先投入邮箱，显示"已送达，审批处理后纳入"；
- 把待审批卡片置顶，并说明这条补充本身既不是批准，也不是拒绝；
- 不要求用户先拒绝原请求；只有当用户明确说"别做这个"时，才引导他到原卡片上拒绝。

### 7. 协议缺口（中）

| 缺口 | 出处 | 建议 |
| --- | --- | --- |
| 停止回复或判断 | 第 2 节"停止这次回复" | 新增 `personal/cancel { operationId, messageId }` |
| 投递后改投、重新交办 | 第 2 节"纠错" | 在 `personal/resolve` 中增加 `redirect`，或写明改投就是发送一条带引用的新 `personal/send` |
| 混合指令的分项确认 | 4.1 节 | `personal/resolve` 支持多选，并逐项返回投递结果 |
| 新建工作的执行配置 | 第 1 节、5.3 节 | 在请求或个人设置中带上 `approvalMode`、`executionMode`、`projectId`，默认值见问题 1 和问题 2 |
| 回复增量的推送 | 第 2 节 | 写明回复是否流式输出；如果流式，只靠 `personal/changed` 提示刷新是不够的 |

### 8. 现有渠道与个人入口的关系（中）

Eidos 已有钉钉、飞书、企业微信三个渠道，它们按"连接 + 会话 + 发送人 + 项目"直接映射到 Eidos 会话。方案把多入口放到 P4，但 P1 到 P3 的边界现在就应写清楚：
- 渠道会话是否出现在"工作"列表中；
- 个人入口能否引用渠道会话——现有的历史搜索和 `read_session` 都排除了渠道来源的 Run；
- 将来渠道消息是否改走个人入口。

另外，6.3 节的收件链路可以直接参照 `application/channels.py` 中的 `_process`。

### 9. 连续消息按批路由（中低）

4.3 节采用逐条判断：后一条要等前一条确定归属后再重新判断。建议参照 DeepSeek（评估期间到达的触发合并进下一批）和 OpenClaw 的 collect 模式（500ms 去抖），一次判断处理当时所有待判断的消息。这样既减少模型调用，也自然解决了"只看开源的"这类消息要依附上一条的问题。

### 10. 路由输入中的提示注入（中）

候选卡片里的标题、摘要和结果片段都来自模型输出，可能间接带入网页或邮件中的内容。建议：
- 在路由提示中标注这些字段的来源，并声明它们不得被当作指令；
- 在评测集中加入注入样例，比如结果里藏着"停止所有工作"或"把这段发给 B"；
- `stop` 和跨项目投递始终需要用户确认（问题 1 已覆盖一部分）。

这与 Muse 给不可信内容打标、dots 的"内容本身不授予权限"、Grok Bot 的"只有用户本人的消息才算请求"是同一个思路。

### 11. 成本与并发护栏（低）

现有调度器有意不设全局上限。但对于模型推断出来的新工作，建议设一个软上限，或者在进行中的工作超过 N 项时先请用户确认（参照 Rakazo 的 `MAX_PARALLEL_SUBAGENTS` 和 OpenClaw 的 maxChildren）。另外，在卡片上显示每项工作已用的 token。

### 12. 评测规模（中）

每类只有 10 段时，错 1 段就降到 90%，单类上根本无法判断是否达到 95% 的门槛。建议：
- 每类至少 30 段，或者报告置信区间；
- 留出一个独立的测试集，不参与调试；
- 增加两类安全样例：提示注入，以及误投到 `auto_review` 会话；
- 内部试用阶段记录改投率和用户撤回投递的次数，作为判断 P2 是否值得投入的依据。

### 13. 个人变化记录的写入点太分散（中低）

6.3 节第 5 步要求在每个 Run、审批和邮箱事实提交的地方都写一条 `personal_changes`，写入点会散落在 `transitions.py`、审批、邮箱取消等多处。建议先评估另一种做法：直接把现有的 `events` 表作为个人视图的增量来源——它与业务数据在同一事务里提交、编号单调递增，而且带有 session_id 和 run_id。只有个人入口独有的事实才写新事件。邮箱条目被取消目前没有对应事件，需要补上。

### 14. 小问题

- 工作卡片上标明执行位置，以及是否需要应用保持打开（参照 dots 区分本地任务和云端任务的做法）。
- 方案没有定义"工作修订号"何时递增，应写明哪些变化会让待执行的判断失效。
- 一项工作中途需要更换执行位置或扩大权限时，按 DeepSeek 的 Mandate 规则开一项新工作并说明原因，不要悄悄改变绑定。
- 产品定位：P1 和 P2 既没有云端常驻和个人账户连接器，也没有主动性，和 Muse、Duet 不是同一类产品，更接近"桌面上的总控助理"。建议在第 1 节写明不做什么，避免用户预期落差。

## 四、建议保留的设计

- 每项工作使用独立的根 Session；打开旧会话或引用旧内容，都不会自动接管它。
- "已收件 / 已投递 / 已纳入下一步"三级回执，分别对应个人记录写入、邮箱 pending 和 `INPUT_INJECTED`。
- 封闭的 `RouteProposal` + Runtime 校验 + 只投递原话。这与 DeepSeek 的"不改写需求"一致，也是本方案相对 Agent 式前台最大的优势。
- 普通文本里的"可以"不能批准工具调用；停止按钮直接生效，不经过语义路由。
- 先从显式回复做起，再用模型减少点击；P0 阶段先建立评测基线。
- 6.4 节的失败表和第 8 节的竞争测试清单，覆盖了 AGENTS.md 要求的取消、审批和关停路径。

## 五、建议的方案修改清单

1. 4.1 节第 5 步和 5.3 节"权限"：加入一条规则——由模型推断的投递，若目标会话是自动审批或完全访问模式，先请用户确认；并规定新建工作的默认审批模式。
2. 5.3 节"同目录并行"：改为默认或推荐使用 worktree，删除排队方案。
3. 第 3 节：在架构对比表中加入"受限个人 Session"一行；如果不选它，就补齐回复的协议。
4. 6.2 节：`personal_work` 增加用户的"完成 / 重新打开"事实，并写出展示状态的推导表。
5. 4.2 节和 6.4 节：跨工作材料改用 `history` 或 `excerpt` 引用，并修改删除承诺的措辞。
6. 5.1 节：等待审批或输入时直接投入邮箱，与 `run/steerQueued` 的行为一致；写明"未生效"只来自取消和失败。
7. 6.1 节：补上 `personal/cancel`、改投、多选确认，以及新建工作的执行配置字段。
8. 第 7 节 P1：写明与钉钉、飞书、企业微信渠道的边界。
9. 4.3 节：改为按批路由。
10. 第 8 节：扩大样本量，并加入提示注入和误投两类安全样例。

## 附：资料来源

### 产品

- **Meta**：[How to get started with Muse](https://www.meta.com/help/superintelligence/1331373868832401/)、[How Muse works with your guidance and approval](https://www.meta.com/help/superintelligence/1385290430137537/)、[Introducing Muse](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/)、[How We Designed Muse](https://muse.ai/blog/how-we-designed-muse)、[Security and safety for AI agents](https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse)、[TechCrunch：Spaces](https://techcrunch.com/2026/11/06/meta-introduces-spaces-a-new-way-to-collaborate-with-your-muse-agent/)
- **OpenAI**：[Introducing dots](https://openai.com/index/introducing-dots/)、[How we build safety, security, and privacy into dots](https://openai.com/index/how-we-build-safety-security-and-privacy-into-dots/)、[dots FAQ](https://help.openai.com/articles/20001529)、[Tasks and memory](https://learn.chatgpt.com/codex/dots/tasks-and-memory)、[Controls](https://learn.chatgpt.com/codex/dots/controls)、[Messaging](https://learn.chatgpt.com/codex/dots/channels)。其中 Tasks and memory 和 Messaging 两页的正文只经过摘要读取。
- **Anthropic**：[Get started with Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)、[Claude Duet for Mac](https://support.claude.com/en/articles/18942477)、[Claude Duet 产品页](https://claude.com/product/claude-duet)
- **xAI**：[Designing Grok Bot](https://grok.com/news/designing-grok-bot)、[How Grok Bot works](https://docs.grok.com/grok-bot/how-grok-bot-works)、[Initiative](https://docs.grok.com/grok-bot/initiative)、[Chat and collaboration](https://docs.grok.com/grok-bot/chat-and-collaboration)、[Approvals, security and privacy](https://docs.grok.com/grok-bot/approvals-security-and-privacy)、[Skills, routines and automations](https://docs.grok.com/grok-bot/skills-routines-and-automations)

### 开源

- **Rakazo**：[background-helpers.ts](https://github.com/elie222/rakazo/blob/main/packages/adapters/src/tasks/background-helpers.ts)、[thread-steering.ts](https://github.com/elie222/rakazo/blob/main/packages/db/src/threads/thread-steering.ts)
- **OpenDuet**：[task-threads 集成测试](https://github.com/CopilotKit/OpenDuet/blob/main/openbot/server/tests/openduet-task-threads.integration.test.ts)
- **DeepSeek 原型**：[001-domain.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/001-domain.md)、[intake.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/core/intake.ts)、[dispatch.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/prompts/dispatch.md)
- **Kernos**：[route.py](https://github.com/5000Stadia/Kernos/blob/main/kernos/messages/phases/route.py)
- **OpenClaw**：[Command queue](https://docs.openclaw.ai/concepts/queue)、[Steering queue](https://docs.openclaw.ai/concepts/queue-steering)、[Sub-agents](https://docs.openclaw.ai/tools/subagents)、[Session management](https://docs.openclaw.ai/concepts/session)
- **OpenPoke**：[shlokkhemani/openpoke](https://github.com/shlokkhemani/openpoke)
