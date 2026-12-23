import { parsePatch } from "diff";
import { joinWorkspacePath, pathBasename, revealFileLabel } from "../platform.js";
import type { ProjectRootDto } from "../../../shared/project-workspaces.js";
import { ArtifactProvider } from "./ArtifactContext.js";
import { FileFind } from "./FileFind.js";
import { useInputContext } from "./InputContext.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, UIEvent } from "react";
import { Tree, type NodeRendererProps, type TreeApi } from "react-arborist";

import type {
  SessionGitDiff,
  SessionGitFileStat,
  WorkspaceDirectoryEntry,
  WorkspaceDirectoryListing,
  WorkspaceFilePreview,
} from "../contracts.js";
import { runtimeBusinessCode, userFacingError } from "../session-state.js";
import { useArtifacts, usePreviewUrl, type WorkspaceFilePosition } from "./ArtifactContext.js";
import { ContextMenu, DropdownMenu } from "./DropdownMenu.js";
import { Select } from "./Select.js";
import { ToastContainer } from "./ToastContainer.js";
import {
  ChevronDownIcon,
  CloseIcon,
  CloseOthersIcon,
  CopyIcon,
  DiffBoxIcon,
  ExternalLinkIcon,
  FinderIcon,
  RefreshIcon,
} from "./MenuIcons.js";
import { WorkspaceFileIcon, WorkspaceFolderIcon } from "./WorkspaceFileIcon.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { PdfViewer } from "./PdfViewer.js";
import { Tooltip } from "./Tooltip.js";
import { t, msg, getLanguage } from "../../../shared/i18n/index.js";


interface WorkspaceTreeNode extends WorkspaceDirectoryEntry {
  id: string;
  children?: WorkspaceTreeNode[];
  loaded?: boolean;
}

interface TreeRevealTarget {
  path: string;
  token: number;
}

export interface WorkspaceFileOpenRequest extends WorkspaceFilePosition {
  path: string;
  requestId: number;
}

interface WorkspaceExplorerProps {
  roots?: ProjectRootDto[] | undefined;
  sessionId: string;
  executionKey?: string;
  layout?: "side" | "expanded";
  openRequest?: WorkspaceFileOpenRequest | undefined;
  onSelectedFileChange?: (path?: string) => void;
  /** When true, file tabs live in WorkspaceDock's top bar and the second preview tab bar is omitted */
  externalTabs?: boolean | undefined;
  /** Active file path controlled by WorkspaceDock when externalTabs is true */
  activeFilePath?: string | undefined;
  /** Active file root ID controlled by WorkspaceDock when externalTabs is true */
  activeFileRootId?: string | undefined;
  /** Notify parent WorkspaceDock to add/focus a file tab when clicked from the file tree */
  onOpenFileTab?: ((path: string, rootId?: string) => void) | undefined;
  /** Git changed file stats for diff toggle, tree diff stats, and "已更改" filter */
  gitFileStats?: readonly SessionGitFileStat[] | undefined;
  /** Read unified diff for a specific file when "显示更改" is toggled on */
  readFileDiff?: ((sessionId: string, path: string, rootId?: string) => Promise<SessionGitDiff>) | undefined;
  listDirectory?: (
    sessionId: string,
    path: string,
    workspaceRoot?: string,
  ) => Promise<WorkspaceDirectoryListing>;
  readPreview?: (
    sessionId: string,
    path: string,
    workspaceRoot?: string,
  ) => Promise<WorkspaceFilePreview>;
  subscribeChanges?: (
    sessionId: string,
    callback: (paths: string[]) => void,
    workspaceRoot?: string,
  ) => () => void;
  selectedRootId?: string | undefined;
  onSelectRoot?: ((rootId: string) => void) | undefined;
}

type ExplorerLayout = "side" | "expanded";

const SIDE_SPLIT_MIN = 5.5 * 16;
const EXPANDED_SPLIT_MIN = 13 * 16;
const EXPANDED_SPLIT_DEFAULT = 18 * 16;
const INVALID_FILE_PATH_ERROR = msg("文件路径无效。请从当前文件树重新选择。");

const defaultListDirectory = (sessionId: string, path: string, workspaceRoot?: string) =>
  window.eidosRuntime.listWorkspaceDirectory(sessionId, path, undefined, workspaceRoot);
const defaultReadPreview = (sessionId: string, path: string, workspaceRoot?: string) =>
  window.eidosRuntime.readWorkspaceFilePreview(sessionId, path, workspaceRoot);
const defaultSubscribeChanges = (
  sessionId: string,
  callback: (paths: string[]) => void,
  workspaceRoot?: string,
) => window.eidosRuntime?.onNotification((notification) => {
  if (
    notification.method === "workspace/changed"
    && notification.params.sessionId === sessionId
    && (!notification.params.workspaceRoot || !workspaceRoot || notification.params.workspaceRoot === workspaceRoot)
  ) {
    callback(notification.params.paths);
  }
}) ?? (() => undefined);

function toNodes(
  entries: WorkspaceDirectoryEntry[],
  previous: WorkspaceTreeNode[] = [],
): WorkspaceTreeNode[] {
  const byId = new Map(previous.map((node) => [node.id, node]));
  return entries.filter((entry) => entry.name !== ".git").map((entry) => {
    const existing = byId.get(entry.relativePath);
    return {
      ...entry,
      id: entry.relativePath,
      ...(entry.kind === "directory"
        ? {
            children: existing?.children ?? [],
            loaded: existing?.loaded ?? false,
          }
        : {}),
    };
  });
}

function replaceDirectoryChildren(
  nodes: WorkspaceTreeNode[],
  id: string,
  entries: WorkspaceDirectoryEntry[],
): WorkspaceTreeNode[] {
  return nodes.map((node) => {
    if (node.id === id) {
      return { ...node, children: toNodes(entries, node.children), loaded: true };
    }
    if (!node.children?.length) return node;
    return {
      ...node,
      children: replaceDirectoryChildren(node.children, id, entries),
    };
  });
}

function findNode(nodes: WorkspaceTreeNode[], id: string): WorkspaceTreeNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const nested = node.children ? findNode(node.children, id) : undefined;
    if (nested) return nested;
  }
  return undefined;
}

function ancestorDirectories(path: string): string[] {
  const parts = path.split("/");
  const ancestors: string[] = [];
  for (let index = 0; index < parts.length - 1; index += 1) {
    ancestors.push(parts.slice(0, index + 1).join("/"));
  }
  return ancestors;
}

function isValidProgrammaticFilePath(value: string): boolean {
  if (
    !value
    || value === "."
    || value.length > 4096
    || value.startsWith("/")
    || /[\u0000-\u001f\u007f]/.test(value)
  ) return false;
  return !value.split("/").some((part) => part === "" || part === "." || part === "..");
}


function flattenLoadedFiles(nodes: WorkspaceTreeNode[]): WorkspaceTreeNode[] {
  const result: WorkspaceTreeNode[] = [];
  for (const node of nodes) {
    if (node.kind === "file") {
      result.push(node);
    } else if (node.children?.length) {
      result.push(...flattenLoadedFiles(node.children));
    }
  }
  return result;
}

interface InlineDiffRow {
  kind: "normal" | "add" | "del";
  lineNumber: number | undefined;
  sign: "" | "+" | "-";
  text: string;
}

function buildInlineDiffRows(content: string, unifiedDiff: string): InlineDiffRow[] {
  const sourceLines = content.split("\n");
  if (sourceLines.length > 1 && sourceLines.at(-1) === "") sourceLines.pop();
  if (!unifiedDiff.trim()) {
    return sourceLines.map((text, index) => ({
      kind: "normal",
      lineNumber: index + 1,
      sign: "",
      text,
    }));
  }

  let parsed: ReturnType<typeof parsePatch>;
  try {
    parsed = parsePatch(unifiedDiff);
  } catch {
    return sourceLines.map((text, index) => ({
      kind: "normal",
      lineNumber: index + 1,
      sign: "",
      text,
    }));
  }

  const hunks = parsed.flatMap((file) => file.hunks ?? []);
  if (hunks.length === 0) {
    return sourceLines.map((text, index) => ({
      kind: "normal",
      lineNumber: index + 1,
      sign: "",
      text,
    }));
  }

  const sortedHunks = [...hunks].sort((a, b) => a.newStart - b.newStart);
  const rows: InlineDiffRow[] = [];
  let cursor = 1; // 1-based index into sourceLines (new file)

  for (const hunk of sortedHunks) {
    const hunkStart = Math.max(1, hunk.newStart);
    while (cursor < hunkStart && cursor <= sourceLines.length) {
      rows.push({
        kind: "normal",
        lineNumber: cursor,
        sign: "",
        text: sourceLines[cursor - 1] ?? "",
      });
      cursor += 1;
    }

    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const raw of hunk.lines) {
      if (raw.startsWith("\\")) continue;
      const prefix = raw[0];
      const text = raw.slice(1);
      if (prefix === "-") {
        rows.push({ kind: "del", lineNumber: oldLine, sign: "-", text });
        oldLine += 1;
      } else if (prefix === "+") {
        rows.push({ kind: "add", lineNumber: newLine, sign: "+", text });
        newLine += 1;
        cursor = Math.max(cursor, newLine);
      } else {
        rows.push({ kind: "normal", lineNumber: newLine, sign: "", text });
        oldLine += 1;
        newLine += 1;
        cursor = Math.max(cursor, newLine);
      }
    }
  }

  while (cursor <= sourceLines.length) {
    rows.push({
      kind: "normal",
      lineNumber: cursor,
      sign: "",
      text: sourceLines[cursor - 1] ?? "",
    });
    cursor += 1;
  }

  return rows;
}

