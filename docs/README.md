# Eidos 文档存档

> 本目录是开发过程中积累的历史存档，自 2026-12-05 起冻结，不再随代码同步。内容可能已与实现不一致，不作为实现依据；当前行为以生产代码和自动化测试为准。

本目录按用途组织文档。

## 当前说明

读者从 [当前实现说明](current/README.md) 查看整体架构、能力、限制与执行规则，再按需进入 [当前功能说明](current/features/README.md)。

读者可以在 [2026-10-25 文档与源码核对记录](evaluations/documentation-source-audit-2026-10-25.md) 查看本轮发现的差异、修正和仍存的实现差距。

读者从 [架构专题](architecture/README.md) 查看 Harness 的组成、机制与源码入口，也可以直接打开 [进程架构图](architecture/overview.html) 或 [Harness 离线图集](architecture/harness-atlas.html)。

## 按用途查找

| 目录或入口 | 内容 |
| --- | --- |
| [current/](current/README.md) | 当前实现的整体说明；具体功能集中在 features/。 |
| [architecture/](architecture/README.md) | 系统组成、算法、时序、源码入口和架构图源。 |
| [requirements/](requirements/README.md) | 用户目标、需求范围和已有需求章节的索引。 |
| [design/](design/README.md) | 具体功能的方案、设计过程和实施记录。 |
| [research/](research/README.md) | 服务选型、产品对照和实施前的缺口分析。 |
| [evaluations/](evaluations/README.md) | 带日期的验证、评估与证据。 |
| [development/](development/README.md) | 专题配置、定向检查、人工验收、打包细节与诊断。 |
| [archive/](archive/README.md) | 已冻结的旧 PRD、TDD、Decision、阶段与参考资料。 |
| [DEVELOPMENT.md](../DEVELOPMENT.md) | 基础环境、安装、启动、常用检查与构建入口。 |

## 分类边界

- current/ 说明当前实现。architecture/ 解释它的结构和机制。两类文档都需要对照源码与测试维护。
- current/features/ 保存插件、Hooks、记忆、渠道、定时任务和网页搜索的当前说明。design/ 保存这些功能的设计过程，两者不混作同一种证据。
- requirements/ 直接指向已有的需求章节，不复制第二份需求正文。
- evaluations/ 只证明记录时的验证范围。历史通过结果不代表当前版本已经通过相同检查。
- archive/ 按版本和阶段保留原始资料。历史 PRD 与 TDD 统一从对应归档目录进入。

## 存档规则

- 存档文档只读，修改代码时不需要同步更新。
- 需要长期保留的新结论写成测试、类型或检查；确需记录的调研与评估按日期放入对应子目录，并注明验证范围。
