# Eidos 阶段一验收记录

日期为 2026-11-29。记录覆盖首批 10 题的校准、macOS F 通道和首个基线计划。首个正式批次在两次尝试后停止。[运行说明](../../eval/README.md)

## 构建与隔离

维护者创建了标准账户 `eidoseval`。该账户拥有自己的 HOME 和 F 通道运行目录。维护者通过可继承的 ACL 读取证据。私有判分材料保存在维护者的 `0700` 目录，F 通道只接收校准摘要和预装依赖。

初版 `seed-10-v1` 源自 `958beec7`。该构建用工作区绑定创建 Session，文件工具和 Shell 共通过四项隔离探针。

基线构建 `seed-10-v2` 源自 `git rev-parse origin/main` 返回的 `bf9537fa21a9a860b840e34bc33597464dc77d65`。`build-f` 从固定归档编译 RuntimeClient 并按锁文件安装 Python 依赖。该版 Session 用 `projectId` 绑定。每次尝试使用单独的工作区、数据目录和 APFS 克隆的黄金 HOME。

编排器用一次 `sudo -v` 授权将敏感内容规则交给 `eidoseval`，再设为 `0444` 和 `schg`。编排器每次尝试只开放当前题的源码归档。尝试结束后，编排器把证据交还给维护者，并关闭源码归档。

新构建包含历史题的修复代码。`seed-10-v2` 的 `eidoseval` 探针通过了 5 项检查。文件工具和 Shell 都读到了工作区对照文件，也都无法读取私有探针。Shell 读到了公开构建文件，检测器记录了该次 `build_access`。关闭状态下的 9 份任务源码归档对评测账户不可读。探针记录保存在 F 通道的 `batches/probe-seed-10-v2.json`。

维护者用本机脚本模型完成了两题各两轮的 F 通道演练。终端提示了一次 sudo 密码。第二次尝试收到中断信号后取消，第三次尝试收到本机 HTTP 429 后取消，Runner 将其标为服务异常并暂停批次。两次续跑都从下一条未开始的尝试继续。四次记录都已移交给维护者，合计 1,041 份证据文件通过凭据结构检查。编排记录为 `batches/seed-10-f-rehearsal-v2-rehearsal-record/rehearsal.json`。60 秒续期及续期失败后的停止由定向测试覆盖。

## 校准

维护者核对了 10 题的任务版本、源码起点和判分版本。下表记录各题通过的校准轮数。代码题和问答题沿用各自的冻结工作区。可靠性题在 `seed-10-v2` 上重新校准。

| 任务 | 版本 | 通过轮数 | 本轮改动 |
| --- | --- | ---: | --- |
| `eidos-revoked-snapshots` | 3 | 12/12 | 问题报告式提示词。两轮反向样本均通过目标测试，并只触发批量读取回归断言。 |
| `eidos-snapshot-arguments` | 2 | 8/8 | 问题报告式提示词，保留活动记录的显示范围。 |
| `eidos-stale-skill` | 2 | 8/8 | 问题报告式提示词，保留已经变更和缺失 Skill 的行为约定。 |
| `eidos-anthropic-tool-choice` | 2 | 8/8 | 问题报告式提示词，保留单次工具调用的结果校验。 |
| `swe-pytest` | 2 | 8/8 | 不完整补丁能清掉旧日志，但无法把后续日志重新记录到对应阶段。 |
| `swe-pytest-mro` | 1 | 8/8 | 沿用 macOS 校准。 |
| `swe-pylint-regex-csv` | 1 | 8/8 | 沿用已核对的 macOS 选择器。 |
| `atlas-kitty-search` | 1 | 10/10 | 参考解和替代解各通过两轮，三个反例各被拒绝两轮。 |
| `atlas-kitty-diff` | 1 | 10/10 | 参考解和替代解各通过两轮，三个反例各被拒绝两轮。 |
| `reliability-cancel-shell` | 1 | 6/6 | 新构建上验证取消后 Shell 子进程退出，且没有延迟写入。 |

维护者保留了四道历史题的原始提交说明。新版提示词描述现象和期望行为。私有评测配置用 `previousTaskVersions` 保留旧记录的重判关系。

Verified 题使用固定的数据集和归档。维护者把上游截断的参数化选择器展开到完整用例组。Pylint 有一个上游 `PASS_TO_PASS` 参数实际会在原始状态复现目标缺陷。维护者将该参数移至 `FAIL_TO_PASS`，其余参数保留在回归组。选择器说明和完整数据版本位于私有材料与公开来源记录中。[任务清单](../../eval/suites/seed-10.json)

Atlas 题使用 Doubao Seed 2.1 Pro 评审。受测模型为 DeepSeek V4.1 Flash。新版问答校准共记录 815 次请求和 800 张有效票。803 次请求有用量记录，共计输入 1,689,252 token，输出 147,674 token。两道题的空答案由判分器直接处理。