function formatDiffStat(stat: SessionGitFileStat | undefined): string {
  if (!stat) return "";
  const parts: string[] = [];
  if (stat.additions > 0) parts.push(`+${stat.additions}`);
  if (stat.deletions > 0) parts.push(`-${stat.deletions}`);
  return parts.join(" ");
}

function previewReadError(cause: unknown): string {
  return runtimeBusinessCode(cause)
    ? userFacingError(cause)
    : t("文件预览读取失败");
}

export function WorkspaceExplorer(props: WorkspaceExplorerProps) {
  const roots = props.roots ?? [];
  const [selected, setSelected] = useState(props.activeFileRootId ?? roots[0]?.id ?? "");
  const [localRequest, setLocalRequest] = useState<WorkspaceFileOpenRequest>();
  const sequence = useRef(0);
  const actions = useArtifacts();
  useEffect(() => {
    setSelected((current) => roots.some((root) => root.id === current) ? current : roots[0]?.id ?? "");
  }, [props.roots]);
  useEffect(() => { if (props.openRequest?.rootId) setSelected(props.openRequest.rootId); }, [props.openRequest?.requestId]);
  useEffect(() => {
    if (props.activeFileRootId && roots.some((r) => r.id === props.activeFileRootId)) {
      setSelected(props.activeFileRootId);
    }
  }, [props.activeFileRootId, roots]);
  const root = roots.find((entry) => entry.id === selected) ?? roots[0];
  const list = useCallback((id: string, path: string) => (props.listDirectory ?? defaultListDirectory)(id, path, root?.path), [props.listDirectory, root?.path]);
  const read = useCallback((id: string, path: string) => (props.readPreview ?? defaultReadPreview)(id, path, root?.path), [props.readPreview, root?.path]);
  if (roots.length < 2 || !root) return <WorkspaceExplorerContent {...props} />;
  const requested = localRequest?.rootId === selected ? localRequest : props.openRequest?.rootId === selected
    || (!props.openRequest?.rootId && root.id === roots[0]?.id) ? props.openRequest : undefined;
  const scopedActivePath = props.activeFileRootId
    ? (props.activeFileRootId === root.id ? props.activeFilePath : undefined)
    : props.activeFilePath;
  const content = <WorkspaceExplorerContent {...props} key={`${props.sessionId}:${root.id}`} executionKey={`${props.executionKey}:${root.id}:${root.path}`}
    openRequest={requested} activeFilePath={scopedActivePath} listDirectory={list} readPreview={read}
    roots={roots} selectedRootId={root.id} onSelectRoot={(id) => { setSelected(id); setLocalRequest(undefined); }} />;
  return <ArtifactProvider value={actions ? { ...actions, executionRoot: root.path, rootId: root.id,
    openFile: (path, position) => {
      if (props.externalTabs) props.onOpenFileTab?.(path, root.id);
      setLocalRequest({ path, ...position, rootId: root.id, requestId: ++sequence.current });
    },
    openExternal: actions.openExternal ? (path) => actions.openExternal?.(joinWorkspacePath(root.path, path)) : undefined,
    showInFinder: actions.showInFinder ? (path) => actions.showInFinder?.(joinWorkspacePath(root.path, path)) : undefined,
  } : undefined}>{content}</ArtifactProvider>;
}

