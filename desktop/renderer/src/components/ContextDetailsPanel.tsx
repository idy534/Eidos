import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ContextDetails } from "../../../shared/context-management.js";
import type { ContextUsage } from "../contracts.js";
import { contextSectionPercentages, contextUsageFromDetails, formatTokenCount } from "../context-usage.js";
import { t } from "../../../shared/i18n/index.js";

const PANEL_GAP = 10;
const VIEWPORT_MARGIN = 8;

function computePanelPosition(
  trigger: DOMRect,
  panel: DOMRect,
  viewportWidth: number,
  viewportHeight: number,
  container?: DOMRect | null,
): { left: number; top: number } {
  const viewportMinLeft = VIEWPORT_MARGIN;
  const viewportMaxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - panel.width - VIEWPORT_MARGIN);
  const preferredLeft = trigger.right - panel.width;

  let left: number;
  if (container && container.width > 0) {
    const containerMinLeft = Math.max(viewportMinLeft, container.left + VIEWPORT_MARGIN);
    const containerMaxLeft = Math.min(viewportMaxLeft, container.right - panel.width - VIEWPORT_MARGIN);
    if (containerMaxLeft >= containerMinLeft) {
      left = Math.max(containerMinLeft, Math.min(preferredLeft, containerMaxLeft));
    } else {
      left = Math.max(viewportMinLeft, Math.min(container.left + VIEWPORT_MARGIN, viewportMaxLeft));
    }
  } else {
    left = Math.max(viewportMinLeft, Math.min(preferredLeft, viewportMaxLeft));
  }

  const above = trigger.top - panel.height - PANEL_GAP;
  const maxTop = Math.max(VIEWPORT_MARGIN, viewportHeight - panel.height - VIEWPORT_MARGIN);
  const top =
    above >= VIEWPORT_MARGIN
      ? above
      : Math.max(VIEWPORT_MARGIN, Math.min(trigger.bottom + PANEL_GAP, maxTop));

  return { left: Math.round(left), top: Math.round(top) };
}

const SECTION_CONFIG: Record<string, { label: string; color: string }> = {
  instructions: { get label() { return t("系统提示词"); }, color: "#5260f8" },
  tools: { get label() { return t("工具及子智能体"); }, color: "#05b072" },
  skills: { get label() { return t("技能"); }, color: "#64748b" },
  memory: { get label() { return t("记忆"); }, color: "#f59e0b" },
  conversation: { get label() { return t("对话消息"); }, color: "#3b82f6" },
  tool_results: { get label() { return t("工具结果"); }, color: "#8b5cf6" },
  summary: { get label() { return t("历史摘要"); }, color: "#ec4899" },
  overhead: { get label() { return t("协议预留"); }, color: "#06b6d4" },
  other: { get label() { return t("其他"); }, color: "#94a3b8" },
};

const SECTION_ORDER: readonly string[] = [
  "instructions",
  "tools",
  "skills",
  "memory",
  "conversation",
  "tool_results",
  "summary",
  "overhead",
  "other",
];

export interface ContextDetailsPanelProps {
  usage: ContextUsage | undefined;
  details?: ContextDetails | undefined;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  onClose(): void;
}