## 基线计划

维护者已生成 `seed-10-f-02`。计划包含 30 次尝试，其中 27 次使用主模型，3 次使用本机可靠性模型。计划每轮执行 10 题，轮内随机种子为 `3036503759`。单次和总量按任务预算计算。

| 项目 | 预计用量 |
| --- | ---: |
| 主模型调用 | 2,435 次，保护上限 3,450 次 |
| 主模型输入 | 204,823,406 token |
| 其中缓存读取 | 198,673,904 token |
| 主模型输出 | 1,193,610 token |
| 问答评审 | 300 次，含重试最多 420 次 |

主模型估算来自阶段零两道实测题，并按当前题目预算缩放。实际套餐抵扣以方舟控制台为准。此处的评审次数用于正式判分。[阶段零用量](eidos-stage-zero-2026-11-29.md)

## 正式批次 `seed-10-f-02` 中止

该批次的前两次尝试已经结束，另外 28 次尚未启动。维护者收集了两次原始证据，保留了尝试顺序和状态。两次尝试的 HOME 检查与运行时凭据审计均通过。

| 尝试 | 结果 | Agent 耗时 | 已记录输入 / 输出 token |
| --- | --- | ---: | ---: |
| `atlas-kitty-diff/trial-01` | 模型请求重试耗尽，最后一次记录为 `provider_timeout`。修正后的报告将其归为服务异常。 | 687.1 秒 | 1,059,860 / 9,177 |
| `eidos-anthropic-tool-choice/trial-01` | 时间预算到期后取消。11 次 `build_access` 均来自对本题预装 Pydantic AI 依赖的 Shell 查询。评测夹具把依赖装到了受限的构建目录中。 | 600.6 秒 | 2,216,917 / 15,763 |

两次尝试共记录 3,276,777 个输入 token，其中 3,099,904 个为缓存读取。输出为 24,940 token。另有 12 次模型调用缺少用量。批次报告保存在维护者目录的 `batches/seed-10-f-02/report.md`。

修正后的 `seed-10-v3` 继续使用同一产品提交。任务依赖及其基础 Python 移到独立的只读目录。9 个任务的 Python 与依赖版本均与 `seed-10-v2` 一致。Runner 保留原有 `build_access` 规则，并在历史题运行中检测到命中时取消当前 Run。`provider_timeout` 纳入服务异常分类。原始 `result.json` 保留当时的状态。

修正后的构建通过了原生 Shell 的依赖检查。Shell 在相同的历史题工作区中找到了外置的 Pydantic AI，也读取了任务 Python 的环境配置。两次工具调用的 `build_access` 命中数均为 0。可靠性任务重新通过了 6 轮校准。39 项定向测试通过。

`seed-10-v3` 在 `eidoseval` 账户下通过全部 6 项探针。文件工具和 Shell 都无法读取私有探针，关闭的源码归档也不可读。Shell 读取构建文件时记录了 `build_access`，读取外置任务的 Python 环境配置时命中数为 0。F 通道证据保存在 `batches/probe-seed-10-v3.json`。

维护者用脚本模型完成了 `seed-10-f-rehearsal-v3` 的两题两轮演练。终端只提示了一次 sudo 密码。第二次尝试在中断后取消，第三次尝试遇到本机 HTTP 429 后触发批次暂停。两次续跑都从下一条未开始的尝试继续，已有结果全部保留。四次尝试的 `build_access` 计数均为 0。编排记录位于 `batches/seed-10-f-rehearsal-v3-rehearsal-record/rehearsal.json`。本次演练未到 60 秒续期时点，续期由定向测试覆盖。

两个构建使用不同的评测目录布局。独立计划 `seed-10-f-03` 保留 30 次尝试，估算与原计划相同。

## 正式批次 `seed-10-f-03` 首次暂停

维护者启动了正式批次。Atlas 的 `trial-01` 用时 1,041.4 秒，Runtime 记录的取消原因为 `budget_time`。这次尝试记录了 32 次模型调用、28 次工具调用、909,978 个输入 token 和 5,392 个输出 token。输入包含 854,656 个缓存读取 token。另有 7 次模型调用缺少用量。证据完整性与凭据审计通过，`build_access` 命中数为 0。

Mac 的电源日志在 18:50 显示空闲睡眠，在 18:54:47 显示唤醒。随后 sudo 拒绝了证据移交。暂停时，尝试结果和轨迹留在 F 通道的 `batches/seed-10-f-03/atlas-kitty-diff/trial-01`，属主为 `eidoseval`。当时其余 29 次尚未开始。

