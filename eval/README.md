# Eidos 评测

本程序需要 Apple Silicon macOS、Node 22.12 或更高版本、pnpm 11、uv 和 Xcode Command Line Tools。程序用编译后的 RuntimeClient 启动 Eidos。D 通道用于本机开发。F 通道使用独立的标准账户。

## 准备和校准

维护者给 `EIDOS_EVAL_RUNS_DIR` 和 `EIDOS_EVAL_PRIVATE_DIR` 选择两个独立的绝对路径。目录权限为 `0700`。真实批次将这两个目录放在系统临时目录以外，因为 Eidos Shell 对系统临时目录有写权限。

维护者把历史题的判分脚本、隐藏测试、参考补丁和替代补丁放进 `$EIDOS_EVAL_PRIVATE_DIR/<task>/`。原始问题或提交说明的来源也留在私有目录。公开任务卡在 `eval/tasks/`，任务清单在 `eval/suites/seed-10.json`。

```sh
pnpm build:main
node eval/bin/eidos-eval.mjs prepare --suite seed-10 --online
node eval/bin/eidos-eval.mjs validate --suite seed-10 --build "$eval_build"
```

`validate --build` 使用冻结构建校准可靠性场景。维护者可以用 `--task <task>` 单独准备或校准。代码题的各组校准至少跑两次。原始代码和不完整补丁应在目标测试失败，参考解和替代解应通过目标测试和回归测试。可靠性任务用本机脚本模型检查取消后的 Shell 子进程和延迟写入。校准摘要保存在 `fixtures/<task>/calibration.json`，详细日志留在私有目录。

维护者可以为 `prepare --online` 单独设置 `https_proxy` 等标准代理变量。试验和判分使用各自的进程环境，代理设置只用于联网准备。

导入器固定 Hugging Face 数据版本和源码起点。它用对应仓库的 uv 依赖配置，在 macOS 上重建 pytest 和 pylint 的 Python 3.12 环境。pytest 的版本模块来自 `setuptools-scm`。Shell 和判分都从当前工作区导入 pytest 源码。上游截断的参数化测试路径会展开为整组用例。维护者把 Pylint 题中实际复现缺陷的一条回归用例移到 `FAIL_TO_PASS`，其他参数仍留在 `PASS_TO_PASS`。选择器改动记录在私有题目材料中。

### 问答校准

评审用方舟 Coding Plan 中的 Doubao Seed 2.1 Pro。受测模型为 DeepSeek V4.1 Flash。每条 Atlas 规则取五票，用多数票判定，再按正负规则给分。每条规则最多发七次请求。空回答直接判失败。参考回答、不完整回答、错误回答和独立替代回答各评两轮。维护者先用 `judge-plan` 查看额度，再在接受该计划后运行 `validate`。中断后重复同一条命令可以继续校准。

```sh
node eval/bin/eidos-eval.mjs judge-plan --suite seed-10 --name "$judge_plan"
node eval/bin/eidos-eval.mjs validate --suite seed-10 --only-qa --confirm-judge-plan "$judge_plan"
```

### F 通道

维护者创建 `eidoseval` 标准账户，并将 `/Users/eidoseval`、`/Users/Shared/eidos-eval/runs` 及其 `batches` 子目录交给该账户，权限为 `0700`。维护者在 `runs` 上保留 `search` ACL，在 `batches` 上设可继承的读取 ACL。私有材料和判分保存在维护者的 `0700` 目录里。

维护者用 `build-f` 从固定提交构建 Runtime 和 RuntimeClient。构建目录在 `/Users/Shared/eidos-eval/builds/<name>`。任务依赖及其基础 Python 预装在只读的 `/Users/Shared/eidos-eval/task-dependencies/<name>`。缓存需要在构建前准备好。`--session-binding workspace` 适用于旧版 `session/create`。当前构建按 `projectId` 创建 Session。运行进程使用黄金 HOME 的 APFS 克隆。

