import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildApprovalNotification,
  buildRunCompletedNotification,
  buildTrayMenuTemplate,
  buildViewMenuSubmenu,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  formatTraySessionLabel,
  loadWindowState,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  normalizeWindowBounds,
  resolveTrayIconCandidates,
  saveWindowStateSync,
  shouldHideWindowToTray,
} from "./desktop-shell.js";
import type { AppUpdateState } from "../shared/app-update.js";

test("normalizeWindowBounds clamps minimum size and drops off-screen positions", () => {
  const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  assert.deepEqual(normalizeWindowBounds(null, displays), {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
  });

  assert.deepEqual(
    normalizeWindowBounds({ x: 100, y: 80, width: 400, height: 300, isMaximized: true }, displays),
    { x: 100, y: 80, width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT, isMaximized: true },
  );

  assert.deepEqual(
    normalizeWindowBounds({ x: 5000, y: 5000, width: 1200, height: 900 }, displays),
    { width: 1200, height: 900 },
  );

  // Multi-monitor negative coordinates on left display remain valid when visible overlap exists.
  const multi = [
    { x: -1920, y: 0, width: 1920, height: 1080 },
    { x: 0, y: 0, width: 1920, height: 1080 },
  ];
  assert.deepEqual(
    normalizeWindowBounds({ x: -1600, y: 120, width: 1280, height: 820 }, multi),
    { x: -1600, y: 120, width: 1280, height: 820 },
  );
});

test("loadWindowState and saveWindowStateSync round-trip and tolerate corrupt JSON", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "eidos-window-state-"));
  try {
    const filePath = path.join(dir, "nested", "window-state.json");
    const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];

    assert.deepEqual(loadWindowState(filePath, displays), {
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
    });

    saveWindowStateSync(filePath, { x: 120, y: 60, width: 1400, height: 900, isMaximized: false });
    assert.deepEqual(loadWindowState(filePath, displays), {
      x: 120,
      y: 60,
      width: 1400,
      height: 900,
    });

    writeFileSync(filePath, "{broken", "utf8");
    assert.deepEqual(loadWindowState(filePath, displays), {
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildViewMenuSubmenu strips reload and toggleDevTools only when packaged", () => {
  const devRoles = buildViewMenuSubmenu(false).map((item) => item.role).filter(Boolean);
  assert.equal(devRoles.includes("reload"), true);
  assert.equal(devRoles.includes("forceReload"), true);
  assert.equal(devRoles.includes("toggleDevTools"), true);

  const prodRoles = buildViewMenuSubmenu(true).map((item) => item.role).filter(Boolean);
  assert.equal(prodRoles.includes("reload"), false);
  assert.equal(prodRoles.includes("forceReload"), false);
  assert.equal(prodRoles.includes("toggleDevTools"), false);
  assert.equal(prodRoles.includes("resetZoom"), true);
  assert.equal(prodRoles.includes("togglefullscreen"), true);
});

test("desktop notifications and tray close policy behave predictably", () => {
  assert.equal(buildRunCompletedNotification("succeeded")?.title, "Eidos 任务已完成");
  assert.equal(buildRunCompletedNotification("failed")?.title, "Eidos 任务失败");
  assert.equal(buildRunCompletedNotification("stopped")?.title, "Eidos 任务已暂停");
  assert.equal(buildRunCompletedNotification("canceled"), null);

  assert.deepEqual(buildApprovalNotification({ summary: "运行 npm test" }), {
    title: "Eidos 需要审批",
    body: "运行 npm test",
  });
  assert.deepEqual(buildApprovalNotification({}), {
    title: "Eidos 需要审批",
    body: "有一项操作正在等待你的确认。",
  });

  assert.equal(shouldHideWindowToTray({ platform: "win32", hasTray: true, quitCommitted: false }), true);
  assert.equal(shouldHideWindowToTray({ platform: "win32", hasTray: true, quitCommitted: true }), false);
  assert.equal(shouldHideWindowToTray({ platform: "win32", hasTray: true, quitCommitted: false, disableTrayEnv: true }), false);
  assert.equal(shouldHideWindowToTray({ platform: "darwin", hasTray: true, quitCommitted: false }), false);
  assert.equal(shouldHideWindowToTray({ platform: "win32", hasTray: false, quitCommitted: false }), false);
});