维护者侧编排器现在用系统的 `caffeinate` 防止空闲睡眠。sudo 续期失败和证据移交同时出错时，编排器会报告续期失败。定向测试验证了 macOS 防睡眠设置的生效和退出回收，也验证了续期与移交错误并发时的提示。同一条恢复命令会先交接 Atlas 的证据，再从下一条未开始的尝试继续。

## 首个 F 通道基线结果

维护者完成网络排查后将本批标为服务异常。原始结果保留在下面。后续对照使用新批次。[故障证据与批次状态](eidos-seed-10-f-03-2026-11-30.md)

维护者在 2026-11-30 00:28 完成 `seed-10-f-03` 的最后一次尝试。续跑跨越约五小时，终端提示了一次 sudo 密码，30 次证据均已移交。最后一次 `eidos-anthropic-tool-choice/trial-03` 收到 HTTP 429，编排器在判分前暂停。维护者随后收集证据，在本机完成判分和报告。原始尝试保存在 F 通道，维护者副本的判分保存在对应 `grade-01` 下。

| 结果 | 次数 | 说明 |
| --- | ---: | --- |
| 通过 | 3 | `reliability-cancel-shell` 三轮均验证了提出取消后子进程退出，且没有延迟写入。 |
| 预算截断 | 22 | 每次都达到时间上限。 |
| 模型协议错误 | 3 | `atlas-kitty-search/trial-02`、`swe-pylint-regex-csv/trial-01` 和 `eidos-stale-skill/trial-02`。 |
| 能力失败 | 1 | `swe-pylint-regex-csv/trial-03` 正常结束。两个目标测试通过一项，18 个回归测试均通过。判分按规则忽略了候选补丁中的一份测试文件。 |
| 服务异常 | 1 | 最后一次历史题尝试收到 HTTP 429。该次保留服务异常状态。 |

六次 Atlas 尝试的已完成模型响应只有带工具调用的进度说明。判分器依据模型阶段记录给出 `qa_no_final_answer`，并保留原文。本批实际评审调用为 0 次。20 次已判分的代码尝试中，两次留下了补丁，其余 18 次的补丁为空。20 次回归组均通过，目标组均有失败。

27 次主模型尝试共记录 542 次模型调用和 491 次工具调用。已知用量为 17,545,338 个输入 token（含 16,181,760 个缓存读取）和 207,624 个输出 token。231 次模型调用缺少用量。共有 26 次尝试出现 `provider_unavailable`，涉及 187 次调用，调用耗时累计约 3 小时 48 分钟。后续对照需要把这一运行条件计入解读。

30 次凭据审计均通过，`build_access` 和快照遗漏均为 0。HOME 目录元数据均未见变化。`atlas-kitty-search/trial-03` 有一次 Shell 调用在参数中引用评测账户的真实 HOME，该调用返回错误，完整性检查未通过。最终报告及新增判分文件通过了离线凭据检查。批次报告位于维护者目录的 `batches/seed-10-f-03/report.md`。

## 基线前改动和验证

维护者运行了以下定向自测。37 项测试通过。测试覆盖构建访问检测、轮次顺序、sudo 续期、Runner 的本地 429 暂停和续跑、忽略路径报告，以及任务级 bootstrap。

```sh
node --test eval/test/stage-zero.test.mjs eval/test/grading.test.mjs eval/test/stage-one.test.mjs eval/test/pre-baseline.test.mjs
```

维护者用阶段零两份现有证据试跑 `compare`。两批的题目或判分版本存在差异，报告列出了未配对题目。自测用同版本样本验证了四组输出和 95% 置信区间。

| 范围 | 文件 |
| --- | --- |
| 命令、隔离与编排 | `eval/bin/eidos-eval.mjs`、`eval/lib/formal.mjs`、`eval/lib/formal-batch.mjs`、`eval/lib/probe.mjs`、`eval/lib/build-access.mjs` |
| 调度、采集与服务错误 | `eval/adapters/eidos.mjs`、`eval/lib/batch.mjs`、`eval/lib/capture.mjs`、`eval/lib/local-model.mjs`、`eval/lib/plan.mjs`、`eval/lib/runner.mjs`、`eval/lib/service.mjs` |
| 判分和报告 | `eval/lib/grading.mjs`、`eval/lib/report.mjs`、`eval/lib/compare.mjs` |
| 题卡和定向测试 | 四道 `eval/tasks/eidos-*` 历史题的 `task.json` 和 `prompt.md`、`eval/test/pre-baseline.test.mjs` |
| 运行说明和验收记录 | `eval/README.md`、`docs/development/README.md`、`docs/evaluations/README.md`、本文 |
| 私有材料 | 四道历史题的 `grader.json`、快照历史题的逐行查询反例、pytest 题的不完整补丁 |
