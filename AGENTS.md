# AGENTS.md

Eidos：Electron + React 桌面端（`desktop/`）经 JSON-RPC 2.0 over stdio 驱动 Python Runtime（`runtime/eidos_runtime/`），SQLite 持久化。代码与测试是事实来源；`docs/` 是冻结的历史存档，不作为依据，也不需要同步更新。

## 命令

- 安装：`pnpm install`、`uv sync --locked`。
- Python：`uv run --locked pytest runtime/tests/<file>.py -q`；静态检查 `pnpm lint:python`、`pnpm lint:architecture`。
- 协议或 DTO 改动：`pnpm test:contracts`（Python DTO 生成 TypeScript 契约）。
- Desktop：`pnpm build`，再跑相关的 vitest 或 `node --test` 文件。
- 只跑与改动相关的测试。`pnpm test`、`test:full`、`test:runtime*`、`test:main`、`test:desktop`、`check:python:full` 是完整套件，仅在用户要求时运行。交付时说明跑了什么、没跑什么。

## 自动检查覆盖不到的规则

- 核心语义由 Eidos 自研：Run/Step/Tool 状态机、审批与权限、Sandbox 策略、Durable Intent、Outbox 与 Recovery、Checkpoint/Rewind/Fork、Context 压缩。HTTP、重试、Schema 校验、搜索、Diff 解析等通用机制用标准库或 `pyproject.toml` 已锁定的依赖，不手写。
- SQLite 是唯一事实来源：业务状态变化与 Event/Outbox 在同一事务提交，不建立第二个状态权威。
- 安全边界 fail closed：Tool 调用不跳过 Validate → Permission → Durable Intent → Execute → Verify → Commit 的任何阶段。结果不确定的副作用如实记为未知，不猜测成败，不自动重放。
- Cancel 不被迟到结果覆盖；审批等待不阻塞其他 Session；Shutdown 要达到资源静止。改这些路径时补对应的失败与竞争测试，不只测 Happy Path。
- 本地控制面保持 stdio JSON-RPC，不改成 HTTP 或 WebSocket。
- Windows 适配不得改变 macOS 的构建、打包、启动和执行流程。
- Desktop 先复用 `desktop/renderer/src/components/` 的已有组件；界面避免不必要的辅助标签和说明，让布局本身解释。
- 一个 PR 对应用户的一个目标。不做无行为收益的搬迁、重命名或顺手重构；修改行为时同步测试。
