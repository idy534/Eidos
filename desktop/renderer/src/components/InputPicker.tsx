import { useEffect, useId, useLayoutEffect, useRef, useState, Fragment } from "react";
import type { RefObject, SVGProps } from "react";
import { createPortal } from "react-dom";
import type { InputPrepareRequest } from "../../../shared/input-context.js";
import { useInputContext } from "./InputContext.js";
import { userFacingError } from "../session-state.js";
import { pathBasename } from "../platform.js";
import { Tooltip } from "./Tooltip.js";
import { SLASH_COMMANDS, type SlashCommandId } from "./slash-commands.js";
import { CompactionIcon } from "./ContextCompactionRow.js";
import { ForkIcon } from "./ForkIcon.js";

export type InputPickerMode = "all" | "skill" | "commands";
interface Candidate {
  id: string;
  label: string;
  detail: string;
  keywords?: readonly string[] | undefined;
  request?: InputPrepareRequest;
  action?: SlashCommandId;
  unavailable?: boolean;
  matchedRemotely?: boolean;
}
const CATEGORIES = [
  { id: "all", label: "全部" },
  { id: "file", label: "文件" },
  { id: "skill", label: "Skill" },
  { id: "agent", label: "智能体" },
  { id: "mcp", label: "MCP" },
  { id: "plugin", label: "插件" },
  { id: "history", label: "会话" },
] as const;

const PICKER_MARGIN = 8;
const PICKER_GAP = 10;
const PICKER_WIDTH = 390;
const PICKER_HEIGHT = 400;
const PICKER_MIN_HEIGHT = 120;
const PICKER_PREFERRED_ABOVE = 260;

type PickerPlacement = "above" | "below";
interface PickerLayout {
  top: number;
  left: number;
  width: number;
  height: number;
  placement: PickerPlacement;
}

const PICKER_FALLBACK_LAYOUT: PickerLayout = {
  top: PICKER_MARGIN,
  left: PICKER_MARGIN,
  width: PICKER_WIDTH,
  height: PICKER_HEIGHT,
  placement: "above",
};

/**
 * Keeps the picker inside the surface that would otherwise clip it: preferred above the trigger,
 * flipped or shrunk when the session canvas has less room, and always inside the canvas bounds.
 */
function measurePickerLayout(surface: HTMLElement, boundary: HTMLElement | null): PickerLayout {
  const anchor = surface.getBoundingClientRect();
  const bounds = boundary?.getBoundingClientRect();
  const limitTop = (bounds?.top ?? 0) + PICKER_MARGIN;
  const limitBottom = (bounds?.bottom ?? window.innerHeight) - PICKER_MARGIN;
  const limitLeft = (bounds?.left ?? 0) + PICKER_MARGIN;
  const limitRight = (bounds?.right ?? window.innerWidth) - PICKER_MARGIN;
  const width = Math.min(PICKER_WIDTH, Math.max(0, limitRight - limitLeft));
  const left = Math.max(limitLeft, Math.min(anchor.left, limitRight - width));
  const desired = Math.min(PICKER_HEIGHT, window.innerHeight * 0.6);
  const aboveBottom = anchor.top - PICKER_GAP;
  const belowTop = anchor.bottom + PICKER_GAP;
  const spaceAbove = Math.max(0, aboveBottom - limitTop);
  const spaceBelow = Math.max(0, limitBottom - belowTop);
  const placement: PickerPlacement =
    spaceAbove >= Math.min(desired, PICKER_PREFERRED_ABOVE) || spaceAbove >= spaceBelow ? "above" : "below";
  const available = placement === "above" ? spaceAbove : spaceBelow;
  if (available < PICKER_MIN_HEIGHT) {
    return { top: limitTop, left, width, placement, height: Math.min(desired, Math.max(0, limitBottom - limitTop)) };
  }
  const height = Math.min(desired, available);
  return { top: placement === "above" ? aboveBottom - height : belowTop, left, width, height, placement };
}

