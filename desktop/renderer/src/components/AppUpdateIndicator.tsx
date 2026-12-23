import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import type { AppUpdateErrorCode, AppUpdateState } from "../../../shared/app-update.js";
import { appUpdateProgressPercent } from "../../../shared/app-update.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { Tooltip } from "./Tooltip.js";
import { t } from "../../../shared/i18n/index.js";

const HIDDEN: AppUpdateState = { status: "disabled", currentVersion: "" };

/** Subscribes to Main's update state. Hosts without the update API stay hidden. */
export function useAppUpdateState(): AppUpdateState {
  const [state, setState] = useState<AppUpdateState>(HIDDEN);
  useEffect(() => {
    const api = window.eidosRuntime;
    if (typeof api?.getAppUpdateState !== "function" || typeof api.onAppUpdateState !== "function") return;
    let active = true;
    const unsubscribe = api.onAppUpdateState((next) => {
      if (active) setState(next);
    });
    api.getAppUpdateState().then((initial) => {
      if (active) setState((current) => (current === HIDDEN ? initial : current));
    }).catch(() => undefined);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  return state;
}

function formatMegabytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

const ERROR_TEXT: Record<AppUpdateErrorCode, string> = {
  get check_failed() { return t("无法检查更新，请检查网络后重试。"); },
  get download_failed() { return t("下载未完成，请重试。"); },
  get signature_mismatch() { return t("新版本的签名与当前安装不一致，请从下载页手动安装。"); },
  get install_failed() { return t("更新未能安装，请从下载页手动安装。"); },
};

function canRetry(code: AppUpdateErrorCode): boolean {
  return code === "check_failed" || code === "download_failed";
}

/** Determinate while downloading; without `percent` only the arc spins and the track stays still. */
function ProgressRing({ percent }: { percent?: number }) {
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const spinning = percent === undefined;
  return (
    <svg className="app-update-ring" viewBox="0 0 16 16" aria-hidden="true">
      <circle className="app-update-ring__track" cx="8" cy="8" r={radius} />
      <circle
        className={`app-update-ring__value${spinning ? " app-update-ring__value--spinning" : ""}`}
        cx="8"
        cy="8"
        r={radius}
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - (spinning ? 25 : percent) / 100)}
      />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg className="app-update-icon" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 4.8v5.4M5.7 8l2.3 2.3L10.3 8" />
    </svg>
  );
}

function RestartIcon() {
  return (
    <svg className="app-update-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M12.6 8a4.6 4.6 0 1 1-1.35-3.25" />
      <path d="M12.2 2.6v2.6H9.6" />
    </svg>
  );
}

function AlertIcon() {
  return (
    <svg className="app-update-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2.4 14 13H2L8 2.4Z" />
      <path d="M8 6.6v2.8M8 11.3v.1" />
    </svg>
  );
}

interface Presentation {
  label: string;
  tone: "accent" | "warning";
  icon: ReactNode;
}

function presentation(state: AppUpdateState): Presentation | undefined {
  switch (state.status) {
    case "available":
    case "manual":
      return { label: t("新版本 {{version}}", { version: state.version }), tone: "accent", icon: <DownloadIcon /> };
    case "downloading": {
      const percent = appUpdateProgressPercent(state);
      return { label: t("正在下载更新 {{percent}}%", { percent }), tone: "accent", icon: <ProgressRing percent={percent} /> };
    }
    case "verifying":
      return { label: t("正在校验更新"), tone: "accent", icon: <ProgressRing /> };
    case "ready":
      return { label: t("重启以完成更新"), tone: "accent", icon: <RestartIcon /> };
    case "error":
      return { label: t("更新失败"), tone: "warning", icon: <AlertIcon /> };
    default:
      return undefined;
  }
}

interface DialogContent {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  isDestructive?: boolean;
  onConfirm: () => Promise<unknown>;
}

function ReleaseNotesLink({ onOpen }: { onOpen: () => void }) {
  return (
    <button type="button" className="app-update-dialog__link" onClick={onOpen}>
      {t("更新说明")}
    </button>
  );
}

