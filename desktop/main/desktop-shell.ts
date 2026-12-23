import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MenuItemConstructorOptions } from "electron";
import { appUpdateProgressPercent, type AppUpdateState } from "../shared/app-update.js";
import { t } from "../shared/i18n/index.js";

export const DEFAULT_WINDOW_WIDTH = 1180;
export const DEFAULT_WINDOW_HEIGHT = 800;
export const MIN_WINDOW_WIDTH = 800;
export const MIN_WINDOW_HEIGHT = 600;
const MIN_VISIBLE_OVERLAP_PX = 80;

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

function hasVisibleOverlap(
  bounds: { x: number; y: number; width: number; height: number },
  displays: readonly DisplayWorkArea[],
): boolean {
  if (displays.length === 0) return true;
  return displays.some((display) => {
    const overlapX = Math.min(bounds.x + bounds.width, display.x + display.width) - Math.max(bounds.x, display.x);
    const overlapY = Math.min(bounds.y + bounds.height, display.y + display.height) - Math.max(bounds.y, display.y);
    return overlapX >= MIN_VISIBLE_OVERLAP_PX && overlapY >= MIN_VISIBLE_OVERLAP_PX;
  });
}

export function normalizeWindowBounds(
  raw: unknown,
  displays: readonly DisplayWorkArea[],
): WindowState {
  const record = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
  const rawWidth = typeof record?.width === "number" && Number.isFinite(record.width)
    ? Math.round(record.width)
    : DEFAULT_WINDOW_WIDTH;
  const rawHeight = typeof record?.height === "number" && Number.isFinite(record.height)
    ? Math.round(record.height)
    : DEFAULT_WINDOW_HEIGHT;
  const width = Math.max(MIN_WINDOW_WIDTH, rawWidth);
  const height = Math.max(MIN_WINDOW_HEIGHT, rawHeight);
  const isMaximized = record?.isMaximized === true;

  if (
    typeof record?.x === "number"
    && Number.isFinite(record.x)
    && typeof record?.y === "number"
    && Number.isFinite(record.y)
  ) {
    const x = Math.round(record.x);
    const y = Math.round(record.y);
    if (hasVisibleOverlap({ x, y, width, height }, displays)) {
      return { x, y, width, height, ...(isMaximized ? { isMaximized: true } : {}) };
    }
  }
  return { width, height, ...(isMaximized ? { isMaximized: true } : {}) };
}

export function loadWindowState(
  filePath: string,
  displays: readonly DisplayWorkArea[],
): WindowState {
  try {
    const text = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(text);
    return normalizeWindowBounds(parsed, displays);
  } catch {
    return { width: DEFAULT_WINDOW_WIDTH, height: DEFAULT_WINDOW_HEIGHT };
  }
}

