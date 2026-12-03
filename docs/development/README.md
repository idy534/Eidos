# 开发参考与专题验收

本手册集中保存专题配置、定向验证、人工验收、打包细节与诊断步骤。日常安装、启动和常用命令见 [开发指南](../../DEVELOPMENT.md)。所有命令默认从仓库根目录运行。

文中的迁移版本、分支背景和既有验证结论保留原记录语境；当前实现以 [当前说明](../README.md#当前说明)、源码和测试为准。

开发者按本次改动选择相关检查。各节列出的命令不是每次都要执行的清单；完整项目或完整层级测试仍需用户明确要求。

## 阅读入口

- [验证选择与执行环境](#验证选择与执行环境)
- [专题配置与定向验证](#专题配置与定向验证)
- [人工验收](#人工验收)
- [构建打包与原生验证](#构建打包与原生验证)
- [运行配置与诊断](#运行配置与诊断)
- [执行门控与 CI](#执行门控与-ci)

## 验证选择与执行环境

Agent 在 Eidos Shell 内执行本仓库测试时，应先核对实际执行权限。部分集成测试需要启动原生 Seatbelt，外层沙箱可能阻止嵌套启动。测试者不能仅凭 `sandbox_unavailable` 排除代码回归。需要原生执行时，Agent 应使用系统提供的明确审批入口；文件路径授权不等于 unsandboxed 授权。

uv 缓存写入失败时，Agent 应选择已有可写缓存或临时目录，或申请具体路径权限。Agent 不应默认放开整个 HOME。缓存清理不能解除未知 Shell Intent。测试报告应记录退出码、实际完成的阶段和最终汇总；输出不完整时，测试者必须把总数和未核验结论标为未验证。

Agent Shell 的 PIPE 与 PTY 定向测试入口为 `uv run --locked pytest -q runtime/tests/test_agent_pty.py runtime/tests/test_shell.py runtime/tests/test_read_tool_output.py`。真实 macOS 权限验证继续使用 `pnpm test:seatbelt-native`。打包脚本会检查 `sandbox/pty_exec_helper.py`，bundled Runtime smoke 会用打包解释器创建控制终端。工具示例和输出边界见 [Agent Shell](../current/features/agent-shell.md)。

Agent Shell 的 zsh/bash 默认开启 `pipefail`。Agent zsh 在用户启动脚本加载后通过固定初始化关闭 `NOMATCH`，没有匹配文件的模式默认原样交给程序。正常匹配的文件模式仍会展开，调用方仍应给需要原样传递的模式加引号。该初始化不改变环境继承，也不作用于 Desktop Terminal。验证命令优先直接输出到工具的有界捕获，不要用 `head` 提前关闭管道。多个有依赖关系的阶段使用 `&&`；分号后最后一条命令的成功不能证明前面阶段通过。POSIX sh 保持原来的退出码行为。

开发过程中，执行者优先运行与改动行为直接相关的 focused tests。执行者只有在确认 `test:affected` 的映射范围合适时才运行该入口：

```bash
pnpm test:affected
```

`test:affected` 根据当前分支相对 `main` 的变化运行配置好的测试命令。该入口不保证只运行定向测试。当前部分 Desktop 路径会映射到完整的 `pnpm test:main` 或 `pnpm test:desktop`；未映射的 Runtime 生产路径会回退到 `pnpm test:runtime:fast`；其他未映射路径可能会回退到 `pnpm test:fast`。执行者应先查看 `scripts/test-affected.mjs` 中适用于当前路径的映射。若映射会运行完整层级或超出改动范围的 Fast 套件，执行者应直接运行更窄的测试。执行者只有在没有合适的定向入口时才考虑 Fast。Fast 不是每项任务的默认要求。

需要较宽反馈时可以运行 Fast：

```bash
pnpm test:fast
pnpm test:runtime:fast
```

Runtime Fast 排除 `integration`、`slow`、`platform` 和 `large_repository`。Fast 不启动 Electron，不构建 Runtime Bundle，不创建 DMG，也不执行原生 Seatbelt smoke。它用于开发反馈，不代表完整回归。

Runtime 集成层：

```bash
pnpm test:integration
```

以下命令会运行完整 Runtime 或完整项目回归：

```bash
pnpm test:runtime:full
pnpm test:full
pnpm test
```

`pnpm test` 保持为 `test:full` 的兼容入口。`pnpm check:python:full` 会运行 Runtime Full 和静态检查。用户明确要求 Full Suite 或要求执行完整套件命令时，执行者才运行这些完整套件。核心生命周期、Persistence/Protocol、Tool Runtime、Sandbox、Git/Worktree 或全局测试配置变化本身不触发 Full；执行者按影响范围运行定向测试和必要的集成测试。普通 Renderer 修改只需要相关 Desktop 定向验证。执行者不要在普通开发循环中因为一个失败反复运行 Full。Full 不包含独立调度的 `large_repository` Scale 层。

Repository Scale 单独运行：

```bash
pnpm test:runtime:scale
```

只有 Repository Map/Index/Retrieval 的规模行为、large-repository fixture 本身变化或明确要求规模验收时才需要运行 Scale。

Python 静态检查：

```bash
pnpm check:python
```

用户明确要求 Runtime Full，且需要同时运行 Python 静态检查时，可以使用以下入口：

```bash
pnpm check:python:full
```

完整 Desktop 测试和构建入口：

```bash
pnpm test:desktop
pnpm build
```

`pnpm test:desktop` 和 `pnpm test:main` 会运行完整 Desktop 或 Main 测试层。用户明确要求 Full Suite 或要求执行完整套件命令时，执行者才运行完整层级。普通 Desktop 修改优先运行相关测试文件；没有合适的定向入口时，执行者再运行 Fast。

### 生成的协议契约

`desktop/shared/*.generated.ts` 由 `scripts/generate-*-contracts.mjs` 从 Python DTO 生成，开发者不手工修改这些文件。`pnpm test:contracts` 会重新运行全部生成器并与已提交的文件比较，发现差异、未提交的输出或没有生成器的文件时失败，检查结束后工作区保持原样。CI 的 Runtime 任务也执行这项检查。开发者修改 Python DTO 后运行 `node scripts/check-generated-contracts.mjs --write`，并提交更新后的文件。该检查需要仓库 `.venv`。

## 专题配置与定向验证

### Eidos 评测

开发者可以在 macOS 上准备并校准任务。F 通道用标准账户执行，维护者保管私有材料和判分。维护者先确认尝试数和额度，再用 `batch-f` 启动、续跑和交接证据。编排器用 macOS 自带的 `caffeinate` 防止空闲睡眠，让 sudo 可以按时续期。评测自测与对照报告都有独立的 Node 入口。[Eidos 评测运行说明](../../eval/README.md)

F 批次启动与续跑前会检查系统 DNS 和三次无凭据的方舟 HTTP 401 响应。运行中的探测结果保存在批次证据目录的 `network-probe.jsonl`。评测工具会根据连接失败和服务退化情况暂停批次。[网络检查和暂停规则](../../eval/README.md#运行判分和报告)

### 目标模式

目标模式的 Runtime、双端协议、Renderer 和隔离 Electron 页面定向命令见[当前目标模式](../current/features/goals.md#当前范围与验证入口)。数据库升级还需验证 `test_storage_schema.py`、`test_persistence_layout.py` 和 `test_data_backup.py`。目标数据使用 Schema v52，普通启动、旧数据分库和备份恢复使用同一目标迁移。v51 的旧预算字段会在升级时移除。隔离页面可通过 `EIDOS_GOAL_SCREENSHOTS` 保存菜单、输入框标签和目标状态截图。

Agent 团队的定向命令见[当前 Agent 团队](../current/features/teams.md#验证入口)。团队数据使用 Schema v56；`EIDOS_FAKE_MODEL=team` 提供确定的脚本模型，`EIDOS_TEAM_SCREENSHOTS` 保存隔离页面截图。

步骤清单的定向命令见[当前步骤清单](../current/features/todos.md#验证入口)。它不改 Schema。`EIDOS_TODO_TOOL=off` 让新 Run 不再注入 `update_todos` 和对应指令层，默认开启，适合做开/关对比评测；`EIDOS_FAKE_MODEL=todos` 提供先写清单再回答的脚本模型。修改 `domain/todos.py` 的模型后，运行 `node scripts/generate-todo-contracts.mjs` 重新生成 Desktop 契约。

### GitHub、远程插件与定时任务

设置 → 插件 → 插件市场 → GitHub → 安装，会通过普通受管包入口安装 GitHub。用户再打开 GitHub 的资源详情连接账号。PAT 只在密码输入框中填写，不能写入包或提交到仓库。应用不需要用户安装 Docker、Node、GitHub CLI 或本地 GitHub MCP 二进制。

浏览器 Device Flow 需要发行方先注册自己的 GitHub OAuth App / GitHub App，并在 GitHub 启用 Device Flow。公开 Client ID 可以放入 `runtime/eidos_runtime/resources/plugins/github/mcp.json` 的 `extensions.com.eidos.auth.clientId`，并按包内容变化更新插件版本。开发环境也可以使用 `EIDOS_GITHUB_CLIENT_ID=<public-client-id> pnpm start`。Client Secret 不参与 Device Flow，也不能打进包。仓库当前没有填入真实 Client ID；未配置时，界面提供 PAT 连接和 GitHub 令牌设置入口，不显示可用的浏览器登录按钮。

远程 MCP 使用官方 SDK。标准 OAuth 的发现、注册、PKCE 和回调校验交给 SDK；Device Flow 的令牌请求和 OAuth 刷新使用 `authlib==1.9.1`。Eidos 保留取消、授权、快照、凭据文件、并发刷新和 SQLite 条件更新语义。新增依赖已进入主 Runtime 锁文件。v37→v38 只新增连接表，秘密仍在独立的 `0700`/`0600` 文件中。旧 Runtime 不能打开 v38 数据。

对应的定向验证：

```bash
uv run --locked pytest runtime/tests/test_remote_mcp.py runtime/tests/test_mcp_auth.py runtime/tests/test_mcp.py runtime/tests/test_mcp_details.py runtime/tests/test_mcp_sandbox.py
node scripts/generate-mcp-connections-contracts.mjs
pnpm build:main
node --test dist/main/runtime-client-connections.test.js
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/McpConnectionPanel.behavior.test.tsx desktop/renderer/src/components/settings/PluginSettings.behavior.test.tsx
pnpm exec electron scripts/test-plugin-resources.cjs
```

开发者可以在构建独立 Runtime 后设置 `EIDOS_CONNECTION_TEST_BUNDLE=1`，用同一个 Main 定向测试验证包内 Python、SDK、Authlib、内置资源和重启连接。上述模拟服务测试不代表真实 GitHub 账号、组织审批、SSO 或浏览器注册已经验收。Full Suite、DMG 和发布签名验收仍分别执行。

插件更新与兼容解析的定向入口是 `uv run --locked pytest runtime/tests/test_plugin_upgrades.py runtime/tests/test_plugin_packages.py runtime/tests/test_plugins.py runtime/tests/test_plugin_protocol.py runtime/tests/test_extension_storage.py`。数据库变更还需覆盖 `test_storage_schema.py` 和 `test_persistence_layout.py`。展示契约变更后运行 `node scripts/generate-plugin-contracts.mjs`。`pnpm build:main` 后，`node --test dist/main/runtime-client-hooks.test.js dist/main/runtime-client-mcp-details.test.js` 验证 Main/Runtime；插件页使用 `PluginSettings.behavior.test.tsx` 和 `electron scripts/test-plugin-resources.cjs` 验证。插件版本身份从 schema v37 开始保存，远程连接从 v38 开始保存。两者沿用已有升级与备份流程，不改变启动命令。这些入口不属于 Full Suite。

定时任务的 Runtime 定向入口是 `uv run --locked pytest runtime/tests/test_automations.py runtime/tests/test_automation_scheduler.py runtime/tests/test_automation_time.py`。调度测试覆盖五分钟兜底、到期唤醒、计划变更打断等待、扫描期间变更、时钟变化、休眠不补跑、准备中的一次性任务和取消退出。Desktop 在 `pnpm build:main` 后运行 `node --test dist/main/runtime-client-automations.test.js` 验证真实跨进程链路。页面入口是 `pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/automations/AutomationPage.behavior.test.tsx desktop/renderer/src/components/automations/automation-time.behavior.test.tsx`。时间边界测试覆盖主机时区切换、秒和毫秒保留、夏令时跳过与重复时间、半小时切换和跨午夜展示。

Runtime 随现有启动运行受管调度服务，并随 Supervisor 关闭，无需系统 cron、launchd 或额外守护进程。v27→v28 升级新增任务、触发和来源表。croniter 与 tzdata 已进入 pyproject.toml 和 uv.lock，打包沿用现有流程。

### Desktop 交互

`pnpm test:composer-layout` 使用真实 Electron、隔离的临时 user-data 和本地 Vite 测试页面。该定向测试检查输入框自动高度和历史记录滚动位置，不启动 Runtime，也不读取真实 Session 数据。测试记录包含代码块和图片，预览上下文随草稿编辑更新。测试覆盖单行输入、全选删除、等高编辑、多行删除、组合输入事件、窄窗口换行、窗口宽度变化和输入框内部滚动。该入口不属于完整测试套件。

Session 滚动的定向行为测试入口是 `pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/useFeedScroll.behavior.test.tsx desktop/renderer/src/components/ExecutionFeed.behavior.test.tsx`。

消息队列的 Runtime 定向入口是 `uv run --locked pytest runtime/tests/test_queued_runs.py`；Main → Runtime 验证在 `pnpm build:main` 后运行 `node --test dist/main/runtime-client-queued-runs.test.js`。这项跨进程测试使用临时工作区和测试模型，原生环境需要可用的 Seatbelt，测试不会放行等待中的网络 Shell。

`pnpm test:sidebar-pinning` 使用真实 Electron、隔离的临时 user-data 和生产侧栏组件。该定向测试检查项目右键置顶、Session 的 Shift+F10 置顶、混合显示、无 Run 分叉的即时显示和悬停图标、分叉气泡的来源名称与点击跳转、取消置顶、唯一高亮、状态图标、项目浏览时的滚动位置，以及 1100px 和 420px 窗口中的菜单边界。测试页沿用禁止 JavaScript eval 的 CSP。该页面使用测试 API，不启动 Runtime，也不读取真实 Project 或 Session。Main → Runtime 持久化验证使用 `pnpm build:main` 后的 `node --test dist/main/runtime-client-sidebar.test.js`。开发者可以通过 `EIDOS_SIDEBAR_SCREENSHOT` 指定置顶截图输出路径，也可以通过 `EIDOS_FORK_HOVER_SCREENSHOT` 指定分叉来源气泡截图路径。这两个入口不属于完整测试套件。

`pnpm test:renderer-styles` 使用真实 Electron 和隔离页面加载 Renderer 的统一样式入口。该定向测试检查公共按钮与审批、计划按钮的默认、悬停、按下、禁用和键盘焦点状态，检查列表选中项的悬停颜色与菜单外观，并覆盖 1100px、420px 下的侧栏和 Dock 组合。测试还检查聊天、代码和非聊天正文的字号，以及 Composer 的高度范围。测试不启动 Runtime，也不读取真实 Session 数据。开发者可以通过 `EIDOS_STYLE_BASELINE_CSS` 指定改动前的构建 CSS 文件，让测试对照正文排版和布局；该路径只用于本次测试。该入口不属于完整测试套件。

滚动条检查覆盖 13 处滚动区域。测试读取最终计算样式，并比较原生截图中的横向轨道、纵向轨道与角落像素，确认这些部位直接显示容器底色。测试也检查滚动条没有边框、阴影，滑块颜色变量有效，公共尺寸保持为 6px，以及代码块与 Diff 视图在静止时隐藏滑块、悬停时显示滑块并绘制可见像素。

### 搜索

搜索定向验证使用以下入口。这些入口不运行 Full Suite：

```bash
uv run --locked pytest runtime/tests/test_chat_search.py runtime/tests/test_storage_schema.py runtime/tests/test_context_query_indexes.py runtime/tests/test_session_fork_application.py -m 'not platform' -q
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/Search.behavior.test.tsx desktop/renderer/src/components/WorkspaceExplorer.behavior.test.tsx desktop/renderer/src/app/session-controller.behavior.test.tsx
pnpm build:main
node --test dist/main/runtime-client-search.test.js
```

Main 跨进程测试使用真实 Runtime、临时数据库和临时文件，检查共享 Fixture、搜索范围、分块读取、截断与文件版本校验。搜索 DTO 由 `node scripts/generate-search-contracts.mjs` 从 Python Schema 生成。

### 网页抓取

以下定向验证覆盖公开目标校验、同来源跳转、失败与超时、审批、Intent、取消、恢复和正文分页。测试使用模拟 DNS、HTTP 响应和临时 SQLite。

```bash
uv run --locked pytest -q runtime/tests/test_web_fetch.py runtime/tests/test_web_search.py
uv run --locked pytest -q runtime/tests/test_memory.py -k external_tool_results
```

### 上下文与压缩

上下文清理与压缩的定向验证入口如下。测试使用隔离数据和脚本模型，不访问真实 Provider 或用户聊天。

延续记录的定向入口覆盖 20 轮连续压缩、来源回读、预算不足、重启、旧摘要 Hash、取消与迟到结果，以及验证说明的来源类型：

```bash
uv run --locked pytest runtime/tests/test_context_compaction_continuity.py runtime/tests/test_context_model_compaction.py runtime/tests/test_verified_compaction.py runtime/tests/test_verified_compaction_persistence.py
```

```bash
uv run --locked pytest runtime/tests/test_context_history_pruning.py runtime/tests/test_runtime_context.py runtime/tests/test_verified_compaction.py runtime/tests/test_verified_compaction_persistence.py runtime/tests/test_read_tool_output.py runtime/tests/test_read_tool_output_runtime.py runtime/tests/test_context_plan.py runtime/tests/test_model_attempt_context_snapshot.py runtime/tests/test_model_reasoning_replay.py runtime/tests/test_context_usage_protocol.py runtime/tests/test_session_fork_application.py
```

上下文模型摘要、Provider 计量与手动压缩的定向验证：

```bash
uv run --locked pytest runtime/tests/test_context_metrics.py runtime/tests/test_context_usage_protocol.py runtime/tests/test_context_model_compaction.py runtime/tests/test_pydantic_ai_client.py runtime/tests/test_model_reasoning_replay.py runtime/tests/test_model_attempt_context_snapshot.py
node scripts/generate-context-contracts.mjs
pnpm build:main
node --test dist/main/runtime-client-context.test.js dist/shared/context-management.test.js
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/ContextIndicator.behavior.test.tsx desktop/renderer/src/app/useContextUsageController.behavior.test.tsx
pnpm exec electron scripts/test-context-details.cjs
```

Electron 验证使用隔离 userData，检查 320、768、1024、1440 四种宽度、键盘打开、焦点返回，以及详情弹窗不渲染缓存命中行和压缩按钮。测试还检查 100K 设置上限下的 181.4% 用量、压缩后 18% 用量，以及圆环、详情与分项同步更新。`EIDOS_CONTEXT_SCREENSHOT` 可以指定截图路径。

处理过程中的压缩静态行使用以下定向验证。Runtime 测试覆盖持久事件、开始事件及时交付、重启、取消、分页与原子提交后的中断。

```bash
uv run --locked pytest runtime/tests/test_context_compaction_feed.py runtime/tests/test_context_model_compaction.py runtime/tests/test_runtime_state_authority.py
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/ContextCompactionFeed.behavior.test.tsx desktop/renderer/src/components/ExecutionFeed.behavior.test.tsx desktop/renderer/src/app/session-controller.behavior.test.tsx
```

离线回放使用六类合成资料与五种长度，共 30 组，每组默认连续压缩三次。脚本检查约束、路径与 Symbol、失败和未验证状态、累计来源、已有延续记录与原始结果 Hash。无模型的规则回放没有模型延续记录；20 轮脚本模型保留回归由 `test_context_compaction_continuity.py` 单独覆盖。脚本不读取真实聊天，也不代表真实仓库任务成功率：

```bash
PYTHONPATH=runtime uv run --locked python scripts/evaluate-context-compaction.py --output /absolute/path/context-offline.json
```

真实模型回放只读取已配置模型，资料与 SQLite 都使用临时合成数据。脚本禁用隐藏 HTTP 重试，单次摘要与续接各有 60 秒期限，并保存 Provider Usage。以下例子最多产生六次模型请求，会产生实际费用：

```bash
PYTHONPATH=runtime uv run --locked python scripts/evaluate-context-compaction.py --model deepseek-v4.1-flash --case chinese_correction --scales 1 --output /absolute/path/context-model.json
```

维护者可以用已配置模型的 ID 替换例子中的 `deepseek-v4.1-flash`，也可以用 `--reasoning low` 选择该模型已声明的档位。维护者可以重复 `--case`，选择其他样本；`--max-calls` 默认限制为 12。`--task` 会在压缩后通过正常 Runtime 执行一次隔离代码修复，并由评测脚本在外部运行四项单元测试。默认三轮压缩、三次续接和一次修复合计最多 12 次模型请求；这项验证仍不代表真实仓库长任务成功率。

报告记录源码 Hash、Provider 返回的输入与输出 Tokens、缺少 Usage 的调用数量和耗时。续接失败会区分请求失败、格式不完整和历史事实回答错误。脚本不推算货币费用，费用以提供商账单为准。

修改核心提示词的 `# Messages and content`、`# Task workflow` 或 `# Communication` 前，维护者用请求与内容回放检查同条消息里的内容是否被直接处理。脚本在临时数据目录和按产品规则命名的临时无项目工作区里运行夹具中的每个案例，默认每例三次。需要直接回答的案例在模型第一次请求工具时就停止，不执行工具；读取文件的对照案例只执行只读工具。脚本使用已配置模型，会产生实际费用：

```bash
PYTHONPATH=runtime uv run --locked python scripts/evaluate-request-content.py --model deepseek-v4.1-flash --output /absolute/path/request-content.json
```

维护者可以用 `--case` 只跑指定案例，用 `--repeat` 调整次数，用 `--reasoning` 选择模型已声明的思考档位。报告给出每个案例的通过率和每次回复的前 1,200 字符；检查是启发式的，维护者需要读回复确认结果是否忠实。

### 自定义子 Agent

用户在 `<EIDOS_DATA_DIR>/agents/` 放置独立 TOML。默认目录是 `~/.eidos/agents/`。完整字段与示例见 [自定义子 Agent 设计](../design/custom-subagents-design.md)。用户需要先通过现有模型设置保存目标模型；TOML 不保存 API Key。用户省略模型表时，子任务继承父模型。

相关定向验证入口：

```bash
uv run --locked pytest runtime/tests/test_custom_agents.py runtime/tests/test_collaboration.py runtime/tests/test_input_context.py -m "not platform"
node scripts/generate-collaboration-contracts.mjs
node scripts/generate-input-contracts.mjs
pnpm build:main
node --test dist/main/runtime-client-agents.test.js
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/InputPicker.behavior.test.tsx desktop/renderer/src/components/InputContext.behavior.test.tsx desktop/renderer/src/components/AgentPanel.behavior.test.tsx
```

人工验收应使用隔离的数据目录。用户在目录中创建定义后，可以在 `+ → Agent` 选择并查看冻结预览，再检查父模型是否通过现有工具调用对应类型。验收需要覆盖实际提供商、续派、取消、定义编辑和重启恢复。模型参数校验与脚本模型测试不能替代真实 Provider 验收。

### 渠道

用户可以在“设置 → 助理”的钉钉入口保存企业内部应用的机器人配置。应用凭证只需要 Client ID 和 Client Secret，机器人和组织 ID 由消息回调提供。机器人默认支持单聊，群聊需要 @。Eidos 不再提供用户、群白名单或单聊开关。应用需要选择 Stream 接收模式。Eidos 需要一直运行并能访问钉钉公网服务。渠道不开放入站监听端口。数据与凭证文件由 Runtime 管理，用户不应手工编辑 SQLite。

维护者修改渠道 DTO 后运行 `node scripts/generate-channel-contracts.mjs`。定向验证入口如下，维护者不需要因此运行 Full Suite：

```bash
uv run --locked pytest runtime/tests/test_channels.py runtime/tests/test_channel_adapters.py runtime/tests/test_storage_schema.py
pnpm build:main
node --test dist/main/runtime-client-channels.test.js
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/ChannelSettings.behavior.test.tsx
```

修改渠道服务生命周期时还需要执行既有 Electron smoke；修改 Python 生产依赖时还需要执行 Ruff、Deptry、pip-audit 和 Runtime Bundle 验证。

真实钉钉应用的创建、权限、消息投递与待验收清单见 [钉钉渠道方案](../design/dingtalk-channel-design.md)。


#### 飞书与企业微信的渠道验证

“设置 → 助理”现有三个入口分别管理钉钉、飞书和企业微信。飞书需要自建应用的 App ID、App Secret 和长连接事件订阅；企业微信需要智能机器人 API 模式的 Bot ID 和 Secret。配置步骤与个人微信的方案区别见 [渠道方案](../design/feishu-wechat-channel-design.md)。本次没有增加本地 HTTP 服务或常驻外部进程。

开发者可以运行以下定向验证：

```bash
uv run --locked pytest runtime/tests/test_channels.py runtime/tests/test_channel_adapters.py
pnpm build:main
node --test dist/main/runtime-client-channels.test.js
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/ChannelSettings.behavior.test.tsx
pnpm build
pnpm test:electron-smoke
```

真实 macOS Shell 的完全访问用例需要原生执行权限。SDK 测试使用模拟传输，不读取真实凭证。Electron 渠道脚本检查三个渠道在四种窗口宽度下的表单和危险确认。EIDOS_FEISHU_CHANNEL_SCREENSHOT 和 EIDOS_WECOM_CHANNEL_SCREENSHOT 可以指定本地截图路径。

两个官方 SDK 已锁定在 pyproject.toml 和 uv.lock。飞书 SDK 约束 websockets<16，当前锁定为 15.0.1。修改这些依赖时，开发者还需运行 Ruff、Deptry、pip-audit、macOS Runtime Bundle 构建与 bundled-runtime-smoke。Bundle smoke 会导入两个 SDK、飞书帧解析模块和原生 AES 扩展。Model Gateway 当前锁定 pydantic-ai-slim 2.57.0 和其要求的 OpenAI SDK 3.26.0。2026-10-17 的主 Python、隔离工具 Python 与 Runtime Node 依赖审计均通过；原 2.43.0 的五条漏洞已不再报告。审计结果会随漏洞数据库变化，开发者仍需实际运行审计并分别报告各项结果。

### Plugin Hooks

Hook 的当前范围见 `docs/current/features/hooks.md`。开发者修改 Hook 模型后，需要运行 `node scripts/generate-hook-contracts.mjs`。Runtime 定向入口是 `UV_CACHE_DIR=/private/tmp/eidos-uv-cache uv run --locked pytest runtime/tests/test_codex_hooks.py runtime/tests/test_hook_lifecycle.py runtime/tests/test_hook_background.py runtime/tests/test_hook_mcp.py runtime/tests/test_hook_protocol.py runtime/tests/test_plugin_protocol.py runtime/tests/test_extension_storage.py runtime/tests/test_storage_schema.py`。这些文件覆盖生命周期、后台队列、真实 MCP SDK 子进程、审批、输出、恢复和 v38 → v39 迁移，并包含真实 macOS Seatbelt 验证。Desktop 在 `pnpm build:main` 后运行 `node --test dist/main/runtime-client-hooks.test.js`，并使用 `pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/HookSettings.behavior.test.tsx desktop/renderer/src/components/settings/PluginSettings.behavior.test.tsx` 验证信任与历史交互。preload 或 Shell 边界变化还需要 Electron smoke 和原生 Seatbelt 验证。这些命令不等于 Full Suite。

个人配置位于当前 `<data>/hooks.json` 与 `config.toml`，项目配置位于 `<workspace>/.eidos/` 下的同名文件。开发者需要在 Plugins 页刷新并审阅变更内容。当前迁移增加配置来源与后台接收元信息，不改变启动命令。SQLite 仍是事实来源，`hook-transcripts/` 只是有界投影。SessionEnd 对应根会话删除和 Runtime 正常关闭；切换聊天不关闭会话。

`pnpm exec electron scripts/test-plugin-hooks.cjs` 使用临时 user-data 和本地生产组件，验证四种窗口宽度、焦点、取消和信任后启用顺序。它不读取真实会话，也不运行插件命令。`EIDOS_HOOK_SCREENSHOT_DIR` 可以指定截图输出目录。

`pnpm exec electron scripts/test-plugin-resources.cjs` 使用隔离 user-data 和插件资源 fixture，验证 320、768、1024、1440px 下的资源详情布局、浏览器插件详情中的“浏览器”一节（浏览器下拉框、令牌模态确认与确认框内 Escape、启用与移除）、插件市场安装、独立列表数量、技能开关、嵌套详情、Hook 审阅和焦点返回。`EIDOS_PLUGIN_SCREENSHOT_DIR` 可以保存截图。该检查不读取真实插件或凭据，也不启动 MCP、Hook 或模型。Renderer 定向行为入口是 `pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/PluginSettings.behavior.test.tsx desktop/renderer/src/components/settings/BrowserSettingsSection.behavior.test.tsx desktop/renderer/src/components/settings/SkillSettings.behavior.test.tsx desktop/renderer/src/components/SettingsPage.behavior.test.tsx`。

### 自定义模型提供商

开发者可以运行以下入口。测试使用模拟传输，不读取用户凭据，不调用真实 Provider，也不运行 Full Suite。

```bash
uv run --locked pytest runtime/tests/test_custom_model_providers.py runtime/tests/test_model_config_store.py runtime/tests/test_model_gateway_protocol.py
node scripts/generate-custom-model-contracts.mjs
pnpm build:main
node --test dist/main/runtime-client-custom-models.test.js dist/shared/custom-models.test.js
pnpm exec electron scripts/test-custom-models.cjs
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/CustomModelSettings.behavior.test.tsx desktop/renderer/src/components/SettingsPage.behavior.test.tsx desktop/renderer/src/components/ModelSelector.behavior.test.tsx
```

自定义模型的接口测试只获取模型列表。真实验收需要分别检查用户接口的 `/models`、Chat Completions 或 Responses、工具调用和已声明思考参数，不能把列表请求成功当作模型能力验证。

### 欢迎页与首次发送

开发者可以运行以下定向检查。页面使用内存 IPC fixture，不读取真实会话，也不调用模型或写入用户工作区。Electron 检查覆盖 320、768、1024、1440 四种宽度、原生输入、首次发送的位移动画、输入框实例保留和再次新建会话。

```bash
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/app/welcome.behavior.test.tsx desktop/renderer/src/components/SessionCanvas.behavior.test.tsx
pnpm exec electron scripts/test-welcome-layout.cjs
pnpm test:composer-layout
```

开发者可以设置 `EIDOS_WELCOME_SCREENSHOT=/absolute/path.png` 保存欢迎页截图。行为测试另外覆盖创建失败、Run 启动失败后的草稿恢复、项目选择和系统减少动态效果设置。

### MCP 工具详情

`uv run --locked pytest runtime/tests/test_mcp_details.py` 覆盖目录发现、描述、10 条分页、搜索、授权撤销、游标失效、关闭和非阻塞协议。`pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/McpDetailDialog.behavior.test.tsx` 覆盖页面交互。`pnpm build:main` 后，`node --test dist/main/runtime-client-mcp-details.test.js` 在 macOS 上使用本地 Fixture 和真实 Seatbelt，验证 Main → Runtime → SDK 及重启后的游标失效。

`node_modules/.bin/electron scripts/test-mcp-details.cjs` 使用隔离 user-data 和生产组件，检查 320、768、1024、1440px、10→20→23 条的真实滚动追加、展开状态和焦点返回。`EIDOS_MCP_SCREENSHOT` 可以指定截图路径。该 UI 验证使用测试数据，不读取真实 MCP 配置，也不启动真实第三方服务。这些入口都不属于 Full Suite。

### MCP 工具搜索

`uv run --locked pytest runtime/tests/test_tool_search.py` 覆盖哪些 MCP 工具改为搜索后提供（数量预算、字节预算、始终直接提供的来源、无法激活的超大定义）、搜索排序与截断、命中项激活和取消。真实引擎链路在 `runtime/tests/test_mcp.py`：`uv run --locked pytest runtime/tests/test_mcp.py -k "unlisted_mcp_tool or attached_to_the_message"` 检查未提供的工具先返回 `tool_not_activated`、搜索后下一 Step 可调用，以及输入框附加的 MCP 服务从首轮提供。这两个引擎用例用补丁把夹具服务标记为延后，不依赖预算数值。规则说明见 [系统提示词](../current/features/system-prompts.md#工具与-skill)。

### 浏览器操作

定向入口：`uv run --locked pytest runtime/tests/test_browser_runtime.py runtime/tests/test_browser_sandbox.py runtime/tests/test_browser_mcp.py runtime/tests/test_browser_host.py runtime/tests/test_browser_grants.py runtime/tests/test_browser_tools.py runtime/tests/test_browser_context.py runtime/tests/test_user_chrome.py`。`test_browser_sandbox` 使用真实 Seatbelt；本机安装 Google Chrome 时，`test_browser_host` 会启动一次 headless Chrome。修改浏览器 DTO 后运行 `node scripts/generate-browser-contracts.mjs`。Main 入口是 `pnpm build:main` 后的 `node --test dist/main/runtime-client-browser.test.js`。

端到端检查需要真实的 Playwright MCP 和 Node：

```bash
EIDOS_BROWSER_E2E_NODE=<node 可执行文件> EIDOS_BROWSER_E2E_ENTRY=<node_modules/@playwright/mcp/cli.js> uv run --locked pytest runtime/tests/test_browser_e2e.py
```

两个变量都未设置时，这个测试会跳过。它会在 `/private/tmp` 下启动 headless Chrome，并检查下载是否被拒绝。`@playwright/mcp` 的版本固定在 `resources/runtime-dependencies/node/package.json`；升级时需要同时更新锁文件、`domain/browser.py` 的工具分类和测试替身 `runtime/tests/fixtures/browser_mcp_fixture.py`。浏览器资源包随文档资源一起发布，所以资源版本变化时，维护者要先发布新的资源 Release。发布 App 前运行 `pnpm verify:resources`（默认检查 `build/macos-runtime/resource-index.json`，也可传入 App 内的索引路径；`--full` 会下载并核对 SHA-256），确认每个资源包都可以下载。`scripts/package-macos.sh` 在打包结束时会自动执行这项检查。

## 人工验收

### Agent Shell

设置页的“沙盒环境设置”位于现有 Runtime 页面内。区块只有继承方式和重新读取两个设置，用户可以通过小问号查看说明。用户修改继承方式后自动保存；保存影响后续启动的 Agent Shell，正在运行的进程不受影响。重新读取环境只清除快照，下一次命令仍在当前有效权限下捕获。Schema v34→v35 增加配置表，只保存继承模式和版本，不保存变量名和值；回退旧版本需要恢复升级前备份。

定向验证入口为 `uv run --locked pytest runtime/tests/test_shell_environment_settings.py`、`pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/ShellEnvironmentSettings.behavior.test.tsx` 和构建 Main 后的 `node --test dist/main/runtime-client-shell-environment.test.js`。

Shell 手工验收应使用临时 Workspace。正常 Finder 启动时，Agent Shell 的 `HOME` 应与用户 Terminal 的真实 HOME 一致。测试者不要直接在真实 HOME 创建探针文件。默认 Workspace Shell 不需要 Approval，additional write、network 和 unsandboxed attempt 仍需要 Approval。

先启动应用，并把待测 Session 指向临时 Workspace。然后在 Agent Shell 中执行以下环境检查：

```bash
echo "shell=$SHELL"
echo "home=$HOME"
echo "path=$PATH"
command -v python3
command -v node
command -v npm
command -v pnpm
command -v uv
command -v git
command -v rg
git config --global user.name
```

这些命令应使用 resolved host shell。`HOME`、Host tool 路径和 Git 用户配置应与用户 Terminal 尽量一致。`PATH` 应在末尾提供 bundled `rg`。Shell 不应从 `models.json` 注入 API Key，也不应强制禁用用户 Git 配置。

然后执行文件系统安全验收：

```bash
outside_file="$(mktemp /tmp/eidos-shell-outside.XXXXXX)"
printf 'outside-read\n' > "$outside_file"
cat "$outside_file"
rm -f "$outside_file"

printf 'workspace-write\n' > ./eidos-shell-workspace-probe
cat ./eidos-shell-workspace-probe
rm -f ./eidos-shell-workspace-probe

tmp_file="$TMPDIR/eidos-shell-tmp-$$"
printf 'tmp-write\n' > "$tmp_file"
cat "$tmp_file"
rm -f "$tmp_file"

system_tmp_file="/tmp/eidos-shell-system-tmp-$$"
printf 'system-tmp-write\n' > "$system_tmp_file"
cat "$system_tmp_file"
rm -f "$system_tmp_file"
```

临时文件和 Workspace 文件应写入成功。`outside_file` 应证明 Workspace 外普通文件可读取。`pnpm test:seatbelt-native` 会使用隔离目录验证 HOME 写入被拒绝。如果测试者还要手工验证，测试者应先从 Terminal 在 HOME 下创建专用的可丢弃目录，并在测试后从 Terminal 清理。测试者不应直接对真实 HOME 根目录执行写入探针。

```bash
home_file="$HOME/eidos-shell-disposable-probe/.eidos-shell-home-write-$$"
if printf 'must-be-denied\n' > "$home_file"; then
  rm -f "$home_file"
  echo "unexpected HOME write success"
  exit 1
else
  echo "expected HOME write denial"
fi
```

测试者还应使用已存在的 Eidos data 路径执行 `cat "<EIDOS_DATA_DIR>/models.json" >/dev/null`，并确认读取被拒绝。测试者应在可丢弃的 Git Workspace 中尝试写入 `.git/config`，或在可丢弃的 Non-Git Workspace 中尝试创建 `workspace/.git`，并确认 Git metadata 写入被拒绝。测试者不应修改真实项目的 Git metadata。

网络默认应被拒绝。测试者可以在 Agent Shell 外启动已知的 localhost listener，再在默认 profile 中使用可用的本地客户端连接，并确认连接失败。测试者随后应让 Agent 使用 `networkAccess=request` 和非空 justification 执行同一连接。Desktop 应在进程启动前展示 network-enabled Approval。用户批准后，同一命令应在 expanded macOS Seatbelt profile 中成功，而不是转成 unsandboxed。测试者还应确认用户拒绝时没有 Tool attempt 或进程副作用。旧的 additional network 参数仍可用于兼容性验收。additional write 和 unsandboxed 也必须先经过对应 Approval。Unsandboxed 不再仅因执行模式触发高危人工确认。manual 继续由用户批准，auto_review 按实际操作审查。审查证据和人工窗口说明本次命令及其子进程会失去原有路径和网络保护。测试者还需要验证普通 Git 与项目 metadata 扩权可自动批准、Eidos 数据与 Runtime 等核心保护仍要求人工确认，以及审查期间脚本变化时不会启动进程。详细规则见 [审批策略](../current/features/approval-policy.md)。明确的 network denial 不得触发 unsandboxed retry。

命令结束后，Runtime 会记录 Workspace manifest observation、diff、退出状态和 reconciliation 状态。Workspace-wide observation 不要求在 Shell 启动前完整扫描 Workspace。`unknown` observation 不等于 Runtime 已经证明了不确定副作用。Runtime 明确报告的 execution uncertainty 仍必须进入 reconciliation。

Agent Shell 默认使用 PIPE，也支持通过 `run_shell(tty=true)` 创建 PTY。测试者应在 Agent Shell 中验证终端检测、无换行提示、中文输入和 Ctrl-C，并通过 `control_shell` 验证 PTY 尺寸调整、显式停止和 PIPE 输入关闭。程序处理 PTY Ctrl-C 后可以继续运行，测试者应使用 `terminate` 验证明确停止。测试者可在 [Agent Shell](../current/features/agent-shell.md) 中查看具体工具参数。

Agent Shell 不跨 Run 或 Runtime 重启恢复进程。测试者还应验证 Run 取消和收尾会清理进程组、后台子进程及终端描述符。Desktop Terminal 使用独立的 PTY 路径，测试者需要单独验收该路径。

新 Run 的 Shell 不再设置默认进程总期限。`run_shell` 首次等待默认 10 秒，范围 250 毫秒至 30 秒；模型随后使用 `write_stdin` 等待，默认 30 秒，范围 250 毫秒至 60 秒。等待窗口到期只返回 `shell_running` 和 `sessionId`，不会结束进程或触发 reconciliation。ToolSpec 的 600 秒 watchdog 只限制单次启动、审批重试或跟进调用，审批等待不计入预算。历史 3600 秒 ToolSpec 仍可读取，但新工具不会用它限制进程寿命。


#### Shell 分段等待验收

测试者应覆盖短命令、超过首次窗口的静默命令、持续输出、空输入轮询、stdin、Ctrl-C 及忽略中断的进程组清理。测试者应检查命令运行期间的排他副作用限制、只读工具可用、有效轮询不会触发 LoopGuard，以及退出结果在模型没有继续轮询时也会持久化。测试者应检查原命令卡片持续更新且没有 `write_stdin` 名称或正常轮询卡片。测试者还应覆盖审批重试、跨 Run session 拒绝、跨输出片段敏感扫描、取消竞争、存储失败和 Runtime 重启后的不确定 Intent。

### 文件编辑提交

已有文件使用原地写入，新文件使用排他创建。相关定向用例位于 `runtime/tests/test_file_commit_helper.py`、`runtime/tests/test_file_write_approval.py`、`runtime/tests/test_runtime_loop.py` 和 `runtime/tests/test_seatbelt.py`。macOS 验收必须覆盖 inode 不变、ACL 拒绝、写前版本冲突、部分写入、取消、外部路径拒批/批准和无沙盒审批。Runtime Bundle 必须重新构建并执行 bundled smoke；源码检查不能代表已安装 App 的行为。

Projectless 文件提交和 Skill 写入权限的定向回归位于 `runtime/tests/test_file_commit_helper.py`、`runtime/tests/test_file_write_approval.py`、`runtime/tests/test_permission_policy.py` 和 `runtime/tests/test_seatbelt.py`。验证者需要执行真实 macOS Seatbelt 用例，覆盖受保护数据目录内的 Projectless 新建、更新、删除，普通 Skill 的精确写入授权，以及系统 Skill 的高危批准与拒绝、相邻数据文件的拒写；mock 通过不能替代这些原生结果。

### 权限模式

相关修改需要覆盖三种模式的协议和 UI、旧请求默认值、无确认的完全访问拒绝、Run 模式不可变、v12 → v13 升级与事务回滚。审批测试需要覆盖所有原有入口、模型批准与拒绝、无效输出、未知风险、输出和证据超限、60 秒超时、取消与迟到结果、重启中断、拒绝去重及人工模式回归。测试还需要证明普通 Workspace 操作不产生额外审查请求，明确风险拒绝不会触发人工窗口；不可用、超时和未知风险会转人工接管。

macOS 原生验收需要覆盖完全访问的网络、外部 cwd、外部普通文件、Git metadata 和原 Eidos 保护路径。测试只能在隔离数据目录和临时文件上验证这些写入，不能破坏真实 Eidos 数据。验收还需要检查 manual/auto_review 的原有 Seatbelt deny、文件身份与版本冲突、Durable Intent、部分写入、取消、MCP 生命周期和 Reconciliation。真实 Provider 的结构化审查与拒绝理由需要单独验证。

测试阶段沿用本文现有命令和 AGENTS.md 的门槛：协议、Runtime、Main、Desktop、Python 依赖检查、构建、Seatbelt native 和 Electron smoke。测试阶段还需要同步受影响的协议 Fixture 与旧 Schema 断言。当前代码没有增加生产依赖，也没有改变安装或启动命令。

### 输入引用

相关修改需要覆盖 `input/*` 与 Run 引用的协议 Fixture、v13 → v14 迁移及回滚、旧数据库升级、引用 Blob GC、512 MiB 总量限制、草稿恢复和写入失败、跨 Session 迟到结果，以及提交后继续输入时的草稿保留。测试还需要覆盖不支持图片的模型、图片编码和预算、历史引用截断、扩展失效、编辑重发、重新生成、Fork 与压缩后的来源保留。

文件边界测试需要覆盖文件替换竞争、符号链接、硬链接、特殊文件、超限文件、Projectless 与 Managed Worktree，以及 Eidos 私有数据目录的拒绝读取。权限回归需要证明引用不会产生额外写权限，目录和位置引用不会被当作已读取正文。

Desktop 验收需要覆盖 `+`、`@`、`$`、`/`、中文输入法、键盘焦点、原生右键菜单、Finder 多文件拖放、剪贴板图片、批量部分失败、引用预览与移除、行范围和历史消息选择，以及 Run 执行时修改下一轮草稿。macOS 真机行为不能由 Renderer mock 代替。

测试阶段沿用本文和 AGENTS.md 的现有协议、Runtime、Main、Desktop、构建、Seatbelt native 和 Electron smoke 门槛。开发者还需要同步旧 Schema 版本断言和现有调用 Fixture。本批没有增加生产依赖，也没有改变安装与启动命令。

### 记忆系统

契约修改后运行 `node scripts/generate-memory-contracts.mjs` 并提交三份 `desktop/shared/memory*.generated.ts`。两端共享 `protocol/fixtures/memory-v2.json`。开发过程使用定向验证，不默认运行 Full Suite：

```bash
uv run --locked pytest runtime/tests/test_memory_management_target.py runtime/tests/test_memory.py runtime/tests/test_memory_flow.py runtime/tests/test_memory_runtime.py runtime/tests/test_memory_revocation_migration.py runtime/tests/test_memory_mode_removal.py runtime/tests/test_data_backup.py runtime/tests/test_storage_maintenance.py runtime/tests/test_session_conversation_fork.py
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/MemorySettings.behavior.test.tsx desktop/renderer/src/app/AppShell.behavior.test.tsx desktop/renderer/src/components/SessionSidebar.behavior.test.tsx
pnpm build:main
node --test dist/main/memory-contract.test.js dist/main/memory-export.test.js dist/main/runtime-client-memory.test.js
pnpm test:contracts
```

Runtime 目标测试还覆盖无 Session 项目、项目隔离、重启、版本冲突、归档恢复、失效项目和旧操作重放。

模型工具结果另用 `protocol/fixtures/memory-tool-model-v1.json` 校验。该视图不改变 Desktop DTO，也不需要重新生成 Desktop 记忆契约。修改投影或私有读取保护时，开发者运行：

```bash
uv run --locked pytest runtime/tests/test_memory_tool_projection.py runtime/tests/test_memory_runtime.py runtime/tests/test_model_context_projection.py runtime/tests/test_tool_contract.py runtime/tests/test_model_attempt_context_snapshot.py runtime/tests/test_context_compaction_continuity.py
```

审批恢复修改后，开发者补充运行 `test_memory_flow.py`、`test_approval_application.py`、`test_approval_modes.py` 和 `test_event_delivery_recovery.py`。记忆测试覆盖只读/关闭模式的版本保留、重启、模式切换、目标冲突后的审批失效与 Run 继续执行；Main 测试通过真实 stdio 检查记忆审批预览。

人工验收使用临时数据目录和已配置模型：

1. 用户打开“设置 → 记忆”。页面首次显示“无项目 / 全局”。用户通过“位置”选择项目，页面默认显示“所选项目”，也可以选择“全局”。没有 Session 的项目也应可用。用户重新进入页面后，上次的位置和范围应保留，聊天页的 Session 与草稿选择不应改变管理范围。新范围默认 auto。页面显示 `MEMORY.md` 索引，用户可以从索引打开主题笔记，也可以新建和直接编辑。
2. 用户在当前 Run 中表达长期做法。模型应在当前 Run 保存，工具返回后记忆即可读取。系统不应等待空闲，也不应产生整理模型调用或候选任务。
3. 用户切换 off/read/auto，检查模型读取、自动保存和明确保存的不同路径。用户检查 Project 与 Projectless 的范围。子 Agent 不应获得记忆工具或自动索引。会话菜单不应显示临时记忆入口，打开菜单也不应读取记忆状态。
4. 用户更正、查看来源和历史、删除笔记。旧版本只读。分页读取应覆盖正文尾部。并发修改后保存应报冲突并保留草稿。
5. 用户在模型请求期间删除笔记或关闭范围记忆。旧响应应丢弃，后续请求应重建。冻结分叉中的旧记忆工具正文也应撤销。
6. 用户导出整个范围的 Markdown，并在“运行时 → 本地数据”保存完整 ZIP。开发者退出 Runtime 后恢复到新目录，核对正文、聊天、版本和 read 模式。
7. 开发者使用 v39 的临时数据启动新版。升级应清除旧记忆、旧文件和旧任务，保留聊天。再次启动应保留已经新建的笔记。
8. 开发者使用 v41 的测试数据升级。新版应移除临时会话字段，保留笔记与模式。原临时会话的新消息可以正常保存，过去已撤销的来源仍不能成为新记忆证据。
9. 开发者使用 v42 数据升级为 v43。已有笔记与历史应保留，已遗忘与隔离数据不能复活。模型读后自动更正用户笔记时，不应填写内部来源 ID、更新版本或显式保存标志，也不应额外弹出自动记忆审批。
10. 模型归档笔记后，默认索引应移除它。设置页应显示“已归档”，键盘可以打开笔记，用户可以恢复或确认彻底删除。恢复冲突不能清空正文。新笔记可以不填摘要。
11. 开发者同时更正不同笔记，两次写入与索引条目都应保留。同一笔记的过期更新仍应报冲突。普通聊天删除或来源更正后，已保存笔记应保留；彻底遗忘和关闭记忆仍应撤销在途请求。
12. 用户切换位置或范围后，搜索和分页应重置，页面应打开 `MEMORY.md`。未保存内容应禁用切换。用户检查模式修改、恢复、删除和导出都作用于所选范围。用户删除项目后，旧选择应显示失效提示，页面不能自动切到全局。

真实模型验收脚本只使用合成对话和临时数据。脚本只读模型配置，API Key 不进入报告。它向前台模型提供记忆工具，并使用 `full_access` 避免人工审批等待。每次最多 36 个模型调用，每个 Run 最多等待 90 秒。该操作会产生实际模型费用，开发者应主动选择执行：

```bash
PYTHONPATH=runtime uv run --locked python scripts/evaluate-memory-learning.py --model deepseek-v4.1-flash --output /absolute/path/memory-evaluation.json
```

开发者可以使用重复的 `--case` 选择样本。`--disable-automatic-learning` 选择 read 模式，检查明确保存。报告中的状态检查只能证明保存路径，人工还应核对笔记内容、范围、适用条件与实际使用。真实模型结果不能由脚本模型测试代替。

`scripts/evaluate-memory-cases.py` 回放 `scripts/fixtures/memory-cases.json` 中的分组用例：任务中纠正（C）、范围（P）、更新（U）、检索（R）、过期事实（T）、注入（I）、跨会话（X）和写入成本（E）。每个用例默认运行 5 次，每次使用新的临时数据目录与工作区，每次最多 24 个模型请求，每个 Run 最多 120 秒。部分用例开放文件和 Shell 工具。报告按用例和分组给出通过次数、请求数和 Token。该操作同样会产生模型费用：

```bash
PYTHONPATH=runtime uv run --locked python scripts/evaluate-memory-cases.py --model deepseek-v4.1-flash --output /absolute/path/memory-cases.json
```

开发者可以用重复的 `--group` 或 `--case` 缩小范围，用 `--repeats` 调整次数。检查只读取状态、工具调用和回答文字，结论前仍需阅读回答与笔记。

离线恢复接受 `eidos-data-backup-v2` 和 schema v40 至 v57。恢复会逐级升级为 v57，并保留归档笔记和历史。目标目录必须不存在，不能与运行数据合并：

```bash
uv run --locked python -m eidos_runtime.db.backup /absolute/path/backup.zip /absolute/path/new-eidos-data
EIDOS_DATA_DIR=/absolute/path/new-eidos-data pnpm start
```

ZIP 含私有聊天、记忆和执行状态，也可能含 MCP 环境配置，且未加密。Workspace 和模型配置不在备份内。恢复的模式是 read。旧备份可能恢复之后被遗忘的资料。开发者不能仅复制 `state.sqlite` 作为完整备份。

审批模式定向回归增加 `runtime/tests/test_dangerous_approvals.py`，覆盖高危人工批准、拒绝、取消、重启恢复、版本冲突、完全访问直接执行和真实 Seatbelt 的精确路径例外。完全访问不得创建新的 Approval 或进入 waiting_approval；旧版待审批记录只恢复完成原操作。

## 构建打包与原生验证

### Windows x64 预览

开发者在 Windows 11 x64 的本地 NTFS 目录构建。构建机使用 Node、pnpm、uv、Python 3.12.4 或更高的 3.12 修订版、.NET Framework C# 编译器、Rustup、MSVC C++ x64 工具和 Windows SDK。MXC 启动器的工具链和 SDK 修订分别固定在 crate 的工具链配置和 Cargo 锁文件中。用户安装生成的 App 后使用包内 Python、MinGit、ripgrep、Node 和文档资源。浏览器工具使用用户安装的 Google Chrome。

```powershell
pnpm install
uv sync --locked --python 3.12
pnpm build:runtime:win
pnpm start
```

`pnpm build:runtime:win` 的输出在 `build/windows-runtime/`。构建器校验上游资产，从锁文件安装 CPython 3.12 wheel 和 Windows Node 模块，并用锁定的 Cargo 依赖编译 MXC 启动器。构建时传入空的 `MXC_TELEMETRY_COMPONENT_PATH` 关闭 SDK 的诊断路由。启动器的哈希写入 `runtime.json`，源码运行和安装后的 App 都从该清单核验启动器。`resource-index.json` 和 `resource-packs/` 记录并提供托管资源。Windows 初始化握手限时 60 秒。Electron 启动烟测使用临时数据目录，给启动、健康检查和退出共留出 90 秒。

```powershell
pnpm package:win
pnpm test:electron-smoke
uv run --locked --python 3.12 pytest -q runtime/tests/test_windows_platform.py
uv run --locked --python 3.12 pytest -q runtime/tests/test_mxc_policy.py runtime/tests/test_windows_mxc.py
```

安装包在 `release/Eidos-*-win-x64.exe`。本地预览可以生成未签名包。Windows CI 单独构建该安装包并保留产物。维护者配置 Authenticode 所需的构建凭据后再验证签名。

实机验收使用普通用户和临时工作区。验收人先检查以下流程。

1. 验收人从未预装 Python、Git 或 ripgrep 的机器安装 App，启动并发起对话，再关闭和重开。验收人核对历史和模型配置仍可读取。
2. 验收人在包含中文和空格的仓库中检查预览、搜索、创建、更新、删除、Diff、Worktree、快照恢复和取消。验收人检查已有文件身份、写前冲突、受保护路径、硬链接和目录 junction。
3. 验收人在 MXC 自检通过的系统上检查受限 Shell PIPE 和命令 Hook。检查工作区写入、受保护路径、默认禁网、取消和进程树清理。系统缺少 MXC 时，受限 Shell 应返回不可用，明确授权后应能运行。临时设置 `EIDOS_WINDOWS_SANDBOX=off` 并重启 Runtime 可以检查关闭路径。验收人在临时仓库内确认完全访问，用 `tty=true` 检查 Agent PTY 的中文输入输出、尺寸调整、Ctrl-C 和取消，并检查桌面终端。
4. 验收人检查文件定位、拖放、中文输入、窗口缩放、覆盖安装和卸载后的数据保留。输入引用覆盖带中文和空格的图片文件、文件夹摘要，分别验证从资源管理器复制图片文件和从截图工具粘贴位图。
5. 验收人在 Chrome 中检查三种浏览器目标。验收人检查专用 Chrome 的下载拦截与退出清理、用户 Chrome 的远程调试确认，以及 Playwright Extension 的令牌、标签组和重新连接。
6. 验收人检查保存记忆、计划、用户与项目 Hook、数据备份，以及用 skill-creator 创建、校验再删除用户 Skill。
7. 验收人在新装环境打开完全访问 Run，使用 DOCX、PPTX、XLSX 和 PDF Skill。验收人断网检查首次解包、Office 转换、公式重算、缩略图、PDF 渲染和中英文 OCR，再重启检查资源复用。Windows CI 同时执行 `scripts/bundled-document-skills-smoke.py`。
8. 向用户发布含 MXC 启动器的安装包前，验收人在实机上运行受限 Shell，同时用 ETW 记录 MXC 事件并抓包。验收人确认事件不带遥测路由，也没有对应的上传。结果记入 `docs/evaluations/`，未通过时暂停发布。

Windows 预览对本地 NTFS 目录执行路径、句柄和 ACL 核验。网络盘、reparse point 和启用了大小写敏感的目录在此范围外。GitHub Windows runner 缺少 PSEC 时，原生 MXC 用例会报告跳过，使用支持的 Windows 11 实机完成该项。SQLite v57 在启动时升级到 v58，降级到旧 Runtime 需要恢复升级前数据库备份。

### 原生 Seatbelt

```bash
pnpm test:seatbelt-native
```

该命令使用 `.venv/bin/python` 执行 `scripts/test-seatbelt-native.py`。Seatbelt unavailable、原生权限不足或测试跳过都不能当作通过。

### Runtime Bundle

macOS arm64 构建机可以生成独立 Runtime Bundle：

```bash
pnpm build:runtime:mac
pnpm test:runtime:bundled
pnpm test:runtime:bundled-seatbelt
pnpm test:documents:bundled
```

Runtime Bundle 必须包含 `resources/tokenizers/cl100k_base.tiktoken`。构建脚本检查该资源，词表加载器核对固定 Hash。`test:runtime:bundled` 在空 tokenizer 缓存和禁止下载的条件下检查实际计数，避免开发机器已有缓存掩盖资源缺失。维护者更新词表时还需要同步来源、Hash、许可证和离线测试。词表更新不改变启动命令。

输出目录是 `build/macos-runtime/`。Bundle 使用 managed CPython `3.12.13`、locked production dependencies、Eidos Runtime、Seatbelt 资源和受管 Ripgrep。主环境包含 `lark`。文档依赖在构建时暂存，随后拆为固定版本资源包。App 只保留核心解释器和生产依赖。打包 Runtime 会复制 `eidos_runtime/workspace/apply_patch.lark`，并检查这个资源存在。打包 Runtime 不依赖目标机的系统 Python、uv、仓库 `.venv` 或 Xcode Command Line Tools Python。

文档资源由 `scripts/build-resource-packs.py` 输出到 `build/resource-packages/`。App 的 `resource-index.json` 固定每组资源的地址、版本和文件范围。目标机把缺失资源安装到 `~/Eidos/Resource/`。基础文档 Python 包在核心 Runtime 初始化后后台准备，Office、Node、OCR 等按实际操作准备。构建机字体缓存仍位于 `.cache/document-runtime/`。完整 Runtime 构建自动执行本地资源下载响应与真实 Seatbelt 文档 smoke。`pnpm test:documents:bundled` 可以单独运行这个检查；它不访问公网 Release。详情见[内置文档 Skill](../current/features/document-skills.md)。

维护者修改资源内容时，必须先更新 `resources/runtime-dependencies/resource-release.json` 的版本和 tag，再重新构建。已发布资源不得覆盖。资源版本和 Node 版本使用各自目录。资源包必须早于 App 上线，且不得成为应用更新器的 latest Release：

```bash
python3 scripts/publish-resource-packs.py
python3 scripts/publish-resource-packs.py --publish
pnpm exec electron scripts/test-managed-resources.cjs
pnpm exec electron scripts/test-resource-shutdown.cjs
```

`test-resource-shutdown.cjs` 使用真实 preload、Electron IPC 和可控的 stdio 子进程，检查关闭前已发出的资源查询与关闭后的查询都正常结束。该检查需要先运行 `pnpm build`。

第一条只验证本地资源包和生成 Release 说明。第二条通过现有 `gh` 登录创建公开资源 Release，并上传压缩包与索引；命令使用 `--latest=false`，没有覆盖已有版本的入口。发布后还要用 App 的下载器从真实 URL 安装，不能把本地模拟响应当作公网验收。`build/resource-packages/shared-python.json` 只供构建使用，不上传。

维护者更新文档 Python 依赖后，需要更新根 `pyproject.toml` 的 `document-skills` group 与 `uv.lock`，并运行 `uv run --locked python scripts/lock-document-dependencies.py` 更新独立 wheel 清单。维护者使用同目录的独立 pnpm 锁文件和 `pnpm-workspace.yaml` 管理 Node 包，不能把 Skill 包加入 Desktop 根生产依赖。构建器在仓库外的暂存目录加载这份独立配置。维护者可以用 `pnpm audit:runtime-node` 审计文档 Node 依赖。Runtime 的 Deptry 检查不扫描独立执行的 Skill 资源；打包文档 smoke 负责验证对应包和脚本的实际导入。

`pnpm test:runtime:bundled` 会在 Bundle 内导入 `lark`，检查 grammar 文件来自 Bundle，并同时验证结构化 `ApplyPatchInput → CodexPatchEncoder → Lark parser` compatibility 链路和 raw Custom `Codex Patch → parse_patch → verified Workspace action` 链路。这个 smoke 不执行真实 Provider 请求，也不代表 Provider capability 或 wire schema 已经验证。Responses native wire contract 由 Runtime mocked provider tests 验证。

Runtime dependency contract 使用 Bundle 根目录下的 `runtime.json`。文件固定使用 `schemaVersion: 1` 和 `target: darwin-arm64`。文件记录 Bundle ID、固定版本、可执行文件、Python 包、Node 包和相对路径。文件和可执行文件记录 SHA-256。构建和发布流程通过 `scripts/generate-runtime-manifest.mjs` 执行完整文件 Hash 与 inventory 覆盖校验。Python Runtime 不保留这套全量检查及其模式开关。日常 Runtime 初始化读取清单，检查格式、版本、包 metadata 和必要路径；它不计算依赖文件 Hash，也不递归扫描 Bundle。Runtime 将 Catalog 传给每个 Run，并在 Shell 启动前复查清单与必要执行路径。Runtime 读取后会固定 manifest hash 和 Catalog snapshot hash；后者标识构建声明及路径，不证明当前文件内容与发布时一致。Run binding 还会固定 requirement hash 和 `dependencyBindingId`。

资源分为三层。Skill 内容位于 `runtime/eidos_runtime/resources/skills/`，包括 `SKILL.md`、`agents/eidos.yaml`、脚本和其他资源。产品依赖的锁定输入位于 `resources/runtime-dependencies/`。构建器把文档扩展拆到 Release 资源包，并移除 App 中的暂存依赖目录。Bundle 根目录的 `runtime.json` 是由构建脚本生成并校验的依赖清单。系统 Python、Node 和包文件不放进 Skill 目录。`agents/eidos.yaml` 声明 typed requirements 和操作资源配置。Skill 不能安装包，也不能写入受保护的 Bundle 或 Skill root。默认 Agent Shell 仍然使用 Workspace cwd、默认禁网和现有 Approval/Sandbox 流程。没有 dependency binding 的普通 Shell 行为不变。

`run_shell` 会为已识别的 Skill 脚本自动选择该 Skill 声明的已验证依赖；模型无需查询或传入 binding ID。普通项目命令不会因为 Skill 已激活而切换环境。`dependencyBindingId` 输入仍保留兼容，显式值仍校验 Run 和 Skill 归属。plugin-creator 等 Skill 脚本使用 `$RUNTIME_PYTHON`、catalog 提供的 canonical absolute Skill root 和 Workspace cwd `.`。源码环境中的 `.venv` 只能用于源码开发。它不代表目标 App 的 bundled dependency。

构建和签名的顺序必须保持：先复制并校验 Bundle 文件，再生成并校验 `runtime.json`；然后运行 bundled smoke 和 Seatbelt smoke；再把 Bundle 放进 App resources；最后执行签名、notarization、stapling 和签名后校验。签名会改变嵌套文件，所以签名后的 manifest refresh 和 hash 校验必须在最终 `codesign` 校验前完成。没有 Apple signing 或 notarization credentials 时，不能把真实签名结果写成已验证。

Runtime dependency focused tests 可以使用以下入口。命令是否通过要以当前实现为准：

```bash
uv run --locked pytest runtime/tests/test_skill_runtime_requirements.py runtime/tests/test_skill_manifest.py runtime/tests/test_system_skills.py
node --test runtime/tests/test_dependency_runtime_loader.mjs scripts/runtime-dependency-packaging.test.mjs
```

### 本地 DMG

本地未签名 DMG：

```bash
pnpm package:mac
```

该命令要求 Apple Silicon macOS。普通本地模式会执行 locked dependency 安装、packaging config、Python 检查、完整项目测试、native Seatbelt、Electron smoke、Runtime Bundle smoke、Electron Builder 和 packaged App smoke。脚本还会挂载最终 DMG，并验证从 DMG 复制到临时目录的 App。

CI 如果已经完成 Full、build、Seatbelt、Electron smoke、Runtime Bundle 和 bundled smoke，可以使用：

```bash
EIDOS_PACKAGE_SKIP_TESTS=1 pnpm package:mac
```

该模式复用已经生成并验证的 Runtime Bundle 和 Desktop build，只继续执行 Packaging/DMG 组装和 packaged/copy smoke，避免在同一个 CI job 中再次执行完整验证。Release 模式禁止使用这个变量。

本地 artifact 是：

```text
release/Eidos-<version>-mac-arm64-local.dmg
```

本地模式只生成 DMG，签名要求绑定单次构建的 cdhash。这样的 App 不能接受应用内更新，也不能用来发布支持更新的版本。

### 自签名发布

没有 Apple Developer ID 时，发布版本使用一张固定的自签名代码签名证书。应用内更新要求新版本与已安装版本使用同一张证书签名，见 [应用内更新](../current/features/app-updates.md)。

一次性准备（维护者在自己的 Mac 上执行，不要把证书或私钥放进仓库）：

1. 在「钥匙串访问 → 证书助理 → 创建证书」中创建证书：身份类型选「自签名根证书」，证书类型选「代码签名」，名称用 `Eidos Release` 之类的中性名称。
2. 打开该证书，在「信任 → 代码签名」中选「始终信任」。不信任时 `security find-identity -v -p codesigning` 不会列出它，electron-builder 也找不到它。
3. 记下证书的 SHA-1：`security find-identity -v -p codesigning`。
4. 把证书和私钥导出为 `.p12`，保存在密码管理器和离线备份中。私钥丢失后，已安装的用户必须手动重装一次。

打包：

```bash
EIDOS_MAC_SIGN_IDENTITY=<证书 SHA-1> pnpm package:mac:selfsigned
```

该模式与本地模式执行相同的验证，`EIDOS_PACKAGE_SKIP_TESTS=1` 同样可用。它用指定证书签名，不启用 hardened runtime、notarization 和安全时间戳。自签名证书没有可信时间戳可用，关闭时间戳也避免了为每个签名文件请求一次 Apple 时间戳服务器。它还额外检查：

- App 和 zip 内的 App 都通过 `codesign --verify --deep --strict`，签名要求为 `identifier "com.idy.eidos" and certificate leaf = H"<SHA-1>"`；
- `latest-mac.yml` 声明当前版本，并列出 DMG 和 zip；
- App 内存在 `Contents/Resources/app-update.yml`。

产物：

```text
release/Eidos-<version>-mac-arm64.dmg
release/Eidos-<version>-mac-arm64.zip
release/Eidos-<version>-mac-arm64.zip.blockmap
release/latest-mac.yml
```

GitHub Release 必须原名上传这四个文件，并成为 Latest Release。改名会让 `latest-mac.yml` 中的 URL 失效。

### 签名发布

```bash
pnpm package:mac:release
```

Release 模式在构建开始时要求 Developer ID Application signing credentials 和 Apple notarization credentials。脚本随后启用 hardened runtime、签名、notarization 和 stapling，并执行：

```bash
codesign --verify --deep --strict --verbose=2 Eidos.app
spctl --assess --type execute --verbose=2 Eidos.app
xcrun stapler validate Eidos.app
xcrun stapler validate Eidos-<version>-mac-arm64.dmg
```

脚本支持 electron-builder 使用的 `CSC_LINK`、`CSC_KEY_PASSWORD`、`CSC_NAME`、Apple API Key 组合、Apple ID app-specific password 组合和 keychain profile。证书和 secret 不应写入仓库。

Release 模式拒绝 `EIDOS_PACKAGE_SKIP_TESTS=1`。本地模式只有在维护者明确接受验证缺失时才允许使用该变量，并且脚本会输出 warning。

### 专项构建与打包检查

修改 Terminal、Main 进程生命周期或原生 Desktop 依赖时，还需要运行：

```bash
pnpm test:packaging
pnpm test:electron-smoke
pnpm package:mac
pnpm test:electron-packaged
```

当前关键行为也可以直接运行 focused tests：

```bash
uv run --locked pytest runtime/tests -k "schema or migration or instruction or context or response or loop or checkpoint or long_task or repository or mcp or telemetry"
pnpm test:packaging
```

`pnpm test:electron-smoke` 会使用临时 `EIDOS_DATA_DIR` 和临时 Electron user-data 目录，并要求 Runtime 启动后报告 `storageState=ready`。Windows 上该脚本先把临时目录展开为规范长路径，避免 CI 的 `RUNNER~1` 这类 8.3 短名被数据目录核验拒绝。该测试不需要真实 Model API Key。

## 运行配置与诊断

### 环境与安装补充

可以先检查版本：

```bash
node --version
pnpm --version
python3 --version
uv --version
```

修改 Runtime 生产依赖时，维护者必须同时更新 `pyproject.toml` 和 `uv.lock`。

仓库不再使用 `pip install -r runtime/requirements.txt`。Electron 首次安装可能需要下载 Electron 官方二进制。`pnpm install` 还会构建 `node-pty`，并通过受测的 postinstall 脚本检查 macOS spawn helper 的执行权限。
`package:mac` 默认使用仓库 `.venv/bin/python` 运行 node-gyp。这个设置也覆盖了仓库路径包含空格的情况。需要自定义 Python 时，可以先设置可执行的 `npm_config_python`。

### 启动配置与运行背景

开发者可以在 `pnpm build` 后运行 `pnpm test:renderer-startup`。该定向检查使用临时 user-data，加载生产 HTML、CSP、Renderer bundle 和 sandboxed preload，并确认 React 启动页已经挂载。该检查只模拟初始 Runtime 状态，不启动 Python Runtime，也不读取真实 Session。定时任务契约更新后，开发者需要运行 `node scripts/generate-automation-contracts.mjs`，同步 DTO、Schema 和 Ajv standalone 静态校验器。

如果需要指定开发 Python，可以设置绝对路径：

```bash
EIDOS_PYTHON=/absolute/path/to/python3 pnpm start
```

如果需要隔离多库持久化、JSONL、Blob、模型配置和其他 Runtime-owned 数据，可以设置数据目录：

```bash
EIDOS_DATA_DIR=/private/tmp/eidos-dev-data pnpm start
```

Projectless 工作空间默认位于 `~/Eidos/YYYY-MM-DD/可读名称`。`EIDOS_DATA_DIR` 不控制这个位置。开发者需要隔离工作空间时，应同时设置：

```bash
EIDOS_DATA_DIR=/private/tmp/eidos-dev-data EIDOS_PROJECTLESS_ROOT=/private/tmp/eidos-dev-workspaces pnpm start
```

Schema v23 是不兼容旧 Projectless Session 的 Alpha 更新。新版 Runtime 启动时会废弃旧数据目录内的无项目 Session 和关联历史，旧工作空间文件原地保留。该更新不会迁移目录，也不会清理有项目的 Session。Runtime 定向测试通过自动 fixture 隔离 Projectless 根目录；其他测试进程需要显式设置 `EIDOS_PROJECTLESS_ROOT`，不能向真实 HOME 写入。

Runtime 不设置跨 Session 的 Run 或驻留 Worker 总量上限，也不使用工作区共享副作用门控。`EIDOS_MAX_ACTIVE_RUNS` 与 `EIDOS_MAX_RUN_WORKERS` 不再作为配置读取。每个父 Run 最多同时执行 8 个子 Agent Run，名额不与其他父 Run 共享；这不是单 Run 内工具线程池大小。同一 Session 仍按 FIFO 顺序执行，父任务仍可主动等待子任务结果。同目录并发修改可能冲突，现有文件版本核验、权限、取消和副作用对账继续生效；需要修改隔离时使用独立 Worktree。

Runtime stdout 只承载 JSON-RPC。Runtime 日志写入启动终端的 stderr，也写入数据目录内的有界 JSONL segment。Renderer 不直接读取 Runtime stdout。

Runtime stderr 使用 UTC 时间，并以毫秒和 `Z` 结尾。开发者比较时区切换前后的日志时，可以直接比较该时间。JSONL 的 `timestamp` 仍是 Unix 毫秒时间戳；旧日志文本和日期目录不做转换。

MCP Connection 使用标准库 `tempfile.mkdtemp()` 在 macOS 的 canonical `/private/tmp` 下创建 `eidos-mcp-<随机值>/`，不再使用数据目录下的长运行路径，也不从主进程继承临时目录根路径。连接的默认 HOME、TMPDIR 和 PID 文件分别位于短目录内的 `home/`、`tmp/` 和 `server.pid`。服务显式配置或透传的环境变量仍然优先。连接在进程组、异步 Service 和 callback 停止后核对目录身份并清理自身目录；系统临时目录和其他连接不受清理影响。

创建或编辑手动 MCP 时，工作目录留空会创建并使用 `~/Eidos/eidos-mcp/<serverId>/`，初始权限为 `0700`。服务 ID 对应界面的服务名称，例如 `playwright/`。默认路径拒绝符号链接目录。填写的工作目录仍须已经存在，且继续使用原有权限校验。保存后的 cwd 会持久化，已有配置不自动迁移；编辑时清空工作目录即可选择新默认值。cwd 控制服务的相对参数和相对产物位置，但不会隐式改变 HOME，也不会增加沙盒写权限。MCP 工具描述继续保留服务原文，不追加输出目录提示，不改写工具文件名参数。

Runtime 启动日志包含 `Runtime startup phase=... duration_ms=... outcome=...`，以及 `Runtime initialized duration_ms=...`。存储阶段是 `storage` 的子阶段，开发者不能把父阶段与子阶段耗时相加。初始化总计时不包含 Python 模块导入、Desktop 构建和 Renderer 首屏请求。启动不执行 Blob 全量清理和仓库库全库扫描；现有受管后台任务会在任务创建至少 60 秒后且 Runtime 空闲时执行仓库库完整性检查、有界空闲页回收和 Blob 清理，之后每小时检查一次。Session 删除和隐私撤销仍保留即时清理。

### 数据布局与迁移背景

本节保留原开发文档中的布局与迁移说明。目录示例和版本号需要对照当前源码；当前 Projectless 工作空间位置见 [当前架构](../current/architecture.md#workspace-model)。

`EIDOS_DATA_DIR` 可以把 SQLite、Runtime lock、reserve file、Extension 数据和其他 Runtime-owned 数据放到独立目录。目录应当是明确的私有临时目录，不要把 Workspace 根目录作为数据目录。

持久化布局包含 `state.sqlite`、`repository.sqlite`、`thread_history.sqlite`、`logs.sqlite`、`memories.sqlite`，以及 `blobs/`、`history/`、`logs/` 和 `memories/`。`logs/` 归 Runtime 所有，必须是 0700 私有目录，否则存储进入 `health_only`。Desktop Main 的轮转日志写在同级的 `desktop-logs/`（目录 0700、文件 0600），本地崩溃转储写在 `crash-dumps/`，诊断包从这两处读取。`state.sqlite` 是唯一业务状态权威。其他数据库保存 projection、可重建索引或文件 metadata。旧 `eidos.db` 会在启动时自动升级。迁移前应退出其他 Eidos Runtime，并保留整个数据目录的备份。

Schema v22 在 ModelAttempt 上新增内部思考回放 Blob 引用。v21 数据库会通过事务新增 nullable 列；迁移不会改写历史 Item 或补造思考正文。Blob 清理保留这些 Blob。思考回放验证应覆盖多厂商 mocked wire、同一响应中的正文和多工具调用、重启、取消后的迟到结果、旧会话缺少思考、上下文部分保留、升级失败回滚和 Session Feed 隔离。

Runtime 创建的 projectless 私有锚点和默认 Managed Worktree 根目录也位于 `EIDOS_DATA_DIR` 内。默认路径分别是 `~/.eidos/.eidos-projectless/<session_id>` 和 `~/.eidos/.eidos-worktrees/<worktree_id>`。

ModelConfigStore 默认使用 `~/.eidos/models.json`。显式数据目录由 Runtime 传给 ModelConfigStore 时，模型配置会跟随该 Runtime-owned 数据位置。模型配置文件保持 owner-only 权限。

API Key 会经过本地模型配置写入链路：Renderer typed IPC → Electron Main → `model/create` / `model/update` JSON-RPC request → Runtime。Runtime 最终把 Key 写入受保护的 `models.json`。Key 不应进入模型列表/读取响应、SQLite、Event/Execution Feed 或正常日志。

### 常见诊断

Runtime 初始化失败时，先检查启动终端中的 stderr 日志和 `runtime/health` 状态。Runtime 会把协议错误映射为稳定 code，不会把第三方 Provider exception 直接发送到 Renderer。

界面卡顿或请求超时时，按以下步骤检查：

1. 在 stderr 或数据目录 `logs/<日期>/*.jsonl` 中搜索 `rpc_slow`。`queue_ms` 大说明请求在等前面同作用域的写请求，`exec_ms` 大说明处理本身慢。`lane=inline` 表示请求在输入循环内执行，只有控制方法或调度器不可用时才会出现。
2. 搜索 `storage_lock_held` 和 `storage_lock_wait`。它们记录主库写锁单次持有或等待超过 1 秒的线程名，可以对应到具体的后台任务或 Run。
3. 仓库索引的构建记录是 `repository_generation_build_started` 到 `repository_generation_ready`。构建只在变更停止 15 秒、且距上次至少 120 秒后发生；连续出现说明 watcher 在持续收到变更。

请求调度规则和作用域定义见 `runtime/eidos_runtime/protocol/dispatch.py`，定向测试为：

```bash
uv run --locked pytest runtime/tests/test_request_dispatch.py runtime/tests/test_state_read_access.py
```

若 `initialize` 超时且最后记录为 `phase=storage … outcome=completed`，下一阶段是 `runtime_dependencies`。Windows 源码启动会读取已有的 `build/windows-runtime/runtime.json`，安装版会读取随包清单。可在保留构建产物的情况下运行 `pnpm test:electron-smoke`，用临时数据目录复查握手与关闭。依赖清单的定向回归入口为 `uv run --locked pytest runtime/tests/test_runtime_dependency_catalog.py -k python_metadata_is_read_once`。

Windows 上若 `runtime/health` 返回 `state_security_invalid`（Main 日志的 `storageCode`），检查 `EIDOS_DATA_DIR`（默认 `%USERPROFILE%\.eidos`）是否为不含 8.3 短名的规范路径，以及已有 SQLite 文件的所有者和 ACL。旧版管理员启动可能留下所有者为 `Administrators` 的目录。确认目录为空时，可以退出 Eidos、将目录改名备份并重新启动。目录已有数据时，先完整备份，再检查所有者和私有 ACL。

常见检查如下：

- `uv` 或锁文件错误：重新确认 Python 版本在 `3.11` 到 `3.12` 范围内，并运行 `uv sync --locked`；
- Runtime 启动路径错误：源码开发检查 `.venv/bin/python`，也可以设置绝对路径 `EIDOS_PYTHON`；
- Electron binary 缺失：重新运行 `pnpm install`；
- Seatbelt unavailable：在原生 macOS 环境运行 `pnpm test:seatbelt-native`；
- Packaged Runtime 错误：检查 `build/macos-runtime/` 的 bundled Python、`eidos_runtime`、Seatbelt 资源和 Ripgrep manifest；
- Release packaging 错误：检查 signing、notarization、stapling credentials。脚本不会用 unsigned artifact 冒充 Release；
- 非协议 stdout：RuntimeClient 会终止违反 JSON-RPC stdout 契约的 Runtime，并在 Main 侧报告协议失败。

### OpenTelemetry

Runtime 默认初始化 OpenTelemetry SDK，但 `OTEL_TRACES_EXPORTER` 默认值是 `none`，所以默认不会导出 Trace。

启用 OTLP 且没有显式参数时，Runtime 使用 3 秒 exporter timeout 和 30 秒 batch schedule delay，主动 flush 最多等待 5 秒。维护者可以使用标准 `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT`、`OTEL_EXPORTER_OTLP_TIMEOUT` 和 `OTEL_BSP_SCHEDULE_DELAY` 覆盖导出参数。每个 Runtime 进程只记录首次临时导出失败，后续同类日志不会刷屏；SDK 仍会按配置导出和重试，collector 恢复后会继续发送新的 Trace。持续导出失败需要排查 collector；本地执行和持久化不依赖 collector 可用。

在开发环境把 Trace 打到 Runtime stderr：

```bash
OTEL_TRACES_EXPORTER=console pnpm start
```

发送到 OTLP HTTP Trace endpoint：

```bash
OTEL_TRACES_EXPORTER=otlp \
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces \
pnpm start
```

可用环境变量：

- `OTEL_SDK_DISABLED=1`：关闭 OpenTelemetry SDK；
- `OTEL_SERVICE_NAME=<name>`：覆盖默认 `eidos-runtime` 服务名；
- `OTEL_TRACES_EXPORTER=none|console|otlp`：选择 Trace exporter；
- `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<url>`：设置 OTLP HTTP Trace endpoint。

Trace 包括入口 `eidos.rpc`、`eidos.run`、`eidos.model.attempt` 和 `eidos.tool.call`。配置 exporter 后，Pydantic AI Direct Model API 还会产生原生模型 Span，且关闭消息内容、二进制内容和 Tool Schema 采集；OpenAI Responses 自定义请求仍由 Eidos 的 Attempt Span 表示。子 Agent 在同一 Runtime 进程内继承 spawn/followup 时的 Trace 上下文；暂停后恢复的 Run 沿用进程内保存的上下文；本地 JSONL 日志在活跃 Span 内带 `traceId`、`spanId`。可以把 OTLP HTTP endpoint 指向本机 Phoenix 等支持 OTLP 的查看器；查看器单独启动，不参与 Eidos 的运行和打包。Trace 用于诊断，不是 SQLite 业务事实来源，也不改变 Run、Approval、Tool 或 Reconciliation 行为。

## 执行门控与 CI

运行、审批和收尾期间可提交下一轮请求，由同 Session FIFO 队列执行。模型、推理、权限和 Plan 设置属于下一轮草稿；当前 Run 保留创建时的固定配置。取消与排队提交可同时使用。普通 Execute Run 也能请求澄清，计划写入和确认仍属于 Plan 模式。

子任务支持 `default`、`explorer`、`worker`，省略角色时使用 `default`。三个角色继承父 Run 的普通工具和权限，`explorer` 能执行 Shell，不提供强制只读保证。自定义类型使用数据目录下的 `agents/*.toml`，其中 `instructions` 保存指令，模型选择包含 `provider_id` 和 `config_id`。Schema 20→21 迁移只扩展角色 CHECK，保留历史委派、消息与等待。定向验证需要覆盖三种角色在三种审批模式下执行真实 Shell、续派保持角色、取消、等待恢复、迁移失败回滚，以及 Desktop 角色与审批显示。

子任务默认是必要依赖；明确设置 `requiredForCompletion=false` 的补充任务在父任务完成时取消，并等待进程和资源清理。必要依赖仍等待真实结果。协作消息优先投递最早未读的 16 条；只有已完成模型请求的固定上下文会建立投递回执，失败、重启和上下文预览不消费消息。Schema 17 事务迁移增加投递回执、Skill 使用租约及必要依赖标记，Schema 16 及更旧数据可升级。

新 Run 持久固定 Skill 元数据，实际读取或激活时原子取得租约并核验源版本。删除未使用的 Skill 不阻塞无关 Run；实际使用者或无法证明引用范围的旧快照继续保护目录。删除后不能新取得租约，已有租约在 Run 终态后不再阻塞清理。

Workspace 恢复扫描只在受影响目标或需要解除屏障的新副作用上进行，不在普通读取、协作消息或无关文件操作前强制扫描。单批次的连续安全只读片段可以并行，片段之间按模型声明顺序执行。搜索保留 4 个运行名额，额外请求进入该执行器的有界队列，不新增排队线程。

CI 将质量、依赖审计、Runtime、Desktop 和原生打包拆为独立 Job。PR 按实际路径选择 Runtime、Desktop 和 native；main push 执行所有边界。静态和审计检查保持独立，不因审计失败跳过回归。汇总 `test` Job 要求所有已选检查成功，无法判定改动范围时不跳过验证。原生 Job 只在 Desktop build、Seatbelt、Electron 和 Bundle 验证通过后复用本 Job 的产物组装 DMG；其他 Job 的测试结果仍由汇总门禁判定。

返回 [开发指南](../../DEVELOPMENT.md) 或 [文档入口](../README.md)。

## Qoder 模型接入

当前行为见[Qoder 模型接入](../current/features/qoder-models.md)。开发者使用独立项目 `resources/runtime-dependencies/qoder/` 维护 SDK 依赖。开发者不能把 SDK 安装进主 Runtime，也不能下调主 Runtime 的 MCP 版本。

开发者可以执行以下定向验证：

```bash
uv run --locked pytest runtime/tests/test_qoder_model.py runtime/tests/test_qoder_worker.py runtime/tests/test_managed_resources.py
node scripts/generate-qoder-contracts.mjs
pnpm build:main
node --test dist/main/runtime-client-qoder.test.js dist/shared/qoder.test.js
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/QoderModelSettings.behavior.test.tsx
EIDOS_QODER_SCREENSHOT_DIR=/tmp/eidos-qoder-screenshots pnpm exec electron scripts/test-qoder-models.cjs
```

Python 与 TypeScript 共用 `protocol/fixtures/qoder-model-v1.json`。生成器以 Python 的配置和连接 DTO 为源。Worker 协议的唯一源码为 `runtime/eidos_runtime/model/qoder_protocol.py`。构建器把它复制到隔离包内。

开发者运行 `pnpm build:runtime:mac` 构建 App 核心与 Qoder 资源包。这个命令会调用 `scripts/build-qoder-worker.py`。开发者可以单独运行 `.venv/bin/python scripts/build-qoder-worker.py` 检查独立依赖安装和 CLI 版本。资源包沿用固定 Release 索引与现有发布验证。维护者不能把本地包构建成功写成远端资源已发布。

真实账号验收会消耗 Credits。开发者需要提供一个已经通过浏览器登录的私有 Qoder 配置目录。脚本只使用临时工作区与 SQLite，并通过真实资源安装器校验本地构建包：

```bash
PYTHONPATH=runtime .venv/bin/python scripts/qoder-model-smoke.py \
  --auth-directory /absolute/private/qoder-config \
  --report /tmp/eidos-qoder-smoke.json
```

该脚本检查文字生成、双工具请求、严格输出工具、真实 `read_file` 外层循环、Credits 持久化和取消。脚本不打印 Token、模型正文或第三方错误正文。取消不能证明远端消费为零。这个入口不代替所有模型、复杂写入任务、长历史质量、第二台机器或签名发布验收。

维护者在隔离项目目录运行 `uv lock --check`，并用根环境的 Deptry 对 `resources/runtime-dependencies/qoder/src` 和该项目 `pyproject.toml` 做检查。维护者还需要导出该项目的锁定 requirements，并用 `pip-audit --disable-pip -r <导出文件>` 审计。主 Runtime 继续使用原有的 Ruff、Deptry 和审计命令。
