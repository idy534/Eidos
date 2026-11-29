# Eidos 阶段零评测

本程序需要 Apple Silicon macOS、Node 22、pnpm 11、uv 和 Xcode Command Line Tools。程序用编译后的 RuntimeClient 启动 Eidos。D 通道的结果只提供本机开发信号。

## 准备和校准

维护者给 `EIDOS_EVAL_RUNS_DIR` 和 `EIDOS_EVAL_PRIVATE_DIR` 选择两个独立的绝对路径。目录权限为 `0700`。真实批次将这两个目录放在系统临时目录以外，因为 Eidos Shell 对系统临时目录有写权限。

维护者将 Eidos 历史题的 `grader.json`、`grader.py`、修复提交的测试以及校准补丁放进 `$EIDOS_EVAL_PRIVATE_DIR/eidos-revoked-snapshots/`。SWE-bench 导入器从 Hugging Face 的 Verified 数据集读取候选题，固定数据集版本和代码起点。导入器把题目写进 `eval/tasks/swe-pytest/`，把测试与补丁留在私有目录。

```sh
pnpm build:main
node eval/bin/eidos-eval.mjs prepare --online
node eval/bin/eidos-eval.mjs validate
```

Fixture Manager 在 `prepare` 阶段运行 uv，准备独立的 Python 环境。维护者可以使用 `--task eidos-revoked-snapshots` 或 `--task swe-pytest` 单独准备或校准。校准在新副本中各跑两次。校准必须看到原始代码和不完整补丁的目标测试失败，参考补丁必须通过目标和回归测试。Eidos 历史题还检查替代解。校准摘要保存在 `fixtures/<task>/calibration.json`，详细日志留在私有目录。

维护者可以为 `prepare --online` 单独设置 `https_proxy` 等标准代理变量。试验和判分使用各自的进程环境，代理设置只用于联网准备。

pytest 题使用 Python 3.12。Fixture Manager 从 wheel 复制 `setuptools-scm` 生成的版本模块。判分保留上游 pytest 配置，只忽略 Python 3.12 对旧 `ast` 类发出的弃用警告。

## 运行、判分和报告

维护者应在原生 macOS 终端运行真实批次。终端从环境变量 `ARK_API_KEY` 提供凭据。当前 Eidos 会先写入临时模型配置，再替换 trial 的 `models.json`。操作人明确接受这项临时落盘行为后才能使用下方开关。

```sh
unset EIDOS_FAKE_MODEL
node eval/bin/eidos-eval.mjs preflight --batch stage-zero-r2-preflight --allow-runtime-key-file &&
node eval/bin/eidos-eval.mjs run --batch stage-zero-r2 --allow-runtime-key-file &&
node eval/bin/eidos-eval.mjs grade --batch stage-zero-r2 &&
node eval/bin/eidos-eval.mjs report --batch stage-zero-r2
```

预检用同一套 RuntimeClient、模型和权限设置执行两次短请求。每次请求的 Agent 时间上限为 90 秒。程序要求两次都有回复和输入、输出 token 记录，且没有重试、工具调用或工作区变更。预检的 `preflight.json` 记录模型错误码、用量和耗时。任何一次失败都会阻止上面的命令继续。维护者重试预检或重新跑题时应使用新的批次编号。

Runner 为每次尝试建立独立的工作区、数据、Projectless、HOME 和 TMPDIR，并用 APFS 克隆黄金 HOME 文件。Runner 从固定 Git 提交导出 Runtime 源码。源码构建使用已锁定的 Python 依赖，并省略本地打包目录及可下载的文档资源。任务的 Python 依赖在运行前装好。普通 Shell 使用 Seatbelt 的默认禁网规则。可信 Hook 拒绝 Shell 扩权和安装 Skill。联网扩展保持关闭。Runtime 通过现有的模型接口访问 Ark。

批次保持 `auto_review`。评测程序拒绝 Runtime 交回客户端的审批，并记录原因。程序会跳过意外的用户输入请求。每题默认最多运行 20 分钟。`checks.json` 分别记录 `~/.eidos` 和 `~/.dsh` 在尝试前后的目录元数据，以及工具参数中出现的用户 HOME 路径。D 通道允许 Shell 读取当前用户可读的许多路径，因此该核查无法证明所有读取都发生在 trial 内。

批次证据位于 `$EIDOS_EVAL_RUNS_DIR/batches/<batch>/`，报告在 `report.md`。Runner 在 Runtime 退出后删除模型配置并用 SQLite backup 导出状态。报告逐题列出用量、耗时、模型与工具调用数、判分和失败原因。调用数据缺失时报告保留空值。判分在干净副本中应用候选补丁，使用 Seatbelt 启动任务的私有测试。公开检查记录测试计数和退出码，私有目录保存详细日志。维护者可以再次运行 `grade`，每次会保存一份新的判分记录。批次续跑只启动尚未创建记录的尝试。维护者可以检查已开始但没有结束记录的尝试。

`protocol.jsonl` 记录有变化的轮询摘要，`events.jsonl` 保留去重后的持久事件。`lifecycle.jsonl` 有独立的大小上限，记录启动、审批、取消和退出。`snapshot-inventory.json` 列出快照排除项，以及遗漏文件的路径和原因。快照排除模型凭据、SQLite 的临时文件和可重建的 `repository.sqlite` 索引。其他快照遗漏会导致完整性检查失败。

判分器在干净副本中保留允许范围内的 Python 源码改动。历史题的源码范围是整个 `runtime/eidos_runtime/`。判分器恢复并记录范围外的文件以及文档、changelog 和普通测试改动，然后加入私有测试。补丁触及判分器专有路径或私有测试的独占目标时会被拒收。符号链接等文件完整性问题也会导致拒收。每次 `checks.json` 记录忽略的路径、规则版本和实际使用的任务版本。

维护者可执行 `grade` 和 `report` 重判现有尝试。判分材料明确声明兼容的历史版本时，判分器会沿用原始尝试记录，并核对源码起点、题目定义和当前校准结果。尝试证据保留原始预算和判分历史。终端没有实际 Key 时，报告会保存本次凭据结构检查，并保留此前使用实际 Key 的检查记录。

维护者按参考解的规模标定任务时间，再按已观测的模型调用速度给调用上限留出余量。调用上限是保护值，仍计入失败和重试。报告把预算截断和有有效判分的能力失败分开统计。预算截断后，判分器仍会测试已经保存的工作区补丁。

## 自测

```sh
pnpm build:main
node --test eval/test/stage-zero.test.mjs eval/test/grading.test.mjs
```

自测使用脚本化模型和临时数据目录。开发者可以运行以下命令查看一次模拟尝试。

```sh
EIDOS_FAKE_MODEL=1 node eval/bin/eidos-eval.mjs run --batch fake-smoke --task eidos-revoked-snapshots
node eval/bin/eidos-eval.mjs report --batch fake-smoke
```

`network-shell` 脚本化模型需要原生 Seatbelt 才会进入审批流程。无原生 Shell 能力时，自测用编译后的 RuntimeClient 检查模拟 Run、取消和快照，再用单元测试检查审批策略。
