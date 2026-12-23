import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { KeepAwakeSettings } from "../shared/keep-awake.js";
import { t } from "../shared/i18n/index.js";

const WORKING_STATUSES = new Set(["queued", "running", "finalizing", "waiting_agents"]);
const MAX_PREFERENCE_BYTES = 4_096;

export interface PowerSaveBlockerPort {
  start(type: "prevent-app-suspension"): number;
  stop(id: number): void;
}

export interface KeepAwakeSnapshot {
  runs: Iterable<{ id: string; status: string }>;
  humanWaitRunIds: ReadonlySet<string>;
}

function isWorkingRun(run: { id: string; status: string }, humanWaitRunIds: ReadonlySet<string>): boolean {
  return WORKING_STATUSES.has(run.status)
    || (run.status === "waiting_approval" && !humanWaitRunIds.has(run.id));
}

export function shouldKeepAwake(
  runs: KeepAwakeSnapshot["runs"],
  humanWaitRunIds: KeepAwakeSnapshot["humanWaitRunIds"],
): boolean {
  for (const run of runs) {
    if (isWorkingRun(run, humanWaitRunIds)) return true;
  }
  return false;
}

export const DEFAULT_KEEP_AWAKE = true;

export class KeepAwakeController {
  private enabled = DEFAULT_KEEP_AWAKE;
  private disposed = false;
  private blockerId: number | undefined;

  constructor(
    private readonly blocker: PowerSaveBlockerPort,
    private readonly snapshot: () => KeepAwakeSnapshot,
    private readonly log: (level: "info" | "warn", message: string, meta?: Record<string, unknown>) => void,
  ) {}

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed) return;
    this.enabled = enabled;
    this.refresh();
  }

  refresh(): void {
    if (this.disposed) return;
    if (!this.enabled) {
      this.release("disabled");
      return;
    }
    const { runs, humanWaitRunIds } = this.snapshot();
    if (this.blockerId !== undefined) {
      if (!shouldKeepAwake(runs, humanWaitRunIds)) this.release("no_working_runs");
      return;
    }

    let workingRunCount = 0;
    for (const run of runs) {
      if (isWorkingRun(run, humanWaitRunIds)) workingRunCount += 1;
    }
    if (workingRunCount === 0) return;
    try {
      this.blockerId = this.blocker.start("prevent-app-suspension");
    } catch (error) {
      this.log("warn", "keep_awake_start_failed", {
        errorType: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.log("info", "keep_awake_acquired", { workingRunCount });
  }

  dispose(): void {
    this.disposed = true;
    this.release("disposed");
  }

  private release(reason: "no_working_runs" | "disabled" | "disposed"): void {
    if (this.blockerId === undefined) return;
    this.blocker.stop(this.blockerId);
    this.blockerId = undefined;
    this.log("info", "keep_awake_released", { reason });
  }
}

export function loadKeepAwakePreference(filePath: string): boolean {
  try {
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return DEFAULT_KEEP_AWAKE;
      const buffer = Buffer.alloc(MAX_PREFERENCE_BYTES + 1);
      const count = readSync(fd, buffer, 0, buffer.length, 0);
      if (count > MAX_PREFERENCE_BYTES) return DEFAULT_KEEP_AWAKE;
      const data: unknown = JSON.parse(buffer.toString("utf8", 0, count));
      if (data && typeof data === "object" && "version" in data && data.version === 1
        && "keepAwakeDuringRuns" in data && typeof data.keepAwakeDuringRuns === "boolean") {
        return data.keepAwakeDuringRuns;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing or unreadable preferences use the default without rewriting the file.
  }
  return DEFAULT_KEEP_AWAKE;
}

export function saveKeepAwakePreference(filePath: string, enabled: boolean): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, keepAwakeDuringRuns: enabled }, null, 2), "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, filePath);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* Preserve the original save error. */ }
    throw error;
  }
}

export function parseKeepAwakeSaveInput(input: unknown): KeepAwakeSettings {
  if (typeof input === "object" && input !== null && Object.getPrototypeOf(input) === Object.prototype
    && Reflect.ownKeys(input).length === 1 && Object.hasOwn(input, "enabled")
    && "enabled" in input && typeof input.enabled === "boolean") {
    return { enabled: input.enabled };
  }
  throw new Error(t("设置参数无效。"));
}
