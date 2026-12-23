import { useState, type ReactNode } from "react";
import { DropdownMenu, ContextMenu } from "./DropdownMenu.js";
import { ChevronRightIcon, CloseIcon, CloseOthersIcon, QuoteChatIcon } from "./MenuIcons.js";
import { WorkspaceFileIcon, WorkspaceFolderIcon } from "./WorkspaceFileIcon.js";
import { pathBasename } from "../platform.js";
import { t } from "../../../shared/i18n/index.js";

export type WorkspaceToolKind = "text-review" | "plan" | "agent" | "tasks" | "team" | "review" | "terminal" | "files" | "browser";

export interface WorkspaceTab {
  id: string;
  kind: WorkspaceToolKind;
  title?: string | undefined;
  loading?: boolean | undefined;
  filePath?: string | undefined;
  rootId?: string | undefined;
  modified?: boolean | undefined;
}

interface WorkspaceDockProps {
  actions?: ReactNode;
  activeTabId: string | undefined;
  availableTools: WorkspaceToolKind[];
  expanded: boolean;
  openTabs: WorkspaceTab[];
  sessionTitle?: string | undefined;
  onAddTool: (tool: WorkspaceToolKind) => void;
  onCloseTab: (tabId: string) => void;
  onSelectTab: (tabId: string) => void;
  onToggleExpanded: () => void;
  renderTab: (tab: WorkspaceTab) => ReactNode;
}

const TOOL_LABELS: Record<WorkspaceToolKind, string> = {
  get "text-review"() { return t("文本审查"); },
  get plan() { return t("计划"); },
  get agent() { return t("智能体"); },
  get tasks() { return t("后台任务"); },
  get team() { return t("团队"); },
  get review() { return t("审查"); },
  get terminal() { return t("终端"); },
  get files() { return t("文件"); },
  get browser() { return t("网页"); },
};

const TOOL_DESCRIPTIONS: Record<WorkspaceToolKind, string> = {
  get "text-review"() { return t("对比本轮与历史文件修改"); },
  get plan() { return t("查看或编辑当前任务计划"); },
  get agent() { return t("查看子任务进度与执行记录"); },
  get tasks() { return t("查看运行中和已完成的后台命令"); },
  get team() { return t("查看团队看板、成员与任务"); },
  get review() { return t("查看代码改动与 Git 提交状态"); },
  get terminal() { return t("在当前项目目录中运行命令"); },
  get files() { return t("浏览项目目录与查看文件内容"); },
  get browser() { return t("打开网页或预览本地运行的服务"); },
};

function ToolIcon({ tool }: { tool: WorkspaceToolKind }) {
  if (tool === "plan") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10 2.5a5.5 5.5 0 0 0-3.5 9.7V14a1 1 0 0 0 1 1h5a1 1 0 0 0 1-1v-1.8A5.5 5.5 0 0 0 10 2.5z" />
        <path d="M8 17.5h4" />
      </svg>
    );
  }
  if (tool === "terminal") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.5" y="3.5" width="15" height="13" rx="3" />
        <path d="m6 8 2 2-2 2M10.5 12h3" />
      </svg>
    );
  }
  if (tool === "browser") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="10" cy="10" r="7.5" />
        <ellipse cx="10" cy="10" rx="3" ry="7.5" />
        <path d="M2.5 10h15" />
      </svg>
    );
  }
  if (tool === "files") {
    return <WorkspaceFolderIcon />;
  }
  if (tool === "team") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="10" cy="6.2" r="2.4" />
        <circle cx="4.6" cy="8.2" r="1.8" />
        <circle cx="15.4" cy="8.2" r="1.8" />
        <path d="M5.8 16c.4-2.4 2.1-4 4.2-4s3.8 1.6 4.2 4" />
        <path d="M1.8 15c.3-1.6 1.2-2.7 2.6-2.9M18.2 15c-.3-1.6-1.2-2.7-2.6-2.9" />
      </svg>
    );
  }
  if (tool === "tasks") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.5" y="3.5" width="15" height="13" rx="3" />
        <path d="M6 8h8M6 12h4" />
        <circle cx="14" cy="12" r="1.2" />
      </svg>
    );
  }
  if (tool === "agent") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="10" cy="4.5" r="1.8" />
        <circle cx="4.5" cy="14.5" r="1.8" />
        <circle cx="15.5" cy="14.5" r="1.8" />
        <path d="M3.2 12.2C2.2 8 5.8 4.2 8.2 3.2" />
        <path d="M11.8 3.2C14.2 4.2 17.8 8 16.8 12.2" />
        <path d="M6.5 16.2C8.8 17.8 11.2 17.8 13.5 16.2" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 2.5h7l3 3v12H5zM12 2.5v3h3M7.5 10h4M9.5 8v4M7.5 14h4" />
    </svg>
  );
}