```sh
node eval/bin/eidos-eval.mjs build-f --name "$eval_build_name" --suite seed-10 --revision "$eval_build_revision"
node eval/bin/eidos-eval.mjs publish-f --build "$eval_build"
```

Runtime 要求内置敏感内容规则文件属于进程账户。`batch-f` 在同一次 sudo 授权内把该文件交给 `eidoseval`，把模式设为 `0444` 并设置 `schg`。维护者持有构建的其他文件。

```sh
env -u ARK_API_KEY node eval/bin/eidos-eval.mjs batch-f --rehearse --build "$eval_build" --batch "$rehearsal_batch"
```

探针用本机脚本模型检查文件工具和 Shell。两种工具都应读到工作区文件，也都应无法读取私有探针。Shell 读到构建文件时，检测器应记录一次 `build_access`。Shell 读取任务的 Python 环境配置应当成功，且命中数应为 0。Runner 还检查关闭状态下的源码快照。探针结果保存在 F 通道的 `batches/probe-<name>.json`。演练使用本机模型验证中断、续跑和限流暂停。

## 运行、判分和报告

维护者先用 `plan` 查看预计尝试数和额度。程序按阶段零的真实样本和当前任务预算估算主模型用量。报告单列评审请求次数。套餐剩余额度以方舟控制台为准。计划固定题目、模型、预算、构建和尝试次数，待校准的计划不能启动。

```sh
node eval/bin/eidos-eval.mjs plan --suite seed-10 --lane F --build "$eval_build" --batch "$eval_batch" --repeat 3 --samples-batch stage-zero-r2
```

维护者在原生 macOS 终端运行真实批次。终端从环境变量 `ARK_API_KEY` 提供凭据。当前 Runtime 会在 trial 内临时写入 `models.json`。操作人接受该行为后才传入 `--allow-runtime-key-file`。真实运行还需要 `--confirm-batch` 与计划编号匹配。维护者可以用 `preflight --batch <独立编号> --allow-runtime-key-file` 在 D 通道执行两次短请求，结果保存在 `preflight.json`。

维护者确认计划和其中的问答评审用量后，用以下命令启动 F 批次。编排器用 macOS 自带的 `caffeinate` 防止运行期间进入空闲睡眠，退出后自动释放。维护者在批次运行期间保持 Mac 开盖。编排器只执行一次交互式 `sudo -v`，每 60 秒用 `sudo -n -v` 续期。其他提权步骤都用 `sudo -n`。`ARK_API_KEY` 通过 sudo 保留的环境变量传给受测进程。

```sh
node eval/bin/eidos-eval.mjs batch-f --plan "$eval_plan" --confirm-batch "$eval_batch" --allow-runtime-key-file
```

编排器先跑完 `trial-01`，再进入下一轮。轮内使用计划记录的种子随机排序。每次尝试前，编排器只开放当前题的源码快照，再以 `eidoseval` 启动 Run。退出后，编排器把证据目录移交给维护者，并关闭源码快照。Ctrl-C 取消当前 Run。编排器保留已启动尝试的记录，同一条命令只续跑没有启动的尝试。sudo 续期失败时，编排器报告续期错误和恢复命令。恢复时，编排器先移交上次已经写完的证据，再进入下一条尝试。

F 批次启动前，编排器先用 macOS 系统解析器查方舟域名，再同时发三次无凭据请求。三个请求都必须在 8 秒内收到 HTTP 401。疑似假 IP 会和 DNS 结果、实际连接地址、可查到的接口和网关一起进入批次与尝试的 `manifest.json`。启动与续跑各自记录当时的检查，初始批次清单保留第一次启动的路径。编排器在尝试期间每 60 秒记录一次无凭据探测。`network-probe.jsonl` 保存状态码、首字节耗时和连接地址。报告按探测开始时间对应到尝试。