test("resolveTrayIconCandidates prefers macOS template icons on darwin and keeps app icon on win32", () => {
  const macCandidates = resolveTrayIconCandidates({
    platform: "darwin",
    resourcesPath: "/Applications/Eidos.app/Contents/Resources",
    currentDirectory: "/repo/dist/main",
    appPath: "/repo",
  });
  assert.deepEqual(macCandidates.slice(0, 3), [
    { path: path.join("/Applications/Eidos.app/Contents/Resources", "tray", "eidos-trayTemplate.png"), isTemplate: true },
    { path: path.join("/repo/dist/main", "../../assets/branding/eidos-logo/tray/eidos-trayTemplate.png"), isTemplate: true },
    { path: path.join("/repo", "assets/branding/eidos-logo/tray/eidos-trayTemplate.png"), isTemplate: true },
  ]);
  assert.equal(macCandidates[3]?.isTemplate, false);
  assert.match(macCandidates[3]?.path ?? "", /eidos-app-icon\.png$/);

  const winCandidates = resolveTrayIconCandidates({
    platform: "win32",
    resourcesPath: "C:\\Program Files\\Eidos\\resources",
    currentDirectory: "C:\\repo\\dist\\main",
    appPath: "C:\\repo",
  });
  assert.equal(winCandidates.length, 3);
  assert.equal(winCandidates.every((c) => !c.isTemplate && /eidos-app-icon\.png$/.test(c.path)), true);
});

test("formatTraySessionLabel normalizes, truncates, prefixes status, and escapes win32 mnemonics", () => {
  assert.equal(formatTraySessionLabel(undefined), "未命名会话");
  assert.equal(formatTraySessionLabel("   \n  "), "未命名会话");
  assert.equal(formatTraySessionLabel("  修复   状态栏图标  ", "running", "darwin"), "● 修复 状态栏图标");
  assert.equal(formatTraySessionLabel("审批危险命令", "waiting_approval", "darwin"), "◆ 审批危险命令");

  const longTitle = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未";
  assert.equal(
    formatTraySessionLabel(longTitle, undefined, "darwin"),
    "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳…",
  );
  assert.equal(formatTraySessionLabel("A & B", undefined, "darwin"), "A & B");
  assert.equal(formatTraySessionLabel("A & B", undefined, "win32"), "A && B");
});

