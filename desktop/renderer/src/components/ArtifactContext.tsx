import type { ProjectRootDto } from "../../../shared/project-workspaces.js";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { isAbsoluteFilesystemPath, isWindowsDrivePath, joinWorkspacePath } from "../platform.js";
import { getOfficialFileIcon } from "./FileIcons.js";
import type { ToastType } from "./ToastContainer.js";
import { Tooltip } from "./Tooltip.js";
import { t } from "../../../shared/i18n/index.js";

export interface WorkspaceFilePosition {
  rootId?: string;
  line?: number;
  column?: number;
}

export interface WorkspaceFileLink extends WorkspaceFilePosition {
  path: string;
}

export interface ArtifactActions {
  rootId?: string;
  sessionId: string;
  executionRoot: string;
  roots?: ProjectRootDto[] | undefined;
  projectId?: string;
  openFile(path: string, position?: WorkspaceFilePosition): void;
  openBrowser(url: string): void;
  openExternal?: ((path: string) => void | Promise<void>) | undefined;
  openReview?: ((request: { runId: string; path?: string; itemId?: string }) => void) | undefined;
  showInFinder?: ((path: string) => void | Promise<void>) | undefined;
  showToast?: ((message: string, type?: ToastType, duration?: number) => void) | undefined;
}
const Context = createContext<ArtifactActions | undefined>(undefined);
export const ArtifactProvider = Context.Provider;
export const useArtifacts = () => useContext(Context);

const WebLinkContext = createContext<((url: string) => void) | undefined>(undefined);
/** Opens web links in text that belongs to no Session, where there are no files to open. */
export const WebLinkProvider = WebLinkContext.Provider;

function normalizeWindowsFileUrlPath(pathname: string): string {
  return /^\/[a-zA-Z]:[/\\]/.test(pathname) ? pathname.slice(1) : pathname;
}

/** Resolve links against the displayed document; Runtime performs the authoritative read. */
export function artifactPath(href: string, root: string, documentPath?: string, literal = false): string | undefined {
  try {
    if (!href || (!literal && href.startsWith("#"))) return undefined;
    let value = literal || href.startsWith("file://") ? href : decodeURIComponent(href);
    if (!literal && /^[a-z][a-z\d+.-]*:/i.test(value) && !value.startsWith("file://") && !isWindowsDrivePath(value)) return undefined;
    if (!literal && value.startsWith("file://")) {
      const url = new URL(value);
      if (url.hostname) return undefined;
      value = decodeURIComponent(url.pathname);
      if (isWindowsDrivePath(root)) value = normalizeWindowsFileUrlPath(value);
    }
    if (!literal) value = value.replace(/#.*$/, "").replace(/:\d+(?::\d+)?$/, "");
    if (isWindowsDrivePath(value)) {
      if (!isWindowsDrivePath(root)) return undefined;
      const normValue = value.replaceAll("\\", "/");
      const normRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
      if (!normValue.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) return undefined;
      value = normValue.slice(normRoot.length + 1);
    } else if (value.startsWith("/")) {
      if (!value.startsWith(root.replace(/\/$/, "") + "/")) return undefined;
      value = value.slice(root.replace(/\/$/, "").length + 1);
    } else {
      if (isWindowsDrivePath(root)) {
        value = value.replaceAll("\\", "/");
        documentPath = documentPath?.replaceAll("\\", "/");
      }
      if (documentPath) value = documentPath.split("/").slice(0, -1).concat(value).join("/");
    }
    const parts: string[] = [];
    for (const part of value.split("/")) {
      if (part === "..") { if (!parts.length) return undefined; parts.pop(); }
      else if (part && part !== ".") parts.push(part);
    }
    return parts.length && !value.includes("\0") ? parts.join("/") : undefined;
  } catch { return undefined; }
}

/** Conversation links require an absolute target; document links retain their local base. */
export function workspaceFileLink(href: string, root: string, documentPath?: string): WorkspaceFileLink | undefined {
  try {
    if (!href || href.startsWith("#")) return undefined;
    let value = href;
    if (value.startsWith("file://")) {
      if (!documentPath) return undefined;
      const url = new URL(value);
      if (url.hostname) return undefined;
      const pathname = isWindowsDrivePath(root) ? normalizeWindowsFileUrlPath(url.pathname) : url.pathname;
      value = pathname + url.hash;
    }
    const hashIndex = value.indexOf("#");
    const fragment = hashIndex < 0 ? undefined : value.slice(hashIndex + 1);
    if (hashIndex >= 0) value = value.slice(0, hashIndex);
    const fragmentPosition = fragment?.match(/^L(\d+)(?:C(\d+))?$/);
    if (fragment !== undefined && !fragmentPosition && !documentPath) return undefined;
    const suffixPosition = value.match(/:(\d+)(?::(\d+))?$/);
    if (suffixPosition && fragmentPosition) return undefined;
    if (suffixPosition) value = value.slice(0, -suffixPosition[0].length);
    const position = suffixPosition ?? fragmentPosition;
    const line = position ? Number(position[1]) : undefined;
    const column = position?.[2] === undefined ? undefined : Number(position[2]);
    if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) return undefined;
    if (column !== undefined && (!Number.isSafeInteger(column) || column < 1)) return undefined;
    value = decodeURIComponent(value);
    if ((/^[a-z][a-z\d+.-]*:/i.test(value) && !isWindowsDrivePath(value)) || value.startsWith("//")) return undefined;
    if (isWindowsDrivePath(root) && value.startsWith("\\\\")) return undefined;
    if (!documentPath && !(value.startsWith("/") || isWindowsDrivePath(value))) return undefined;
    const path = artifactPath(value, root, documentPath, true);
    return path && path.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(path) ? {
      path,
      ...(line === undefined ? {} : { line }),
      ...(column === undefined ? {} : { column }),
    } : undefined;
  } catch { return undefined; }
}

