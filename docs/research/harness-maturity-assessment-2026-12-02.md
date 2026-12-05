# Eidos Harness 成熟度评估：Codex / Claude Code 对照与路线建议

> 文档分类：调研与对照。本文基于 2026-12-02 的 `release/0.5.8` 分支（提交 `720f8f65`）、[当前说明](../current/README.md)和已有评测记录，对照 Codex 与 Claude Code 截至 2026-11 的公开资料。评分是判断性评分，没有在同一模型下实测三者。本文不作为当前实现或最终决策的证明，当前行为以源码、测试和 [当前说明](../current/README.md) 为准。

## 1. 结论

- Eidos 的执行底座已经达到成熟 Harness 的水平。持久化执行事实（SQLite、Durable Intent、Outbox、未知结果记录）、Seatbelt 沙盒与三档审批、Worktree / Checkpoint / Fork、上下文压缩、子 Agent / 团队 / 目标模式、MCP / Skill / Plugin / Hooks（兼容 Codex 格式）都已闭环。执行事实的可审计性和“未知副作用如实记录、不重放”的语义比 Codex 和 Claude Code 更严格。
- Eidos 的任务效果几乎没有证据。真实模型只实测了两道题：一题通过，一题触及调用上限被记为预算截断。首个正式批次 `seed-10-f-03` 因本机代理的假 IP 解析导致大量连接失败，整批作废。功能广度跑在效果验证之前，这是当前最大的结构性风险。
- 按第 5 节的加权评分，Codex 约 8.9，Claude Code 约 8.9，Eidos 约 6.4。去掉“任务成功率”一项后，Eidos 的功能覆盖分约 7.0，是对标产品（约 8.7）的 80% 左右。差距集中在效果飞轮、模型与 Harness 的协同调优、交互表面和分发运维四处。
- 建议停止横向扩展功能，转向评测驱动的核心编码回路。Eidos 宜定位为“面向国产及多模型的本地、可审计 Agent Harness”，不追求全面复制 Codex 或 Claude Code。

## 2. 评估方法与证据

| 证据 | 来源 |
| --- | --- |
| 已实现能力与已知限制 | [当前能力](../current/capabilities.md)、[当前限制](../current/limitations.md)、[当前功能说明](../current/features/README.md) |
| 真实模型效果 | [阶段零实测记录](../evaluations/eidos-stage-zero-2026-11-29.md)、[阶段一验收记录](../evaluations/eidos-stage-one-2026-11-29.md)、[`seed-10-f-03` 服务异常记录](../evaluations/eidos-seed-10-f-03-2026-11-30.md) |
| 代码规模 | `find` 加 `wc -l` 统计，含空行与注释（见第 3 节） |
| 对标产品 | 官方文档、更新日志与媒体报道（见第 10 节） |

评分范围为 0 到 10。权重按“单机版 Codex / Claude”的目标设置，任务成功率占 20%。Codex 与 Claude Code 的分数来自公开资料，Eidos 的分数来自源码、文档和评测记录。

## 3. 已完成的能力

项目从 2026-07-09 开始，到 2026-12-02 共 1,181 次提交。

| 项目 | 规模 |
| --- | --- |
| Runtime Python | 约 14.2 万行，其中随包 Skill 脚本约 1.2 万行 |
| Desktop TypeScript | 约 10.7 万行，含生成的校验器；另有 CSS 约 3 万行 |
| Python 测试 | 321 个文件，约 3,400 个测试函数 |
| Desktop 测试 | 217 个文件，约 1,600 个用例 |
| SQLite Schema | v59 |

