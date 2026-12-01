# 步骤清单

模型在普通执行中用 `update_todos` 写出步骤清单，Desktop 在输入框上方的托盘里展示进度。托盘是唯一展示进度的地方，Feed 不显示任何步骤信息。清单是模型自己的进度声明：界面照原样展示，不推断、不纠正，打勾也不能证明工作已经完成。设计过程见 [步骤清单详细设计](../../design/todo-progress-design.md)。

## 工具与数据

| 项 | 当前行为 |
| --- | --- |
| 参数 | `items`：1～12 个 `{ content, status }`，每次传完整清单并整表替换。`status` 为 `pending`、`in_progress` 或 `completed` |
| 文字 | 去掉首尾空白，内部空白（包括换行）合并为一个空格，长度 1～200 字符，不能包含控制字符 |
| 执行顺序 | 不校验。多个步骤同时进行中、没有进行中的步骤、后面的步骤先完成、已完成的步骤退回，都照原样接受 |
| 错误 | 超出 Schema 的参数沿用通用的 `invalid_arguments`；空白或控制字符返回 `todo_items_invalid`。失败的调用不改变当前清单 |
| 给模型的结果 | 只有一行，例如 `Steps updated: 2/5 completed.`；`data` 为空，不回显清单 |
| 执行类别 | `sideEffect=none`、可并行、无需审批，取消策略为 `cancel_safe` |
| 当前清单 | 某个 Run 中最后一次成功调用的结果，按模型步骤和批内顺序取最新。没有单独的表，不改 Schema |
| 来源核验 | 只承认 `builtin` / `eidos.todos` 来源的调用 |

工具只提供给在 Desktop 中查看的顶层执行 Run，包括目标续跑和定时任务的 Run。Plan Run、子 Agent、团队成员和渠道消息发起的 Run 不提供；渠道发送者看不到托盘，工具说明中“用户能看到清单”对他们不成立。设置 `EIDOS_TODO_TOOL=off`（也接受 `0`、`false`、`no`）后，新 Run 不再注入工具和指令层；默认开启。

实现入口：[domain/todos.py](../../../runtime/eidos_runtime/domain/todos.py)、[tools/todos.py](../../../runtime/eidos_runtime/tools/todos.py)、[persistence/todos.py](../../../runtime/eidos_runtime/persistence/todos.py)。

## 模型上下文

- 工具可用时注入 `todo-policy` 指令层：三步以上的任务、一次多个请求或用户要求时使用；顺序只是计划，可以不按序做、随时修改；保留已完成步骤；结束前发送最终状态，没完成的步骤在回答里说明。
- 新 Run 写出自己的清单之前，如果上一个已开始的 Run 停止、取消、失败或中断，且留下了未完成步骤，Runtime 在上下文末尾注入 `previous-todos`。上一个 Run 成功结束时，它的清单视为关闭，即使没有勾完，与托盘淡出的规则一致。Fork 后的第一个 Run 按同一规则读取继承历史中最后一个 Run 的清单。
- 当前清单对应的调用已被压缩进摘要时，Runtime 在上下文末尾注入 `current-todos`。
- 两种上下文段都标注为模型进度声明、未经验证，并放在对话历史之后，不改写前缀缓存。
- 压缩摘要的 `next_actions` 取当前 Run 清单的前 4 个未完成步骤；清单已全部勾完时为空，不再回退。当前 Run 没有清单时沿用原有的关键词规则。
- 执行 Run 绑定已确认的计划时，`referenced-plan` 末尾提示模型先把实施步骤写成 `update_todos`。

## 协议

- 不新增方法和通知。实时更新沿用 `item/completed` 通知中的 `toolCall.resultJson`。
- `session/read` 的首页响应增加可选的 `currentTodoList`，描述 Session 最新一个已开始 Run 的当前清单；带 `beforeItemId` 的翻页响应不含该字段。它覆盖长 Run 中最近一次调用不在已加载页里的情况，也让重新打开 Session 时能看到上次停下的位置。
- TypeScript 类型和校验器由 [generate-todo-contracts.mjs](../../../scripts/generate-todo-contracts.mjs) 生成；双端共享样例见 [todos-v1.json](../../../protocol/fixtures/todos-v1.json)。

## 界面

托盘停靠在输入框上方，顺序为排队消息、目标、步骤、输入框。

- **收起行**（默认）：状态图标、摘要文字、分段进度、已完成数 / 总数、箭头。整行是一个按钮，点击展开完整清单，不能编辑。展开状态按 Session 保存在当前窗口的内存中。
- **摘要文字**：Run 停止、失败或中断时显示“停在 X”；否则取清单中第一个进行中的步骤，还有其他进行中的步骤时加“+N”；没有进行中的步骤时取第一个待开始的步骤，降为常规字重；全部完成时显示“全部完成”。每条摘要至少停留 1.2 秒，连续更新只显示最新一次。
- **状态图标**：进行中的步骤只显示圆环，不加中心点；淡色圆环上有一段亮弧顺时针绕行，与实时活动行的节奏相同；收起行和列表中的所有进行中图标同步转动。等待审批或回答时停下，显示完整圆环；系统开启减少动态效果时也不转动。
- **分段进度**：8 步以内每步一段，按位置着色，不按序完成时就是不连续的分段；超过 8 步改为一条连续进度条。托盘窄于 320px 时隐藏分段，只保留数字。
- **计划变化**：按步骤文字对应新旧两版。保留的步骤原地切换状态，新增的淡入，删除的在原来的前一步之后淡出。
- **显示时机**：最新的 Run 写出清单后出现；等待审批或回答时临时收起；Run 成功结束后淡出，即使模型没有勾完；Run 停止、失败或中断且有未完成步骤时保留，原来进行中的步骤显示为已中断，直到下一个 Run 开始。
- **Feed**：`update_todos` 的成功和失败调用都不显示。

实现入口：[todo-progress.ts](../../../desktop/renderer/src/todo-progress.ts)、[TodoTray.tsx](../../../desktop/renderer/src/components/todos/TodoTray.tsx)、[todos.css](../../../desktop/renderer/src/components/todos/todos.css)。

## 验证入口

- Runtime：`uv run --locked pytest runtime/tests/test_todos.py`
- Renderer 纯逻辑：`pnpm exec tsc -p tsconfig.renderer-test.json && node --test dist/renderer-test/renderer/src/todo-progress.test.js`
- Renderer 行为：`pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/todos/TodoTray.behavior.test.tsx`
- Main ↔ Runtime：`pnpm build:main && node --test dist/main/runtime-client-todos.test.js`。该测试用 `EIDOS_FAKE_MODEL=todos` 的脚本模型经过真实 stdio 调用工具。

返回 [当前功能说明](README.md)。