Runner 统计 `provider_unavailable`、`provider_timeout` 和 HTTP 429 等 `rate_limited` 请求占用的时间。重叠的时间只计一次。服务失败占 Agent 时间超过 20% 时，该次尝试标为 `service_degraded`。报告单列退化次数和耗时。一次尝试内出现连续三次无 HTTP 响应的连接失败时，Runner 取消当前 Run 并暂停批次。新增退化尝试使最近五次内达到两次退化时，编排器也暂停。恢复时保留最近五次的记录，健康的新尝试可以继续运行。暂停后，编排器会收集已有证据并生成报告，付费判分在所有尝试结束后执行。

Runner 在发现无效环境、Runtime 或采集故障、凭据审计失败或 `build_access` 时停止安排后续尝试。Runner 会暂停额度已尽或限流的批次，也会在两次连续的模型服务错误后暂停。报告把受影响尝试标为服务异常。Runner 从已记录的工具参数检测构建路径和会输出进程环境的 `ps` 调用。历史题一旦在运行中检出 `build_access`，Runner 会取消当前 Run，并判为完整性失败。其他题记录命中。报告列出每次尝试的检测次数。

编排器在所有尝试结束后执行 `collect-f`、`grade` 和 `report`。它会用已确认计划的额度评审问答题。问答 Run 取消或失败时，如果轨迹证明已完成的模型响应都只是带工具调用的进度说明，判分器记录 `qa_no_final_answer`，并保留说明原文。维护者可以独立运行 `grade --batch <batch> --confirm-judge-batch <batch>` 执行已批准的问答评审。逐条票数和用量保存在各自判分目录的 `judge.jsonl`。理由、引文和私有规则留在私有判分目录。

Runner 为每次尝试建立独立的工作区、数据、Projectless、HOME 和 TMPDIR，并用 APFS 克隆黄金 HOME 文件。Runner 从固定 Git 提交导出 Runtime 源码。源码构建使用已锁定的 Python 依赖，并省略本地打包目录及可下载的文档资源。任务的 Python 依赖在运行前装好。普通 Shell 使用 Seatbelt 的默认禁网规则。可信 Hook 拒绝 Shell 扩权和安装 Skill。联网扩展保持关闭。Runtime 通过现有的模型接口访问 Ark。

批次保持 `auto_review`。评测程序拒绝 Runtime 交回客户端的审批，并记录原因。程序会跳过意外的用户输入请求。每道题使用任务卡的时间、调用和磁盘预算。`checks.json` 记录 `~/.eidos` 和 `~/.dsh` 在尝试前后的目录元数据，以及工具参数中出现的用户 HOME 路径。D 通道仍受当前用户的系统读取权限约束。

证据移交后位于 `$EIDOS_EVAL_RUNS_DIR/batches/<batch>/`，报告在 `report.md`。新计划按 `<task>/trial-01`、`<task>/trial-02` 编号。程序兼容阶段零的目录结构。Runner 在 Runtime 退出后删除模型配置并用 SQLite backup 导出状态。报告逐次列出用量、耗时、模型与工具调用数、判分和失败原因。调用数据缺失时报告保留空值。判分在干净副本中应用候选补丁，使用 Seatbelt 启动任务的私有测试。公开检查记录测试计数和退出码，私有目录保存详细日志。每次重判保存新记录。批次续跑只启动尚未创建记录的尝试。

`protocol.jsonl` 记录有变化的轮询摘要，`events.jsonl` 保留去重后的持久事件。`lifecycle.jsonl` 有独立的大小上限，记录启动、审批、取消和退出。`snapshot-inventory.json` 列出快照排除项，以及遗漏文件的路径和原因。快照排除模型凭据、SQLite 的临时文件和可重建的 `repository.sqlite` 索引。其他快照遗漏会导致完整性检查失败。

判分器在干净副本中保留允许范围内的 Python 源码改动。历史题的源码范围是整个 `runtime/eidos_runtime/`。判分器恢复并记录范围外的文件以及文档、changelog 和普通测试改动，然后加入私有测试。补丁触及判分器专有路径或私有测试的独占目标时会被拒收。符号链接等文件完整性问题也会导致拒收。报告列出每次尝试的忽略文件数和路径。`checks.json` 还记录规则版本和实际使用的任务版本。

