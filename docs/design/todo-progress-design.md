# 步骤清单详细设计

状态：P0 已于 2026-11-30 实施，当前行为见 [步骤清单](../current/features/todos.md)，与本文的差异见第 13 节。交互与视觉见 [设计稿](todo-progress-mockup.html)（浏览器直接打开，可切换场景、推进步骤、切换宽度和深色模式）。调研背景见 [任务拆解与步骤清单调研](../research/task-checklist-research.md)。当前行为以源码为准。

## 1. 背景与定位

### 1.1 缺口

普通执行 Run 没有结构化的步骤进度。用户只能从过程文字、工具组和实时活动行推断模型做到了哪一步。Plan 模式确认后的计划只作为 `referenced-plan` 上下文进入执行 Run（[builder.py:223](../../runtime/eidos_runtime/context/builder.py:223)），执行时看不出进度。压缩摘要的 `next_actions` 靠关键词从 Assistant 文本里猜（[compactor.py:221](../../runtime/eidos_runtime/context/compactor.py:221)）。

### 1.2 业界变化（2026-11-30 复核）

调研文档写于 2026-11-03。之后复核到的变化都指向同一个方向：面向模型的清单工具在降级，留下来的用途是给界面提供进度数据。

| 产品 | 变化 |
| --- | --- |
| Codex CLI | `update_plan` 于 2026-08-31 改为默认关闭（[openai/codex#41744](https://github.com/openai/codex/pull/41744)），同时从协作模式、多 Agent、压缩和目标续跑提示词中删除相关指引。 |
| Cline | Focus Chain 已弃用且没有替代。官方说明是测试后发现它在当前 harness 之上已经没有足够的额外收益（[Deprecations](https://docs.cline.bot/resources/deprecations)）。 |
| Claude Code | 清单工具只在 Opus 4.7、Sonnet 4.6、Haiku 4.5 及更早模型上默认提供。文档建议，只有应用要读这些调用来记录或展示进度时才开启（[Todo tracking](https://code.claude.com/docs/en/agent-sdk/todo-tracking)）。 |
| Cursor、VS Code Copilot、Gemini CLI | 仍保留清单；Gemini CLI 另有实验性的任务图工具。Cursor 论坛有较多清单与实际执行不同步的反馈。 |

### 1.3 Eidos 的定位

- **首要目的是让用户看清进度**：当前做到第几步、还剩什么、在哪一步停下。界面只在一个地方展示进度，即输入框上方的托盘；Feed 不记录步骤变化。
- **其次是帮较弱的模型拆解任务**：Eidos 内置 Catalog 以 DeepSeek、Kimi、GLM、MiniMax 为主，上面几家的结论来自各自的前沿模型，不能直接套用。
- **按模型开关**：默认开启。每个内置模型的默认值由第 9 节的开/关对比评测决定。
- **一份事实**：清单只存在于 `update_todos` 的 ToolCall 结果中。托盘、上下文和压缩都从这份结果投影，不另存副本，避免 Cursor 那类不同步。

### 1.4 与调研文档建议的差异

| 调研文档 | 本设计 | 理由 |
| --- | --- | --- |
| 新建 `todo_revisions` 表 | 不建表，读取最近一次成功的 ToolCall 结果 | 避免第二份副本和 Schema 迁移。Rewind 不回退对话，Fork 继承的历史已包含 ToolCall，两者都不需要额外的谱系代码。Renderer 的分页问题由 `session/read` 附带的快照解决（第 7 节）。 |
| 归类为 `eidos_state` | 归类为 `none`，允许并行 | 工具除自身 ToolResult 外不写任何状态，`none` 才如实。这样它不会把一批只读调用切成两段（[registry.py:848](../../runtime/eidos_runtime/tools/registry.py:848)），也不需要 Durable Intent。 |
| 参数带 `explanation` | 去掉 | 界面不展示步骤变化的原因，这个字段只会增加输出 Token。 |
| Runtime 拒绝多个进行中的步骤（`todo_multiple_in_progress`） | 不校验，界面兼容 | 模型不一定按序执行，也可能并行推进几步。拒绝只会让模型重试、浪费轮次，清单仍是模型的声明，校验得再严也不能证明进度。 |
| Feed 中保留过程记录，Run 结束后折叠展示最终清单 | Feed 不显示任何步骤信息 | 进度只在托盘一处展示。工具组和实时活动行已经说明了 Feed 中的过程，再加一层步骤记录会显得冗余。 |
| P1 可选的收尾提醒 | 不做 | Runtime 不为清单再发起一轮采样。未完成项由最终回答说明，并在托盘中如实显示。 |

## 2. 范围

| 阶段 | 内容 |
| --- | --- |
| P0 | `update_todos` 工具与校验；`todo-policy` 指令层；新 Run 开始时注入上一 Run 的未完成项；压缩后注入当前清单；`next_actions` 优先使用清单；执行已确认计划时提示转写；模型配置字段；`session/read` 附带当前清单；Desktop 托盘；Feed 隐藏 `update_todos` |
| P1 | 子 Agent 使用清单，并在 Agent 详情显示进度；设置页的开关 |
| P2 | 渠道回复和定时任务结果附带进度摘要；`TodoCompleted` Hook |

不做：步骤依赖、负责人、跨 Session 共享、由 Runtime 逐步驱动执行的执行器、清单未完成时阻止 Run 结束、Feed 中的步骤历史。

## 3. 工具契约

### 3.1 参数

```text
update_todos {
  items: [ { content: string, status: "pending" | "in_progress" | "completed" } ]   // 1..12
}
```

- **每次传完整清单**，整表替换。模型不需要记 ID，重复调用是幂等的。
- `content` 去掉首尾空白，内部空白合并为一个空格，长度 1～200 字符，不能包含控制字符。上限放宽到 200，是为了少因长度被拒；界面始终单行省略。
- 列表顺序表示计划顺序，不是执行约束。

领域模型放在 `domain/todos.py`：`TodoStatus`（StrEnum）、`TodoItem`、`UpdateTodos`、`TodoListData`。基类使用 `EidosFrozenStrictModel` 和 `StrictToolModel`，不使用裸字典。

### 3.2 校验与稳定错误码

| 错误码 | 条件 |
| --- | --- |
| `todo_items_invalid` | 条数不在 1～12、步骤为空、超长或包含控制字符 |
| `todo_unavailable_in_plan_mode` | Plan Run 调用。Plan Run 不注入这个工具，这一条只是 handler 里的保护，与 `write_plan` 的 `plan_run_required` 对称 |

校验失败返回 `error` 结果，说明怎样修正，模型可以直接重试。失败的调用不改变当前清单。

Runtime 只校验结构，不校验执行语义。以下情况都按模型写的原样接受，由界面兼容展示（见 8.4）：

- 多个步骤同时为 `in_progress`，或者没有进行中的步骤。
- 后面的步骤先完成，前面的仍待开始。
- 已完成的步骤退回待开始或进行中，例如测试失败后返工。
- 新一版增删、改写或重排了步骤，包括删掉已完成的步骤。

### 3.3 结果

- 给模型的结果只有一行，例如 `Steps updated: 2/5 completed.`，不回显清单，不带 Hash。
- 与上一版完全相同时返回 `success` / `todo_unchanged`。
- 结构化结果 `TodoListData { items, completed, total }` 随 ToolResult 一起提交，供投影使用。

### 3.4 工具描述（草案）

```text
Maintain the step list for the current task. Send the complete list each time; it replaces the previous one.
Mark a step completed only after it is done. The user sees the list, so do not repeat it in your reply.
```

### 3.5 可用范围

| Run | P0 | 说明 |
| --- | --- | --- |
| 顶层执行 Run（含目标续跑、渠道、定时任务） | 提供 | 模型配置关闭时不提供 |
| Plan Run | 不提供 | Plan 模式的产物是计划文档 |
| 子 Agent、团队成员 | 不提供 | 界面在 P1 之前无处展示；在 [run_resources.py:350](../../runtime/eidos_runtime/runtime/run_resources.py:350) 与 [:356](../../runtime/eidos_runtime/runtime/run_resources.py:356) 的过滤集合中加入 `update_todos` |

## 4. 执行与数据

### 4.1 执行类别

- `sideEffect="none"`、`batchPolicy="parallel"`、`approvalRequired=false`、`timeoutSeconds=5`、`visibility="direct"`。
- 执行策略因此是 `cancel_safe`。工具不访问工作区、不联网，也不改变权限。
- 同一批次里的多次调用按模型声明顺序生效，以最后一次为准；现有的并行结果顺序保证不变。

### 4.2 当前清单的定义

某个 Run 的当前清单，是该 Run 中最后一个 `status = completed` 的 `update_todos` ToolCall 的结果，按 `(model_step_index, batch_order)` 排序。没有这样的调用，该 Run 就没有清单。

`persistence/todos.py` 提供只读的 `TodoRepository`，返回 `TodoList` 领域模型：

- `latest_for_run(run_id)`：上下文投影、压缩和 `session/read` 使用。
- `previous_unfinished(session_id, before_run_id)`：新 Run 开始时使用。查找范围包括 Fork 继承的历史，复用 `SessionHistoryRepository` 的来源解析。

查询经由 `items.run_id` 关联 `tool_calls.item_id`，实施时需要确认相关索引已经存在。

### 4.3 可靠性

| 情况 | 行为 |
| --- | --- |
| 取消、超时 | 工具瞬时完成，ToolResult 要么已与 Event/Outbox 一起提交，要么不存在。不存在时清单保持上一版。 |
| Runtime 重启 | 沿用 `none` 类工具的恢复规则；没有副作用需要核验或重放。 |
| Checkpoint Rewind | 只恢复文件，不回退对话，清单不受影响。 |
| Fork | 新 Session 继承截至该回答的历史，其中包含 ToolCall。新 Run 开始时按 4.2 读取上一 Run 的未完成项。 |
| 重复更新 | 返回 `todo_unchanged`。现有 Loop Guard 不再自动结束 Run，这里也不增加暂停。 |
| 数据兼容 | 不改 Schema。旧版本 Runtime 打开新数据时，只是把这些调用当作普通工具记录。 |

清单是模型的进度声明，不是验证证据。打勾不能证明操作完成，这与 [协作文档](../architecture/collaboration-planning.md) 的规则一致。

## 5. 上下文

### 5.1 指令层 `todo-policy`

只在工具可用时注入，写法与 `memory-policy` 相同（[instructions.py:232](../../runtime/eidos_runtime/model/instructions.py:232)）。草案：

```text
# Steps
Use update_todos when the task has three or more distinct steps, the user asks for several things at once, or the user asks for a step list. Skip it for short or single-step work.
Write 3-12 concrete, checkable steps in the user's language, each a short imperative phrase. Do not add filler steps or steps you cannot perform.
Mark the step you are working on in_progress, and mark it completed only when it is done. Send the update together with your next tool call when possible.
The order is a plan, not a rule. You may work out of order or revise the list at any time; keep completed steps in the list. If a step is blocked, keep it in_progress and add a step for what must be resolved.
Before the final reply, send the final state. Leave unfinished steps unchecked and explain them in the reply.
```

它与 `# Communication` 中的进度句互补：进度句说明“正在做什么”，清单显示“做到哪一步”。

### 5.2 注入当前状态

清单不在每个采样步重复注入。工具调用本身已在历史中，重复注入会浪费 Token，也会破坏前缀缓存。只在以下情况以上下文段注入：

| 上下文段 | 时机 | 内容 |
| --- | --- | --- |
| `previous-todos` | 新 Run 开始，且上一 Run 结束时有未完成项（用户追加消息、上次被取消、目标续跑） | 未完成项，标注为“模型进度声明，未经验证”，说明可以继续、修改或放弃 |
| `current-todos` | 发生压缩之后，或当前清单对应的调用已不在投影后的历史中 | 当前完整清单，同样标注 |

### 5.3 压缩

当前 Run 有清单时，`next_actions` 取前 4 个未完成步骤，前缀写明“模型声明的步骤，未验证”；没有清单时沿用现有的关键词规则。

### 5.4 与 Plan 模式、目标模式衔接

- 执行 Run 绑定已确认计划时，在执行模式指令后加一句：先把计划的实施步骤转成 `update_todos`。由模型转写，Runtime 不解析计划 Markdown。
- 目标续跑的每一轮都是新 Run，通过 `previous-todos` 接续上一轮的未完成项。`update_goal` 的完成声明仍以证据为准，与清单是否勾完无关。

### 5.5 开销估算

工具定义约 130 Token，指令层约 200 Token，每次调用输出约 50～130 Token。这些是按 Schema 长度估算的数字，以评测实测为准。

## 6. 模型开关

- `ModelConfig` 增加 `todo_tool: bool | None = None`（`models.json` 字段），来源顺序遵循 AGENTS.md 第 12 节：用户配置 > Eidos Provider Preset > 默认开启。Pydantic AI Profile 没有这一项。
- Run 开始构建工具注册表时解析一次，Run 中途修改配置不影响当前 Run，与 Catalog 快照在 Turn 开始时固定的规则一致。
- P0 不加设置页入口，只修改 Catalog 默认值和 `models.json`。P1 在设置页加入开关。

## 7. 协议

- **不新增方法和事件。** 实时更新沿用现有的 Item / ToolCall 通知，Renderer 读取已完成 `update_todos` 调用的 `resultJson`。
- **`session/read` 增加可选的 `currentTodoList`**（`SessionReadResponseDto.current_todo_list`），先例是 `declaredOutputs`（[methods.py:828](../../runtime/eidos_runtime/protocol/methods.py:828)）。它只描述 Session 最新一个 Run 的当前清单，只在不带 `beforeItemId` 的首页响应中出现。它解决两个问题：长 Run 中最近一次调用不在已加载页里，以及重新打开 Session 时仍要显示上次停下的位置。

```text
TodoListSnapshot { runId, itemId, items: [ { content, status } ], completed, total }
```

- 最多 12 项，体积固定且很小。
- TypeScript 类型和校验器由 `scripts/generate-todo-contracts.mjs` 从 Pydantic JSON Schema 生成（`todos.generated.ts`、`todos-validators.generated.ts`），与目标模式的生成方式相同，不手写第二份 DTO。
- Renderer 用生成的校验器检查 `resultJson`，检查不通过就忽略，不显示托盘。
- 同步 Fixture，以及 Python 和 TypeScript 两端的契约测试。

## 8. Desktop 界面

进度只在一个地方展示：输入框上方的托盘。Feed 不显示任何步骤信息。

### 8.1 组成

| 部分 | 作用 |
| --- | --- |
| `components/todos/TodoTray.tsx`、`todos.css` | 托盘本身 |
| `todo-progress.ts` | 纯函数：从 `currentTodoList` 和实时 Item 推导当前清单、托盘是否显示、摘要文字和展示状态，便于单测 |
| `ExecutionFeed.tsx` | 把 `update_todos` 从工具组和过程区中排除，成功和失败的调用都不显示，与 `write_plan` 的处理方式相同（[ExecutionFeed.tsx:708](../../desktop/renderer/src/components/ExecutionFeed.tsx:708)、[:3913](../../desktop/renderer/src/components/ExecutionFeed.tsx:3913)） |

[AppShell.tsx:2410](../../desktop/renderer/src/app/AppShell.tsx:2410) 的停靠顺序改为：排队消息 → 目标 → **步骤** → 输入框。步骤离输入框最近，因为它只属于最新的 Run；目标是跨 Run 的总目标，放在上面。

校验失败的调用不显示：模型会拿到错误并重试，用户不需要看到这个中间过程；需要排查时，可以通过 Session 历史和日志查看。

### 8.2 托盘

收起时（默认）只占一行：

```text
[状态图标]  更新侧栏筛选菜单                  ▬ ▬ ▬ ▬ ▬   2/5  ⌄
```

- **状态图标**：摘要所指步骤的状态，与展开列表中的图标相同（见 8.5）。
- **文字**：按以下顺序取第一个适用的：
  1. Run 被停止、失败或中断时，取第一个原来进行中的步骤，显示“停在 X”；没有进行中的步骤就取第一个未完成的。
  2. 列表中第一个进行中的步骤。还有其他进行中的步骤时，后面加“+N”。
  3. 没有进行中的步骤时，取第一个待开始的步骤，降为常规字重和 `--text-secondary`，表示模型没有标出当前在做哪一步。
  4. 全部完成时显示“全部完成”。
- **分段进度**：每步一段，按步骤在列表中的位置着色，已完成、进行中、待开始三种颜色。一眼就能看出总共几步、做到哪里；不按序完成时，分段就是不连续的。超过 8 步时，每段太窄，改为一条连续进度条，按已完成、进行中、剩余三段着色，此时不再体现位置。
- **数字**：已完成数 / 总数，给出精确值。
- 整行是一个按钮，`aria-expanded` 控制展开，不提供其他操作，不能编辑。
- 展开后，在分隔线下列出全部步骤，最高 `min(15rem, 30vh)`，超出时滚动，并让进行中的步骤保持可见。展开状态按 Session 保存在内存中，不持久化。

### 8.3 显示时机

托盘只描述 Session 最新的 Run：

| 最新 Run 的状态 | 托盘 |
| --- | --- |
| 还没有清单（包括刚开始的新 Run） | 不显示 |
| `running`、`waiting_agents`、`finalizing` | 显示 |
| `waiting_approval`、`waiting_input` | 显示，并临时收起，不和审批面板、澄清面板抢注意力；等待结束后恢复用户的展开选择 |
| `succeeded` | 180ms 淡出，即使还有没勾完的步骤。模型常常做完了却忘了打勾，最终回答才是结果的依据；保留托盘会和回答矛盾 |
| `canceled`、`failed`、`interrupted`，且有未完成项 | 保留，显示“停在 X”，原来进行中的步骤显示为已中断，文字降为常规字重和 `--text-secondary`。用户发送下一条消息、新 Run 开始后消失 |
| `canceled`、`failed`、`interrupted`，且全部完成 | 180ms 淡出 |

新 Run 的托盘在模型调用 `update_todos` 之前不显示，不沿用上一 Run 的旧清单，以免显示过期内容。上一 Run 的未完成项由 5.2 的 `previous-todos` 交给模型决定是否继续。

### 8.4 不按序与计划变化

清单是模型的声明，模型不一定按序执行，也会随时改计划。托盘只如实展示最新一版，不推断、不纠正，也不因为“看起来不合理”而隐藏。

| 情况 | 展示 |
| --- | --- |
| 后面的步骤先完成 | 分段按位置着色，出现不连续的分段；计数照常 |
| 多个步骤同时进行 | 都用进行中的图标和分段颜色；摘要取列表中第一个，加“+N” |
| 没有进行中的步骤 | 摘要取第一个待开始的步骤，降为常规字重 |
| 已完成退回待开始或进行中 | 对勾反向退出，分段褪色，计数减少 |
| 增删、改写、重排步骤 | 按步骤内容对应新旧两版：保留的步骤原地切换状态；新增的淡入；删除的淡出。改写过的步骤视为“删除一条、新增一条”。重排不做移动动画，直接换到新位置 |
| 新一版与旧版没有任何相同步骤 | 整张清单淡出再淡入，摘要文字切换 |
| 删掉已完成的步骤 | 计数和分段如实减少。指令层要求保留已完成步骤，界面不另做补偿 |
| 连续快速更新 | 分段、计数和列表立即更新；摘要文字每次至少停留 1.2 秒，期间只保留最新一条，规则与实时活动行相同 |
| 模型很久不更新清单 | 不做特殊处理。实时活动行始终显示当前真实的动作 |

内容对应的规则：步骤文字规范化后相同即为同一步；同一版中有重复文字时，按出现次序区分（第 1 个对第 1 个）。这只用于动画，不影响数据。

### 8.5 状态图标与分段颜色

| 状态 | 图标（14px） | 分段 | 列表文字 |
| --- | --- | --- | --- |
| 待开始 | 1.3px 空心圆，`--todo-pending` | `--todo-track` | `--text-secondary` |
| 进行中 | 只有圆环，不加中心点：1.5px `--accent` 轨道降到 22% 不透明度，上面有一段亮弧顺时针绕行，每圈 1.7 秒；等待审批或回答时、开启减少动态效果时停下，显示完整的 `--accent` 圆环 | `--accent`，38% 不透明度 | `--text`，字重 500 |
| 已完成 | `--accent-soft` 实心圆加 `--accent` 对勾 | `--accent` | `--text-tertiary`，不加删除线 |
| 已中断 | `--muted` 虚线圆加短横 | `--muted`，45% 不透明度 | `--text` |

“已中断”只是界面推导出的展示状态：Run 进入终态时，原来进行中的步骤显示为已中断。它不写入数据。

### 8.6 与实时活动行分工

- 实时活动行在 Feed 末尾显示当前动作，例如“正在运行 pnpm vitest”。托盘显示当前步骤，例如“补充行为测试”。两者粒度不同，同时出现。
- 实时活动行的设计要求它是 Feed 里唯一常驻动画的元素。托盘在 Feed 之外，P0 原本也不做常驻动画；2026-12-01 起按用户要求让进行中图标持续绕行（见 8.5），用户需要从托盘本身看出模型仍在工作。为了不和活动行抢眼，绕行沿用活动行的样式：淡色轨道、单段亮弧、1.7 秒一圈、匀速。托盘中所有进行中图标都从文档时间原点起算，展开列表或并行多步时同步转动。

### 8.7 视觉规格

| 项 | 取值 |
| --- | --- |
| 容器 | 与 `.goal-card` 相同：`width: min(calc(100% - 3.5rem), var(--session-content-width))`、`margin: 0 auto -0.75rem`、`padding-bottom: 0.75rem`、`border: 1px solid var(--line)`、无底边、`border-radius: 1rem 1rem 0 0`、`background: var(--surface)` |
| 收起行 | 最小高度 2.75rem，左内边距 1rem，右内边距 0.75rem，元素间距 0.625rem；悬停背景 `--hover-tint` |
| 当前步骤 | `--font-size-body` / `--line-height-body`，字重 500，单行省略 |
| “+N” | 紧跟步骤文字，`--text-tertiary`、等宽数字 |
| 分段进度 | 每段高 4px、圆角 2px、间距 3px；宽度为每步 14px，最宽 96px；超过 8 步时为 96px 的连续进度条 |
| 计数 | `--font-size-caption`、`--text-tertiary`、等宽数字、右对齐 |
| 箭头 | 15px `ChevronDownIcon`，`--muted`；展开时旋转 180° |
| 展开列表 | 顶部 1px `--line` 分隔线；13px / 20px，行内边距 0.25rem，图标与文字间距 0.625rem，图标与收起行的状态图标左对齐 |
| 新增 token | `--todo-pending`：浅色 `rgba(110,110,115,.55)`，深色 `rgba(154,160,166,.5)`；`--todo-track`：浅色 `rgba(0,0,0,.09)`，深色 `rgba(255,255,255,.14)` |

不引入其他新颜色或字号。深色模式全部通过现有 token 切换。

### 8.8 动效

| 变化 | 动效 |
| --- | --- |
| 托盘出现、消失 | 上移 6px 并淡入，240ms `--apple-spring`；淡出 180ms |
| 步骤完成 | 圆填充 240ms，对勾描线 320ms（延迟 60ms）；对应分段着色 300ms |
| 开始新步骤 | 中心点缩放进入，260ms |
| 当前步骤文字切换 | 与实时活动行相同：上移 5px、淡入、去模糊，300ms；每条至少停留 1.2 秒 |
| 新增步骤 | 下移 3px 淡入，260ms |
| 删除步骤 | 右移 4px 淡出，180ms 后移除 |

`prefers-reduced-motion` 下取消所有过渡和动画，状态直接切换。

### 8.9 窄窗口与可访问性

- 窄于 760px 时宽度为 `calc(100% - 2rem)`，与目标卡片一致。分段进度改为每步 10px、最宽 56px；计数和箭头始终保留，步骤文字单行省略。
- 托盘设为尺寸容器；托盘本身窄于 320px 时隐藏分段进度，优先保证步骤文字可读，计数保留。
- 收起行的无障碍名称写成“已完成 2 / 5 步，更新侧栏筛选菜单”；有多个进行中的步骤时追加“另有 N 步进行中”。分段进度对读屏隐藏。每个列表项带隐藏的状态文字。
- 步骤完成时，通过隐藏的 `role="status"` 播报“已完成：X”。两次播报至少间隔 1.2 秒，不逐次朗读整张清单。
- 所有可点元素都有 `:focus-visible` 焦点环。

### 8.10 文案

可见文字只有步骤本身、“+N”、“全部完成”和“停在 X”。“已完成 / 进行中 / 待开始 / 已中断”只用于读屏文字。界面不显示“步骤清单”之类的标题，靠布局说明含义。

## 9. 评测

用当前分支的评测框架（`eval/lib/compare.mjs`）做开/关对比：

- **变体**：`todo_tool` 开 / 关，其他配置相同。
- **模型**：Catalog 中的主力模型，至少包括 DeepSeek、Kimi、GLM、MiniMax 各一个。
- **题目**：`seed-10`，加一组新的多步任务（一条消息里有多个请求、先调查再修改、中途需要改计划），每题重复 3 次。
- **指标**：完成率、遗漏的子请求数、模型轮次、输入 / 输出 Token、耗时；清单质量指标包括每个 Run 的更新次数、平均步骤数、校验失败率，以及“最终回答声称完成但清单仍有未完成项”的比例。
- **决定默认值**：完成率不下降且 Token 增幅不超过 10%，默认开启；完成率下降，默认关闭，只在用户开启时提供。结果写入 `docs/evaluations/`。

## 10. 测试

Runtime 定向测试：

- 校验：条数和长度越界、空步骤、控制字符、Plan Run 拒绝、失败后修正重试；多个进行中、没有进行中、已完成退回、删除已完成步骤都被接受。
- 当前清单：同一批多次调用以声明顺序的最后一次为准；与只读调用混在同一批时结果顺序正确；失败调用不改变当前清单。
- 取消与重启：取消前后的提交边界；重启后不重放，当前清单不变。
- 上下文：`todo-policy` 只在工具可用时出现；`previous-todos` 只在上一 Run 有未完成项时注入一次；压缩后注入 `current-todos`；`next_actions` 优先使用清单；Fork 后能读取继承历史中的未完成项。
- 可用范围：子 Agent、团队成员、Plan Run 没有该工具；模型配置关闭时没有工具和指令层。

协议：`session/read` 的 `currentTodoList` Fixture，包括首页出现、翻页不出现；生成的 TypeScript 类型与校验器；Python 与 TypeScript 两端一致。

Desktop 行为测试：

- 托盘：首次出现、收起与展开、摘要文字的四条选取规则、分段与连续进度条的切换（8 步、9 步）、等待审批时临时收起、成功结束时即使未勾完也淡出、停止或失败时保留并在新 Run 开始后消失、重新打开 Session 时从 `currentTodoList` 恢复、窄窗口与 320px 以下隐藏分段。
- 不按序与改计划：不连续的分段、多个进行中显示“+N”、已完成退回、按内容对应的增删改（包括重复文字）、新旧版完全不同时整体替换、连续更新时摘要的 1.2 秒停留。
- Feed：`update_todos` 的成功和失败调用都不出现在工具组和过程区。
- 校验器：`resultJson` 不合法时不显示托盘。
- 按 AGENTS.md 第 31.1 节提供真实窗口截图，覆盖宽窗口和 420px、浅色和深色、进行中、等待审批、停止。

## 11. 实施与回退

同一分支、一个 PR，分为四个 Commit：

1. Runtime：领域模型、工具、Repository、指令层、上下文与压缩、模型配置字段，以及对应测试。
2. 协议：`currentTodoList`、生成脚本、Fixture 与两端测试。
3. Desktop：托盘、Feed 隐藏、样式与行为测试。
4. 文档：`docs/current/`（能力、架构、限制）和 [协作与计划](../architecture/collaboration-planning.md) 的说明。

评测结果单独写入 `docs/evaluations/`，Catalog 默认值按结果调整。

回退：把 Catalog 默认值改为关闭即可停用，工具和指令层都会消失，界面没有清单就不显示托盘。代码回退不涉及数据迁移；已有的 `update_todos` 调用会显示为普通工具行。

## 12. 待确认

1. 评测完成前，内置模型默认开启还是关闭（本文建议开启）。
2. 停靠顺序：步骤放在目标下方、紧贴输入框（本文建议），还是放在最上方。
3. Run 被停止或失败时，托盘保留到下一条消息（本文建议），还是也淡出。Run 成功结束时一律淡出，不再列为待确认项。
4. 子 Agent 的进度是否需要在 P0 就进入 Agent 详情，还是按本文放到 P1。

## 13. P0 实施差异

| 本文 | 实施 | 原因 |
| --- | --- | --- |
| 第 6 节：`ModelConfig.todo_tool` 写入 `models.json` | 环境变量 `EIDOS_TODO_TOOL=off` 关闭，默认开启 | `ModelConfig` 禁止额外字段，新增字段会写进每个模型的 `models.json`，旧版本读取会失败；它还会改变所有模型的连接指纹。按模型的默认值等评测有数据后再加 |
| 第 3.2 节：Schema 越界返回 `todo_items_invalid` | Schema 越界沿用通用的 `invalid_arguments`；空白或控制字符返回 `todo_items_invalid` | 参数先经过统一的 JSON Schema 校验 |
| 第 3.2 节：`todo_unavailable_in_plan_mode` | 未实现 | Plan Run 不注册该工具，调用会被 Dispatcher 当作不可用工具拒绝 |
| 第 3.3 节：相同清单返回 `todo_unchanged` | 未实现，总是返回 `ok` | 工具适配器不读取上一版；相同清单在界面上没有变化 |
| 第 5.2 节：调用不在投影历史中时注入 `current-todos` | 只在调用被压缩进摘要时注入 | 实现只检查压缩摘要的来源条目，其他裁剪路径没有单独检测 |
| 第 3.5 节：顶层执行 Run 含渠道 | 渠道消息发起的 Run 不提供 | 渠道发送者看不到托盘，工具说明要求不在回复中重复清单，会让他们看不到任何进度 |
| 第 5.2 节：上一 Run 结束时有未完成项即注入 `previous-todos` | 只接续停止、取消、失败或中断的 Run | 与托盘一致：Run 成功结束即视为清单关闭，避免下一个无关请求带着旧步骤 |
| 第 8.4 节：删除的步骤淡出 | 淡出的步骤放在它在旧版中前一个保留步骤之后 | 按旧位置插回会夹在新步骤中间，顺序看起来错乱 |

验证范围与未覆盖项见 [当前限制](../current/limitations.md)。

返回 [设计目录](README.md)。