function dialogContent(state: AppUpdateState, openRelease: () => void): DialogContent | undefined {
  const api = window.eidosRuntime;
  const meta = () => (
    <p className="app-update-dialog__meta">
      <span>{t("当前版本 {{currentVersion}}", { currentVersion: state.currentVersion })}</span>
      <ReleaseNotesLink onOpen={openRelease} />
    </p>
  );
  switch (state.status) {
    case "available":
      return {
        title: t("Eidos {{version}} 可用", { version: state.version }),
        description: (
          <>
            <p>{t("更新将在后台下载，完成后自动重启。")}</p>
            {meta()}
          </>
        ),
        confirmLabel: t("更新"),
        cancelLabel: t("稍后"),
        onConfirm: () => api.downloadAppUpdate(),
      };
    case "manual":
      return {
        title: t("Eidos {{version}} 可用", { version: state.version }),
        description: (
          <>
            <p>
              {state.reason === "read_only_location"
                ? t("Eidos 当前位置无法写入。请将 Eidos 移到“应用程序”文件夹，或下载安装新版本。")
                : t("当前安装不支持应用内更新，请下载安装新版本。")}
            </p>
            {meta()}
          </>
        ),
        confirmLabel: t("前往下载页"),
        cancelLabel: t("稍后"),
        onConfirm: () => api.openAppUpdateRelease(),
      };
    case "downloading": {
      const percent = appUpdateProgressPercent(state);
      return {
        title: t("正在下载 {{version}}", { version: state.version }),
        description: (
          <div className="app-update-dialog__progress">
            <div
              className="app-update-progress"
              role="progressbar"
              aria-label={t("下载进度")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
            >
              <span style={{ width: `${percent}%` }} />
            </div>
            <p className="app-update-dialog__meta">
              <span>
                {state.totalBytes > 0
                  ? `${formatMegabytes(state.transferredBytes)} / ${formatMegabytes(state.totalBytes)}`
                  : t("正在连接…")}
              </span>
              <span>{percent}%</span>
            </p>
          </div>
        ),
        confirmLabel: t("取消下载"),
        cancelLabel: t("隐藏"),
        isDestructive: true,
        onConfirm: () => api.cancelAppUpdate(),
      };
    }
    case "ready":
      return {
        title: t("{{version}} 已准备好", { version: state.version }),
        description: (
          <>
            <p>{t("重启 Eidos 完成更新。")}</p>
            {meta()}
          </>
        ),
        confirmLabel: t("重启更新"),
        cancelLabel: t("稍后"),
        onConfirm: () => api.installAppUpdate(),
      };
    case "error":
      return {
        title: t("更新失败"),
        description: <p>{ERROR_TEXT[state.code]}</p>,
        confirmLabel: canRetry(state.code) ? t("重试") : t("前往下载页"),
        cancelLabel: t("关闭"),
        onConfirm: () => {
          if (!canRetry(state.code)) return api.openAppUpdateRelease();
          return state.code === "download_failed" ? api.downloadAppUpdate() : api.checkAppUpdate();
        },
      };
    default:
      return undefined;
  }
}

/** Sidebar-footer entry for application updates; hidden when there is nothing to act on. */
export function AppUpdateIndicator() {
  const state = useAppUpdateState();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const view = presentation(state);

  const openRelease = useCallback(() => {
    void window.eidosRuntime.openAppUpdateRelease().catch(() => undefined);
  }, []);
  // Verifying is a short wait with nothing to decide, so it has no dialog.
  const hasDialog = dialogContent(state, openRelease) !== undefined;
  const content = open ? dialogContent(state, openRelease) : undefined;
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (open && !hasDialog) setOpen(false);
  }, [open, hasDialog]);

  async function confirm(): Promise<void> {
    if (!content) return;
    setBusy(true);
    try {
      await content.onConfirm();
      setOpen(false);
    } catch {
      // Main publishes the failure through the state event.
    } finally {
      setBusy(false);
    }
  }

  if (!view) return null;

  return (
    <>
      <Tooltip content={view.label} placement="top">
        <button
          ref={buttonRef}
          type="button"
          className={`app-update-indicator app-update-indicator--${view.tone}`}
          aria-label={view.label}
          aria-haspopup={hasDialog ? "dialog" : undefined}
          onClick={() => {
            if (hasDialog) setOpen(true);
          }}
        >
          {view.icon}
        </button>
      </Tooltip>
      {/* The sidebar's backdrop-filter would otherwise contain the fixed backdrop. */}
      {content && createPortal(
        <ConfirmDialog
          open
          className="app-update-dialog"
          title={content.title}
          description={content.description}
          confirmLabel={content.confirmLabel}
          cancelLabel={content.cancelLabel}
          isDestructive={content.isDestructive ?? false}
          busy={busy}
          getFallbackFocus={() => buttonRef.current}
          onConfirm={() => void confirm()}
          onCancel={close}
        />,
        document.body,
      )}
    </>
  );
}