/** Prioritize absolute path when available, falling back to workspace-relative path. */
export function displayFilePath(
  path: string,
  root?: string,
  position?: WorkspaceFilePosition,
): string {
  const lineSuffix = position?.line
    ? `:${position.line}${position.column ? `:${position.column}` : ""}`
    : "";

  if (isAbsoluteFilesystemPath(path)) {
    return `${path}${lineSuffix}`;
  }

  if (root && isAbsoluteFilesystemPath(root)) {
    return `${joinWorkspacePath(root, path)}${lineSuffix}`;
  }

  return `${path}${lineSuffix}`;
}

/** `root` selects another Session root; Runtime still verifies it belongs to the Session. */
export function usePreviewUrl(path: string | undefined, version?: string, root?: string) {
  const actions = useArtifacts();
  const previewRoot = root ?? actions?.executionRoot;
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!actions || !path || version || typeof window.eidosRuntime?.onNotification !== "function") return;
    return window.eidosRuntime.onNotification((event) => {
      if (event.method === "workspace/changed" && event.params.sessionId === actions.sessionId && event.params.paths.some((changed) => changed === path || path.startsWith(changed + "/"))) setRevision((value) => value + 1);
    });
  }, [actions?.sessionId, path, version]);
  const key = JSON.stringify([actions?.sessionId, previewRoot, actions?.projectId, path, version, revision]);
  const [state, setState] = useState<{ key?: string; url?: string; error?: string }>({});
  useEffect(() => {
    let current = true;
    let created: string | undefined;
    setState({});
    if (!actions || !path || typeof window.eidosRuntime?.prepareWorkspacePreview !== "function") return;
    void window.eidosRuntime.prepareWorkspacePreview(
      actions.sessionId,
      path,
      version,
      previewRoot,
      actions.projectId,
    ).then((url) => {
      if (url === null) {
        if (current) setState({ key, error: t("暂无预览") });
        return;
      }
      created = url;
      if (current) setState({ key, url });
      else if (typeof window.eidosRuntime?.releaseWorkspacePreview === "function") void window.eidosRuntime.releaseWorkspacePreview(url).catch(() => {});
    }).catch(() => { if (current) setState({ key, error: t("暂无预览") }); });
    return () => {
      current = false;
      if (created && typeof window.eidosRuntime?.releaseWorkspacePreview === "function") {
        void window.eidosRuntime.releaseWorkspacePreview(created).catch(() => {});
      }
    };
  }, [actions?.sessionId, previewRoot, actions?.projectId, path, version, revision, key]);
  return state.key === key ? state : {};
}

export interface ImageTarget {
  path: string;
  root: string;
  rootId?: string;
}

/** Relative sources stay in the displayed root; absolute sources may name any Session root. */
export function resolveImageTarget(src: string, actions: ArtifactActions, documentPath?: string): ImageTarget | undefined {
  const primary = artifactPath(src, actions.executionRoot, documentPath);
  if (primary) return { path: primary, root: actions.executionRoot, ...(actions.rootId ? { rootId: actions.rootId } : {}) };
  if (documentPath || !(src.startsWith("/") || isWindowsDrivePath(src) || src.startsWith("file://"))) return undefined;
  for (const root of actions.roots ?? []) {
    if (root.path === actions.executionRoot) continue;
    const path = artifactPath(src, root.path);
    if (path) return { path, root: root.path, rootId: root.id };
  }
  return undefined;
}

