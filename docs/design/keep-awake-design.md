# 任务执行时防止系统休眠

状态：已实施。日期：2026-12-01。

## 1. 目标与边界

### 1.1 要解决的问题

长任务执行时，用户离开电脑，macOS 会按“空闲睡眠”设置自动休眠。休眠后模型流式连接可能断开，Agent Shell 进程可能被挂起，Run 需要重试恢复，也可能失败。

### 1.2 本期做到

- 设置中提供一个开关，默认开启。
- 开关开启，并且有任务在工作时，阻止系统因空闲自动休眠。屏幕仍可以按系统设置关闭和锁屏。
- 没有任务在工作时立即释放，不额外耗电。

### 1.3 本期不做

| 范围 | 原因 |
| --- | --- |
| 合上笔记本、用户手动睡眠、低电量强制睡眠 | 普通应用无法阻止。设置说明里写清楚“合上笔记本仍会休眠”。 |
| 定时任务到点唤醒已休眠的电脑 | 需要系统级唤醒计划（`pmset schedule` 需要管理员权限），另行设计。 |
| Desktop Terminal 中用户自己运行的命令 | 不属于 Agent Run。 |
| 只在接通电源时生效 | 先看开关的实际使用反馈，需要时再加。 |
| 界面上的“正在阻止休眠”指示 | 开关本身已经说明行为，不增加额外标签。 |

## 2. 行为规则

### 2.1 什么时候保持唤醒

开关开启，并且 Main 已知的 Run 中至少有一个处于“工作中”，就持有一个防休眠锁。全局只持有一个，不按 Run 计数。

| Run 状态 | 是否算工作中 | 说明 |
| --- | --- | --- |
| `queued`、`running`、`finalizing` | 是 | 模型或工具正在执行，或即将执行。 |
| `waiting_agents` | 是 | 子 Agent 或团队成员在后台工作。 |
| `waiting_approval`，且 Main 没有该 Run 待用户处理的审批 | 是 | 自动审批模型正在审查，见 2.2。 |
| `waiting_approval`，且 Main 有该 Run 待用户处理的审批 | 否 | 在等用户，用户不在时可以休眠。 |
| `waiting_input` | 否 | 在等用户回答问题。 |
| 终态（`succeeded`、`failed`、`stopped`、`canceled`、`interrupted`） | 否 | 已从 Main 的活动 Run 投影中移除。 |
| 未知状态字符串 | 否 | 白名单判断，未来新增状态需要显式归类。 |

普通 Run、子 Agent、团队成员、定时任务和渠道消息发起的 Run 都通过同一组 `run/*` 通知进入 Main，规则对它们一致。

### 2.2 为什么不能只看 `waiting_approval`

`auto_review` 模式下，Runtime 先把 Run 置为等待审批，再调用审查模型；只有审查结果要求人工确认时，才通过 `item/requestApproval` 发给 Main（[approval.py:198](../../runtime/eidos_runtime/runtime/approval.py:198) 写入待审批，[approval.py:225](../../runtime/eidos_runtime/runtime/approval.py:225) 起执行自动审查，之后才调用 `transport.request`）。

如果状态一变成 `waiting_approval` 就释放锁，在用户已经离开超过空闲时长的情况下，系统会在释放的瞬间进入睡眠，审查模型的请求随之中断。无人值守的 `auto_review` 长任务会在每次审批时停住。

