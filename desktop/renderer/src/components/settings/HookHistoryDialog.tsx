import { useEffect, useRef, useState } from "react";
import type { HookActivity, HookHistoryRequest } from "../../../../shared/hooks.js";
import { userFacingError } from "../../session-state.js";
import { AlertBanner } from "../AlertBanner.js";
import { Button } from "../Button.js";
import { useDialogFocusLifecycle } from "../useDialogFocusLifecycle.js";
import { t, uiLocale } from "../../../../shared/i18n/index.js";

const labels: Record<string, string> = {
  get intent() { return t("等待执行"); },
  get running() { return t("执行中"); },
  get completed() { return t("已完成"); },
  get failed() { return t("失败"); },
  get unknown() { return t("结果未知"); },
  get skipped() { return t("已跳过"); },
};

export function HookHistoryDialog({
  open,
  sourceId,
  runId,
  onClose,
}: {
  open: boolean;
  sourceId?: string | undefined;
  runId?: string | undefined;
  onClose: () => void;
}) {
  const [items, setItems] = useState<HookActivity[]>([]);
  const [cursor, setCursor] = useState<number | null>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const revision = useRef(0);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocusLifecycle({ open, initialFocusRef: closeRef });

  async function load(next?: number | null, replace = false) {
    const epoch = ++revision.current;
    setLoading(true);
    setError(undefined);
    try {
      const request: HookHistoryRequest = {
        ...(sourceId ? { sourceId } : {}),
        ...(runId ? { runId } : {}),
        ...(next ? { cursor: next } : {}),
      };
      const page = await window.eidosRuntime.readHookHistory(request);
      if (epoch !== revision.current) return;
      setItems((current) => (replace ? page.items ?? [] : [...current, ...(page.items ?? [])]));
      setCursor(page.nextCursor);
    } catch (cause) {
      if (epoch === revision.current) setError(userFacingError(cause));
    } finally {
      if (epoch === revision.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (open) {
      setItems([]);
      setCursor(undefined);
      void load(undefined, true);
    }
    return () => {
      revision.current++;
    };
  }, [open, sourceId, runId]);

  useEffect(() => {
    if (!open) return;
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const targets = Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]), summary, [tabindex='0']") ?? []
      ).filter(
        (element) =>
          element.checkVisibility?.({ checkVisibilityCSS: true }) ?? !element.closest("details:not([open]) > :not(summary)")
      );
      const first = targets[0],
        last = targets.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-dialog plugin-resource-dialog hook-history-dialog"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="hook-history-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="plugin-resource-header">
          <div className="plugin-resource-header-main">
            <div className="plugin-resource-avatar" aria-hidden="true">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ width: 20, height: 20 }}>
                <circle cx="8" cy="8" r="6" />
                <path d="M8 4.5V8l2.5 1.5" />
              </svg>
            </div>
            <div className="plugin-resource-title-group">
              <h2 id="hook-history-title">{t("Hook 执行记录")}</h2>
              <p className="plugin-resource-subtitle">{t("查看本地生命周期事件钩子的最近调用与运行输出。")}</p>
            </div>
          </div>
          <button
            type="button"
            className="skill-detail-close-btn plugin-detail-close-btn"
            ref={closeRef}
            aria-label={t("关闭 Hook 执行记录")}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className="plugin-resource-body" tabIndex={0} aria-label={t("Hook 执行记录列表")} aria-busy={loading}>
          <div className="hook-history-toolbar">
            <span className="plugin-section-count">{t("共 {{count}} 条记录", { count: items.length })}</span>
            <Button
              variant="secondary"
              size="small"
              disabled={loading}
              loading={loading}
              onClick={() => void load(undefined, true)}
            >
              {t("刷新")}
            </Button>
          </div>

          {error && <AlertBanner tone="error">{error}</AlertBanner>}

          {!items.length && !loading && !error && (
            <div className="plugin-resource-empty-box">
              <p className="plugin-resource-empty">{t("暂无执行记录。")}</p>
            </div>
          )}

          {loading && !items.length && (
            <div className="hook-loading-state" role="status">
              <div className="hook-spinner" />
              <span>{t("正在读取执行记录…")}</span>
            </div>
          )}

          <div className="hook-history-list">
            {items.map((item) => (
              <details key={item.id} className="hook-history-item">
                <summary>
                  <div className="hook-history-summary-left">
                    <span className="hook-history-summary-chevron" aria-hidden="true">›</span>
                    <span className="hook-history-event-title">{item.event} · {labels[item.status] ?? item.status}{item.background ? t(" · 后台") : ""}</span>
                  </div>
                  <span className="hook-history-meta">
                    {new Date(item.createdAt).toLocaleTimeString(uiLocale())}{item.result?.durationMs ? ` · ${item.result.durationMs} ms` : ""}
                  </span>
                </summary>
                <div className="hook-history-details-body">
                  <p className="hook-history-meta">{t("时间：{{value}}", { value: new Date(item.createdAt).toLocaleString(uiLocale()) })}</p>
                  {item.statusMessage && <p>{item.statusMessage}</p>}
                  {item.result?.systemMessage && <AlertBanner tone="warning">{item.result.systemMessage}</AlertBanner>}
                  {(item.result?.message || item.result?.errorCode) && <p>{item.result.message || item.result.errorCode}</p>}
                  {(item.stdoutPreview || item.stderrPreview) && (
                    <pre className="plugin-hook-command">
                      {[item.stdoutPreview, item.stderrPreview].filter(Boolean).join("\n")}
                    </pre>
                  )}
                  {(item.previewTruncated || item.result?.contextTruncated) && (
                    <p className="hook-history-meta">{t("此处显示输出预览，部分内容已省略。")}</p>
                  )}
                </div>
              </details>
            ))}
          </div>

          {cursor && (
            <div className="hook-history-load-more">
              <Button variant="secondary" size="small" disabled={loading} onClick={() => void load(cursor)}>
                {t("加载更早记录")}
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
