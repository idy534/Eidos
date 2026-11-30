# 验证与评估

本目录回答“某次判断有何证据、某次改动验证了什么”。文档和证据保留记录时的版本、输入、命令、范围与限制。历史通过结果不代表当前工作区已经通过相同检查。

## 记录索引

| 日期 | 文档 | 记录范围 |
| --- | --- | --- |
| 2026-11-30 | [`seed-10-f-03` 服务异常记录](eidos-seed-10-f-03-2026-11-30.md) | TUN 假 IP、连接失败分布和受影响的尝试。 |
| 2026-11-29 | [Eidos 阶段零实测记录](eidos-stage-zero-2026-11-29.md) | 两道真实任务的校准、运行、判分、用量和隔离证据。 |
| 2026-11-29 至 11-30 | [Eidos 阶段一验收记录](eidos-stage-one-2026-11-29.md) | 首批十题的校准、F 通道验收和首个基线结果。 |
| 2026-10-25 | [文档与源码核对记录](documentation-source-audit-2026-10-25.md) | 当前文档、README 与架构图的差异修正、源码依据和仍存的目标差距；本轮仅执行文档静态检查。 |
| 2026-10-14 | [Session 消息队列设计检查](queued-messages-design-qa-2026-10-14.md) | 输入框上方消息队列的视觉对照、交互检查和当次定向验证；截图未入库。 |
| 2026-10-18 | [上下文管理验证记录](context-management-2026-10-18.md) | Context Usage、分项、压缩、排队消息和离线 / 模型评估的当次结果。 |
| 2026-10-19 | [压缩触发与 Codex 对照](context-compaction-policy-2026-10-19.md) | 一个已保存 Run 的只读诊断、源码对照与后续建议。该次记录没有运行测试。 |
| 2026-10-20 | [模型重试第一、二阶段交付记录](model-retry-validation-2026-10-20.md) | 当次实现范围、定向验证、已有失败和未验证内容。 |

## 证据文件

- [2026-10-19 压缩触发证据](context-compaction-policy-2026-10-19-evidence.json) 保存该次诊断的事件、投影与源码信息。
- 2026-10-18 的评估结果保存在 context-compaction-2026-10-18/：
  - [离线评估](context-compaction-2026-10-18/offline.json)
  - [DeepSeek 任务评估](context-compaction-2026-10-18/deepseek-free-task.json)
  - [DeepSeek 补充基线](context-compaction-2026-10-18/deepseek-free-additional-baseline.json)

维护者新增记录时，应说明日期、验证对象、实际命令、结果和未覆盖范围。评估正文与证据文件应一起维护，原始历史数字不能随当前结果改写。

返回 [文档入口](../README.md)。