所以规则以 Main 的 `pendingApprovals`（[main.ts](../../desktop/main/main.ts#L146)）为准：只有该 Run 确实有一条待用户处理的审批时，才算在等人。

### 2.3 什么时候释放

- 最后一个工作中的 Run 结束，或转入等待用户。
- 用户关闭开关。
- Runtime 退出或重启：`clearRuntimeProcessState()` 清空活动 Run 投影。Runtime 重启后重新排队的 Run 开始执行时会再次发出 `run/started`，锁会重新取得。
- 用户确认退出应用。

状态频繁在工作和等待之间切换时，锁会随之取得和释放。这两个调用开销很小，本期不做防抖。

## 3. 方案选择

### 3.1 防休眠机制：Electron `powerSaveBlocker`

使用 `powerSaveBlocker.start("prevent-app-suspension")`，不引入任何新依赖。

- macOS 上阻止空闲系统睡眠，允许关闭屏幕。`pmset -g assertions` 的系统汇总项为 `PreventUserIdleSystemSleep`；本机开发版的进程明细显示为 `NoIdleSleepAssertion named: "Electron"`。
- Windows 上对应系统电源请求。具体请求类型以 `powercfg /requests` 的实测结果为准。
- 不使用 `prevent-display-sleep`：任务执行不需要屏幕常亮。
- 不使用 `caffeinate` 子进程：它需要额外管理进程生命周期，而且 Windows 上没有对应命令。

### 3.2 状态来源：复用 Main 的活动 Run 投影

Main 从 `run/started`、`run/updated`、`run/completed` 维护活动 Run 投影，退出确认和恢复备份都依赖它。恢复中的审批可能不再发 Run 状态。若 Run 尚未进入投影，Main 用现有的自动审查进度或人工审批请求补入 `waiting_approval`，但不覆盖已知状态。防休眠直接读取这份投影和 `pendingApprovals`，不向 Runtime 增加查询方法，也不新增状态权威。

### 3.3 偏好存储：Main 自己的 JSON 文件

偏好保存在 `<数据目录>/desktop-preferences.json`，与 `window-state.json` 同目录。

不放进 Runtime SQLite 的理由：

- 它是桌面外壳的偏好，不是 Runtime 业务事实；Runtime 也不会读取它。
- Runtime 未就绪时 Main 也能读取。
- 不需要 Schema 迁移、协议方法、Fixture 和生成契约，改动范围只在 Desktop。

## 4. 实现

### 4.1 文件清单

| 文件 | 改动 |
| --- | --- |
| `desktop/main/keep-awake.ts` | 新增。判定函数、控制器、偏好读写和 IPC 入参校验。 |
| `desktop/main/keep-awake.test.ts` | 新增。见 6.1。 |
| `desktop/main/main.ts` | 接线，见 4.4。 |
| `desktop/shared/keep-awake.ts` | 新增。`KeepAwakeSettings` 类型。 |
| `desktop/shared/ipc-channels.ts` | 新增 `KEEP_AWAKE_READ: "keep-awake:read"`、`KEEP_AWAKE_SAVE: "keep-awake:save"`。 |
| `desktop/shared/ipc-api.ts` | 新增 `readKeepAwake()`、`saveKeepAwake(settings)`。 |
| `desktop/main/preload.ts` | 暴露上述两个方法。 |
| `desktop/shared/ipc-contracts.test.ts` | 新增两个通道字符串的断言。 |
| `desktop/renderer/src/components/settings/KeepAwakeSettings.tsx` | 新增设置区块。 |
| `desktop/renderer/src/components/settings/KeepAwakeSettings.behavior.test.tsx` | 新增。见 6.2。 |
| `desktop/renderer/src/components/settings/RuntimeSettings.tsx` | 在 Runtime 就绪分支中渲染该区块。 |
| `docs/current/capabilities.md`、`docs/current/limitations.md` | 实施后同步当前行为与限制。 |

不涉及 Runtime、协议、SQLite Schema 和依赖。

### 4.2 共享类型

```ts
// desktop/shared/keep-awake.ts
export interface KeepAwakeSettings {
  enabled: boolean;
}
```

### 4.3 `keep-awake.ts`

判定函数是纯函数，单独导出便于测试：

```ts
const WORKING_STATUSES = new Set(["queued", "running", "finalizing", "waiting_agents"]);

export function shouldKeepAwake(
  runs: Iterable<{ id: string; status: string }>,
  humanWaitRunIds: ReadonlySet<string>,
): boolean {
  for (const run of runs) {
    if (WORKING_STATUSES.has(run.status)) return true;
    if (run.status === "waiting_approval" && !humanWaitRunIds.has(run.id)) return true;
  }
  return false;
}
```

控制器通过注入的端口调用 Electron，测试时替换为假实现：

```ts
export interface PowerSaveBlockerPort {
  start(type: "prevent-app-suspension"): number;
  stop(id: number): void;
}

export interface KeepAwakeSnapshot {
  runs: Iterable<{ id: string; status: string }>;
  humanWaitRunIds: ReadonlySet<string>;
}

export class KeepAwakeController {
  constructor(
    blocker: PowerSaveBlockerPort,
    snapshot: () => KeepAwakeSnapshot,
    log: (level: "info" | "warn", message: string, meta?: Record<string, unknown>) => void,
  );
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void; // 设置后立即 refresh
  refresh(): void;                    // 读取快照，按需 start 或 stop
  dispose(): void;                    // 释放，之后 refresh 和 setEnabled 不再取得锁
}
```

`refresh()` 的规则：

- 期望状态 = 未 dispose、已开启、`shouldKeepAwake(...)` 为真。
- 期望持有但未持有：调用 `start`，记录 blocker id。`start` 抛错时记一条 warn，不向上抛，下一次 `refresh` 再试。
- 期望不持有但正持有：调用 `stop`，清空 id。
- 其余情况不调用 Electron。同一时间最多持有一个 id。

偏好读写：

```ts
export const DEFAULT_KEEP_AWAKE = true;
export function loadKeepAwakePreference(filePath: string): boolean;
export function saveKeepAwakePreference(filePath: string, enabled: boolean): void; // 失败时抛出
export function parseKeepAwakeSaveInput(input: unknown): KeepAwakeSettings;         // 不合法时抛出
```

- 文件格式：`{ "version": 1, "keepAwakeDuringRuns": true }`。
- 读取：文件不存在、超过 4 KiB、JSON 损坏、`version` 不是 1，或字段不是布尔值，都返回默认值，不回写文件。
- 写入：在同一目录独占创建随机命名的临时文件，写完并关闭后再用 `rename` 替换。保存失败时尽量清理此次创建的临时文件，并把原错误传给设置页。
- 入参校验：必须是普通对象，只有一个 `enabled` 键，值为布尔；否则抛出 `设置参数无效。`。

### 4.4 `main.ts` 接线

| 位置 | 改动 |
| --- | --- |
| 模块顶层 | 用 `powerSaveBlocker`、读取 `activeRunProjectionMap` 和 `pendingApprovals` 的快照函数，以及现有 `log` 创建控制器。`humanWaitRunIds` 取自 `pendingApprovals` 各项的 `request.runId`。 |
| `app.whenReady()` 中、`startRuntime()` 之前 | `setEnabled(loadKeepAwakePreference(preferencesPath))`。 |
| `startRuntime()` 的 `onNotification` 和 `onApprovalRequest` | 只有启动代次仍有效，且回调所属客户端仍是当前 `runtimeClient`，Main 才处理通知和审批。Runtime 重启或恢复备份时，Main 会清空两份投影。这个检查防止旧客户端的迟到消息重新写入活动 Run 或人工审批，导致防休眠锁被错误取得或释放。Main 会忽略旧通知，也不会把旧审批显示给用户或替用户回复。 |
| `publishNotification()`，`updateActiveRunProjection()` 之后 | `refresh()`。未结束的审查进度也能补入尚未收到 Run 状态的恢复审批。 |
| `requestApproval()`，`pendingApprovals.set` 之后 | 若缺少 Run 投影，先补入 `waiting_approval`，再 `refresh()`。这时 Runtime 的 Run 状态不变，Main 在这里得知该 Run 已转为等待用户。 |
| `pendingApprovals.delete` 的两处（`publishNotification()` 的 Run 完成分支、`IPC.APPROVAL_RESPOND`）之后 | `refresh()`。 |
| `clearRuntimeProcessState()` | 清空后 `refresh()`。Runtime 启动失败或意外退出时也走这条路径，避免启动期间已收到的 Run 状态继续持有断言。退出确认尚未提交时，Runtime 意外退出仍须清理。 |
| `quitFlowDeps.onQuitCommitted` 和 `will-quit` | `dispose()`，可重复调用。 |
| `DATA_RESTORE` 成功之后 | 重新读取偏好并 `setEnabled`，因为恢复会替换整个数据目录。 |
| IPC | `handleIpc(IPC.KEEP_AWAKE_READ, (event) => { inputOwner(event); return { enabled: controller.isEnabled() }; })`；`KEEP_AWAKE_SAVE` 先 `inputOwner(event)`、再 `parseKeepAwakeSaveInput`，先写文件，写成功后 `setEnabled`，返回实际状态。写文件失败时内存状态不变，错误传回 Renderer。 |

### 4.5 设置页

在“运行环境”页的“系统状态总览”之后新增一个区块：

```text
电源
  任务执行时防止休眠                         [开关]
  合上笔记本仍会休眠。
```

- 加载期间和保存期间开关禁用。
- 读取失败：显示 `AlertBanner`“无法读取电源设置。”，不渲染开关。
- 保存失败：开关回到原值，弹出错误提示“电源设置保存失败”。
- 保存成功不弹提示，开关状态本身就是反馈。
- 只在 Runtime 就绪分支渲染：Runtime 未就绪时没有任务，不需要这个设置。

### 4.6 日志

- 取得锁：`info`，`keep_awake_acquired`，附 `workingRunCount`。
- 释放锁：`info`，`keep_awake_released`，附 `reason`（`no_working_runs`、`disabled`、`disposed`）。
- `start` 失败：`warn`，`keep_awake_start_failed`，只记录错误类型和消息。
- 不记录 Run 标题、用户输入或路径。

## 5. 兼容性与回退

- 新增文件只有 `desktop-preferences.json`。旧版本 Eidos 不读取它，降级没有影响。
- 回退方式：还原本次 Desktop 改动即可，不需要处理数据。

## 6. 测试与验证

### 6.1 Main 单元测试（`keep-awake.test.ts`）

`shouldKeepAwake`：

- 每个工作状态单独返回真；`waiting_input`、终态和未知状态返回假。
- `waiting_approval` 在没有待人工审批时返回真，有待人工审批时返回假。
- 两个 Run，一个等用户、一个运行中，返回真。

控制器（假 blocker 记录调用）：

- 开启后，第一个 Run 开始时 `start` 一次；第二个 Run 开始时不再 `start`。
- 所有 Run 结束时 `stop` 一次，并传入正确的 id。
- 运行中 → 等人工审批 → 运行中：依次 `stop`、`start`。
- 自动审批期间（`waiting_approval`，无待人工审批）保持持有，不 `stop`。
- 持有时关闭开关会 `stop`；运行中重新开启会 `start`。
- 快照为空（模拟 Runtime 重启）时 `stop`。
- `dispose` 后 `stop`；之后即使有运行中的 Run，`refresh` 和 `setEnabled(true)` 也不再 `start`。
- `start` 抛错时不向上抛、记录 warn；下一次 `refresh` 再次尝试。

偏好与入参：

- 文件不存在、JSON 损坏、版本不对、字段类型错误，都返回默认值 `true`。
- 保存后再读取能得到相同值；写入失败时抛出。
- `parseKeepAwakeSaveInput` 拒绝 `null`、数组、多余键和非布尔值。

### 6.2 Renderer 行为测试（`KeepAwakeSettings.behavior.test.tsx`）

- 按读取结果渲染开关状态。
- 点击开关调用 `saveKeepAwake({ enabled })`，保存期间开关禁用。
- 保存失败时开关回到原值，并调用错误提示。
- 读取失败时显示错误横幅，不渲染开关。

### 6.3 定向命令

```bash
pnpm build:main && node --test dist/main/keep-awake.test.js dist/main/quit-flow.test.js dist/shared/ipc-contracts.test.js
```

```bash
pnpm exec vitest run --config vitest.renderer.config.ts desktop/renderer/src/components/settings/KeepAwakeSettings.behavior.test.tsx
```

本次修改了 preload 和启动接线，按 AGENTS.md 第 26 节还要执行：

```bash
pnpm test:electron-smoke
```

### 6.4 macOS 实机验证

1. 开关开启，让 Agent 执行一个长命令，例如运行 5 分钟的测试。
2. 执行期间运行 `pmset -g assertions`，在进程明细中确认 Eidos PID 持有空闲系统睡眠断言。开发版进程名为 `Electron`。其他程序也可能持有断言，不能只看系统总值。
3. 任务结束后再查一次，确认断言消失。
4. 执行期间关闭开关，确认断言消失；重新开启后断言恢复。
5. 用 `manual` 模式触发一次审批：审批卡出现时断言消失，批准后恢复。
6. 用 `auto_review` 模式触发一次审批：自动审查期间断言保持。
7. 在设置页重启 Runtime：断言随之消失，排队的 Run 重新开始执行后断言恢复。

macOS 27.0.1 实测覆盖以上状态。验证使用真实 Electron、Runtime 和 Shell，模型使用隔离脚本。测试还确认开关状态在应用重启后保持。等待回答问题和退出时释放锁由定向测试覆盖，未单独采集系统断言。

### 6.5 Windows

运行中执行 `powercfg /requests`，确认 SYSTEM 或 EXECUTION 下出现 Eidos 的请求，任务结束后消失。未在 Windows 实机验证时，PR 中写明未验证。

## 7. 验收条件

- [x] 默认开启；开关状态在重启应用后保持。
- [x] 只有在任务工作中时持有断言，规则符合第 2 节的状态表。
- [x] 自动审批期间保持唤醒，等待人工审批或回答时释放。
- [x] Runtime 重启、关闭开关和退出应用都会释放断言。
- [x] 第 6.1、6.2 节的测试和 Electron smoke 通过。
- [x] 第 6.4 节的 macOS 实机检查完成；交付说明附 `pmset -g assertions` 输出。
- [x] `docs/current/capabilities.md` 和 `docs/current/limitations.md` 已同步。

## 8. 已确认

| 决定 | 已确认的行为 |
| --- | --- |
| 默认值 | 开启。Desktop 只在任务工作时持有防休眠锁。 |
| 等待人工审批或回答问题时是否保持唤醒 | 不保持。只有用户需要处理的审批才算人工等待；自动审批模型工作时仍保持唤醒。 |