export function saveWindowStateSync(filePath: string, state: WindowState): void {
  const normalized: WindowState = {
    width: Math.max(MIN_WINDOW_WIDTH, Math.round(state.width)),
    height: Math.max(MIN_WINDOW_HEIGHT, Math.round(state.height)),
    ...(typeof state.x === "number" && Number.isFinite(state.x) ? { x: Math.round(state.x) } : {}),
    ...(typeof state.y === "number" && Number.isFinite(state.y) ? { y: Math.round(state.y) } : {}),
    ...(state.isMaximized ? { isMaximized: true } : {}),
  };
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp`;
    writeFileSync(tempPath, JSON.stringify(normalized, null, 2), "utf8");
    renameSync(tempPath, filePath);
  } catch {
    // Window state persistence failure is non-fatal.
  }
}

export function buildViewMenuSubmenu(isPackaged: boolean): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];
  if (!isPackaged) {
    items.push(
      { role: "reload" },
      { role: "forceReload" },
      { role: "toggleDevTools" },
      { type: "separator" },
    );
  }
  items.push(
    { role: "resetZoom" },
    { role: "zoomIn" },
    { role: "zoomOut" },
    { type: "separator" },
    { role: "togglefullscreen" },
  );
  return items;
}

export function buildRunCompletedNotification(status: string): { title: string; body: string } | null {
  switch (status) {
    case "succeeded":
      return { title: t("Eidos 任务已完成"), body: t("运行已成功完成，点击查看结果。") };
    case "failed":
      return { title: t("Eidos 任务失败"), body: t("运行遇到错误，点击查看详情。") };
    case "stopped":
    case "paused":
      return { title: t("Eidos 任务已暂停"), body: t("运行已暂停，点击恢复或查看状态。") };
    default:
      return null;
  }
}

export function buildApprovalNotification(request: {
  title?: string;
  summary?: string;
  toolName?: string;
}): { title: string; body: string } {
  const detail = request.summary?.trim() || request.title?.trim() || request.toolName?.trim();
  return {
    title: t("Eidos 需要审批"),
    body: detail || t("有一项操作正在等待你的确认。"),
  };
}

export function shouldHideWindowToTray(opts: {
  platform: NodeJS.Platform;
  hasTray: boolean;
  quitCommitted: boolean;
  disableTrayEnv?: boolean;
}): boolean {
  return opts.platform !== "darwin" && opts.hasTray && !opts.quitCommitted && !opts.disableTrayEnv;
}

export interface TrayIconCandidateSpec {
  readonly path: string;
  readonly isTemplate: boolean;
}

export function resolveTrayIconCandidates(opts: {
  platform: NodeJS.Platform;
  resourcesPath?: string;
  currentDirectory: string;
  appPath: string;
}): TrayIconCandidateSpec[] {
  const fallbackCandidates: TrayIconCandidateSpec[] = [
    ...(opts.resourcesPath ? [{ path: path.join(opts.resourcesPath, "eidos-app-icon.png"), isTemplate: false }] : []),
    { path: path.join(opts.currentDirectory, "../../assets/branding/eidos-logo/preview/eidos-app-icon.png"), isTemplate: false },
    { path: path.join(opts.appPath, "assets/branding/eidos-logo/preview/eidos-app-icon.png"), isTemplate: false },
  ];
  if (opts.platform !== "darwin") {
    return fallbackCandidates;
  }
  const templateCandidates: TrayIconCandidateSpec[] = [
    ...(opts.resourcesPath ? [{ path: path.join(opts.resourcesPath, "tray", "eidos-trayTemplate.png"), isTemplate: true }] : []),
    { path: path.join(opts.currentDirectory, "../../assets/branding/eidos-logo/tray/eidos-trayTemplate.png"), isTemplate: true },
    { path: path.join(opts.appPath, "assets/branding/eidos-logo/tray/eidos-trayTemplate.png"), isTemplate: true },
  ];
  return [...templateCandidates, ...fallbackCandidates];
}

export const MAX_TRAY_RECENT_SESSIONS = 5;
export const MAX_TRAY_SESSION_TITLE_CHARS = 26;

export interface TrayRecentSessionItem {
  readonly id: string;
  readonly title: string;
  readonly status?: "running" | "waiting_approval" | undefined;
}

export interface BuildTrayMenuOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly runningCount: number;
  readonly pendingApprovalCount: number;
  readonly prioritySessionId?: string | undefined;
  readonly recentSessions: readonly TrayRecentSessionItem[];
  readonly keepAwakeEnabled: boolean;
  readonly updateState: AppUpdateState;
  readonly actions: {
    readonly onShowMainWindow: () => void;
    readonly onNewTask: () => void;
    readonly onOpenSession: (sessionId: string) => void;
    readonly onToggleKeepAwake: (enabled: boolean) => void;
    readonly onUpdateAction: () => void;
    readonly onQuit: () => void;
  };
}

export function formatTraySessionLabel(
  title: string | undefined,
  status?: "running" | "waiting_approval",
  platform?: NodeJS.Platform,
): string {
  const normalized = (title ?? "").replace(/\s+/g, " ").trim() || t("未命名会话");
  const chars = Array.from(normalized);
  const clipped = chars.length > MAX_TRAY_SESSION_TITLE_CHARS
    ? `${chars.slice(0, MAX_TRAY_SESSION_TITLE_CHARS).join("")}…`
    : normalized;
  const escaped = platform && platform !== "darwin" ? clipped.replaceAll("&", "&&") : clipped;
  if (status === "waiting_approval") return `◆ ${escaped}`;
  if (status === "running") return `● ${escaped}`;
  return escaped;
}

function buildTrayUpdateMenuItem(
  updateState: AppUpdateState,
  onUpdateAction: () => void,
): MenuItemConstructorOptions {
  switch (updateState.status) {
    case "disabled":
      return { label: t("检查更新..."), enabled: false };
    case "idle":
    case "error":
      return { label: t("检查更新..."), click: onUpdateAction };
    case "checking":
      return { label: t("正在检查更新..."), enabled: false };
    case "available":
      return { label: t("下载更新 v{{version}}", { version: updateState.version }), click: onUpdateAction };
    case "downloading":
      return { label: t("正在下载更新 ({{appUpdateProgressPercent}}%)", { appUpdateProgressPercent: appUpdateProgressPercent(updateState) }), enabled: false };
    case "verifying":
      return { label: t("正在校验更新 v{{version}}...", { version: updateState.version }), enabled: false };
    case "ready":
      return { label: t("重启并安装 v{{version}}", { version: updateState.version }), click: onUpdateAction };
    case "manual":
      return { label: t("查看更新 v{{version}}...", { version: updateState.version }), click: onUpdateAction };
  }
}

export function buildTrayMenuTemplate(options: BuildTrayMenuOptions): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];

  if (options.runningCount > 0 || options.pendingApprovalCount > 0) {
    const statusLabel = options.pendingApprovalCount > 0 && options.runningCount > 0
      ? t("◆ {{count}} 个任务运行中 · {{pendingApprovalCount}} 项待审批", { count: options.runningCount, pendingApprovalCount: options.pendingApprovalCount })
      : options.pendingApprovalCount > 0
        ? t("◆ {{count}} 项操作待审批", { count: options.pendingApprovalCount })
        : t("● {{count}} 个任务运行中", { count: options.runningCount });
    const targetSessionId = options.prioritySessionId;
    items.push(
      {
        label: statusLabel,
        click: () => {
          if (targetSessionId) options.actions.onOpenSession(targetSessionId);
          else options.actions.onShowMainWindow();
        },
      },
      { type: "separator" },
    );
  }

  items.push(
    { label: t("显示 Eidos"), click: options.actions.onShowMainWindow },
    {
      label: t("新建任务", { context: "menu" }),
      accelerator: "CmdOrCtrl+N",
      click: options.actions.onNewTask,
    },
  );

  const recent = options.recentSessions.slice(0, MAX_TRAY_RECENT_SESSIONS);
  if (recent.length > 0) {
    items.push(
      { type: "separator" },
      { label: t("最近会话", { context: "menu" }), enabled: false },
      ...recent.map((session): MenuItemConstructorOptions => ({
        label: formatTraySessionLabel(session.title, session.status, options.platform),
        click: () => options.actions.onOpenSession(session.id),
      })),
    );
  }

  items.push(
    { type: "separator" },
    {
      label: t("运行期间保持唤醒"),
      type: "checkbox",
      checked: options.keepAwakeEnabled,
      click: (menuItem) => options.actions.onToggleKeepAwake(Boolean(menuItem.checked)),
    },
    buildTrayUpdateMenuItem(options.updateState, options.actions.onUpdateAction),
    { type: "separator" },
    {
      label: t("退出 Eidos"),
      accelerator: "CmdOrCtrl+Q",
      click: options.actions.onQuit,
    },
  );

  return items;
}