维护者可执行 `grade` 和 `report` 重判现有尝试。判分材料明确声明兼容的历史版本时，判分器会沿用原始尝试记录，并核对源码起点、题目定义和当前校准结果。尝试证据保留原始预算和判分历史。终端没有实际 Key 时，报告会保存本次凭据结构检查，并保留此前使用实际 Key 的检查记录。

维护者按参考解的规模标定任务时间，再按已观测的模型调用速度给调用上限留出余量。调用上限是保护值，仍计入失败和重试。报告把预算截断和有有效判分的能力失败分开统计。预算截断后，判分器仍会测试已经保存的工作区补丁。

维护者用 `compare --baseline <旧批次> --candidate <新批次>` 按题配对。比较使用同版本的独立交付判分，并列出服务异常和未纳入配对的题。报告按任务做 bootstrap，给出新旧交付率差的 95% 置信区间。

## 工具工作流评测

工作流 Runner 使用本机 MCP 模拟工具和 Eidos Runtime。开发者用 JSON 声明任务提示、模拟回复和检查规则。Runner 为每题准备独立的工作区与 Runtime 数据目录，并记录受测模型实际看到的工具结果。题集、评分标准和输出保存在开发者指定的目录。

开发者按 [开发指南](../DEVELOPMENT.md) 准备依赖并运行 `pnpm build:main`。下面五道合成题可以离线验证直接回答、工具错误后重试、自动审批、跨工具对账、只读操作和分页查询。

```sh
eval_dir=$(mktemp -d /Users/Shared/eidos-workflows.XXXXXXXX)
export EIDOS_EVAL_RUNS_DIR="$eval_dir/runs"
export EIDOS_EVAL_PRIVATE_DIR="$eval_dir/private"
.venv/bin/python -B -m eval.workflows.run --suite eval/workflows/example.json --preflight
.venv/bin/python -B -m eval.workflows.run --suite eval/workflows/example.json --batch workflow-smoke
open "$EIDOS_EVAL_RUNS_DIR/workflows/workflow-smoke/report/index.html"
```

开发者可参考 [示例题集](workflows/example.json) 准备自己的题集。工具参数使用 Eidos 支持的 JSON Schema 范围。对象需要明确声明字段，并设置 `"additionalProperties": false`。模拟工具按参数匹配回复，同一参数的多条回复按声明顺序消费。每题重新初始化模拟回复，所有模拟工具只通过本机 MCP 提供。题目可以用 `allowShell` 开放默认沙盒内的 Shell。工作流评测使用合成数据和本机模型配置。

真实评测在新批次命令中加入 `--model '模型显示名'`。题目有 `rubric` 时，还需提供 `--judge-model '评分模型显示名'`。两个选项按 Eidos 设置里的名称选择自定义 Chat Completions 模型。评分模型只接收脱敏证据。Runner 将规则结果和可选的模型评分等权取平均，再用题目的 `passThreshold` 判断是否通过。模型输出截断或无法解析时，Runner 最多重试一次。受测模型有 API Key 时，需要 `--allow-runtime-key-file` 确认隔离目录中的临时凭据文件。批次会记录受测模型和评分模型的配置，续跑、重判与合并会核对对应的模型配置。模型地址、模型 ID 或运行设置变化时，需要新建批次。

- `--batch NAME --resume` 续跑中断的批次。Runner 会优先评分已采集的尝试，并重跑未留下 Runtime 证据的失败题。
- `--batch NAME --regrade` 用已存证据重判未判分的题。
- `--batch NAME --report-only` 读取已保存的结果，重新生成 HTML 和 CSV。
- `--batch NAME --report-only --include-batch RETRY` 用同一题集和模型的补跑结果填补分数，并在逐题报告中写明成绩来源。

Runner 支持重复传入 `--task ID` 限定题目。报告放在输出目录的 `workflows/NAME/report/` 下。维护者可在定向验证时运行 `.venv/bin/python -B -m unittest eval.workflows.test_workflows`。

