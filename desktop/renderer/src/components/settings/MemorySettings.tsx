import { useCallback, useEffect, useRef, useState } from "react";
import type { MemoryScope } from "../../../../shared/memory.generated.js";
import { Button } from "../Button.js";
import { SearchInput } from "../SearchInput.js";
import { Select } from "../Select.js";
import { SegmentedControl } from "../SegmentedControl.js";
import { ToastContainer, type ToastItem } from "../ToastContainer.js";
import { MemoryNoteEditor } from "./MemoryNoteEditor.js";
import {
  IndexBookmarkIcon,
  DocumentTextIcon,
  PlusIcon,
  SearchEmptyIcon,
  NotesEmptyIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from "./MemoryIcons.js";
import { useMemoryDocuments, type MemoryScopeChoice } from "./useMemoryDocuments.js";
import { useMemoryLocation } from "./useMemoryLocation.js";
import { pathBasename } from "../../platform.js";
import { t } from "../../../../shared/i18n/index.js";

const modes = { get off() { return t("关闭", { context: "off" }); }, get read() { return t("只读"); }, get auto() { return t("自动"); } } as const;
type MemoryMode = MemoryScope["mode"];

export interface MemoryTidyTarget {
  projectId: string | null;
  scope: "current" | "global";
}

export function MemorySettings(props: {
  onOpenSource?: ((id: string) => void) | undefined;
  onShowToast?: ((message: string, type: "success" | "info" | "error") => void) | undefined;
  onTidy?: ((target: MemoryTidyTarget) => void) | undefined;
}) {
  const location = useMemoryLocation();
  return <MemorySettingsContent key={`${location.projectId}:${location.scope}`} {...props} location={location} />;
}

function MemorySettingsContent({
  location,
  onOpenSource,
  onShowToast,
  onTidy,
}: {
  location: ReturnType<typeof useMemoryLocation>;
  onOpenSource?: ((id: string) => void) | undefined;
  onShowToast?: ((message: string, type: "success" | "info" | "error") => void) | undefined;
  onTidy?: ((target: MemoryTidyTarget) => void) | undefined;
}) {
  const { projectId, scope, valid } = location;
  const [path, setPath] = useState<string | null>("MEMORY.md");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [modeSaving, setModeSaving] = useState(false);
  const modeSavingRef = useRef(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [localToasts, setLocalToasts] = useState<ToastItem[]>([]);

  const library = useMemoryDocuments(projectId ?? undefined, scope, valid);
  const scopes = library.state?.scopes ?? [];
  const selected = scope === "global" ? scopes[0] : scopes.at(-1);
  const setEditorDirty = useCallback((value: boolean) => setDirty(value), []);

  const dismissToast = useCallback((id: string) => {
    setLocalToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const handleShowToast = useCallback(
    (message: string, type: "success" | "info" | "error" = "info") => {
      if (onShowToast) {
        onShowToast(message, type);
      } else {
        const id = crypto.randomUUID();
        setLocalToasts((prev) => [...prev, { id, message, type }]);
      }
    },
    [onShowToast],
  );

  const lastLibraryErrorRef = useRef("");
  useEffect(() => {
    if (library.error && library.error !== lastLibraryErrorRef.current) {
      handleShowToast(library.error, "error");
    }
    lastLibraryErrorRef.current = library.error;
  }, [library.error, handleShowToast]);

  async function changeMode(mode: MemoryMode) {
    // One save at a time. The mode radios stay enabled meanwhile so keyboard focus stays on them.
    if (modeSavingRef.current) return;
    modeSavingRef.current = true;
    setModeSaving(true);
    setBusy(true);
    try {
      await window.eidosRuntime.memory("memory/policy", {
        projectId,
        scope,
        mode,
      });
      library.refresh();
    } catch {
      handleShowToast(t("记忆模式未能保存，请重试。"), "error");
    } finally {
      modeSavingRef.current = false;
      setModeSaving(false);
      setBusy(false);
    }
  }

  async function exportNotes() {
    setBusy(true);
    try {
      await window.eidosRuntime.exportMemoryNotes({ scope, projectId });
    } catch {
      handleShowToast(t("导出未完成，请重试。"), "error");
    } finally {
      setBusy(false);
    }
  }

  const currentMode = selected?.mode ?? "auto";

  const activeProject = location.projects.find((project) => project.id === projectId);
  const activeProjectName = activeProject ? (activeProject.name ?? pathBasename(activeProject.workspaceRoot)) : undefined;

  const statusMessages: React.ReactNode[] = [];
  if (dirty) {
    statusMessages.push(<p key="dirty" role="status">{t("请先保存或取消编辑，再切换位置或范围。")}</p>);
  } else if (projectId && scope === "global") {
    statusMessages.push(<p key="global">{t("所有项目和无项目对话共用这份全局记忆。")}</p>);
  }
  if (location.error) {
    statusMessages.push(
      <p key="loc-err" role="alert">
        {location.error} <Button size="small" variant="ghost" onClick={location.refresh}>{t("重试项目列表")}</Button>
      </p>
    );
  } else if (projectId && !valid) {
    statusMessages.push(
      <p key="invalid-proj" role="status">
        {location.loaded ? t("所选项目已不存在，请重新选择位置。") : t("正在读取项目列表…")}
      </p>
    );
  }
  if (library.error) {
    statusMessages.push(
      <p key="lib-err" role="alert">
        {library.error} <Button size="small" variant="ghost" onClick={library.refresh}>{t("重新读取")}</Button>
      </p>
    );
  }

  return (
    <div className="settings-panel memory-settings">
      {/* 独立/测试环境下的顶部悬浮条兜底 */}
      {!onShowToast && (
        <ToastContainer toasts={localToasts} onDismiss={dismissToast} />
      )}

      <header className="settings-panel-header memory-header">
        <div className="memory-header-info">
          <h1>{t("记忆")}</h1>
          <p className="settings-panel-subtitle">
            {t("查看 Eidos 记住了什么，并直接修改笔记。")}
          </p>
        </div>

        <div className="memory-header-actions">
          <label className="memory-control-group">
            <span className="memory-control-label">{t("位置")}</span>
            <div className="memory-select-wrapper memory-location-select">
              <Select aria-label={t("位置")} value={projectId ?? ""}
                title={activeProjectName}
                disabled={dirty || busy}
                onChange={(event) => location.selectProject(event.target.value || null)}>
                <option value="">{t("无项目")}</option>
                {projectId && !valid && <option value={projectId}>{location.loaded ? t("项目已不存在") : t("正在读取项目…")}</option>}
                {location.projects.map((project) => {
                  const projectName = project.name ?? pathBasename(project.workspaceRoot);
                  return (
                    <option key={project.id} value={project.id}>
                      {projectName}
                    </option>
                  );
                })}
              </Select>
            </div>
          </label>

          {projectId ? (
            <div className="memory-control-group">
              <span className="memory-control-label" aria-hidden="true">{t("范围")}</span>
              <SegmentedControl<MemoryScopeChoice>
                ariaLabel={t("范围")}
                value={scope}
                disabled={dirty || busy}
                options={[{ value: "current", label: t("所选项目") }, { value: "global", label: t("全局") }]}
                onChange={(next) => location.selectScope(next)}
              />
            </div>
          ) : (
            <div className="memory-control-group"><span className="memory-control-label">{t("范围")}</span><span>{t("全局")}</span></div>
          )}
          <div className="memory-control-group">
            <span className="memory-control-label" aria-hidden="true">{t("模式")}</span>
            <SegmentedControl<MemoryMode>
              ariaLabel={t("模式")}
              value={currentMode}
              disabled={!valid || !selected || (busy && !modeSaving) || dirty}
              options={(Object.entries(modes) as [MemoryMode, string][]).map(([value, label]) => ({ value, label }))}
              onChange={(next) => void changeMode(next)}
            />
          </div>


          {onTidy && (
            <Button
              size="small"
              variant="secondary"
              disabled={!valid || !selected || busy || dirty || currentMode === "off"}
              onClick={() => onTidy({ projectId: projectId ?? null, scope })}
            >
              {t("整理")}
            </Button>
          )}
          <Button
            size="small"
            variant="secondary"
            disabled={!valid || !selected || busy || dirty}
            onClick={() => void exportNotes()}
          >
            {t("导出")}
          </Button>
        </div>
      </header>

      {statusMessages.length > 0 && (
        <div className="memory-location-status">
          {statusMessages}
        </div>
      )}

      {/* 现代双栏知识工作台 */}
      <div className={`memory-workspace${sidebarCollapsed ? " memory-workspace--sidebar-collapsed" : ""}`}>
        <button
          type="button"
          className={`memory-collapse-toggle${sidebarCollapsed ? " memory-collapse-toggle--collapsed" : ""}`}
          aria-label={sidebarCollapsed ? t("展开笔记列表") : t("折叠笔记列表")}
          aria-expanded={!sidebarCollapsed}
          title={sidebarCollapsed ? t("展开笔记列表") : t("折叠笔记列表")}
          onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
        >
          {sidebarCollapsed ? <ChevronRightIcon /> : <ChevronLeftIcon />}
        </button>

        <nav
          className="memory-files"
          aria-label={t("记忆文件")}
          aria-hidden={sidebarCollapsed}
        >
          <div className="memory-files-tools">
            <div className="memory-search-row">
              <SearchInput
                className="memory-search-input"
                ariaLabel={t("搜索记忆")}
                placeholder={t("搜索笔记…")}
                maxLength={512}
                value={library.query}
                disabled={dirty}
                onChange={(val) => library.setQuery(val)}
              />
            </div>
            <div className="memory-files-subheader">
              <span className="memory-files-count">
                {library.state?.documents ? t("{{count}} 份笔记", { count: library.state.documents.length + 1 }) : t("笔记索引")}
              </span>
              <Button
                variant="secondary"
                size="small"
                icon={<PlusIcon />}
                disabled={!valid || !selected || dirty || busy}
                onClick={() => setPath(null)}
              >
                {t("新建笔记")}
              </Button>
            </div>
          </div>

          <div className="memory-file-list-wrap">
            <button
              type="button"
              className={`memory-file memory-file--index${path === "MEMORY.md" ? " memory-file--active" : ""}`}
              aria-pressed={path === "MEMORY.md"}
              disabled={dirty}
              onClick={() => setPath("MEMORY.md")}
            >
              <div className="memory-file-icon-box" aria-hidden="true">
                <IndexBookmarkIcon />
              </div>
              <div className="memory-file-text-box">
                <div className="memory-file-title-row">
                  <strong>MEMORY.md</strong>
                  <span className="memory-file-pill">{t("索引")}</span>
                </div>
                <span>{t("记忆索引")}</span>
              </div>
            </button>

            {library.loading && !library.state && (
              <div className="memory-files-loading" role="status">
                <div className="memory-spinner" />
                <p>{t("正在读取记忆…")}</p>
              </div>
            )}

            {library.state?.documents.map((note) => (
              <button
                type="button"
                key={note.id}
                className={`memory-file${path === note.path ? " memory-file--active" : ""}`}
                aria-pressed={path === note.path}
                disabled={dirty}
                onClick={() => setPath(note.path)}
              >
                <div className="memory-file-icon-box" aria-hidden="true">
                  <DocumentTextIcon />
                </div>
                <div className="memory-file-text-box">
                  <div className="memory-file-title-row">
                    <strong>{note.path}</strong>
                    {note.archived && <span className="memory-file-pill">{t("已归档")}</span>}
                  </div>
                  <span>{note.summary}</span>
                </div>
              </button>
            ))}

            {library.state?.documents.length === 0 && (
              <div className="memory-empty-box">
                <span className="memory-empty-icon" aria-hidden="true">
                  {library.query ? <SearchEmptyIcon /> : <NotesEmptyIcon />}
                </span>
                <p className="memory-files-empty">
                  {library.query
                    ? t("没有匹配的笔记。")
                    : t("这里还没有主题笔记。你可以在对话中说“记住这个偏好”，也可以新建笔记。")}
                </p>
              </div>
            )}

            {library.state?.searchLimited && (
              <p className="memory-files-empty memory-files-limited">
                {t("匹配的笔记较多，请细化关键词以查找其他结果。")}
              </p>
            )}
          </div>

          {(library.cursor > 0 || library.state?.nextCursor != null) && (
            <div className="memory-file-pages">
              {library.cursor > 0 && (
                <Button
                  variant="ghost"
                  size="small"
                  disabled={dirty}
                  onClick={() => library.setCursor(0)}
                >
                  {t("返回第一页")}
                </Button>
              )}
              {library.state?.nextCursor != null && (
                <Button
                  variant="ghost"
                  size="small"
                  disabled={dirty}
                  onClick={() => library.setCursor(library.state!.nextCursor!)}
                >
                  {t("下一页")}
                </Button>
              )}
            </div>
          )}
        </nav>

        <main className="memory-editor-area">
          {selected && (valid || dirty) && (
            <MemoryNoteEditor
              key={`${projectId}:${selected.id}:${path}`}
              projectId={projectId ?? undefined}
              scope={scope}
              path={path}
              generation={selected.generation}
              onDirty={setEditorDirty}
              onSelect={setPath}
              onOpenSource={onOpenSource}
              onShowToast={handleShowToast}
              onSaved={(saved) => {
                setPath(saved);
                library.refresh();
                handleShowToast(t("记忆已更新"), "success");
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
}