function tabLabel(tab: WorkspaceTab): string {
  if (tab.title) return tab.title;
  if (tab.filePath) return pathBasename(tab.filePath);
  return TOOL_LABELS[tab.kind];
}

export function WorkspaceDockToggle({
  open,
  onClick,
}: {
  open: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="workspace-dock-toggle"
      aria-label={open ? t("关闭工作区工具") : t("打开工作区工具")}
      aria-expanded={open}
      aria-controls="workspace-dock"
      onClick={onClick}
    >
      <svg viewBox="0 0 20 20" aria-hidden="true" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="3.5" width="14" height="13" rx="3" />
        <path d="M12.5 3.5v13" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

export function WorkspaceDock({
  actions,
  activeTabId,
  availableTools,
  expanded,
  openTabs,
  sessionTitle,
  onAddTool,
  onCloseTab,
  onSelectTab,
  onToggleExpanded,
  renderTab,
}: WorkspaceDockProps) {
  const [tabContextMenu, setTabContextMenu] = useState<{
    tab: WorkspaceTab;
    x: number;
    y: number;
    element: HTMLElement;
  } | undefined>(undefined);

  const addableTools = availableTools.filter((tool) => (
    tool === "terminal" || tool === "browser" || !openTabs.some((tab) => tab.kind === tool)
  ));

  const activeTab = openTabs.find((tab) => tab.id === activeTabId);
  const filesTabs = openTabs.filter((tab) => tab.kind === "files");
  const nonFilesTabs = openTabs.filter((tab) => tab.kind !== "files");
  const activeFilesTab = activeTab?.kind === "files" ? activeTab : filesTabs[0];
  const displaySessionTitle = sessionTitle?.trim() || t("对话");

  return (
    <aside
      id="workspace-dock"
      className={`workspace-dock${expanded ? " workspace-dock--expanded" : ""}`}
      aria-label={t("工作区工具")}
    >
      <header className="workspace-dock__header">
        {expanded && sessionTitle !== undefined && (
          <>
            <button
              type="button"
              className="workspace-dock__session-back"
              title={t("返回对话：{{displaySessionTitle}}", { displaySessionTitle })}
              onClick={onToggleExpanded}
            >
              <QuoteChatIcon className="workspace-dock__session-back-icon" />
              <span className="workspace-dock__session-back-title">{displaySessionTitle}</span>
            </button>
            <span className="workspace-dock__session-chevron" aria-hidden="true">
              <ChevronRightIcon />
            </span>
          </>
        )}

        <div className="workspace-dock__tabs-group">
          <div className="workspace-dock__tabs" role="tablist" aria-label={t("工作区窗口")}>
            {openTabs.map((tab, index) => {
              const previous = index > 0 ? openTabs[index - 1] : undefined;
              const showSeparator = previous !== undefined
                && ((previous.kind === "files") !== (tab.kind === "files"));
              const label = tabLabel(tab);
              const isSelected = activeTabId === tab.id;
              return (
                <div className="workspace-dock__tab-entry" key={tab.id}>
                  {showSeparator && <span className="workspace-dock__tab-sep" aria-hidden="true" />}
                  <div
                    className="workspace-dock__tab"
                    title={tab.filePath ?? label}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      const tabButton = event.currentTarget.querySelector<HTMLElement>('[role="tab"]') ?? event.currentTarget;
                      setTabContextMenu({
                        tab,
                        x: event.clientX,
                        y: event.clientY,
                        element: tabButton,
                      });
                    }}
                  >
                    <button
                      id={`workspace-tool-tab-${tab.id}`}
                      type="button"
                      role="tab"
                      aria-controls={
                        tab.kind === "files"
                          ? "workspace-tool-panel-files"
                          : `workspace-tool-panel-${tab.id}`
                      }
                      aria-selected={isSelected}
                      onClick={() => onSelectTab(tab.id)}
                    >
                      <span className="workspace-dock__tool-icon">
                        {tab.loading ? (
                          <span className="workspace-dock__tab-spinner" aria-hidden="true">
                            <svg className="browser-navigation__spinner-icon" viewBox="0 0 16 16">
                              <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" fill="none" strokeDasharray="26" strokeDashoffset="8" strokeLinecap="round" />
                            </svg>
                          </span>
                        ) : tab.filePath ? (
                          <WorkspaceFileIcon
                            name={pathBasename(tab.filePath)}
                            size={15}
                            className="workspace-dock__file-icon file-icon-svg"
                          />
                        ) : (
                          <ToolIcon tool={tab.kind} />
                        )}
                      </span>
                      <span className="workspace-dock__tab-label">{label}</span>
                      {tab.modified && (
                        <span className="workspace-dock__tab-dot" aria-hidden="true" title={t("有未提交更改")} />
                      )}
                    </button>
                    <button
                      className="workspace-dock__tab-close"
                      type="button"
                      aria-label={t("关闭{{label}}", { label })}
                      onClick={() => onCloseTab(tab.id)}
                    >
                      <CloseIcon />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <DropdownMenu
            className="workspace-dock__add"
            menuClassName="workspace-dock__add-menu"
            trigger={(
              <>
                <span aria-hidden="true">
                  <svg viewBox="0 0 20 20" aria-hidden="true" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M10 4.5v11M4.5 10h11" />
                  </svg>
                </span>
                <span className="sr-only">{t("添加窗口")}</span>
              </>
            )}
            label={t("添加窗口")}
            items={addableTools.length > 0
              ? addableTools.map((tool) => ({
                  key: tool,
                  label: TOOL_LABELS[tool],
                  icon: <ToolIcon tool={tool} />,
                  onClick: () => onAddTool(tool),
                }))
              : [{ key: "none", label: t("全部窗口已打开"), disabled: true, onClick: () => undefined }]}
          />
        </div>

        <div className="workspace-dock__actions">
          <button
            type="button"
            className="icon-button"
            aria-label={expanded ? t("收缩工作区") : t("展开工作区")}
            aria-pressed={expanded}
            onClick={onToggleExpanded}
          >
            <svg viewBox="0 0 24 24" data-icon={expanded ? "exit-fullscreen" : "fullscreen"} aria-hidden="true">
              {expanded
                ? <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />
                : <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />}
            </svg>
          </button>
          {actions}
        </div>
      </header>

      <div className="workspace-dock__body">
        {activeFilesTab && (
          <section
            id="workspace-tool-panel-files"
            key="files-workspace-panel"
            role="tabpanel"
            aria-labelledby={`workspace-tool-tab-${activeFilesTab.id}`}
            hidden={activeTab?.kind !== "files"}
          >
            {renderTab(activeFilesTab)}
          </section>
        )}
        {nonFilesTabs.map((tab) => (
          <section
            id={`workspace-tool-panel-${tab.id}`}
            key={tab.id}
            role="tabpanel"
            aria-labelledby={`workspace-tool-tab-${tab.id}`}
            hidden={activeTabId !== tab.id}
          >
            {renderTab(tab)}
          </section>
        ))}
        {openTabs.length === 0 && (
          <div className="workspace-dock__empty" role="status">
            <p className="workspace-dock__empty-title">{t("打开工作区")}</p>
            <div className={`workspace-dock__empty-list${availableTools.length <= 1 ? " workspace-dock__empty-list--single" : ""}`}>
              {availableTools.map((tool) => (
                <button
                  type="button"
                  className="workspace-dock__empty-option"
                  key={tool}
                  aria-labelledby={`workspace-empty-tool-label-${tool}`}
                  aria-describedby={`workspace-empty-tool-desc-${tool}`}
                  onClick={() => onAddTool(tool)}
                >
                  <span className="workspace-dock__tool-icon" aria-hidden="true">
                    <ToolIcon tool={tool} />
                  </span>
                  <span className="workspace-dock__empty-option-copy">
                    <span
                      id={`workspace-empty-tool-label-${tool}`}
                      className="workspace-dock__empty-option-label"
                    >
                      {TOOL_LABELS[tool]}
                    </span>
                    <span
                      id={`workspace-empty-tool-desc-${tool}`}
                      className="workspace-dock__empty-option-desc"
                    >
                      {TOOL_DESCRIPTIONS[tool]}
                    </span>
                  </span>
                  <span className="workspace-dock__empty-option-arrow" aria-hidden="true">
                    <svg viewBox="0 0 16 16" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M6 3.5 10.5 8 6 12.5" />
                    </svg>
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {tabContextMenu && (
        <ContextMenu
          x={tabContextMenu.x}
          y={tabContextMenu.y}
          label={t("标签操作：{{tabLabel}}", { tabLabel: tabLabel(tabContextMenu.tab) })}
          restoreFocusElement={tabContextMenu.element}
          onClose={() => setTabContextMenu(undefined)}
          items={[
            {
              key: "close",
              label: t("关闭标签页"),
              icon: <CloseIcon />,
              onClick: () => {
                setTabContextMenu(undefined);
                onCloseTab(tabContextMenu.tab.id);
              },
            },
            ...(openTabs.length > 1
              ? [
                  {
                    key: "close-others",
                    label: t("关闭其他标签页"),
                    icon: <CloseOthersIcon />,
                    onClick: () => {
                      const keepId = tabContextMenu.tab.id;
                      setTabContextMenu(undefined);
                      openTabs.forEach((t) => {
                        if (t.id !== keepId) onCloseTab(t.id);
                      });
                    },
                  },
                ]
              : []),
          ]}
        />
      )}
    </aside>
  );
}
