# Eidos

代码和测试是依据。`docs/` 是冻结的历史存档，开发时不引用也不更新。每个 PR 只解决一个用户目标，不做无行为收益的搬迁、重命名或无关重构。行为变化要同步更新测试。

## 工程边界

- Electron + React（`desktop/`）通过 stdio 上的 JSON-RPC 2.0 驱动 Python（`runtime/eidos_runtime/`）。本地控制面不改用 HTTP 或 WebSocket。
- Eidos 自研 Run/Step/Tool 状态机、审批与权限、Sandbox 策略、Durable Intent、Outbox 与 Recovery、Checkpoint/Rewind/Fork、Context 压缩。HTTP、重试、Schema 校验、搜索、Diff 解析等通用机制使用标准库或 `pyproject.toml` 已锁定的依赖。
- SQLite 是唯一状态来源。业务状态与对应的 Event/Outbox 在同一事务提交。
- 工具调用在安全检查不通过或无法判断时拒绝执行。各阶段不可跳过。顺序为 Validate → Permission → Durable Intent → Execute → Verify → Commit。副作用结果不确定时记为未知，不自动重放。
- 迟到结果不能覆盖取消。等待审批不能阻塞其他 Session。Shutdown 必须让资源静止。改动这些路径时补失败和竞争测试。
- 桌面端优先复用 `desktop/renderer/src/components/`。界面用布局表达关系，避免多余标签和说明。Windows 适配不得改变 macOS 的构建、打包、启动和执行流程。

## 按改动验证

只运行相关检查，交付时说明已验证和未验证的范围。只有用户明确要求时才运行完整套件或这些命令（`pnpm test`、`test:full`、`test:runtime*`、`test:main`、`test:desktop`、`check:python:full`）。

- 环境缺依赖时按需用 `pnpm install` 或 `uv sync --locked`。
- Python 用 `uv run --locked pytest runtime/tests/<file>.py -q`。静态和架构检查用 `pnpm lint:python`、`pnpm lint:architecture`。
- 协议或 DTO 改动用 `pnpm test:contracts` 检查 Python DTO 生成的 TypeScript 契约。
- Desktop 改动先运行 `pnpm build`，再用 Vitest 或 `node --test` 运行相关测试文件。