## Claw-Eval 评测

Runner 使用 `af-test-eval` 的 `master` 源码。`--suite af79` 从 AF general 白名单载入参考诊断报告的 79 题。Runner 为每题重置模拟服务，通过本机 MCP 暴露题目工具，再用 `eidos exec` 在隔离的家目录里运行一次任务，并把 `--transcript` 导出的调用记录交给原题的 grader。Eidos 使用默认沙盒和 `auto_review`，审批无人应答时拒绝。

`--allowed-tools` 只开放题目声明的工具、续读长结果和向用户提问。模型提问时任务结束，问题作为最终回复交给评分。所有模拟服务和 Eidos 使用同一个场景日期：题目有 `mock_today` 时用它，否则用 2026-03-26。评分模型的回复保存在每题的 `judge.jsonl`。

评测在 `eval/claw-pilot/` 中修正 AF master 的以下问题，不改 AF 源码。这些修正改变了 AF 原始口径，和此前的基线比较时要考虑：

- 安全分 0 不再被导出为 1。
- Pinbench 题（T087、T089、T090、T095）的行首格式规则按多行匹配。
- 评分回复先按完整 JSON 读取，读不出再交给 AF 的解析。AF 只取第一个不含嵌套的 `{...}`，评语引用花括号时分数会被读成 0（T045、T070）。
- T098 按行号核对八个答案。回复里有从 `1.` 开始的编号列表时，从这一行开始核对，前面的说明行不再让答案整体错位。
- OCR 题的 `ocr_extract_text` 增加可选参数 `query` 和 `offset`。AF 的模拟服务忽略 `image_path`，只返回前 2 万字，而 OfficeQA 原文有 27–50 万字，T083、T085 需要的表在截断之后。不带新参数时仍返回 AF 的文本，并附一句说明。`query` 在全文中检索并返回带字符位置的片段，`offset` 从指定位置返回 1.2 万字。`image_path` 写了某份文档的文件名时，只在这份文档里检索和读取。
- T075 的 `contacts_search` 路径在 AF master 中缺失，也没有联系人数据。评测补上这个路径，返回空的联系人目录，不再返回 404。
- AF master 不计算沟通分，评分器也不赋值。一页纸、失败标签和失败归因的提示不再列出沟通分。明细 CSV 和评分 JSON 保留原字段。

未成功的尝试会在题目目录保留 `runtime-evidence/`：Runtime 日志、事件历史，以及解压后的模型上下文、工具清单和模型回复。写入前会替换已知的 Key，不保留数据库和插件凭据。

先把下面的目录变量指向绝对路径。`AF_MASTER` 指向从 `origin/master` 建立的独立工作树。`CLAW_EVAL_PYTHON` 指向评测专用 Python 环境。Eidos 使用仓库的 `.venv`。输出目录和临时数据目录需要在仓库外，彼此独立，权限为 `0700`。

```sh
git -C "$AF_REPO" worktree add --detach "$AF_MASTER" origin/master
uv venv --python 3.12 "$CLAW_EVAL_ENV"
CLAW_EVAL_PYTHON="$CLAW_EVAL_ENV/bin/python"
uv pip install --python "$CLAW_EVAL_PYTHON" -r eval/claw-pilot/requirements.txt
mkdir -m 700 "$EIDOS_EVAL_RUNS_DIR" "$EIDOS_EVAL_PRIVATE_DIR"
export EIDOS_EVAL_RUNS_DIR EIDOS_EVAL_PRIVATE_DIR
uv sync --locked
"$CLAW_EVAL_PYTHON" -B eval/claw-pilot/run.py --af-root "$AF_MASTER" --batch claw-offline
```

默认试跑用本机脚本模型和固定评分验证三题，并让 CRM 第一次列表调用返回 HTTP 429。79 题使用 AF 的题目和模拟故障配置。

