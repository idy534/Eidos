import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { PersonalFile, PersonalWork } from "../../../../shared/personal.js";
import type { BrowserPageState, WorkspaceFilePreview } from "../../contracts.js";
import { joinWorkspacePath, pathBasename, revealFileLabel } from "../../platform.js";
import { ArtifactProvider, artifactPath, usePreviewUrl, type ArtifactActions } from "../ArtifactContext.js";
import { Button } from "../Button.js";
import { CloseIcon, FinderIcon, GlobeIcon } from "../MenuIcons.js";
import { useDialogFocusLifecycle } from "../useDialogFocusLifecycle.js";
import { WorkspaceFileIcon } from "../WorkspaceFileIcon.js";
import { WorkspacePreview } from "../WorkspaceExplorer.js";
import { t, msg, getLanguage } from "../../../../shared/i18n/index.js";

export type PersonalFileSource = Pick<PersonalWork, "sessionId" | "projectId">;
export type OpenPersonalFile = (file: PersonalFile, source: PersonalFileSource) => void;

interface OpenedFile {
  file: PersonalFile;
  source: PersonalFileSource;
  preview: WorkspaceFilePreview;
}

type Opened = OpenedFile | { url: string };

const OPEN_FAILED = msg("这个文件打不开，可能已被移动或删除。");

function readPreview(source: PersonalFileSource, root: string, path: string): Promise<WorkspaceFilePreview> {
  return window.eidosRuntime.readWorkspaceFilePreview(source.sessionId, path, root, source.projectId ?? undefined);
}

/** Opens a web link or a delivered file over the chat. A file Eidos cannot show is shown in Finder instead. */
export function usePersonalFilePreview(onError: (message: string) => void) {
  const [opened, setOpened] = useState<Opened>();
  const request = useRef(0);
  const open: OpenPersonalFile = useCallback((file, source) => {
    const token = ++request.current;
    void readPreview(source, file.executionRoot, file.path).then(async (preview) => {
      if (token !== request.current) return;
      if (preview.kind === "unavailable") {
        await window.eidosRuntime.showItemInFolder(joinWorkspacePath(file.executionRoot, file.path));
      } else setOpened({ file, source, preview });
    }).catch(() => { if (token === request.current) onError(t(OPEN_FAILED)); });
  }, [onError]);
  const openLink = useCallback((url: string) => { request.current++; setOpened({ url }); }, []);
  const close = useCallback(() => { request.current++; setOpened(undefined); }, []);
  useEffect(() => () => { request.current++; }, []);
  return { opened, open, openLink, close };
}

/** A page in its own isolated view. The view is drawn above the window, so it follows this frame's position. */
function PersonalWebPage({ url, source, onAddress }: {
  url: string;
  /** Whose file the page is. A page from the web belongs to no Session. */
  source?: { sessionId: string; root: string };
  onAddress?: (address: string) => void;
}) {
  const owner = source?.sessionId;
  const root = source?.root;
  const failed = source ? t("网页无法显示。") : t("网页打不开，请检查网络后重试。");
  const frame = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState(t("正在打开网页…"));
  useEffect(() => {
    const api = window.eidosRuntime;
    const browserId = `personal-page-${crypto.randomUUID()}`;
    const sessionId = owner ?? `draft-${browserId}`;
    let live = true;
    let shown = false;
    const place = () => {
      const rect = frame.current?.getBoundingClientRect();
      if (!live || !shown || !rect) return;
      void api.setBrowserBounds(sessionId, browserId, { x: rect.x, y: rect.y, width: rect.width, height: rect.height }).catch(() => {});
    };
    const show = (page: BrowserPageState) => {
      if (!live) return;
      if (page.url) onAddress?.(page.url);
      setStatus(page.error ? failed : "");
      shown = !page.error;
      if (shown) place();
      else void api.setBrowserBounds(sessionId, browserId, null).catch(() => {});
    };
    setStatus(t("正在打开网页…"));
    // A page has a title once its content arrives, long before its last image or script does.
    const unsubscribe = api.onBrowserState((event) => {
      if (event.browserId === browserId && (shown || event.state.title || event.state.error)) show(event.state);
    });
    void api.openBrowser(sessionId, browserId, url, root).then(show)
      .catch(() => { if (live) setStatus(failed); });
    const observer = new ResizeObserver(place);
    if (frame.current) observer.observe(frame.current);
    window.addEventListener("resize", place);
    // The dialog scales in, which moves the frame without resizing it.
    window.addEventListener("animationend", place, true);
    return () => {
      live = false;
      unsubscribe();
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("animationend", place, true);
      void api.closeBrowser(sessionId, browserId).catch(() => {});
    };
  }, [owner, root, url, failed, onAddress]);
  return <div className="personal-file-preview-page" ref={frame}>{status && <p role="status">{status}</p>}</div>;
}

function PersonalHtmlFile({ preview, sessionId, root }: { preview: WorkspaceFilePreview; sessionId: string; root: string }) {
  const { url, error } = usePreviewUrl(preview.path, preview.version);
  const source = useMemo(() => ({ sessionId, root }), [sessionId, root]);
  if (url) return <PersonalWebPage url={url} source={source} />;
  return <div className="personal-file-preview-page"><p role="status">{error ? t("网页无法显示。") : t("正在打开网页…")}</p></div>;
}