function scrollParent(element: Element): Element | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return parent;
  }
  return null;
}

/**
 * Preview grants are a bounded Main resource and the Conversation stays mounted,
 * so images hold a grant only while they are near the scrolled viewport.
 */
export function useNearViewport<T extends Element>() {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setNear(entry.isIntersecting);
    }, { root: scrollParent(element), rootMargin: "1200px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, near] as const;
}

export function ArtifactImage({ path, alt, version, root, rootId }: { path: string; alt: string; version?: string; root?: string; rootId?: string }) {
  const [ref, near] = useNearViewport<HTMLSpanElement>();
  const { url, error } = usePreviewUrl(near ? path : undefined, version, root);
  const actions = useArtifacts();
  const [failedUrl, setFailedUrl] = useState<string>();
  const [size, setSize] = useState<{ width: number; height: number }>();
  const label = alt || path;
  let body: ReactNode;
  if (url && failedUrl !== url) {
    body = (
      <button
        type="button"
        className="artifact-image-button"
        onClick={() => { if (rootId === undefined) actions?.openFile(path); else actions?.openFile(path, { rootId }); }}
        aria-label={t("打开 {{label}}", { label })}
        title={path}
      >
        <img
          src={url}
          alt={alt}
          onLoad={(event) => {
            const { offsetWidth: width, offsetHeight: height } = event.currentTarget;
            if (width > 0 && height > 0) setSize({ width, height });
          }}
          onError={() => setFailedUrl(url)}
        />
      </button>
    );
  } else if (error || (url && failedUrl === url)) {
    body = <span className="artifact-image-fallback" role="status" title={path}>{error || t("{{label}}：图片加载失败，请刷新文件。", { label })}</span>;
  } else if (!near && size) {
    // Keep the measured box while the grant is released so history does not shift.
    body = <span className="artifact-image-placeholder" style={{ width: size.width, height: size.height }} aria-label={label} role="img" />;
  } else {
    body = <span className="artifact-image-loading" role="status">{t("正在读取 {{label}}…", { label })}</span>;
  }
  return <span ref={ref} className="artifact-image">{body}</span>;
}

export function ArtifactLink({ href, documentPath, children }: { href?: string; documentPath?: string; children: ReactNode }) {
  const actions = useArtifacts();
  const openWebLink = useContext(WebLinkContext);
  if (!href || (!actions && !openWebLink)) return <span>{children}</span>;
  const web = /^https?:\/\//i.test(href);
  if (web) {
    return (
      <Tooltip content={href} className="eidos-link-tooltip">
        <a
          href={href}
          onClick={(event) => {
            event.preventDefault();
            if (actions) actions.openBrowser(href);
            else openWebLink?.(href);
          }}
        >
          {children}
        </a>
      </Tooltip>
    );
  }
  if (!actions) return <span>{children}</span>;
  let target = workspaceFileLink(href, actions.executionRoot, documentPath);
  let targetRoot = actions.executionRoot;
  if (!target && !documentPath) {
    for (const root of actions.roots ?? []) {
      const candidate = workspaceFileLink(href, root.path);
      if (candidate) { target = { ...candidate, rootId: root.id }; targetRoot = root.path; break; }
    }
  }
  if (!target) {
    let fallbackPath = href;
    if (fallbackPath.startsWith("file://")) {
      try {
        const url = new URL(fallbackPath);
        if (!url.hostname) {
          fallbackPath = decodeURIComponent(url.pathname);
          if (isWindowsDrivePath(actions.executionRoot)) fallbackPath = normalizeWindowsFileUrlPath(fallbackPath);
        }
      } catch { /* keep href */ }
    }
    return (
      <Tooltip content={fallbackPath} className="eidos-link-tooltip">
        <span title={fallbackPath}>{children}</span>
      </Tooltip>
    );
  }
  const filePath = displayFilePath(target.path, targetRoot, target);
  return (
    <Tooltip content={filePath} className="eidos-link-tooltip">
      <a
        href={href}
        className={documentPath ? undefined : "markdown-file-link"}
        title={filePath}
        onClick={(event) => {
          event.preventDefault();
          const { path, ...position } = target;
          if (position.line === undefined && position.column === undefined && position.rootId === undefined) actions.openFile(path);
          else actions.openFile(path, position);
        }}
      >
        {documentPath ? children : <>
          <span className="markdown-file-icon" aria-hidden="true">{getOfficialFileIcon(target.path)}</span>
          <span className="markdown-file-text">{children}</span>
        </>}
      </a>
    </Tooltip>
  );
}