export function InputPicker({ mode, query, inline, onQuery, onChoose, onClose, onCommand, commandAvailability, onListId, onSelectPlanMode, onSelectGoalMode, onSelectTeamMode, onCreateAgent, anchor }: {
  mode: InputPickerMode; query: string; inline: boolean;
  onQuery(value: string): void; onChoose(request: InputPrepareRequest): void; onClose(): void;
  onCommand(command: string): void;
  commandAvailability?: Partial<Record<SlashCommandId, boolean>> | undefined;
  onListId?(id: string, active: string | undefined): void;
  onSelectPlanMode?(): void;
  onSelectGoalMode?(): void;
  onSelectTeamMode?(): void;
  onCreateAgent?: (() => void) | undefined;
  anchor?: RefObject<HTMLElement | null> | undefined;
}) {
  const commandCandidates: Candidate[] = SLASH_COMMANDS.map((cmd) => ({
    id: cmd.id,
    label: cmd.label,
    detail: cmd.detail,
    keywords: cmd.keywords,
    action: cmd.id,
    unavailable: commandAvailability?.[cmd.id] === false,
  }));
  const context = useInputContext();
  const [catalog, setCatalog] = useState<Candidate[]>([]);
  const [files, setFiles] = useState<Candidate[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [index, setIndex] = useState(0);
  const [category, setCategory] = useState("all");
  const [history, setHistory] = useState<Candidate[] | null>(null);
  const [searchExpanded, setSearchExpanded] = useState(Boolean(query));
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (query) setSearchExpanded(true);
  }, [query]);

  useEffect(() => {
    if (searchExpanded) {
      searchInputRef.current?.focus();
    }
  }, [searchExpanded]);
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<PickerLayout>(PICKER_FALLBACK_LAYOUT);
  useLayoutEffect(() => {
    const surface = anchor?.current ?? document.querySelector<HTMLElement>(".composer");
    if (!surface) return;
    const boundary = surface.closest<HTMLElement>(".session-canvas") ?? surface.closest<HTMLElement>(".workspace-content");
    const update = () => {
      const next = measurePickerLayout(surface, boundary);
      setLayout((previous) => (
        previous.top === next.top
        && previous.left === next.left
        && previous.width === next.width
        && previous.height === next.height
        && previous.placement === next.placement
          ? previous
          : next
      ));
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(surface);
    if (boundary) observer?.observe(boundary);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      observer?.disconnect();
    };
  }, [anchor]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    if (mode === "commands") {
      setCatalog(commandCandidates);
      void window.eidosRuntime.listSkills().then(
        (skills) => {
          if (!active) return;
          const rows: Candidate[] = [...commandCandidates];
          for (const value of skills.skills) {
            const source = value.sourceKind === "system" ? "系统" : value.sourceKind === "user" ? "个人" : value.pluginId || "插件";
            rows.push({
              id: `skill:${value.qualifiedId}`, label: value.name, detail: `skill · ${source}`,
              request: { kind: "skill", source: value.qualifiedId }, unavailable: !value.available || !value.enabled,
            });
          }
          setCatalog(rows);
          setLoading(false);
        },
        () => {
          if (!active) return;
          setCatalog(commandCandidates);
          setLoading(false);
        },
      );
      return () => { active = false; };
    }
    void Promise.allSettled([
      window.eidosRuntime.listSkills(), window.eidosRuntime.listPlugins(),
      window.eidosRuntime.listMcpServers(), window.eidosRuntime.listSessions(),
      window.eidosRuntime.listAgentTypes?.() ?? Promise.resolve({ agents: [], error: null }),
    ]).then(([skills, plugins, mcp, sessions, agents]) => {
      if (!active) return;
      const rows: Candidate[] = [];
      if (skills.status === "fulfilled") for (const value of skills.value.skills) {
        const source = value.sourceKind === "system" ? "系统" : value.sourceKind === "user" ? "个人" : value.pluginId || "插件";
        rows.push({
          id: `skill:${value.qualifiedId}`, label: value.name, detail: `skill · ${source}`,
          request: { kind: "skill", source: value.qualifiedId }, unavailable: !value.available || !value.enabled,
        });
      }
      if (plugins.status === "fulfilled") for (const value of plugins.value.plugins) rows.push({
        id: `plugin:${value.id}`, label: value.name, detail: `plugin · ${value.id}`,
        request: { kind: "plugin", source: value.id }, unavailable: !value.enabled || value.status !== "installed",
      });
      if (mcp.status === "fulfilled") for (const value of mcp.value.servers) rows.push({
        id: `mcp:${value.pluginId}:${value.serverId}`, label: value.serverId,
        detail: `mcp · ${value.pluginId}`,
        request: { kind: "mcp", source: value.serverId, pluginId: value.pluginId }, unavailable: !value.available || !value.consented,
      });
      if (agents.status === "fulfilled") {
        for (const value of agents.value.agents ?? []) rows.push({
          id: `agent:${value.source}`, label: value.name,
          detail: value.reason || `${value.description} · ${value.providerId ? `${value.providerId} / ` : ""}${value.modelId || "继承父模型"}`,
          request: { kind: "agent", source: value.name }, unavailable: !value.available || !value.enabled,
        });
        if (agents.value.error) setError(agents.value.error);
      }
      if (sessions.status === "fulfilled") for (const value of sessions.value.items) {
        const isProjectless = Boolean(value.projectless || !value.project);
        const projectName = !isProjectless ? (value.project?.name || (value.project?.workspaceRoot ? pathBasename(value.project.workspaceRoot) : undefined)) : undefined;
        const detail = projectName ? `历史对话 · ${projectName}` : "历史对话";
        rows.push({
          id: `history:${value.id}`, label: value.title || "未命名对话", detail,
          request: { kind: "history", source: value.id },
        });
      }
      if ([skills, plugins, mcp, sessions, agents].some((value) => value.status === "rejected")) setError("部分候选未能加载，请关闭后重试。");
      setCatalog(rows); setLoading(false);
    });
    return () => { active = false; };
  }, [mode, context?.sessionId]);

  useEffect(() => {
    let active = true;
    if (mode !== "all" || !context || !context.workspaceRoots.length
      || (context.sessionId.startsWith("draft-") && !context.projectId)) { setFiles([]); return; }
    const roots = context.workspaceRoots;
    const perRoot = Math.max(1, Math.floor(200 / roots.length));
    const findFilesFn = window.eidosRuntime.findWorkspaceFiles;
    const trimmedQuery = query.trim();

    const toCandidate = (root: string, entry: { name: string; relativePath: string; kind: "file" | "directory" }, remoteMatch: boolean): Candidate => {
      const slash = entry.relativePath.lastIndexOf("/");
      const parentDir = slash > 0 ? entry.relativePath.slice(0, slash) : "";
      const kindLabel = entry.kind === "directory" ? "文件夹" : "文件";
      const pathDetail = parentDir ? `${parentDir} · ${kindLabel}` : kindLabel;
      return {
        id: `file:${root}/${entry.relativePath}`,
        label: entry.name,
        detail: roots.length > 1 ? `${root} · ${pathDetail}` : pathDetail,
        request: { kind: entry.kind === "directory" ? "directory" as const : "file" as const, source: `${root}/${entry.relativePath}` },
        matchedRemotely: remoteMatch,
      };
    };

    if (typeof findFilesFn === "function") {
      const timer = setTimeout(() => {
        void Promise.all(roots.map(async (root) => ({
          root,
          result: await findFilesFn(context.sessionId, trimmedQuery, perRoot, root, context.projectId),
        }))).then((results) => {
          if (!active) return;
          setFiles(results.flatMap(({ root, result }) =>
            result.entries.map((entry) => toCandidate(root, entry, trimmedQuery.length > 0))
          ).slice(0, 200));
          if (results.some(({ result }) => result.truncated)) setError("当前目录结果较多。");
        }, (cause) => { if (active) { setFiles([]); setError(userFacingError(cause)); } });
      }, trimmedQuery ? 120 : 0);
      return () => {
        active = false;
        clearTimeout(timer);
      };
    }

    void Promise.all(roots.map(async root => ({ root, result: await window.eidosRuntime.listWorkspaceDirectory(
      context.sessionId, ".", perRoot, root, context.projectId,
    ) }))).then((results) => {
      if (!active) return;
      setFiles(results.flatMap(({ root, result }) => result.entries.map((entry) => toCandidate(root, entry, false))).slice(0, 200));
      if (results.some(({ result }) => result.truncated)) setError("当前目录结果较多。");
    }, (cause) => { if (active) { setFiles([]); setError(userFacingError(cause)); } });
    return () => { active = false; };
  }, [mode, query, context?.sessionId, JSON.stringify(context?.workspaceRoots), context?.projectId, context?.workspaceRevision]);

  const needle = query.toLocaleLowerCase();
  const cleanNeedle = (mode === "commands" && needle.startsWith("/")) ? needle.slice(1) : needle;
  const candidates = (history ?? [...files, ...catalog]).filter((value) => {
    if (mode === "skill" && value.request?.kind !== "skill") return false;
    if (!(category === "all" || value.request?.kind === category || (category === "file" && ["file", "directory"].includes(value.request?.kind ?? "")))) {
      return false;
    }
    if (!needle) return true;
    if (value.matchedRemotely) return true;
    const haystack = `${value.label} ${value.detail} ${value.request?.source ?? ""} ${(value.keywords ?? []).join(" ")}`.toLocaleLowerCase();
    return haystack.includes(needle) || (cleanNeedle ? haystack.includes(cleanNeedle) : false);
  }).slice(0, 80);
  const choose = (candidate: Candidate | undefined) => {
    if (!candidate || candidate.unavailable) return;
    if (candidate.action) onCommand(candidate.action);
    else if (candidate.request) onChoose(candidate.request);
  };
  useEffect(() => { setIndex(0); }, [query, category, mode, history]);
  useEffect(() => { onListId?.(listId, candidates[index] ? `${listId}-${index}` : undefined); }, [listId, index, candidates.length, onListId]);
  useEffect(() => { document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: "nearest" }); }, [index, listId]);
  const choices = useRef({ candidates, choose });
  choices.current = { candidates, choose };
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.isComposing) return;
      const isInlineEditorTarget =
        event.target instanceof HTMLTextAreaElement
        || (
          event.target instanceof HTMLElement
          && (event.target.isContentEditable || event.target.getAttribute("contenteditable") === "true")
          && Boolean(event.target.closest(".composer"))
        );
      if (inline && !isInlineEditorTarget) return;
      if (!inline && (!root.current?.contains(event.target as Node) || (!(event.target instanceof HTMLInputElement) && (event.target as HTMLElement).getAttribute("role") !== "option" && !(event.target instanceof HTMLButtonElement)))) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (searchExpanded && !inline) {
          if (query) {
            onQuery("");
            searchInputRef.current?.focus();
          } else {
            setSearchExpanded(false);
          }
        } else {
          onClose();
        }
        return;
      }
      if (["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter") choices.current.choose(choices.current.candidates[index]);
        else setIndex((current) => Math.max(0, Math.min(choices.current.candidates.length - 1, current + (event.key === "ArrowDown" ? 1 : -1))));
      }
    }
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [inline, index, onClose, searchExpanded, query, onQuery]);

  function handleSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (query) {
        onQuery("");
      } else {
        setSearchExpanded(false);
      }
    } else if (event.key === "Backspace" && !query) {
      event.preventDefault();
      setSearchExpanded(false);
    }
  }

  useEffect(() => {
    function outside(event: PointerEvent) {
      const target = event.target as HTMLElement;
      if (!root.current?.contains(target) && !target.closest(".composer")) onClose();
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [onClose]);

  return createPortal(
    <div
      className="input-picker"
      ref={root}
      data-placement={layout.placement}
      style={{ top: layout.top, left: layout.left, width: layout.width, height: layout.height }}
    >
      {inline ? (
        <div className="input-picker__header">
          <div className="input-picker__inline-header">
            <span className="input-picker__inline-title">
              {mode === "skill" ? "选择 Skill" : mode === "commands" ? "快捷指令" : "选择引用"}
            </span>
          </div>
        </div>
      ) : searchExpanded ? (
        <div className="input-picker__header input-picker__header--search">
          <div className="input-picker__search">
            <SearchIcon />
            <input
              ref={searchInputRef}
              autoFocus
              aria-label="搜索引用"
              placeholder="搜索名称、智能体、Skill、扩展…"
              value={query}
              onChange={(event) => onQuery(event.target.value)}
              onKeyDown={handleSearchKeyDown}
            />
            {query ? (
              <Tooltip content="清空搜索">
                <button
                  type="button"
                  className="input-picker__clear-btn"
                  onClick={() => {
                    onQuery("");
                    searchInputRef.current?.focus();
                  }}
                  aria-label="清空搜索"
                  tabIndex={-1}
                >
                  <ClearIcon />
                </button>
              </Tooltip>
            ) : (
              <Tooltip content="收起搜索">
                <button
                  type="button"
                  className="input-picker__collapse-btn"
                  onClick={() => {
                    setSearchExpanded(false);
                    onQuery("");
                  }}
                  aria-label="收起搜索"
                >
                  收起
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      ) : (
        <div className="input-picker__header input-picker__header--actions">
          <div className="input-picker__actions">
            <Tooltip content="添加文件">
              <button
                type="button"
                className="input-picker__action-btn"
                aria-label="添加文件"
                onClick={() => {
                  void window.eidosRuntime.pickInputPaths().then((paths) => {
                    if (!paths.length) return;
                    onClose();
                    return context?.paths(paths);
                  }).catch((cause) => setError(userFacingError(cause)));
                }}
              >
                <UploadFileIcon />
                <span>文件</span>
              </button>
            </Tooltip>
            <Tooltip content="添加文件夹">
              <button
                type="button"
                className="input-picker__action-btn"
                aria-label="添加文件夹"
                onClick={() => {
                  void window.eidosRuntime.pickInputPaths(true).then((paths) => {
                    if (!paths.length) return;
                    onClose();
                    return context?.paths(paths);
                  }).catch((cause) => setError(userFacingError(cause)));
                }}
              >
                <FolderPlusIcon />
                <span>文件夹</span>
              </button>
            </Tooltip>

            <span className="input-picker__actions-divider" aria-hidden="true" />

            <Tooltip content="开始 Plan 模式">
              <button
                type="button"
                className="input-picker__action-btn input-picker__action-btn--plan"
                aria-label="Plan 模式"
                onClick={() => {
                  onSelectPlanMode?.();
                  onClose();
                }}
              >
                <LightbulbIcon />
                <span>Plan</span>
              </button>
            </Tooltip>
            <Tooltip content="开始目标模式">
              <button
                type="button"
                className="input-picker__action-btn input-picker__action-btn--goal"
                aria-label="目标模式"
                onClick={() => {
                  onSelectGoalMode?.();
                  onClose();
                }}
              >
                <TargetGoalIcon />
                <span>目标</span>
              </button>
            </Tooltip>
            {onSelectTeamMode && <Tooltip content="组建 Agent 团队">
              <button
                type="button"
                className="input-picker__action-btn input-picker__action-btn--team"
                aria-label="团队模式"
                onClick={() => {
                  onSelectTeamMode();
                  onClose();
                }}
              >
                <TeamIcon />
                <span>团队</span>
              </button>
            </Tooltip>}
          </div>

          <Tooltip content="搜索引用">
            <button
              type="button"
              className="input-picker__search-trigger"
              aria-label="搜索引用"
              onClick={() => setSearchExpanded(true)}
            >
              <SearchIcon />
            </button>
          </Tooltip>
        </div>
      )}

      {mode === "all" && !inline && (
        <div className="input-picker__categories" role="tablist" aria-label="引用分类">
          {CATEGORIES.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={category === tab.id}
              className={`input-picker__category-pill${category === tab.id ? " is-active" : ""}`}
              onClick={() => {
                setCategory(tab.id);
                setHistory(null);
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}

      {history && (
        <div className="input-picker__history-banner">
          <button
            type="button"
            className="input-picker__back-btn"
            onClick={() => setHistory(null)}
          >
            <ChevronLeftIcon />
            <span>返回历史对话列表</span>
          </button>
        </div>
      )}

      {loading && (
        <div className="input-picker__status" role="status">
          <span className="input-picker__spinner" />
          <span>正在读取候选…</span>
        </div>
      )}

      {error && (
        <div className="input-picker__error" role="alert">
          <AlertCircleIcon />
          <span>{error}</span>
        </div>
      )}

      <div id={listId} role="listbox" aria-label="引用候选" className="input-picker__list">
        {candidates.map((candidate, row) => {
          const isFirstSkill = mode === "commands" && candidate.request?.kind === "skill" && (row === 0 || candidates[row - 1]?.request?.kind !== "skill");
          return (
            <Fragment key={candidate.id}>
              {isFirstSkill && (
                <div className="input-picker__section-title" aria-hidden="true">
                  技能
                </div>
              )}
              <div
                className={`input-picker__item-row${index === row ? " is-selected" : ""}`}
                onPointerMove={() => setIndex(row)}
              >
                <button
                  type="button"
                  id={`${listId}-${row}`}
                  role="option"
                  aria-selected={index === row}
                  aria-disabled={candidate.unavailable}
                  className={`input-picker__item${index === row ? " is-selected" : ""}${candidate.unavailable ? " is-disabled" : ""}`}
                  onPointerMove={() => setIndex(row)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(candidate)}
                >
                  <span
                    className={`input-picker__item-icon input-picker__item-icon--${candidate.action ? "command" : candidate.request?.kind ?? "default"}`}
                    data-command-icon={candidate.action}
                  >
                    {renderItemIcon(candidate)}
                  </span>
                  <span className="input-picker__item-label">{candidate.label}</span>
                  <span className="input-picker__item-detail">{candidate.detail}</span>
                  {candidate.unavailable && (
                    <span className="input-picker__badge">不可用</span>
                  )}
                </button>
                {candidate.request?.kind === "history" && !candidate.request.itemIds && history === null && (
                  <Tooltip content="选择消息">
                    <button
                      type="button"
                      className="input-picker__drilldown-btn"
                      title="选择消息"
                      aria-label="选择消息"
                      onClick={(e) => {
                        e.stopPropagation();
                        const source = candidate.request!.source;
                        void window.eidosRuntime.readSession(source, { itemLimit: 100 }).then((snapshot) => {
                          setCategory("all");
                          onQuery("");
                          setHistory([
                            { ...candidate, label: "引用最近 20 条消息" },
                            ...snapshot.items
                              .filter((item) => ["user_message", "assistant_message"].includes(item.kind) && item.content)
                              .map((item) => ({
                                id: item.id,
                              label: (item.content ?? "").slice(0, 100),
                              detail: item.kind === "user_message" ? "用户" : "Eidos",
                              request: {
                                kind: "history" as const,
                                source,
                                itemIds: [item.id],
                                label: `${candidate.label} · 消息摘录`,
                              },
                            })),
                        ]);
                      }, (cause) => setError(userFacingError(cause)));
                    }}
                  >
                    <ChevronRightIcon />
                  </button>
                </Tooltip>
              )}
              </div>
            </Fragment>
          );
        })}
        {!loading && candidates.length === 0 && (
          <div className="input-picker__empty">
            <SearchEmptyIcon />
            <p className="input-picker__empty-title">没有匹配项</p>
            <p className="input-picker__empty-desc">{category === "agent" ? "你可以创建智能体，也可以在设置中管理已有配置。" : "可以通过上方按钮添加本地文件，或直接拖拽文件到输入框。"}</p>
          </div>
        )}
      </div>
      {mode === "all" && !inline && category === "agent" && <div className="input-picker__agent-actions">
        <button type="button" className="btn btn--ghost btn--small" disabled={!onCreateAgent} onClick={onCreateAgent}>+ 创建智能体</button>
        <button type="button" className="btn btn--ghost btn--small" onClick={() => onCommand("agents")}>管理智能体</button>
      </div>}
    </div>,
    document.body,
  );
}

function renderItemIcon(candidate: Candidate) {
  if (candidate.action) return renderCommandIcon(candidate.action);
  switch (candidate.request?.kind) {
    case "file":
      return <FileIcon />;
    case "directory":
      return <FolderIcon />;
    case "agent":
      return <AgentIcon />;
    case "skill":
      return <SkillIcon />;
    case "mcp":
      return <ServerIcon />;
    case "plugin":
      return <PuzzleIcon />;
    case "history":
      return <ChatHistoryIcon />;
    default:
      return <FileIcon />;
  }
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.5 10.5 3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function ClearIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" fill="currentColor" fillOpacity=".15" />
      <path d="m6 6 4 4m0-4-4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function UploadFileIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M9.5 2H4.5C3.7 2 3 2.7 3 3.5v9c0 .8.7 1.5 1.5 1.5h7c.8 0 1.5-.7 1.5-1.5V6.5L9.5 2Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M9.5 2v4.5H13" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M8 8.5v3.5M6.5 10 8 8.5 9.5 10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function FolderPlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M2 4.5C2 3.7 2.7 3 3.5 3h2.3c.4 0 .8.2 1 .5l.9 1h4.8c.8 0 1.5.7 1.5 1.5v5.5c0 .8-.7 1.5-1.5 1.5h-9C2.7 13 2 12.3 2 11.5v-7Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M8 7v3.5M6.25 8.75h3.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

export function LightbulbIcon({ className }: { className?: string } = {}) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true" className={className}>
      <path
        d="M8 1.5a4.5 4.5 0 0 0-4.5 4.5c0 1.8 1.1 3.3 2.5 4v1.5a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1V10c1.4-.7 2.5-2.2 2.5-4A4.5 4.5 0 0 0 8 1.5Z"
        fill="currentColor"
        fillOpacity=".15"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M6 14.5h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M6.75 12.5h2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

export function TeamIcon({ className }: { className?: string } = {}) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true" className={className}>
      <circle cx="8" cy="5" r="2.1" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="3.6" cy="6.6" r="1.6" stroke="currentColor" strokeWidth="1.1" />
      <circle cx="12.4" cy="6.6" r="1.6" stroke="currentColor" strokeWidth="1.1" />
      <path d="M4.6 13c.3-2 1.7-3.4 3.4-3.4s3.1 1.4 3.4 3.4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <path d="M1.4 12.2c.2-1.4 1-2.3 2.2-2.4M14.6 12.2c-.2-1.4-1-2.3-2.2-2.4" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  );
}

export function TargetGoalIcon({ className }: { className?: string } = {}) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true" className={className}>
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="8" cy="8" r="3.2" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="8" cy="8" r="1.2" fill="currentColor" />
    </svg>
  );
}

export function FileIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <path d="M3.5 2.5h5.5l3.5 3.5v7.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M9 2.5V6h3.5" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  );
}

export function FolderIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <path d="M2 4.5C2 3.7 2.7 3 3.5 3h2.3c.4 0 .8.2 1 .5l.9 1h4.8c.8 0 1.5.7 1.5 1.5v5.5c0 .8-.7 1.5-1.5 1.5h-9C2.7 13 2 12.3 2 11.5v-7Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  );
}

export function SkillIcon({
  width = 14,
  height = 14,
  className,
  ...props
}: {
  width?: number | string | undefined;
  height?: number | string | undefined;
  className?: string | undefined;
} & SVGProps<SVGSVGElement> = {}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={width}
      height={height}
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 5v16" />
      <path d="m16 12 2 2 4-4" />
      <path d="M22 6V5a2 2 0 0 0-1.999-2L16 3.002A5 5 0 0 0 12 5a5 5 0 0 0-4-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 1.999 2H8a5 5 0 0 1 4 2 5 5 0 0 1 4-2h4.001A2 2 0 0 0 22 17v-1.344" />
    </svg>
  );
}

export function MemoryIcon({
  width = 14,
  height = 14,
  className,
  ...props
}: {
  width?: number | string | undefined;
  height?: number | string | undefined;
  className?: string | undefined;
} & SVGProps<SVGSVGElement> = {}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={width}
      height={height}
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 18V5" />
      <path d="M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4" />
      <path d="M17.707 6.294A3 3 0 1 0 12 5a3 3 0 1 0-5.707 1.294" />
      <path d="M17.996 5.125a4 4 0 0 1 2.526 5.77" />
      <path d="M18 18a4 4 0 0 0 2-7.465" />
      <path d="M19.967 17.482a4 4 0 1 1-7.967.517 4 4 0 1 1-7.967-.517" />
      <path d="M6 18a4 4 0 0 1-2-7.465" />
      <path d="M6.004 5.125a4 4 0 0 0-2.526 5.77" />
    </svg>
  );
}