function WorkspaceExplorerContent({
  sessionId,
  executionKey = sessionId,
  layout = "expanded",
  openRequest,
  onSelectedFileChange,
  externalTabs = false,
  activeFilePath,
  onOpenFileTab,
  gitFileStats,
  readFileDiff,
  listDirectory = defaultListDirectory,
  readPreview = defaultReadPreview,
  subscribeChanges = defaultSubscribeChanges,
  roots,
  selectedRootId,
  onSelectRoot,
}: WorkspaceExplorerProps) {
  const actions = useArtifacts();
  const workspaceRoot = actions?.executionRoot;
  const [treeContextMenu, setTreeContextMenu] = useState<{
    path: string;
    name: string;
    kind: "file" | "directory";
    x: number;
    y: number;
    element: HTMLElement;
  } | undefined>(undefined);
  const [previewTabMenu, setPreviewTabMenu] = useState<{
    path: string;
    x: number;
    y: number;
    element: HTMLElement;
  } | undefined>(undefined);
  const [nodes, setNodes] = useState<WorkspaceTreeNode[]>([]);
  const [rootTruncated, setRootTruncated] = useState(false);
  const [loadingRoot, setLoadingRoot] = useState(true);
  const [loadingPath, setLoadingPath] = useState<string>();
  const [previews, setPreviews] = useState<Record<string, WorkspaceFilePreview>>({});
  const [openPreviewPaths, setOpenPreviewPaths] = useState<string[]>([]);
  const [activePreviewPath, setActivePreviewPath] = useState<string>();
  const [previewNavigation, setPreviewNavigation] = useState<WorkspaceFileOpenRequest>();
  const [previewLoadingPath, setPreviewLoadingPath] = useState<string>();
  const [revealTarget, setRevealTarget] = useState<TreeRevealTarget>();
  const [readyReveal, setReadyReveal] = useState<TreeRevealTarget>();
  const [error, setError] = useState<string>();
  const [treeHeight, setTreeHeight] = useState(320);
  const [splitSizes, setSplitSizes] = useState<Partial<Record<ExplorerLayout, number>>>({});
  const [treeOpen, setTreeOpen] = useState(
    () => !(externalTabs && layout === "side" && Boolean(activeFilePath)),
  );
  const prevLayoutRef = useRef<ExplorerLayout>(layout);
  const [treeFilter, setTreeFilter] = useState("");
  const [treeScope, setTreeScope] = useState<"all" | "changed">("all");
  const [showDiff, setShowDiff] = useState(false);
  const [fileDiffs, setFileDiffs] = useState<Record<string, string>>({});
  const [loadingDiffPath, setLoadingDiffPath] = useState<string>();
  const [copiedPathNotice, setCopiedPathNotice] = useState(false);
  const copiedTimerRef = useRef<number | undefined>(undefined);
  const requestVersion = useRef(0);
  const revealSequenceRef = useRef(0);
  const appliedRevealTokenRef = useRef(0);
  const treeRef = useRef<TreeApi<WorkspaceTreeNode> | null>(null);
  const explorerRef = useRef<HTMLElement>(null);
  const sideTreeWidthRef = useRef<number | undefined>(undefined);
  const expandedSplitAdjustedRef = useRef(false);
  const treeResizeObserverRef = useRef<ResizeObserver | null>(null);
  const previewsRef = useRef(previews);
  const activePreviewPathRef = useRef(activePreviewPath);
  const selectedFileCallbackRef = useRef(onSelectedFileChange);
  const nodesRef = useRef(nodes);
  const openPreviewPathsRef = useRef(openPreviewPaths);
  const loadDirectoryRef = useRef<(path: string, force?: boolean) => void>(() => undefined);
  const openFileRef = useRef<(path: string, refresh?: boolean) => void>(() => undefined);
  const handledRequestIdRef = useRef<number | undefined>(undefined);
  const splitterDragRef = useRef<{
    pointerId: number;
    layout: ExplorerLayout;
    startCoordinate: number;
    startSize: number;
  } | undefined>(undefined);
  previewsRef.current = previews;
  activePreviewPathRef.current = activePreviewPath;
  selectedFileCallbackRef.current = onSelectedFileChange;
  nodesRef.current = nodes;
  openPreviewPathsRef.current = openPreviewPaths;

  useLayoutEffect(() => {
    const explorer = explorerRef.current;
    if (!explorer) return;
    if (layout === "expanded") {
      if (expandedSplitAdjustedRef.current) return;
      const { min, max } = getSplitBounds("expanded");
      const size = Math.min(max, Math.max(min, sideTreeWidthRef.current ?? EXPANDED_SPLIT_DEFAULT));
      setSplitSizes((current) => current.expanded === size ? current : { ...current, expanded: size });
      return;
    }
    const measure = () => {
      // Keep the last side width through the Dock's expansion transition.
      if (!explorer.classList.contains("workspace-explorer--side")) return;
      const width = explorer.getBoundingClientRect().width;
      if (width > 0) sideTreeWidthRef.current = Math.round(width);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(explorer);
    return () => observer.disconnect();
  }, [layout]);

  useEffect(() => {
    if (prevLayoutRef.current === layout) return;
    prevLayoutRef.current = layout;
    if (!externalTabs) return;
    if (layout === "expanded") {
      setTreeOpen(true);
    } else {
      setTreeOpen(!activePreviewPathRef.current);
    }
  }, [externalTabs, layout]);

  useEffect(() => {
    const version = ++requestVersion.current;
    setNodes([]);
    setPreviews({});
    setOpenPreviewPaths([]);
    activePreviewPathRef.current = undefined;
    setActivePreviewPath(undefined);
    setPreviewNavigation(undefined);
    setPreviewLoadingPath(undefined);
    setRevealTarget(undefined);
    setReadyReveal(undefined);
    setShowDiff(false);
    setFileDiffs({});
    setLoadingDiffPath(undefined);
    setTreeFilter("");
    setTreeScope("all");
    setError(undefined);
    setLoadingRoot(true);
    void listDirectory(sessionId, ".")
      .then((listing) => {
        if (requestVersion.current !== version) return;
        setNodes(toNodes(listing.entries));
        setRootTruncated(listing.truncated);
      })
      .catch((cause: unknown) => {
        if (requestVersion.current === version) {
          setError(cause instanceof Error ? cause.message : t("Workspace 目录读取失败"));
        }
      })
      .finally(() => {
        if (requestVersion.current === version) setLoadingRoot(false);
      });
  }, [executionKey, sessionId, listDirectory]);

  useEffect(() => {
    selectedFileCallbackRef.current?.(activePreviewPath);
  }, [activePreviewPath, executionKey, sessionId]);

  const setTreeContainerRef = useCallback((container: HTMLDivElement | null) => {
    treeResizeObserverRef.current?.disconnect();
    treeResizeObserverRef.current = null;
    if (!container || typeof ResizeObserver === "undefined") return;
    const resize = () => {
      const height = container.clientHeight || Math.floor(container.getBoundingClientRect().height);
      if (height > 0) setTreeHeight(height);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    treeResizeObserverRef.current = observer;
  }, []);

  useEffect(() => () => {
    treeResizeObserverRef.current?.disconnect();
    treeResizeObserverRef.current = null;
    if (copiedTimerRef.current !== undefined) window.clearTimeout(copiedTimerRef.current);
  }, []);

  const loadDirectory = useCallback((path: string, force = false) => {
    const node = findNode(nodes, path);
    if (
      path !== "."
      && (!node || node.kind !== "directory" || (node.loaded && !force))
    ) return;
    if (loadingPath === path) return;
    setLoadingPath(path);
    setError(undefined);
    const version = requestVersion.current;
    void listDirectory(sessionId, path)
      .then((listing) => {
        if (requestVersion.current !== version) return;
        if (path === ".") {
          setNodes((current) => toNodes(listing.entries, current));
          setRootTruncated(listing.truncated);
        } else {
          setNodes((current) => replaceDirectoryChildren(current, path, listing.entries));
        }
        if (listing.truncated) setError(t("{{path}} 的目录内容已截断", { path }));
      })
      .catch((cause: unknown) => {
        if (requestVersion.current !== version) return;
        setError(cause instanceof Error ? cause.message : t("Workspace 目录读取失败"));
      })
      .finally(() => {
        if (requestVersion.current === version) {
          setLoadingPath((current) => current === path ? undefined : current);
        }
      });
  }, [listDirectory, loadingPath, nodes, sessionId]);

  const requestTreeReveal = useCallback((path: string | undefined) => {
    if (!path) {
      setRevealTarget(undefined);
      setReadyReveal(undefined);
      return;
    }
    setRevealTarget({ path, token: ++revealSequenceRef.current });
  }, []);

  const previewSequences = useRef(new Map<string, number>());
  const openFile = useCallback((
    path: string,
    refresh = false,
    navigation?: WorkspaceFileOpenRequest,
    revealInTree = true,
  ) => {
    if (!refresh) setPreviewNavigation(navigation);
    setOpenPreviewPaths((current) => current.includes(path) ? current : [...current, path]);
    activePreviewPathRef.current = path;
    setActivePreviewPath(path);
    if (!refresh && revealInTree) requestTreeReveal(path);
    if (!refresh && previewsRef.current[path]) return;
    if (refresh) setPreviews((current) => { const next = { ...current }; delete next[path]; return next; });
    setPreviewLoadingPath(path);
    setError(undefined);
    selectedFileCallbackRef.current?.(path);
    const version = requestVersion.current;
    const sequence = (previewSequences.current.get(path) ?? 0) + 1;
    previewSequences.current.set(path, sequence);
    void readPreview(sessionId, path)
      .then((nextPreview) => {
        if (requestVersion.current === version && previewSequences.current.get(path) === sequence) {
          setPreviews((current) => ({ ...current, [path]: nextPreview }));
        }
      })
      .catch((cause: unknown) => {
        if (requestVersion.current !== version || previewSequences.current.get(path) !== sequence) return;
        setPreviews((current) => { const next = { ...current }; delete next[path]; return next; });
        setError(previewReadError(cause));
      })
      .finally(() => {
        if (requestVersion.current === version && previewSequences.current.get(path) === sequence) {
          setPreviewLoadingPath((current) => current === path ? undefined : current);
        }
      });
  }, [readPreview, requestTreeReveal, sessionId]);

  const openFileFromTree = useCallback((path: string) => {
    setShowDiff(false);
    openFile(path, false, undefined, false);
    if (externalTabs) {
      onOpenFileTab?.(path, selectedRootId);
      if (layout === "side") setTreeOpen(false);
    }
  }, [externalTabs, layout, onOpenFileTab, openFile, selectedRootId]);

  loadDirectoryRef.current = loadDirectory;
  openFileRef.current = openFile;

  const openRequestedFile = useCallback((request: WorkspaceFileOpenRequest) => {
    if (!isValidProgrammaticFilePath(request.path)) {
      setError(t(INVALID_FILE_PATH_ERROR));
      return;
    }
    setShowDiff(false);
    openFile(request.path, false, request);
    if (externalTabs && layout === "side") setTreeOpen(false);
  }, [externalTabs, layout, openFile]);

  // Respond to programmatic file open requests from parent
  useEffect(() => {
    if (!openRequest) return;
    if (handledRequestIdRef.current === openRequest.requestId) return;
    handledRequestIdRef.current = openRequest.requestId;
    void openRequestedFile(openRequest);
  }, [openRequest, openRequestedFile]);

  // Sync active file controlled by WorkspaceDock when externalTabs is enabled
  useEffect(() => {
    if (!externalTabs) return;
    if (!activeFilePath) {
      activePreviewPathRef.current = undefined;
      setActivePreviewPath(undefined);
      setShowDiff(false);
      return;
    }
    if (activePreviewPathRef.current === activeFilePath) return;
    setShowDiff(false);
    openFile(activeFilePath, false, undefined, true);
  }, [activeFilePath, externalTabs, openFile]);

  useEffect(() => {
    if (!revealTarget || loadingRoot) return;
    const version = requestVersion.current;
    let cancelled = false;
    void (async () => {
      let currentNodes = nodesRef.current;
      if (!findNode(currentNodes, revealTarget.path)) {
        const ancestors = ancestorDirectories(revealTarget.path);
        for (let index = 0; index < ancestors.length; index += 1) {
          const ancestor = ancestors[index]!;
          const node = findNode(currentNodes, ancestor);
          if (!node || node.kind !== "directory") break;
          const nextExpectedId = index === ancestors.length - 1 ? revealTarget.path : ancestors[index + 1]!;
          const needsLoad = !node.loaded || !findNode(node.children ?? [], nextExpectedId);
          if (!needsLoad) continue;
          try {
            const listing = await listDirectory(sessionId, ancestor);
            if (cancelled || requestVersion.current !== version) return;
            currentNodes = replaceDirectoryChildren(currentNodes, ancestor, listing.entries);
            setNodes((previous) => replaceDirectoryChildren(previous, ancestor, listing.entries));
          } catch {
            return;
          }
        }
      }
      if (cancelled || requestVersion.current !== version) return;
      if (!findNode(currentNodes, revealTarget.path)) return;
      setReadyReveal(revealTarget);
    })();
    return () => {
      cancelled = true;
    };
  }, [listDirectory, loadingRoot, revealTarget, sessionId]);

  useEffect(() => {
    if (!readyReveal || appliedRevealTokenRef.current === readyReveal.token) return;
    const tree = treeRef.current;
    if (!tree) return;
    if (!findNode(nodes, readyReveal.path)) return;
    appliedRevealTokenRef.current = readyReveal.token;
    const targetId = readyReveal.path;
    const existingIndex = tree.idToIndex[targetId];
    const isAlreadyVisible = existingIndex !== undefined
      && existingIndex >= tree.visibleStartIndex
      && existingIndex <= tree.visibleStopIndex;
    let openedAny = false;
    for (const ancestor of ancestorDirectories(targetId)) {
      if (!tree.isOpen(ancestor)) {
        tree.open(ancestor, false);
        openedAny = true;
      }
    }
    if (openedAny) {
      tree.redrawList();
    }
    tree.setSelection({ ids: [targetId], anchor: targetId, mostRecent: targetId });
    void tree.scrollTo(targetId, isAlreadyVisible ? "smart" : "center");
    setReadyReveal(undefined);
  }, [nodes, readyReveal]);

  const closePreview = useCallback((path: string) => {
    const index = openPreviewPaths.indexOf(path);
    const next = openPreviewPaths.filter((item) => item !== path);
    setOpenPreviewPaths(next);
    if (activePreviewPath === path) {
      const nextActive = next[Math.min(index, next.length - 1)];
      setActivePreviewPath(nextActive);
      requestTreeReveal(nextActive);
    }
  }, [activePreviewPath, openPreviewPaths, requestTreeReveal]);

  function getSplitBounds(targetLayout: ExplorerLayout = layout): { min: number; max: number } {
    const rect = explorerRef.current?.getBoundingClientRect();
    // The Dock animates its width; expanded bounds use the final workspace space.
    const workspaceWidth = targetLayout === "expanded" && layout === "expanded"
      ? explorerRef.current?.closest(".workspace-body")?.getBoundingClientRect().width
      : undefined;
    const width = workspaceWidth || rect?.width || Math.max(640, window.innerWidth);
    const height = rect?.height || 600;
    if (targetLayout === "side") {
      return {
        min: SIDE_SPLIT_MIN,
        max: Math.max(SIDE_SPLIT_MIN, height - SIDE_SPLIT_MIN),
      };
    }
    const min = Math.min(EXPANDED_SPLIT_MIN, Math.max(208, width - 20 * 16));
    return { min, max: Math.max(min, width - 20 * 16) };
  }

  function getSplitSize(targetLayout: ExplorerLayout = layout): number {
    const current = splitSizes[targetLayout];
    if (current !== undefined) return current;
    if (targetLayout === "side") return SIDE_SPLIT_MIN;
    return EXPANDED_SPLIT_DEFAULT;
  }

  function setSplitSize(size: number, targetLayout: ExplorerLayout = layout): void {
    const { min, max } = getSplitBounds(targetLayout);
    if (targetLayout === "expanded") expandedSplitAdjustedRef.current = true;
    setSplitSizes((current) => ({
      ...current,
      [targetLayout]: Math.min(max, Math.max(min, Math.round(size))),
    }));
  }

  function handleSplitterPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    splitterDragRef.current = {
      pointerId: event.pointerId,
      layout,
      startCoordinate: layout === "side" ? event.clientY : event.clientX,
      startSize: getSplitSize(layout),
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }

  function handleSplitterPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    const drag = splitterDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta = drag.layout === "side"
      ? event.clientY - drag.startCoordinate
      : drag.startCoordinate - event.clientX;
    setSplitSize(drag.startSize + delta, drag.layout);
  }

  function finishSplitterResize(event: ReactPointerEvent<HTMLDivElement>): void {
    if (splitterDragRef.current?.pointerId === event.pointerId) splitterDragRef.current = undefined;
  }

  function handleSplitterKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const increase = layout === "side" ? event.key === "ArrowDown" : event.key === "ArrowLeft";
    const decrease = layout === "side" ? event.key === "ArrowUp" : event.key === "ArrowRight";
    if (increase) {
      event.preventDefault();
      setSplitSize(getSplitSize() + 16);
    } else if (decrease) {
      event.preventDefault();
      setSplitSize(getSplitSize() - 16);
    } else if (event.key === "Home") {
      event.preventDefault();
      setSplitSize(getSplitBounds().min);
    } else if (event.key === "End") {
      event.preventDefault();
      setSplitSize(getSplitBounds().max);
    }
  }

  useEffect(() => subscribeChanges(sessionId, (paths) => {
    const parents = new Set(paths.map((path) => {
      const slash = path.lastIndexOf("/");
      return slash < 0 ? "." : path.slice(0, slash);
    }));
    for (const parent of parents) {
      if (parent === "." || findNode(nodesRef.current, parent)?.loaded) {
        loadDirectoryRef.current(parent, true);
      }
    }
    for (const path of openPreviewPathsRef.current) {
      if (paths.some((changed) => changed === path || path.startsWith(changed + "/"))) openFileRef.current(path, true);
    }
  }, workspaceRoot), [executionKey, sessionId, subscribeChanges, workspaceRoot]);

  const handleTreeContextMenu = useCallback((
    entry: WorkspaceDirectoryEntry,
    event: React.MouseEvent<HTMLDivElement>,
  ) => {
    event.preventDefault();
    setTreeContextMenu({
      path: entry.relativePath,
      name: entry.name,
      kind: entry.kind,
      x: event.clientX,
      y: event.clientY,
      element: event.currentTarget,
    });
  }, []);

  const gitStatsByPath = useMemo(() => {
    const map = new Map<string, SessionGitFileStat>();
    for (const stat of gitFileStats ?? []) {
      map.set(stat.path, stat);
    }
    return map;
  }, [gitFileStats]);

  const activeFileDiffStat = activePreviewPath ? gitStatsByPath.get(activePreviewPath) : undefined;
  const activeUnifiedDiff = activePreviewPath ? fileDiffs[activePreviewPath] : undefined;

  const handleToggleDiff = useCallback(() => {
    if (!activePreviewPath || !readFileDiff) return;
    if (showDiff) {
      setShowDiff(false);
      return;
    }
    setShowDiff(true);
    if (fileDiffs[activePreviewPath] !== undefined) return;
    const targetPath = activePreviewPath;
    const version = requestVersion.current;
    setLoadingDiffPath(targetPath);
    void readFileDiff(sessionId, targetPath, selectedRootId)
      .then((result) => {
        if (requestVersion.current !== version) return;
        setFileDiffs((current) => ({ ...current, [targetPath]: result.unifiedDiff }));
      })
      .catch((cause: unknown) => {
        if (requestVersion.current !== version) return;
        setError(cause instanceof Error ? cause.message : t("读取文件更改失败"));
        setShowDiff(false);
      })
      .finally(() => {
        if (requestVersion.current === version) {
          setLoadingDiffPath((current) => current === targetPath ? undefined : current);
        }
      });
  }, [activePreviewPath, fileDiffs, readFileDiff, selectedRootId, sessionId, showDiff]);

  const handleCopyRelativePath = useCallback((path: string) => {
    void navigator?.clipboard?.writeText(path);
    setCopiedPathNotice(true);
    if (copiedTimerRef.current !== undefined) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopiedPathNotice(false), 1400);
  }, []);

  const renderNode = useCallback((props: NodeRendererProps<WorkspaceTreeNode>) => (
    <WorkspaceTreeRow
      {...props}
      loading={loadingPath === props.node.id}
      diffStat={props.node.data.kind === "file" ? formatDiffStat(gitStatsByPath.get(props.node.id)) : ""}
      onOpenDirectory={loadDirectory}
      onOpenFile={openFileFromTree}
      onContextMenu={handleTreeContextMenu}
    />
  ), [gitStatsByPath, handleTreeContextMenu, loadDirectory, loadingPath, openFileFromTree]);

  const splitSize = splitSizes[layout];
  const splitBounds = getSplitBounds(layout);
  const explorerStyle = splitSize === undefined ? undefined : {
    "--workspace-tree-size": `${splitSize}px`,
    "--workspace-tree-divider": `${splitSize}px`,
  } as CSSProperties;
  const activePreview = activePreviewPath ? previews[activePreviewPath] : undefined;

  const currentRoot = roots?.find((entry) => entry.id === selectedRootId) ?? roots?.[0];
  const currentRootName = currentRoot?.path
    ? pathBasename(currentRoot.path) || currentRoot.id
    : workspaceRoot
      ? pathBasename(workspaceRoot)
      : undefined;

  const normalizedFilter = treeFilter.trim().toLowerCase();
  const filteredFiles = useMemo(() => {
    if (!normalizedFilter) return [];
    return flattenLoadedFiles(nodes).filter((node) => (
      node.name.toLowerCase().includes(normalizedFilter)
      || node.relativePath.toLowerCase().includes(normalizedFilter)
    ));
  }, [nodes, normalizedFilter]);

  const changedFilesList = useMemo(() => {
    const stats = gitFileStats ?? [];
    if (!normalizedFilter) return stats;
    return stats.filter((item) => item.path.toLowerCase().includes(normalizedFilter));
  }, [gitFileStats, normalizedFilter]);

  const openFileMenuItems = useMemo(() => {
    if (!activePreviewPath) return [];
    return [
      ...(actions?.openExternal
        ? [{
            key: "external",
            label: t("系统应用打开"),
            icon: <ExternalLinkIcon />,
            onClick: () => { void actions.openExternal?.(activePreviewPath); },
          }]
        : []),
      ...(actions?.showInFinder
        ? [{
            key: "finder",
            label: t(revealFileLabel),
            icon: <FinderIcon />,
            onClick: () => { void actions.showInFinder?.(activePreviewPath); },
          }]
        : []),
      {
        key: "copy-relative",
        label: t("复制相对路径"),
        icon: <CopyIcon />,
        onClick: () => handleCopyRelativePath(activePreviewPath),
      },
    ];
  }, [actions, activePreviewPath, handleCopyRelativePath, getLanguage()]);

  const isSideDrawer = externalTabs && layout === "side";

  return (
    <section
      ref={explorerRef}
      className={[
        "workspace-explorer",
        `workspace-explorer--${layout}`,
        externalTabs ? "workspace-explorer--unified" : "",
        isSideDrawer ? "workspace-explorer--drawer" : "",
        externalTabs && !treeOpen ? "workspace-explorer--tree-collapsed" : "",
      ].filter(Boolean).join(" ")}
      style={explorerStyle}
      aria-label={t("Workspace 文件浏览器")}
    >
      {externalTabs && (
        <div className="workspace-file-subbar">
          <button
            type="button"
            className="workspace-file-crumb"
            disabled={!activePreviewPath}
            title={activePreviewPath ? t("点击复制相对路径：{{activePreviewPath}}", { activePreviewPath }) : undefined}
            onClick={() => { if (activePreviewPath) handleCopyRelativePath(activePreviewPath); }}
          >
            {activePreviewPath ? (
              <>
                {roots && roots.length > 1 && currentRootName && (
                  <>
                    <span className="workspace-file-crumb__root">{currentRootName}</span>
                    <span className="workspace-file-crumb__sep" aria-hidden="true">/</span>
                  </>
                )}
                {activePreviewPath.split("/").map((segment, index, all) => (
                  <span key={`${index}:${segment}`} className="workspace-file-crumb__segment">
                    {index > 0 && <span className="workspace-file-crumb__sep" aria-hidden="true">/</span>}
                    <span className={index === all.length - 1 ? "workspace-file-crumb__leaf" : undefined}>
                      {segment}
                    </span>
                  </span>
                ))}
                {copiedPathNotice && <span className="workspace-file-crumb__copied">{t("已复制")}</span>}
              </>
            ) : (
              <span className="workspace-file-crumb__empty">{t("未选择文件")}</span>
            )}
          </button>

          <div className="workspace-file-actions">
            {activePreviewPath && activeFileDiffStat && readFileDiff && (
              <button
                type="button"
                className={`workspace-subbar-btn${showDiff ? " workspace-subbar-btn--active" : ""}`}
                aria-pressed={showDiff}
                disabled={loadingDiffPath === activePreviewPath}
                onClick={handleToggleDiff}
              >
                <DiffBoxIcon />
                <span>{showDiff ? t("隐藏更改") : t("显示更改")}</span>
              </button>
            )}

            {activePreviewPath && openFileMenuItems.length > 0 && (
              <DropdownMenu
                className="workspace-subbar-open-dropdown"
                label={t("打开文件")}
                trigger={(
                  <span className="workspace-subbar-btn">
                    <ExternalLinkIcon />
                    <span>{t("打开")}</span>
                    <ChevronDownIcon className="workspace-subbar-btn__chev" />
                  </span>
                )}
                items={openFileMenuItems}
              />
            )}

            <button
              type="button"
              className={`workspace-subbar-btn workspace-subbar-btn--icon${treeOpen ? " workspace-subbar-btn--active" : ""}`}
              aria-label={treeOpen ? t("隐藏文件列表") : t("打开文件列表")}
              aria-pressed={treeOpen}
              title={treeOpen ? t("隐藏文件列表") : t("打开文件列表")}
              onClick={() => setTreeOpen((open) => !open)}
            >
              <WorkspaceFolderIcon />
            </button>
          </div>
        </div>
      )}

      {isSideDrawer && (
        <div
          className="workspace-tree-backdrop"
          aria-hidden="true"
          onClick={() => setTreeOpen(false)}
        />
      )}

      <aside
        className="workspace-tree-pane"
        aria-label={t("文件树")}
        hidden={!isSideDrawer && externalTabs && !treeOpen}
        aria-hidden={isSideDrawer && !treeOpen ? true : undefined}
        inert={isSideDrawer && !treeOpen}
        onKeyDown={(event) => {
          if (isSideDrawer && treeOpen && event.key === "Escape") {
            event.stopPropagation();
            setTreeOpen(false);
          }
        }}
      >
        {roots && roots.length > 1 ? (
          <div className="workspace-tree-root-header">
            <label
              className="workspace-tree-root-control"
              title={currentRoot?.path ? t("当前文件夹：{{path}}", { path: currentRoot.path }) : undefined}
            >
              <span className="sr-only">{t("选择项目文件夹")}</span>
              <span className="workspace-tree-root-icon" aria-hidden="true">
                <WorkspaceFolderIcon />
              </span>
              <Select
                className="workspace-tree-root-select"
                name="workspace-root"
                aria-label={t("选择项目文件夹")}
                value={currentRoot?.id ?? ""}
                onChange={(event) => {
                  const nextId = event.target.value;
                  if (nextId && nextId !== selectedRootId) onSelectRoot?.(nextId);
                }}
              >
                {roots.map((entry) => {
                  const name = pathBasename(entry.path) || entry.id;
                  const suffix = entry.shared ? t(" · 共享") : "";
                  return (
                    <option key={entry.id} value={entry.id}>
                      {name}{suffix}
                    </option>
                  );
                })}
              </Select>
              <span className="workspace-tree-root-chevron" aria-hidden="true">
                <ChevronDownIcon />
              </span>
            </label>
          </div>
        ) : externalTabs && currentRootName ? (
          <div className="workspace-tree-single-root" title={currentRoot?.path ?? workspaceRoot}>
            <span className="workspace-tree-single-root__icon" aria-hidden="true">
              <WorkspaceFolderIcon />
            </span>
            <span className="workspace-tree-single-root__name">{currentRootName}</span>
          </div>
        ) : null}

        {externalTabs && (
          <div className="workspace-tree-controls">
            <div className="workspace-tree-filter-row">
              <input
                type="search"
                className="workspace-tree-filter-input"
                aria-label={t("筛选文件")}
                placeholder={t("筛选文件…")}
                value={treeFilter}
                onChange={(event) => setTreeFilter(event.target.value)}
              />
              <button
                type="button"
                className="workspace-tree-refresh-btn"
                aria-label={t("刷新文件列表")}
                title={t("刷新文件列表")}
                onClick={() => {
                  setTreeFilter("");
                  loadDirectory(".", true);
                }}
              >
                <RefreshIcon />
              </button>
            </div>
            {gitFileStats !== undefined && (
              <div className="eidos-segmented eidos-segmented--xs eidos-segmented--fill" role="tablist" aria-label={t("文件列表范围")}>
                <button
                  type="button"
                  className="eidos-segmented__tab"
                  role="tab"
                  aria-selected={treeScope === "all"}
                  onClick={() => setTreeScope("all")}
                >
                  {t("全部文件")}
                </button>
                <button
                  type="button"
                  className="eidos-segmented__tab"
                  role="tab"
                  aria-selected={treeScope === "changed"}
                  onClick={() => setTreeScope("changed")}
                >
                  <span>{t("已更改")}</span>
                  {gitFileStats.length > 0 && (
                    <span className="eidos-tab-count">{gitFileStats.length}</span>
                  )}
                </button>
              </div>
            )}
          </div>
        )}

        {error && (
          <ToastContainer
            toasts={[{
              id: `workspace-explorer-error-${error}`,
              message: error,
              type: "error",
              duration: 4000,
            }]}
            onDismiss={() => setError(undefined)}
          />
        )}
        {rootTruncated && <p className="workspace-tree-note">{t("目录内容已截断")}</p>}
        {externalTabs && treeScope === "changed" ? (
          <div className="workspace-tree-flat-list" role="list" aria-label={t("已更改文件")}>
            {changedFilesList.length === 0 ? (
              <p className="workspace-empty-state">{t("当前没有已更改的文件")}</p>
            ) : (
              changedFilesList.map((stat) => {
                const name = pathBasename(stat.path);
                const selected = activePreviewPath === stat.path;
                const badge = formatDiffStat(stat);
                return (
                  <button
                    key={stat.path}
                    type="button"
                    className={`workspace-tree-flat-item${selected ? " is-selected" : ""}`}
                    title={stat.path}
                    onClick={() => openFileFromTree(stat.path)}
                  >
                    <WorkspaceFileIcon name={name} size={15} className="file-icon-svg" />
                    <span className="workspace-tree-name">{name}</span>
                    {badge && <span className="workspace-tree-diff-stat">{badge}</span>}
                  </button>
                );
              })
            )}
          </div>
        ) : externalTabs && normalizedFilter ? (
          <div className="workspace-tree-flat-list" role="list" aria-label={t("筛选结果")}>
            {filteredFiles.length === 0 ? (
              <p className="workspace-empty-state">{t("没有匹配的文件")}</p>
            ) : (
              filteredFiles.map((node) => {
                const selected = activePreviewPath === node.relativePath;
                const badge = formatDiffStat(gitStatsByPath.get(node.relativePath));
                return (
                  <button
                    key={node.relativePath}
                    type="button"
                    className={`workspace-tree-flat-item${selected ? " is-selected" : ""}`}
                    title={node.relativePath}
                    onClick={() => openFileFromTree(node.relativePath)}
                  >
                    <WorkspaceFileIcon name={node.name} size={15} className="file-icon-svg" />
                    <span className="workspace-tree-name">{node.name}</span>
                    {badge && <span className="workspace-tree-diff-stat">{badge}</span>}
                  </button>
                );
              })
            )}
          </div>
        ) : loadingRoot ? (
          <p className="workspace-empty-state" role="status">{t("正在读取…")}</p>
        ) : nodes.length === 0 ? (
          <p className="workspace-empty-state">{t("Workspace 中没有可显示的文件")}</p>
        ) : (
          <div className="workspace-tree-scroll" ref={setTreeContainerRef}>
            <Tree<WorkspaceTreeNode>
              ref={treeRef}
              data={nodes}
              width="100%"
              height={treeHeight}
              className="workspace-tree-list"
              rowHeight={28}
              paddingTop={6}
              paddingBottom={6}
              indent={16}
              overscanCount={8}
              openByDefault={false}
              disableDrag
              disableDrop
              disableEdit
              disableMultiSelection
              selectionFollowsFocus
              aria-label={t("Workspace 文件树")}
            >
              {renderNode}
            </Tree>
          </div>
        )}
      </aside>
      {(!externalTabs || (treeOpen && layout === "expanded")) && (
        <div
          className={`workspace-explorer__splitter workspace-explorer__splitter--${layout}`}
          role="separator"
          aria-label={t("调整文件树大小")}
          aria-orientation={layout === "side" ? "horizontal" : "vertical"}
          aria-valuemin={splitBounds.min}
          aria-valuemax={splitBounds.max}
          aria-valuenow={splitSize ?? getSplitSize(layout)}
          tabIndex={0}
          onPointerDown={handleSplitterPointerDown}
          onPointerMove={handleSplitterPointerMove}
          onPointerUp={finishSplitterResize}
          onPointerCancel={finishSplitterResize}
          onKeyDown={handleSplitterKeyDown}
        />
      )}
      <div className="workspace-preview-pane" aria-live="polite" onScroll={markHorizontalScroll}>
        {!externalTabs && openPreviewPaths.length > 0 && (
          <div className="workspace-preview-bar">
            <div className="workspace-preview-tabs" role="tablist" aria-label={t("打开的文件")}>
              {openPreviewPaths.map((path) => {
                const fileName = pathBasename(path);
                return (
                  <div className="workspace-preview-tab" key={path}>
                    <button
                      type="button"
                      role="tab"
                      aria-label={path}
                      aria-selected={activePreviewPath === path}
                      title={path}
                      onClick={() => {
                        setActivePreviewPath(path);
                        requestTreeReveal(path);
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        setPreviewTabMenu({
                          path,
                          x: event.clientX,
                          y: event.clientY,
                          element: event.currentTarget,
                        });
                      }}
                    >
                      <WorkspaceFileIcon
                        name={fileName}
                        size={14}
                        className="workspace-preview-tab-icon file-icon-svg"
                      />
                      <span className="workspace-preview-tab-name">{fileName}</span>
                    </button>
                    <button
                      type="button"
                      className="workspace-preview-tab-close"
                      aria-label={t("关闭 {{fileName}}", { fileName })}
                      onClick={() => closePreview(path)}
                    >
                      <CloseIcon />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {previewLoadingPath !== undefined && previewLoadingPath === activePreviewPath && !activePreview ? (
          <p className="workspace-preview-placeholder" role="status">{t("正在读取文件…")}</p>
        ) : activePreview ? (
          <WorkspacePreview
            key={`${executionKey}:${activePreview.path}:${activePreview.version ?? ""}`}
            preview={activePreview}
            navigation={previewNavigation?.path === activePreview.path ? previewNavigation : undefined}
            inlineDiff={showDiff ? activeUnifiedDiff : undefined}
            loadingDiff={showDiff && loadingDiffPath === activePreview.path}
          />
        ) : (
          <div className="workspace-preview-placeholder">{activePreviewPath ? t("文件预览不可用") : t("选择文件以查看预览")}</div>
        )}
      </div>

      {treeContextMenu && (
        <ContextMenu
          x={treeContextMenu.x}
          y={treeContextMenu.y}
          label={t("文件操作：{{name}}", { name: treeContextMenu.name })}
          restoreFocusElement={treeContextMenu.element}
          onClose={() => setTreeContextMenu(undefined)}
          items={[
            ...(actions?.showInFinder
              ? [
                  {
                    key: "finder",
                    label: t(revealFileLabel),
                    icon: <FinderIcon />,
                    onClick: () => {
                      setTreeContextMenu(undefined);
                      void actions.showInFinder?.(treeContextMenu.path);
                    },
                  },
                ]
              : []),
            {
              key: "copy-relative",
              label: t("复制相对路径"),
              icon: <CopyIcon />,
              onClick: () => {
                setTreeContextMenu(undefined);
                void navigator?.clipboard?.writeText(treeContextMenu.path);
              },
            },
            {
              key: "copy-absolute",
              label: t("复制绝对路径"),
              icon: <CopyIcon />,
              onClick: () => {
                setTreeContextMenu(undefined);
                const fullPath = actions?.executionRoot
                  ? joinWorkspacePath(actions.executionRoot, treeContextMenu.path)
                  : treeContextMenu.path;
                void navigator?.clipboard?.writeText(fullPath);
              },
            },
            ...(treeContextMenu.kind === "file" && actions?.openExternal
              ? [
                  {
                    key: "external",
                    label: t("系统应用打开"),
                    icon: <ExternalLinkIcon />,
                    onClick: () => {
                      setTreeContextMenu(undefined);
                      void actions.openExternal?.(treeContextMenu.path);
                    },
                  },
                ]
              : []),
          ]}
        />
      )}

      {previewTabMenu && (
        <ContextMenu
          x={previewTabMenu.x}
          y={previewTabMenu.y}
          label={t("标签操作：{{pathBasename}}", { pathBasename: pathBasename(previewTabMenu.path) })}
          restoreFocusElement={previewTabMenu.element}
          onClose={() => setPreviewTabMenu(undefined)}
          items={[
            {
              key: "close",
              label: t("关闭标签页"),
              icon: <CloseIcon />,
              onClick: () => {
                setPreviewTabMenu(undefined);
                closePreview(previewTabMenu.path);
              },
            },
            ...(openPreviewPaths.length > 1
              ? [
                  {
                    key: "close-others",
                    label: t("关闭其他标签页"),
                    icon: <CloseOthersIcon />,
                    onClick: () => {
                      const keep = previewTabMenu.path;
                      setPreviewTabMenu(undefined);
                      setOpenPreviewPaths([keep]);
                      setActivePreviewPath(keep);
                      requestTreeReveal(keep);
                    },
                  },
                ]
              : []),
          ]}
        />
      )}
    </section>
  );
}

function WorkspaceTreeRow({
  node,
  style,
  dragHandle,
  loading,
  diffStat,
  onOpenDirectory,
  onOpenFile,
  onContextMenu,
}: NodeRendererProps<WorkspaceTreeNode> & {
  loading: boolean;
  diffStat?: string;
  onOpenDirectory(path: string): void;
  onOpenFile(path: string): void;
  onContextMenu?(entry: WorkspaceDirectoryEntry, event: React.MouseEvent<HTMLDivElement>): void;
}) {
  const inputContext = useInputContext();
  return (
    <div
      ref={dragHandle}
      style={style}
      className={`workspace-tree-row${node.isSelected ? " is-selected" : ""}`}
      onClick={() => {
        node.select();
        if (node.data.kind === "file") onOpenFile(node.id);
      }}
      onContextMenu={(event) => {
        onContextMenu?.(node.data, event);
      }}
      onDoubleClick={() => {
        if (node.data.kind === "directory") {
          onOpenDirectory(node.id);
          node.toggle();
        }
      }}
    >
      <button
        type="button"
        className="workspace-tree-chevron"
        data-open={node.isOpen}
        aria-label={node.isOpen ? t("收起 {{name}}", { name: node.data.name }) : t("展开 {{name}}", { name: node.data.name })}
        disabled={node.data.kind !== "directory"}
        onClick={(event) => {
          event.stopPropagation();
          if (node.data.kind === "directory") {
            onOpenDirectory(node.id);
            node.toggle();
          }
        }}
      >
        {node.data.kind === "directory" && (
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="m6 3.5 4.5 4.5L6 12.5" />
          </svg>
        )}
      </button>
      <span className="workspace-tree-icon" aria-hidden="true">
        {node.data.kind === "directory" ? (
          <svg viewBox="0 0 20 20" className="workspace-tree-folder-icon">
            <path d="M2.5 5h5l1.5 2h8.5v9.5h-15zM2.5 7h15" />
          </svg>
        ) : (
          <WorkspaceFileIcon name={node.data.name} />
        )}
      </span>
      <span className="workspace-tree-name">{node.data.name}</span>
      {diffStat && <span className="workspace-tree-diff-stat">{diffStat}</span>}
      {loading && <span className="workspace-tree-loading" aria-label={t("正在读取")}>…</span>}
      {inputContext && (
        <Tooltip content={t("添加到当前输入")}>
          <button
            type="button"
            className="workspace-reference-button"
            aria-label={t("引用 {{name}}", { name: node.data.name })}
            title={t("添加到当前输入")}
            onClick={(event) => {
              event.stopPropagation();
              void inputContext.add({
                kind: node.data.kind === "directory" ? "directory" : "file",
                source: `${inputContext.workspaceRoot}/${node.id}`,
              });
            }}
          >
            {t("＋")}
          </button>
        </Tooltip>
      )}
    </div>
  );
}

export { WorkspaceFileIcon } from "./WorkspaceFileIcon.js";

/** 横向滚动后给窗格打标记，行号列据此显示右缘分隔；直接切 class，避免每次滚动都触发渲染 */
function markHorizontalScroll(event: UIEvent<HTMLDivElement>): void {
  event.currentTarget.classList.toggle("is-scrolled-x", event.currentTarget.scrollLeft > 0);
}

function selectPreviewPosition(container: HTMLElement, position: WorkspaceFilePosition, markdown: boolean): void {
  const line = position.line;
  if (line === undefined) return;
  const elements = Array.from(container.querySelectorAll<HTMLElement>("[data-source-line]"));
  const target = markdown
    ? elements.filter((element) => Number(element.dataset.sourceLine) <= line && Number(element.dataset.sourceEndLine) >= line)
      .sort((left, right) => (Number(left.dataset.sourceEndLine) - Number(left.dataset.sourceLine)) - (Number(right.dataset.sourceEndLine) - Number(right.dataset.sourceLine)))[0]
      ?? elements.sort((left, right) => Math.abs(Number(left.dataset.sourceLine) - line) - Math.abs(Number(right.dataset.sourceLine) - line))[0]
    : elements.find((element) => Number(element.dataset.sourceLine) === line);
  if (!target) return;

  const resetLayoutScroll = () => {
    let ancestor = container.parentElement;
    while (ancestor) {
      if (!ancestor.classList.contains("workspace-preview-pane") && ancestor.tagName !== "PRE") {
        if (ancestor.scrollTop !== 0) ancestor.scrollTop = 0;
        if (ancestor.scrollLeft !== 0) ancestor.scrollLeft = 0;
      }
      ancestor = ancestor.parentElement;
    }
    const doc = container.ownerDocument;
    if (doc.documentElement.scrollTop !== 0) doc.documentElement.scrollTop = 0;
    if (doc.documentElement.scrollLeft !== 0) doc.documentElement.scrollLeft = 0;
    if (doc.body && doc.body.scrollTop !== 0) doc.body.scrollTop = 0;
    if (doc.body && doc.body.scrollLeft !== 0) doc.body.scrollLeft = 0;
    const win = doc.defaultView;
    if (win && (win.scrollX !== 0 || win.scrollY !== 0)) {
      win.scrollTo(0, 0);
    }
  };

  const previewPane = container.closest<HTMLElement>(".workspace-preview-pane") ?? container;
  const pre = target.closest<HTMLElement>("pre");
  const scrollContainer = (pre && pre.scrollHeight > pre.clientHeight) ? pre : previewPane;
  if (scrollContainer && typeof scrollContainer.scrollTo === "function") {
    const cRect = scrollContainer.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    if (cRect.height > 0) {
      const offset = tRect.top - cRect.top;
      const targetScrollTop = scrollContainer.scrollTop + offset - (cRect.height / 2) + (tRect.height / 2);
      scrollContainer.scrollTop = Math.max(0, targetScrollTop);
    }
  }

  target.scrollIntoView({ block: "center", inline: "nearest" });
  resetLayoutScroll();
  requestAnimationFrame(resetLayoutScroll);

  if (markdown) return;
  const content = target.querySelector<HTMLElement>(".preview-line-code") ?? target;
  const document = container.ownerDocument;
  const range = document.createRange();
  range.selectNodeContents(content);
  if (position.column !== undefined) {
    let remaining = position.column - 1;
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    let found = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      if (remaining < length) {
        range.setStart(node, remaining);
        range.setEnd(node, remaining + 1);
        found = true;
        break;
      }
      remaining -= length;
    }
    if (!found) range.collapse(false);
  }
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  const targetPre = content.closest("pre");
  if (targetPre && position.column !== undefined) {
    const rect = range.getBoundingClientRect();
    const viewport = targetPre.getBoundingClientRect();
    if (rect.right > viewport.right) targetPre.scrollLeft += rect.right - viewport.right;
    else if (rect.left < viewport.left) targetPre.scrollLeft -= viewport.left - rect.left;
  }
  resetLayoutScroll();
  requestAnimationFrame(resetLayoutScroll);
}

export function WorkspacePreview({
  preview,
  navigation,
  inlineDiff,
  loadingDiff = false,
}: {
  preview: WorkspaceFilePreview;
  navigation?: WorkspaceFileOpenRequest | undefined;
  inlineDiff?: string | undefined;
  loadingDiff?: boolean | undefined;
}) {
  const actions = useArtifacts();
  const { url, error } = usePreviewUrl(["image", "pdf", "html"].includes(preview.kind) ? preview.path : undefined, preview.version);
  const [loadError, setLoadError] = useState("");
  const [navigationNotice, setNavigationNotice] = useState<string>();
  const [codeRevision, setCodeRevision] = useState(0);
  const previewRef = useRef<HTMLElement>(null);
  const [findRequested, setFindRequested] = useState(false);
  const [findPreview, setFindPreview] = useState<WorkspaceFilePreview>();
  const [findNotice, setFindNotice] = useState("");
  const requestFileFind = useCallback(() => setFindRequested(true), []);
  useEffect(() => {
    let current = true;
    setFindPreview(undefined); setFindNotice("");
    if (findRequested && preview.truncated && preview.version && actions?.sessionId) {
      setFindNotice(t("正在读取文件正文…"));
      void window.eidosRuntime.readWorkspaceFileForFind({ sessionId: actions.sessionId, path: preview.path, version: preview.version, workspaceRoot: actions.executionRoot }).then((result) => {
        if (current) { setFindPreview(result); setFindNotice(result.truncated ? t("文件超过 2 MiB，仅查找已读取部分") : ""); }
      }).catch((cause) => { if (current) setFindNotice(userFacingError(cause)); });
    }
    return () => { current = false; };
  }, [findRequested, preview.path, preview.version, preview.truncated, actions?.sessionId]);
  const visiblePreview = findPreview ?? preview;
  const codeReady = useCallback(() => setCodeRevision((value) => value + 1), []);
  const showInlineDiff = inlineDiff !== undefined && ["text", "code", "markdown", "html"].includes(preview.kind);
  useEffect(() => {
    setNavigationNotice(undefined);
    const line = navigation?.line;
    if (!previewRef.current || !navigation || line === undefined || !Number.isSafeInteger(line) || line < 1) return;
    if (navigation.column !== undefined && (!Number.isSafeInteger(navigation.column) || navigation.column < 1)) return;
    if (!["text", "code", "markdown", "html"].includes(preview.kind)) return;
    const lines = (preview.content ?? "").split("\n");
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    if (line > lines.length) {
      setNavigationNotice(preview.truncated ? t("目标行超出了当前截断预览。") : t("目标行不在当前文件中。"));
      return;
    }
    selectPreviewPosition(previewRef.current, navigation, preview.kind === "markdown");
  }, [navigation, preview.content, preview.kind, preview.truncated, codeRevision]);
  return (
    <article className="workspace-preview" ref={previewRef} tabIndex={-1} onPointerDown={(event) => { if (!(event.target as Element).closest("button,input,select,textarea,a")) event.currentTarget.focus({ preventScroll: true }); }}>
      {["text", "code", "markdown", "html"].includes(preview.kind) && <FileFind key={preview.path} root={previewRef} revision={`${preview.version}:${codeRevision}:${findPreview?.content?.length ?? 0}:${showInlineDiff ? "diff" : "raw"}`} truncated={visiblePreview.truncated} onOpen={requestFileFind} notice={findNotice} />}
      {visiblePreview.truncated && <p className="workspace-preview-notice">{t("预览已截断")}</p>}
      {(loadingDiff || navigationNotice) && (
        <div className="workspace-preview-toast-anchor">
          {loadingDiff && <p className="workspace-preview-notice" role="status">{t("正在加载更改…")}</p>}
          {navigationNotice && <p className="workspace-preview-notice" role="status">{navigationNotice}</p>}
        </div>
      )}
      {(error || loadError) && <p role="alert">{error || loadError}</p>}
      {preview.kind === "html" && (
        <div className="workspace-html-floating-anchor">
          <button
            type="button"
            className="workspace-html-floating-btn"
            disabled={!url || preview.truncated}
            title={preview.truncated ? t("文件已截断，暂不支持交互预览") : t("在网页面板中打开交互预览")}
            onClick={() => { if (url) actions?.openBrowser(url); }}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="7" />
              <path d="M3.5 10h13M10 3a11 11 0 0 1 0 14M10 3a11 11 0 0 0 0 14" />
            </svg>
            <span>{t("打开交互预览")}</span>
          </button>
        </div>
      )}
      {preview.kind === "image" ? (url ? <img className="artifact-preview-image" src={url} alt={preview.path} onError={() => setLoadError(t("图片无法加载，请刷新或检查文件格式。"))} /> : <p role="status">{t("正在加载图片…")}</p>)
      : preview.kind === "pdf" ? (
        url ? (
          <PdfViewer
            url={url}
            title={preview.path}
            onOpenExternal={actions?.sessionId && !actions.sessionId.startsWith("draft-") ? () => {
              void (actions.rootId
                ? window.eidosRuntime?.openWorkspacePathInEditor?.(actions.sessionId, preview.path, actions.rootId)
                : window.eidosRuntime?.openWorkspacePathInEditor?.(actions.sessionId, preview.path));
            } : undefined}
            onError={(msg) => setLoadError(msg)}
          />
        ) : <p role="status">{t("正在加载 PDF…")}</p>
      )
      : preview.kind === "unavailable" ? (
        <div className="workspace-preview-unavailable">
          <strong>{preview.reason === "binary" ? t("二进制文件无法预览") : t("此文件类型暂不支持预览")}</strong>
          <span>{t("请在外部编辑器中打开该文件。")}</span>
        </div>
      ) : showInlineDiff ? (
        <InlineDiffText code={visiblePreview.content ?? ""} unifiedDiff={inlineDiff} />
      ) : preview.kind === "markdown" ? (
        <div className="workspace-markdown-preview">
          <MarkdownContent content={visiblePreview.content ?? ""} documentPath={preview.path} />
        </div>
      ) : preview.kind === "code" || preview.kind === "html" ? (
        <ShikiPreview
          code={visiblePreview.content ?? ""}
          onReady={codeReady}
          {...(preview.language === undefined ? {} : { language: preview.language })}
        />
      ) : (
        <NumberedText code={visiblePreview.content ?? ""} />
      )}
    </article>
  );
}

function InlineDiffText({ code, unifiedDiff }: { code: string; unifiedDiff: string }) {
  const rows = useMemo(() => buildInlineDiffRows(code, unifiedDiff), [code, unifiedDiff]);
  return (
    <pre className="workspace-text-preview workspace-text-preview--numbered workspace-text-preview--diff">
      {rows.map((row, index) => (
        <span
          className={`preview-line${row.kind === "add" ? " preview-line--add" : row.kind === "del" ? " preview-line--del" : ""}`}
          data-source-line={row.kind !== "del" ? row.lineNumber : undefined}
          key={index}
        >
          <span className="preview-line-number" aria-hidden="true">{row.lineNumber ?? ""}</span>
          <span className="preview-line-sign" aria-hidden="true">{row.sign}</span>
          <span className="preview-line-code">{row.text}</span>
        </span>
      ))}
    </pre>
  );
}

function NumberedText({ code }: { code: string }) {
  const lines = useMemo(() => {
    const parts = code.split("\n");
    if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
    return parts;
  }, [code]);
  return (
    <pre className="workspace-text-preview workspace-text-preview--numbered">
      {lines.map((line, index) => (
        <span className="preview-line" data-source-line={index + 1} key={index}>
          <span className="preview-line-number" aria-hidden="true">{index + 1}</span>
          <span className="preview-line-sign" aria-hidden="true" />
          <span className="preview-line-code">{line}</span>
        </span>
      ))}
    </pre>
  );
}

function ShikiPreview({ code, language, onReady }: { code: string; language?: string; onReady?: () => void }) {
  const [html, setHtml] = useState<string>();
  useEffect(() => { if (html) onReady?.(); }, [html, onReady]);
  useEffect(() => {
    let active = true;
    setHtml(undefined);
    const targetLang = (language ?? "text").toLowerCase();
    void import("shiki").then(async ({ codeToHtml }) => {
      try {
        const rendered = await codeToHtml(code, {
          lang: targetLang,
          themes: { light: "github-light-default", dark: "github-dark-default" },
          transformers: [{
            name: "eidos-preview-source-lines",
            line(node, line) { node.properties["data-source-line"] = line; },
          }],
        });
        if (active) setHtml(rendered);
      } catch {
        try {
          const fallback = await codeToHtml(code, {
            lang: "text",
            themes: { light: "github-light-default", dark: "github-dark-default" },
            transformers: [{
              name: "eidos-preview-source-lines",
              line(node, line) { node.properties["data-source-line"] = line; },
            }],
          });
          if (active) setHtml(fallback);
        } catch {}
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [code, language]);
  if (!html) return <NumberedText code={code} />;
  return <div className="workspace-code-preview" dangerouslySetInnerHTML={{ __html: html }} />;
}