test("buildTrayMenuTemplate hides idle status, omits workspace/settings, flattens 5 sessions, and maps update states", () => {
  const calls: string[] = [];
  const baseActions = {
    onShowMainWindow: () => { calls.push("show"); },
    onNewTask: () => { calls.push("new"); },
    onOpenSession: (id: string) => { calls.push(`session:${id}`); },
    onToggleKeepAwake: (enabled: boolean) => { calls.push(`awake:${enabled}`); },
    onUpdateAction: () => { calls.push("update"); },
    onQuit: () => { calls.push("quit"); },
  };

  // Idle state with empty recent sessions omits both top status and recent session block.
  const idleEmpty = buildTrayMenuTemplate({
    platform: "darwin",
    runningCount: 0,
    pendingApprovalCount: 0,
    recentSessions: [],
    keepAwakeEnabled: true,
    updateState: { status: "idle", currentVersion: "0.5.9" },
    actions: baseActions,
  });
  assert.equal(idleEmpty[0]?.label, "显示 Eidos");
  assert.equal(idleEmpty[1]?.label, "新建任务");
  assert.equal(idleEmpty.some((item) => item.label === "打开工作空间..." || item.label === "设置..."), false);
  assert.equal(idleEmpty.some((item) => item.label === "最近会话"), false);

  // Active runs + pending approvals + 6 recent sessions -> status row at top, capped at 5 sessions.
  const activeMenu = buildTrayMenuTemplate({
    platform: "darwin",
    runningCount: 2,
    pendingApprovalCount: 1,
    prioritySessionId: "s-approval",
    recentSessions: [
      { id: "s1", title: "会话 1", status: "running" },
      { id: "s-approval", title: "会话 2", status: "waiting_approval" },
      { id: "s3", title: "会话 3" },
      { id: "s4", title: "会话 4" },
      { id: "s5", title: "会话 5" },
      { id: "s6", title: "会话 6" },
    ],
    keepAwakeEnabled: false,
    updateState: { status: "ready", currentVersion: "0.5.9", version: "0.6.0" },
    actions: baseActions,
  });

  assert.equal(activeMenu[0]?.label, "◆ 2 个任务运行中 · 1 项待审批");
  (activeMenu[0] as { click?: () => void }).click?.();
  assert.equal(calls.at(-1), "session:s-approval");

  const labels = activeMenu.map((item) => item.label).filter(Boolean);
  assert.equal(labels.includes("最近会话"), true);
  assert.equal(labels.includes("● 会话 1"), true);
  assert.equal(labels.includes("◆ 会话 2"), true);
  assert.equal(labels.includes("会话 5"), true);
  assert.equal(labels.includes("会话 6"), false);

  const session3 = activeMenu.find((item) => item.label === "会话 3");
  (session3 as { click?: () => void } | undefined)?.click?.();
  assert.equal(calls.at(-1), "session:s3");

  const awakeItem = activeMenu.find((item) => item.label === "运行期间保持唤醒");
  assert.equal(awakeItem?.type, "checkbox");
  assert.equal(awakeItem?.checked, false);
  (awakeItem as { click?: (item: { checked: boolean }) => void } | undefined)?.click?.({ checked: true });
  assert.equal(calls.at(-1), "awake:true");

  assert.equal(labels.includes("重启并安装 v0.6.0"), true);
  assert.equal(labels.includes("退出 Eidos"), true);

  // Update states mapping
  const cases: Array<[AppUpdateState, string, boolean]> = [
    [{ status: "disabled", currentVersion: "0.5.9" }, "检查更新...", false],
    [{ status: "idle", currentVersion: "0.5.9" }, "检查更新...", true],
    [{ status: "error", code: "check_failed", currentVersion: "0.5.9" }, "检查更新...", true],
    [{ status: "checking", currentVersion: "0.5.9" }, "正在检查更新...", false],
    [{ status: "available", currentVersion: "0.5.9", version: "0.6.0" }, "下载更新 v0.6.0", true],
    [{ status: "downloading", currentVersion: "0.5.9", version: "0.6.0", transferredBytes: 40, totalBytes: 100 }, "正在下载更新 (40%)", false],
    [{ status: "verifying", currentVersion: "0.5.9", version: "0.6.0" }, "正在校验更新 v0.6.0...", false],
    [{ status: "ready", currentVersion: "0.5.9", version: "0.6.0" }, "重启并安装 v0.6.0", true],
    [{ status: "manual", currentVersion: "0.5.9", version: "0.6.0", reason: "unsigned_build" }, "查看更新 v0.6.0...", true],
  ];
  for (const [updateState, expectedLabel, expectedEnabled] of cases) {
    const built = buildTrayMenuTemplate({
      runningCount: 0,
      pendingApprovalCount: 0,
      recentSessions: [],
      keepAwakeEnabled: true,
      updateState,
      actions: baseActions,
    });
    const updateItem = built.find((item) => item.label === expectedLabel);
    assert.ok(updateItem, `missing update menu item for ${updateState.status}: ${expectedLabel}`);
    assert.equal(updateItem.enabled !== false, expectedEnabled);
  }
});