export function ServerIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <rect x="2.5" y="3" width="11" height="4" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <rect x="2.5" y="9" width="11" height="4" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="5" cy="5" r=".75" fill="currentColor" />
      <circle cx="5" cy="11" r=".75" fill="currentColor" />
    </svg>
  );
}

export function PuzzleIcon({
  width = 14,
  height = 14,
  className,
  ...props
}: {
  width?: number | string | undefined;
  height?: number | string | undefined;
  className?: string | undefined;
} & SVGProps<SVGSVGElement> = {}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={width}
      height={height}
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z" />
    </svg>
  );
}

export function ChatHistoryIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <path d="M2.5 4.5A1.5 1.5 0 0 1 4 3h8a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 12 12H5.5L3 14V4.5Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M5.5 6.5h5M5.5 9h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function renderCommandIcon(command: SlashCommandId) {
  switch (command) {
    case "plan":
      return <LightbulbIcon />;
    case "goal":
      return <TargetGoalIcon />;
    case "team":
      return <TeamIcon />;
    case "compact":
      return <CompactionIcon />;
    case "fork":
      return <ForkIcon size={13} />;
    case "review":
      return <ReviewDiffIcon />;
    case "status":
      return <ContextStatusIcon />;
    case "model":
      return <ModelCommandIcon />;
    case "mcp":
      return <McpCommandIcon />;
    case "plugins":
      return <PuzzleIcon />;
  }
}

function ReviewDiffIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 2h5.5L12.5 5v9H4z" />
      <path d="M9.5 2v3h3" />
      <path d="M6.5 8.2h3.5M8.25 6.45v3.5M6.5 11.5h3.5" />
    </svg>
  );
}

function ContextStatusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.8" />
      <circle
        cx="8"
        cy="8"
        r="5.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeDasharray="34.56"
        strokeDashoffset="12"
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

function ModelCommandIcon() {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20v2M12 2v2M17 20v2M17 2v2M2 12h2M2 17h2M2 7h2M20 12h2M20 17h2M20 7h2M7 20v2M7 2v2" />
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <rect x="8" y="8" width="8" height="8" rx="1" />
    </svg>
  );
}

function McpCommandIcon() {
  return (
    <svg viewBox="0 0 180 180" width="13" height="13" fill="none" stroke="currentColor" strokeWidth={14} strokeLinecap="round" aria-hidden="true">
      <path d="M18 84.8528L85.8822 16.9706C95.2548 7.59798 110.451 7.59798 119.823 16.9706V16.9706C129.196 26.3431 129.196 41.5391 119.823 50.9117L68.5581 102.177" />
      <path d="M69.2652 101.47L119.823 50.9117C129.196 41.5391 144.392 41.5391 153.765 50.9117L154.118 51.2652C163.491 60.6378 163.491 75.8338 154.118 85.2063L92.7248 146.6C89.6006 149.724 89.6006 154.789 92.7248 157.913L105.331 170.52" />
      <path d="M102.853 33.9411L52.6482 84.1457C43.2756 93.5183 43.2756 108.714 52.6482 118.087V118.087C62.0208 127.459 77.2167 127.459 86.5893 118.087L136.794 67.8822" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ChevronLeftIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <path d="m10 4-4 4 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function AlertCircleIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 5v3.5M8 11h.01" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function SearchEmptyIcon() {
  return (
    <svg viewBox="0 0 32 32" width="32" height="32" fill="none" aria-hidden="true">
      <circle cx="14" cy="14" r="8" stroke="currentColor" strokeWidth="2" strokeDasharray="3 3" />
      <path d="m20 20 7 7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function AgentIcon({
  width = 14,
  height = 14,
  className,
}: {
  width?: number | string;
  height?: number | string;
  className?: string;
} = {}) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={width}
      height={height}
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="3.5" r="1.5" />
      <circle cx="3.5" cy="11.5" r="1.5" />
      <circle cx="12.5" cy="11.5" r="1.5" />
      <path d="M2.6 9.8C1.8 6.2 4.6 3.2 6.5 2.5" />
      <path d="M9.5 2.5C11.4 3.2 14.2 6.2 13.4 9.8" />
      <path d="M5.2 13C7 14.2 9 14.2 10.8 13" />
    </svg>
  );
}