export function ContextDetailsPanel({
  usage,
  details,
  triggerRef,
  onClose,
}: ContextDetailsPanelProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [panelPosition, setPanelPosition] = useState({ left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN });
  const loading = !details;

  useEffect(() => {
    dialog.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const updatePosition = () => {
      const panelEl = dialog.current;
      const triggerEl = triggerRef?.current;
      if (!panelEl || !triggerEl) return;
      const boundsContainer = triggerEl.closest(".workspace-main-column");
      const next = computePanelPosition(
        triggerEl.getBoundingClientRect(),
        panelEl.getBoundingClientRect(),
        window.innerWidth,
        window.innerHeight,
        boundsContainer?.getBoundingClientRect() ?? null,
      );
      setPanelPosition((prev) =>
        prev.left === next.left && prev.top === next.top ? prev : next,
      );
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updatePosition);
      if (dialog.current) observer.observe(dialog.current);
      if (triggerRef?.current) {
        observer.observe(triggerRef.current);
        const boundsContainer = triggerRef.current.closest(".workspace-main-column");
        if (boundsContainer) observer.observe(boundsContainer);
      }
    }

    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      observer?.disconnect();
    };
  }, [details, triggerRef]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        onClose();
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        dialog.current &&
        !dialog.current.contains(target) &&
        !triggerRef?.current?.contains(target)
      ) {
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [onClose, triggerRef]);

  const currentUsage = details ? contextUsageFromDetails(details) : usage;
  const percentUsed = currentUsage?.percentUsed ?? 0;
  const percentDisplay = currentUsage ? percentUsed.toFixed(1).replace(/\.0$/, "") : "--";
  const activeTokensDisplay =
    details?.activeTokens != null ? formatTokenCount(details.activeTokens) : "--";
  const windowTokensDisplay = details
    ? formatTokenCount(details.contextWindowTokens)
    : "--";

  const sortedSections = [...(details?.sections || [])].sort((a, b) => {
    const indexA = SECTION_ORDER.indexOf(a.name);
    const indexB = SECTION_ORDER.indexOf(b.name);
    return (indexA === -1 ? 99 : indexA) - (indexB === -1 ? 99 : indexB);
  });
  const shares = details ? contextSectionPercentages(details) : new Map<string, number>();

  const dialogElement = (
    <dialog
      ref={dialog}
      open
      tabIndex={-1}
      className="context-details-dialog"
      style={panelPosition}
      aria-label={t("上下文详情")}
      onClose={onClose}
    >
      <div className="context-details-content">
        <div className="context-details-heading">
          <span className="context-details-title">{t("上下文用量")}</span>
          <button
            type="button"
            className="context-details-close-btn"
            aria-label={t("关闭上下文详情")}
            onClick={onClose}
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            >
              <path d="M1.5 1.5l9 9M10.5 1.5l-9 9" />
            </svg>
          </button>
        </div>

        {loading && !details && <p role="status">{t("系统正在读取统计…")}</p>}

        {details && (
          <>
            <div className="context-hero">
              <div className="context-hero-row">
                <span className="context-hero-percent">{percentDisplay}%</span>
                <span className="context-hero-used">
                  {t("已使用 {{activeTokensDisplay}}/ {{windowTokensDisplay}}", { activeTokensDisplay, windowTokensDisplay })}
                </span>
              </div>
            </div>

            <div
              className="context-progress-bar"
              role="progressbar"
              aria-label={t("上下文用量构成")}
              aria-valuenow={Math.min(100, Math.round(percentUsed))}
              aria-valuetext={`${percentDisplay}%`}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              {sortedSections.map((section) => {
                const config =
                  SECTION_CONFIG[section.name] ?? { label: section.name, color: "#94a3b8" };
                const sectionShare = shares.get(section.name) ?? 0;
                if (sectionShare <= 0 && section.tokens === 0) return null;
                return (
                  <div
                    key={section.name}
                    className="context-progress-segment"
                    style={{
                      width: `${section.tokens / Math.max(details.activeTokens ?? 0, details.contextWindowTokens) * 100}%`,
                      backgroundColor: config.color,
                    }}
                    title={`${config.label}: ${formatTokenCount(section.tokens)} (${sectionShare.toFixed(1)}%)`}
                  />
                );
              })}
              {(!details.sections || details.sections.length === 0) && percentUsed > 0 && (
                <div
                  className="context-progress-segment"
                  style={{ width: `${percentUsed}%`, backgroundColor: "#5260f8" }}
                />
              )}
            </div>

            {details.sections && details.sections.length > 0 && (
              <div className="context-sections-list">
                {sortedSections.map((section) => {
                  const config =
                    SECTION_CONFIG[section.name] ?? { label: section.name, color: "#94a3b8" };
                  const sectionShare = shares.get(section.name) ?? 0;
                  const percentText =
                    section.tokens === 0
                      ? "0%"
                      : sectionShare < 0.1
                        ? "<0.1%"
                        : `${sectionShare.toFixed(1)}%`;
                  return (
                    <div
                      key={section.name}
                      className="context-section-item"
                      title={`${formatTokenCount(section.tokens)} Tokens`}
                    >
                      <div className="context-section-left">
                        <span
                          className="context-section-dot"
                          style={{ backgroundColor: config.color }}
                          aria-hidden="true"
                        />
                        <span className="context-section-name">{config.label}</span>
                      </div>
                      <span className="context-section-value">{percentText}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </dialog>
  );

  return typeof document !== "undefined" ? createPortal(dialogElement, document.body) : dialogElement;
}