function PreviewDialog({ label, title, leading, action, error, focusRef, onClose, children }: {
  label: string;
  title: string;
  leading?: ReactNode;
  action?: ReactNode;
  error?: string;
  /** Where focus starts; without it, on 关闭. */
  focusRef?: RefObject<HTMLElement | null> | undefined;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useDialogFocusLifecycle({ open: true, initialFocusRef: focusRef ?? closeButton });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !dialog.current) return;
      const focusable = [...dialog.current.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])",
      )];
      const edge = event.shiftKey ? focusable[0] : focusable.at(-1);
      if (document.activeElement !== edge) return;
      event.preventDefault();
      (event.shiftKey ? focusable.at(-1) : focusable[0])?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  return createPortal(
    <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialog} className="modal-dialog personal-file-preview" role="dialog" aria-modal="true" aria-label={t("预览 {{label}}", { label })}>
        <header className="personal-file-preview-header">
          {leading}
          <span className="personal-file-preview-title" title={title}>{title}</span>
          {action}
          <button ref={closeButton} type="button" className="personal-whisper-btn" aria-label={t("关闭预览")} onClick={onClose}>
            <CloseIcon />
          </button>
        </header>
        {error && <p className="personal-file-preview-error" role="alert">{error}</p>}
        {children}
      </div>
    </div>,
    document.body,
  );
}

function LinkPreview({ url, onClose }: { url: string; onClose: () => void }) {
  // The page may redirect or be browsed further, so the header follows where it really is.
  const [address, setAddress] = useState(url);
  return (
    <PreviewDialog label={url} title={address} leading={<GlobeIcon width={16} height={16} />} onClose={onClose}>
      <PersonalWebPage url={url} onAddress={setAddress} />
    </PreviewDialog>
  );
}

function FilePreview({ opened, onClose }: { opened: OpenedFile; onClose: () => void }) {
  const { file, source } = opened;
  const root = file.executionRoot;
  const [preview, setPreview] = useState(opened.preview);
  const [link, setLink] = useState<string>();
  const [address, setAddress] = useState<string>();
  const [error, setError] = useState("");
  const body = useRef<HTMLDivElement>(null);

  const openLink = useCallback((url: string | undefined) => { setLink(url); setAddress(url); }, []);
  const reveal = useCallback((path: string) => {
    setError("");
    void window.eidosRuntime.showItemInFolder(joinWorkspacePath(root, path)).catch(() => setError(t(OPEN_FAILED)));
  }, [root]);
  const actions = useMemo<ArtifactActions>(() => ({
    sessionId: source.sessionId,
    executionRoot: root,
    ...(source.projectId ? { projectId: source.projectId } : {}),
    // Links inside the document stay in this window too.
    openFile: (path) => {
      const target = artifactPath(path, root, undefined, true);
      if (!target) return;
      setError("");
      void readPreview(source, root, target).then((next) => {
        if (next.kind === "unavailable") reveal(target);
        else { openLink(undefined); setPreview(next); }
      }).catch(() => setError(t(OPEN_FAILED)));
    },
    openBrowser: openLink,
  }), [source, root, reveal, openLink, getLanguage()]);

  const label = file.title?.trim() || pathBasename(file.path);
  const away = link !== undefined || preview.path !== opened.preview.path;
  return (
    <PreviewDialog
      label={label}
      title={address ?? (away ? pathBasename(preview.path) : label)}
      leading={away
        ? <Button size="small" variant="ghost" onClick={() => { openLink(undefined); setError(""); setPreview(opened.preview); }}>{t("返回")}</Button>
        : <WorkspaceFileIcon name={file.path} size={18} />}
      action={link === undefined && (
        <Button size="small" variant="ghost" icon={<FinderIcon width={14} height={14} />} onClick={() => reveal(preview.path)}>
          {t(revealFileLabel)}
        </Button>
      )}
      error={error}
      // Text scrolls with the arrow keys at once. A page takes its own keys.
      focusRef={opened.preview.kind === "html" ? undefined : body}
      onClose={onClose}
    >
      <ArtifactProvider value={actions}>
        {link !== undefined ? <PersonalWebPage url={link} onAddress={setAddress} />
          : preview.kind === "html" ? <PersonalHtmlFile preview={preview} sessionId={source.sessionId} root={root} />
          : (
            <div className="workspace-preview-pane personal-file-preview-body" ref={body} tabIndex={-1}>
              <WorkspacePreview key={`${preview.path}:${preview.version ?? ""}`} preview={preview} />
            </div>
          )}
      </ArtifactProvider>
    </PreviewDialog>
  );
}

export function PersonalFilePreview({ opened, onClose }: { opened: Opened; onClose: () => void }) {
  return "url" in opened
    ? <LinkPreview url={opened.url} onClose={onClose} />
    : <FilePreview opened={opened} onClose={onClose} />;
}
