# 设计与实施记录

本目录回答“功能怎样实现、各层怎样配合”。文档保留设计过程、分支状态、实施记录和后续范围。维护者需要按原文的时间和验证范围阅读，不能把整份方案当成当前实现。

用户目标与范围可以从 [需求索引](../requirements/README.md) 进入。当前行为以 [当前说明](../README.md#当前说明)、源码和测试为准。

## Agent 与 Session

- [自定义子 Agent](custom-subagents-design.md)：TOML 定义、模型选择、引用、权限与分阶段实施记录。
- [Session 聊天分叉](session-conversation-fork-design.md)：产品规则、继承历史、文件环境、持久化与界面方案。
- [Agent Team 调研与设计](agent-team-research-and-design.md)：业界团队模式调研、与现有子 Agent 的差距、Session 级团队协作层方案与分期；P0 至 P2 已实施，P3 常驻团队仍在路线图中。
- [Agent Team P0 与 P1 详细设计](agent-team-p0-p1-design.md)：子 Agent Worktree、交付与整合、Team MVP 的数据模型、看板与私聊、唤醒调度、工具、协议、界面与验收；已实施，实施差异见第 8、9 节。

## 外部 Harness

- [外部 Harness 接入调研与设计](external-harness-research-and-design.md)：介绍 Codex、Claude Code 和 ACP 系厂商 CLI 的程序化接口与 T3Code 等参照，并给出 Eidos 的推荐方案（委派子 Agent、会话引擎、通用 ACP 引擎）、与核心语义的边界和 L0–L4 分级。Eidos 自身的 CLI 模式后置，作为 E1–E3。当前为设计方案。
- [Eidos CLI：exec 与交互式终端](eidos-cli-design.md)：`eidos exec`（C1）与交互式终端（C2）的状态模型、只读 profile、内存模型、公开事件、退出码、信号与测试；C1、C2 已实现。

## 记忆

- [记忆系统优化详细设计](memory-optimization-design.md)：索引容量、同项目会话检索、整理与遗忘、局部写入、规则文件预算、来源分类与评测；当前为设计方案。

## 本地定时任务

- [本地定时任务整体方案 V3](scheduled-tasks-research-and-design.md)：任务范围、触发行为、架构、权限与实施顺序。
- [automation 工具详细设计 V3](automation-tool-design.md)：工具发现、参数、绑定、幂等、权限与失败处理。
- 方案采用前的检查见 [延迟工具与缺口复核](../research/scheduled-tasks-gap-review.md)。

## 渠道

- [钉钉渠道接入方案与实施记录](dingtalk-channel-design.md)：消息接收、Session 路由、普通 Run、回复与恢复。
- [飞书与微信渠道方案](feishu-wechat-channel-design.md)：飞书、企业微信的接入，以及个人微信的独立调研与后续边界。

## 搜索

- [聊天与文件搜索方案](search-research-and-design.md)：侧栏搜索、Session 查找、文件查找与后续阶段。
- [内置网页搜索实现方案](web-search-implementation-design.md)：服务选择后的设置、协议、凭据与工具执行设计。
- 服务选择前的材料见 [网页搜索调研与筛选](../research/web-search-research-and-selection.md)。

## 浏览器操作

- [浏览器操作能力设计方案](browser-automation-design.md)：选型、BrowserHost、沙盒、工具面、授权、上下文与分阶段实施；当前为设计方案。
- [MCP 工具调用展示优化](mcp-tool-display-design.md)：截图可见、MCP 工具行的标题、结果、参数与错误展示，以及浏览器结果的结构化投影；当前为设计方案。
- [与用户共用 Chrome（标签组模式）](shared-chrome-tab-group-design.md)：基于 Playwright Extension 的标签组共用、本机代理、令牌、授权与分阶段实施；P1、P2 已实施。

## 平台与沙盒

- [任务执行时防止系统休眠](keep-awake-design.md)：Desktop 电源开关、任务状态与人工审批判断、macOS 验证；已实施。
- [Windows 沙盒适配设计](windows-sandbox-design.md)：V2 方案，MXC ProcessContainer 后端、基于 MXC V1 Rust SDK 的随包 helper、与 macOS 对齐的权限映射、Shell/Hook/本地 MCP 接入、实机验证清单与分期；当前为设计方案，尚未实施。调研材料见 [Agent Harness 调研](../research/windows-sandbox-agent-harnesses.md)。

## 执行流

- [实时活动行](live-activity-line-design.md)：Run 末尾的一行实时状态与思考摘要，取代“正在思考”，含 [交互设计稿](live-activity-line-mockup.html)；P1、P2 已实施。
- [步骤清单](todo-progress-design.md)：`update_todos` 工具、上下文投影、按模型开关，以及输入框上方唯一的进度托盘，含 [交互设计稿](todo-progress-mockup.html)；P0 已实施。
- [后台任务](background-tasks-design.html)：长 Shell 自动转入后台、结果送达模型并唤醒原 Run，以及查看运行中和已完成任务的「后台任务」面板；含交互稿与 Claude Code、Pydantic AI 的对照；已实施，当前行为见 [Agent Shell](../current/features/agent-shell.md#后台任务)。

## 文档资源

- [文档资源裁剪与按需下载](document-resource-delivery.md)：安装包资源分类、本地复用、后台准备与现有依赖绑定的调整范围；当前为设计方案。

## 评测

- [Claw-Eval 结果驱动的 Eidos 优化方案](claw-eval-improvement-plan-2026-12-03.md) 根据 79 题复核与复跑证据，给出审批、评分、长文取证和运行恢复的分级优化与验收方案。
- [Eidos 评测程序与执行方案（macOS）](evaluation-system-design.md)：只在 macOS 上实施的评测规格，包括三档隔离通道、带答案的题库、生产协议驱动、DeepSeek Harness 一次性同模型对照、外部判分、分层运行、机制消融和分阶段实施；当前为设计方案，评测程序尚未实现。

## 缺陷与改进追踪

- [Eidos 问题修复与清零清单（按 Batch 归类）](issue-remediation-checklist.md)：基于 `main` 分支（`v0.5.7`）审计沉淀的 24 项待修复问题分 Batch 清零追踪单（含代码范围、修复建议及已归档的 6 项延后/不适用决策）。

## 相关入口

- [当前专题架构](../architecture/README.md) 描述需要与现行源码同步维护的结构。
- [历史 TDD](../archive/design-v0.4/tdd/README.md) 保存旧版本的技术设计。
- [验证与评估](../evaluations/README.md) 单独保存验证范围和证据。

返回 [文档入口](../README.md)。