| 领域 | 已完成 |
| --- | --- |
| 执行内核 | 同一 Session 内按 FIFO 执行，不同 Session 并行。每个工具调用走固定流程：校验 → 准备 → 权限 → Durable Intent → 执行 → 核验 → 提交。支持取消、暂停、恢复和重启恢复。LoopGuard 用语义指纹识别重复并退避，有协议修复，未知副作用不重放。 |
| 模型 | 三种接口（Chat Completions、Responses、Anthropic Messages）加 Qoder SDK。内置 23 个预设，可自定义 OpenAI 兼容服务。支持思考档位和思考内容回放，每个 Run 固化模型配置。 |
| 工具 | Codex 语法的 `apply_patch`（Custom 与 Function 两种传输）。Shell 支持 PIPE 和 PTY，配合 `write_stdin` 与 `control_shell`。另有受管 ripgrep、`read_tool_output` 分页、`view_image`、`web_search`、`declare_outputs`、`update_todos`、`request_permissions`、记忆、定时任务和 `run_remote_shell`。 |
| 上下文 | 每次模型请求固化 ContextSnapshot，按窗口大小自适应清理和压缩。摘要是结构化的，失败时有确定性回退。`search_history` 可回读已压缩内容。Repo Intelligence（tree-sitter、FTS5、RapidFuzz）每个 Run 检索并注入一次。 |
| 安全 | Seatbelt 策略编译和受保护路径。三档模式：请求审批、替我审批、完全访问。高危操作需人工确认，文件写入核验 fd 与 inode。Windows 的 MXC 沙盒是预览。 |
| Git | 受管 Worktree：快照、保留上限、恢复、本地与工作树互切。分支、暂存、提交、fetch、pull、push、merge、rebase 都经 `HardenedGitRunner`。每轮自动 Checkpoint 并可 Rewind，支持从回答分叉，Diff 行级评论可回灌给 Agent。 |
| 协作 | Plan 模式与澄清提问。子 Agent 有 4 种角色，可用 TOML 自定义，每个父 Run 最多 8 个并发，可使用独立 Worktree。Agent 团队有看板、任务板和里程碑。另有目标模式和步骤清单。 |
| 扩展与入口 | MCP 支持 stdio 与 Streamable HTTP，带 OAuth。Plugin 可导入 Eidos、Codex 和 Portable 三种格式，Hooks 兼容 Codex 的 12 个事件。入口包括本地定时任务、钉钉 / 飞书 / 企业微信、SSH 远程会话、Playwright 浏览器插件和记忆。 |
| 交付 | 自包含 CPython Bundle、未签名 DMG、Homebrew cask、可选 OpenTelemetry。评测框架有 F / D 通道隔离和判分校准。 |

## 4. 成熟度分级

| 级别 | 判断标准 | Eidos |
| --- | --- | --- |
| L1 能跑 | 模型、工具与循环可以完成任务 | 达到 |
| L2 可信 | 权限、审批、完整 Diff、取消 | 达到 |
| L3 可靠 | 持久化、重启恢复、长任务、上下文压缩、Checkpoint | 达到，局部超过对标产品 |
| L4 有效 | 评测驱动迭代、模型协同调优、成本与时延可控 | 刚起步 |
| L5 产品化 | 多种交互表面、签名与自动更新、诊断、插件生态 | 部分完成 |

Eidos 在架构层面已经是成熟 Harness，在产品层面还不是：缺 L4 的效果证据闭环和 L5 的交付闭环。

## 5. 分维度评分

| 维度 | 权重 | Codex | Claude Code | Eidos | Eidos 的依据 |
| --- | ---: | ---: | ---: | ---: | --- |
| 端到端任务成功率 / 模型协同 | 20% | 9.5 | 9.5 | 4.0 | 实测两题一过；没有同模型对照；模型没有在 Eidos 上训练 |
| 工具设计与编辑可靠性 | 10% | 9.0 | 9.0 | 7.5 | 补丁语法和 PTY 完整；缺 LSP，不能跨轮保留后台进程 |
| Loop / 持久化 / 恢复 | 8% | 8.5 | 8.5 | 8.5 | 执行事实可审计性最强，但缺规模化实战 |
| 上下文工程 | 8% | 8.5 | 8.5 | 7.0 | 机制完整；已记录两处缓存断点，单次调用 token 偏高 |
| 权限 / 沙盒 / 安全 | 8% | 9.0 | 8.5 | 8.5 | 没有 Linux，Windows 是预览 |
| 代码理解与检索 | 6% | 7.5 | 8.0 | 6.5 | 索引齐全，但每个 Run 只注入一次，相关性未验证 |
| 多 Agent / 长任务 | 6% | 8.5 | 8.5 | 7.5 | 功能齐全，真实模型效果没有评测 |
| 扩展生态 | 6% | 8.5 | 9.0 | 7.0 | 兼容 Codex 格式；没有插件市场，`tool_search` 只按关键词匹配 |
| Git / Worktree / Checkpoint / Review | 6% | 8.5 | 8.5 | 8.0 | Rewind 只限 Git 会话，没有 AI 代码评审 |
| 交互表面（CLI / IDE / SDK / 无头模式） | 6% | 9.5 | 9.5 | 4.5 | 只有 Desktop |
| 桌面 GUI 体验 | 4% | 8.5 | 8.5 | 7.5 | 多项功能标注“待人工验收” |
| 性能与成本效率 | 4% | 8.5 | 8.5 | 5.0 | 一题 60 次调用、581 万输入 token 仍未完成 |
| 评测与质量体系 | 3% | 9.5 | 9.5 | 5.0 | 框架设计严谨，结果几乎没有 |
| 分发与运维 | 3% | 9.5 | 9.5 | 4.5 | 未签名，无自动更新，无崩溃诊断 |
| 自动化与外部入口 | 2% | 8.5 | 9.0 | 7.0 | 国内 IM 渠道是独有优势；没有 computer use |
| 加权总分 | 100% | 8.9 | 8.9 | 6.4 | |

