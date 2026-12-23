import { formatPlatformShortcut } from "../platform.js";
import { Tooltip } from "./Tooltip.js";
import { t } from "../../../shared/i18n/index.js";

export interface NavigationControlsProps {
  sidebarOpen: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onToggleSidebar: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  /** Whether to render the spacer that avoids macOS native traffic lights (86px) */
  showTrafficSpacer?: boolean;
  className?: string;
}

export function NavigationControls({
  sidebarOpen,
  canGoBack,
  canGoForward,
  onToggleSidebar,
  onGoBack,
  onGoForward,
  showTrafficSpacer = true,
  className = "",
}: NavigationControlsProps) {
  return (
    <div className={`navigation-controls ${className}`.trim()}>
      {showTrafficSpacer && <div className="window-traffic-spacer" aria-hidden="true" />}
      <div className="navigation-controls__buttons">
        <Tooltip content={sidebarOpen ? t("收起侧边栏") : t("展开侧边栏")} shortcut={formatPlatformShortcut("⌘B")} placement="bottom">
          <button
            type="button"
            className={`nav-icon-btn nav-sidebar-toggle${sidebarOpen ? " nav-sidebar-toggle--open" : ""}`}
            aria-label={sidebarOpen ? t("收起侧边栏") : t("展开侧边栏")}
            aria-expanded={sidebarOpen}
            onClick={onToggleSidebar}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3.5" width="14" height="13" rx="3" />
              <path d="M7.5 3.5v13" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </Tooltip>

        <Tooltip content={t("后退")} shortcut={formatPlatformShortcut("⌘[")} placement="bottom">
          <button
            type="button"
            className="nav-icon-btn nav-back-btn"
            aria-label={t("后退")}
            disabled={!canGoBack}
            onClick={onGoBack}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M12.5 5L7.5 10L12.5 15" />
            </svg>
          </button>
        </Tooltip>

        <Tooltip content={t("前进")} shortcut={formatPlatformShortcut("⌘]")} placement="bottom">
          <button
            type="button"
            className="nav-icon-btn nav-forward-btn"
            aria-label={t("前进")}
            disabled={!canGoForward}
            onClick={onGoForward}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M7.5 5L12.5 10L7.5 15" />
            </svg>
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