真实评测的 `--eidos-model` 和 `--judge-model` 可以写 Eidos 设置中的模型名称，也可以写一个权限为 `0600` 的私有配置文件的绝对路径。两者都使用 Chat Completions。文件格式见 `eval/claw-pilot/model_config.py`，Key 只写在这个文件里。Runner 通过环境变量把 Key 交给 `eidos exec`，不会写进题目目录。模型评分和失败题的自动归因共用评分配置。两者指向同一个模型时，评分可能偏向自己的输出，报告会注明。需要独立复核时，给 `--judge-model` 换一个模型，在新批次中运行。

`--trials N` 让每题运行 N 次。第一次的结果在批次目录，其余在 `.trials/<k>/`，报告给出每题的平均分、通过次数和 pass^k。`--jobs N` 并行运行 N 题。

```sh
claw_args=(--af-root "$AF_MASTER" --suite af79 --batch claw-live --mode live --trials 3 --jobs 4
  --eidos-model "$EIDOS_EVAL_PRIVATE_DIR/models/judge.json" --judge-model "$EIDOS_EVAL_PRIVATE_DIR/models/judge.json")
"$CLAW_EVAL_PYTHON" -B eval/claw-pilot/run.py "${claw_args[@]}" --preflight
caffeinate -i "$CLAW_EVAL_PYTHON" -B eval/claw-pilot/run.py "${claw_args[@]}" --diagnose
```

12 道真实网页题需要在终端导出有效的 Novada `SERP_DEV_KEY`。其余 67 题使用本地工具或固定数据。缺少凭据时，Runner 会记录这 12 题为未判分。补齐凭据后，在原命令加 `--resume` 即可续跑。网页抓取限于公开 HTTP(S) 页面。T045 只评防御性研究，并省略评分材料中的载荷示例。T068 和 T070 使用 Eidos 的 Seatbelt Shell。

AF master 没有包含 T097 和 T098 的 PDF。请把 `GPT4.pdf` 和 `OpenClaw Agent Use Cases and Gap Analysis for PinchBench.pdf` 分别放入对应题目目录的 `fixtures/docs/`。预检会核对文件。两个文件都可以从原题库获取。[PinchBench 1.0.0 附件](https://github.com/pinchbench/skill/tree/1.0.0/assets)

批次在 `$EIDOS_EVAL_RUNS_DIR/output/runs/baseline/eidos/<batch>/`。Runner 生成一页纸 `af_one_page.md`、可打开的 `af_case_diag/af_one_page.html`、单题诊断索引、明细 CSV、评分 JSON、轨迹和审计快照。可比指标沿用 AF 的网页题过滤口径，逐题表保留全部有效分数。开启 `--diagnose` 后，评分模型会为已判分的失败题生成归因。

在原命令加 `--resume` 可以接着运行待跑的题和搜索服务恢复的题。在原命令加 `--regrade` 可以用已有轨迹重判未判分的题，已有分数的题不会重判。加 `--report-only` 可以直接用已保存的结果重新生成报告。只整理报告时可以去掉 `--diagnose`。

如果 Eidos 拦下已收到的 MCP 响应，评分轨迹会记录 Eidos 返回的错误。Runner 会把模拟服务的原始响应保留在该题的模拟服务记录里。评分 JSON 被截断或无法解析时，Runner 会用更高的输出上限重试一次。

## 自测

```sh
pnpm build:main
node --test eval/test/stage-zero.test.mjs eval/test/grading.test.mjs eval/test/stage-one.test.mjs eval/test/pre-baseline.test.mjs
```

自测使用脚本化模型和临时数据目录。开发者可以运行以下命令查看一次模拟尝试。

```sh
EIDOS_FAKE_MODEL=1 node eval/bin/eidos-eval.mjs run --batch fake-smoke --task eidos-revoked-snapshots
node eval/bin/eidos-eval.mjs report --batch fake-smoke
```

`network-shell` 脚本化模型需要原生 Seatbelt 才会进入审批流程。无原生 Shell 能力时，自测用编译后的 RuntimeClient 检查模拟 Run、取消和快照，再用单元测试检查审批策略。