## 6. 关键差距

按影响从大到小排列。

1. 效果没有证据，也没有迭代飞轮。Codex 和 Claude Code 的模型在自家 Harness 上训练，补丁语法和工具语义与模型行为一致。Eidos 无法复制这一点，只能通过评测把 Harness 适配到各个模型。
2. Token 与时延效率偏低。阶段零第二批的记忆快照题用 60 次调用、5,812,047 个输入 token（平均每次约 9.7 万，缓存读取约 97%），488 秒后仍触及调用上限。[当前限制](../current/limitations.md#repository-intelligence)已记录两处前缀缓存失效：`runtime-permissions` 层的 Available tools 清单会在 Run 中途变化；`selected-skill:*` 插在历史消息之前。协议与界面都不显示缓存命中率。
3. 交互表面只有 Desktop。Eidos 没有无头模式（类似 `codex exec` 或 `claude -p`），也没有 SDK、TUI 或 IDE 插件，评测只能通过内部 RuntimeClient 驱动。Runtime 本身就是 stdio JSON-RPC 服务，结构接近 Codex App Server，因此 CLI 和 SDK 只需要一层薄客户端。
4. 编码回路有四处断点：
   - 没有 LSP 或类型诊断，只在 `apply_patch` 成功后提示新引入的语法错误。
   - 不能管理跨轮的持久后台进程，“启动 dev server → 浏览器验证”这条前端主流程断开。
   - 非 Git 会话、多目录项目的次级文件夹和 Projectless 会话都不能回退。
   - `/review` 只打开 Diff 面板，没有 AI 代码评审。
5. 分发与验收欠账。签名和公证缺 Apple 凭据，没有自动更新。多项功能尚未经过真实环境验收：飞书与企业微信、团队的真实模型效果、网页搜索的真实 Key、火山引擎 Agent Plan 的思考参数。

内部复杂度也是风险：

- 超大文件：[sessions.py](../../runtime/eidos_runtime/application/sessions.py) 约 3,800 行，[server.py](../../runtime/eidos_runtime/protocol/server.py) 约 3,200 行，[ExecutionFeed.tsx](../../desktop/renderer/src/components/ExecutionFeed.tsx) 约 4,800 行。
- 文档膨胀：[capabilities.md](../current/capabilities.md) 与 [limitations.md](../current/limitations.md) 合计约 330 KB，按日期堆叠，人和编码 Agent 都难以完整阅读。
- [AGENTS.md](../../AGENTS.md) 约 39 KB，每次编码 Agent 会话都会读入上下文。

## 7. 方向与定位

- 不在 GPT 和 Claude 上与 Codex、Claude Code 比最佳体验。那是模型与 Harness 联合训练的结果。Eidos 的比较优势是国产及多模型、本地运行、可审计的持久化和国内渠道。
- 真正的竞争对象是“Claude Code 或 Codex CLI 接 Kimi、GLM、DeepSeek 的兼容端点”，不少国内开发者已经这样使用。评测应当做同模型跨 Harness 对照：同一个 DeepSeek V4.1 或 Kimi K3.1，分别在 Eidos、Codex CLI（自定义 provider）、Claude Code（Anthropic 兼容端点）上跑同一批题，直接量出 Harness 本身的价值。
- 建立模型适配层。按模型家族配置工具方言：编辑格式（补丁或精确替换）、是否并行调用工具、提示词变体、默认思考档位。默认值由评测数据决定，不凭经验设定。

## 8. 分阶段路线

周期按 1 到 2 人加 AI 辅助估算，合计约 6 到 8 个月。P1 是其他阶段的前提，P2 与 P3 可以部分并行。

| 阶段 | 周期 | 核心事项 | 退出标准 |
| --- | --- | --- | --- |
| P0 收敛 | 2 周 | 冻结新功能，渠道、团队、自动化转入维护。重组文档：现状页按功能写，变更记录进 CHANGELOG，`AGENTS.md` 分拆到各目录。评测流量绕开本机代理，查明连接失败耗时问题（第 9 节第 1 项）。定义北极星指标。 | seed-10 完整跑完一轮，没有服务异常 |
| P1 评测飞轮 | 4 到 6 周 | 题库扩到 60 到 100 题：SWE-bench Verified 子集、终端任务、Eidos 自有回归题、中文办公与文档任务。每晚自动回归，加轨迹查看器和失败分类。做同模型跨 Harness 对照。 | 每个 PR 都能看到 pass@1、token 与时延的变化；拿到对照基线 |
| P2 核心回路 | 6 到 8 周 | 上下文瘦身，修复缓存断点并显示命中率。按模型配置工具方言。加入后台进程管理、LSP 诊断和 AI `/review`，要求修改后运行测试。非 Git 会话支持文件级 Checkpoint。 | 同模型下 pass@1 不低于 Codex 与 Claude Code，单题 token 降低 30% 到 50% |
| P3 1.0 交付 | 4 到 6 周 | 签名公证、自动更新、诊断包导出、首次引导。演练备份恢复，优化长会话性能，请第三方审计沙盒。招募 20 到 50 人 Beta。 | 干净机器上安装、升级、回滚全部走通 |
| P4 多表面 | 6 到 8 周 | `eidos exec --json` 无头模式、TUI、从现有 Schema 生成 TypeScript 与 Python SDK、GitHub Action、MCP Server 模式。 | 评测和 CI 全部改走公开 CLI |
| P5 生态 | 持续 | 插件市场、Skill 与 Agent 共享、macOS computer use、Windows 正式版与 Linux。多 Agent 的效果先用评测证明，再扩展。 | — |

## 9. 近期优化点

1. 查清连接失败为什么耗时约 75 秒。`seed-10-f-03` 中 187 次连接失败的耗时中位数为 75.009 秒，与 macOS `net.inet.tcp.keepinit` 一致；但代码中的连接超时是 10 秒（[pydantic_factory.py:108](../../runtime/eidos_runtime/model/pydantic_factory.py:108)、[pydantic_ai_client.py:236](../../runtime/eidos_runtime/model/pydantic_ai_client.py:236)）。这说明超时在该阶段没有生效，或者被重试叠加。普通用户在网络异常时也会遇到同样的长时间等待。
2. 修复第 6 节记录的两处缓存断点，并在 `/status` 显示缓存命中率。
3. 按分项统计上下文 token（系统提示词、工具定义、检索证据、历史），先削减最大的一块。
4. 单独处理 `MODEL_PROTOCOL_ERROR` 终止 Run 的问题。`seed-10-f-03` 有 24 次协议错误，其中 3 个 Run 以该错误结束。
5. 对编辑工具做 A/B：`apply_patch` 与精确替换式编辑，在 DeepSeek、Kimi、GLM 上分别评测。
6. 支持跨轮的持久后台进程，打通“启动 dev server → 浏览器验证”。
7. 把 `/review` 升级为 AI 评审，复用 `verifier` 子 Agent。
8. 把 LSP 或类型检查诊断接入 `apply_patch` 的结果。
9. 非 Git 会话支持文件级 Rewind。
10. 拆分超大文件，重组文档，压缩 `AGENTS.md`。

## 10. 来源

外部资料检索于 2026-12-02。更新日志聚合站与媒体报道只用于时间线参考，具体行为以官方文档为准。

- Codex：[Changelog](https://developers.openai.com/codex/changelog)、[App Server](https://developers.openai.com/codex/app-server.md)、[Agent approvals & security](https://developers.openai.com/codex/agent-approvals-security.md)、[CLI features](https://developers.openai.com/codex/cli/features)、[Releasebot 更新汇总](https://releasebot.io/updates/openai/codex)、[Neowin：Codex Cloud 浏览器与 computer use](https://www.neowin.net/news/openais-codex-cloud-can-now-use-a-browser-and-desktop-to-build-and-test-apps/)、[9to5Mac：GPT-6.2 进入 Codex](https://9to5mac.com/2026/11/17/openai-upgrades-chatgpt-and-codex-with-new-gpt-6-2-astra-and-sol-models/)
- Claude Code：[Changelog](https://code.claude.com/docs/en/changelog)、[Agent teams](https://code.claude.com/docs/en/agent-teams)、[Auto mode](https://claude.com/blog/auto-mode)、[每周更新汇总](https://www.vibecoding.cz/en/updates/claude-code/)、[2026-11-23 至 29 更新](https://aiparabellum.com/whats-new-in-claude-code-nov-23-29/)
- Eidos：第 2 节列出的当前说明与评测记录。

返回 [调研目录](README.md)。
