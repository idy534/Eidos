# 调研与对照

本目录回答“有哪些选择、方案还有哪些缺口”。文档保留调研时的来源、源码观察和建议。服务价格、外部产品行为和当时的实现缺口可能已经变化，读者不能把它们当成当前事实。

## 材料索引

| 文档 | 材料范围 | 后续入口 |
| --- | --- | --- |
| [子 Agent：Codex 对照与 Eidos 实现](agent-delegation-alignment.md) | PR #95 的公开行为对照与当时边界。 | [自定义子 Agent 设计](../design/custom-subagents-design.md)、[当前架构](../current/architecture.md) |
| [本地定时任务：延迟工具与方案缺口复核](scheduled-tasks-gap-review.md) | 实施前的工具发现、来源、触发竞争与恢复检查。 | [整体方案 V3](../design/scheduled-tasks-research-and-design.md)、[当前定时任务](../current/features/automations.md) |
| [内置网页搜索调研与筛选](web-search-research-and-selection.md) | 搜索服务、费用、限制和最初选型建议。 | [后续实现方案](../design/web-search-implementation-design.md)、[当前网页搜索](../current/features/web-search.md) |
| [任务拆解与步骤清单](task-checklist-research.md) | Codex `update_plan`、Claude Code TodoWrite / Task 工具的公开行为与源码，以及 Eidos 执行期步骤清单的方案建议。 | [Plan 与协作](../architecture/collaboration-planning.md)、[上下文压缩](../architecture/context-compaction.md) |
| [目标模式 `/goal`](goal-mode-research.md) | Codex 目标扩展源码、Claude Code `/goal` 官方文档，以及 Eidos Session 级目标与续跑 Run 的方案建议。 | [Durable Agent Loop](../architecture/runtime-loop.md)、[Plugin Hooks](../current/features/hooks.md)、[任务拆解与步骤清单](task-checklist-research.md) |
| [Codex 桌面端资源位置与准备时机](codex-desktop-runtime-resources.md) | 本机 Runtime 目录、启动下载日志、依赖工具行为，以及 Eidos 统一目录和沙盒建议。 | [文档资源裁剪与按需下载](../design/document-resource-delivery.md) |
| [Harness 成熟度评估：Codex / Claude Code 对照](harness-maturity-assessment-2026-12-02.md) | 2026-12-02 基于 `release/0.5.8` 的能力盘点、成熟度分级、分维度评分、关键差距与分阶段路线建议。 | [当前能力](../current/capabilities.md)、[当前限制](../current/limitations.md)、[验证与评估](../evaluations/README.md) |
| [Windows 沙盒：Agent Harness 调研](windows-sandbox-agent-harnesses.md) | Windows 隔离原语，Codex、Copilot CLI、VS Code、Antigravity、srt、Claude Code、Gemini CLI、Cursor 的做法，以及 MXC 的版本、策略与已知问题。 | [Windows 沙盒适配设计](../design/windows-sandbox-design.md) |

专题设计原本包含调研背景时，正文仍完整保留在 [设计目录](../design/README.md)。带运行证据的诊断与评测放在 [验证与评估](../evaluations/README.md)。更早的外部技术参考保存在 [历史参考资料](../archive/references/README.md)。

返回 [文档入口](../README.md)。
