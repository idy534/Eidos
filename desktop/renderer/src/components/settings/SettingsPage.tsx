import { useCallback, useEffect, useState } from "react";
import type {
  ModelListResult,
  McpServerRecord,
  McpCreateInput,
  McpUpdateInput,
  PluginRecord,
  RuntimeStatus,
  SkillMetadata,
  SkillRemoval,
} from "../../contracts.js";
import type { SettingsCategory, SettingsPendingAction, SettingsToast } from "./settings-types.js";
import { SettingsCategoryItem, SettingsNavGroup, SettingsNavigation } from "./SettingsNavigation.js";
import { GeneralSettings } from "./GeneralSettings.js";
import { ModelSettings } from "./ModelSettings.js";
import { PluginSettings } from "./PluginSettings.js";
import { SkillSettings } from "./SkillSettings.js";
import { McpSettings } from "./McpSettings.js";
import { RemoteConnectionSettings } from "./RemoteConnectionSettings.js";
import { RuntimeSettings } from "./RuntimeSettings.js";
import { prefetchResourceStatus } from "./ManagedResourceSettings.js";
import { MemorySettings, type MemoryTidyTarget } from "./MemorySettings.js";
import { WebSearchSettings } from "./WebSearchSettings.js";
import { ChannelSettings } from "./ChannelSettings.js";
import { WorktreeSettings } from "./WorktreeSettings.js";
import { AgentSettings } from "./AgentSettings.js";
import { PersonalizationSettings, discardPersonalizationDraft } from "./PersonalizationSettings.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { Button } from "../Button.js";
import { ToastContainer, type ToastItem, type ToastType } from "../ToastContainer.js";
import { t } from "../../../../shared/i18n/index.js";

interface SettingsPageProps {
  initialCategory?: SettingsCategory;
  sessionId?: string | undefined;
  onOpenMemorySource?: ((id: string) => void) | undefined;
  onTidyMemory?: ((target: MemoryTidyTarget) => void) | undefined;
  runtime: RuntimeStatus;
  modelList?: ModelListResult | undefined;
  modelLoading?: boolean | undefined;
  modelError?: string | undefined;
  plugins: PluginRecord[];
  skills: SkillMetadata[];
  mcpServers: McpServerRecord[];
  extensionError?: string | undefined;
  pendingAction: SettingsPendingAction;
  pendingSkillIds?: ReadonlySet<string> | undefined;
  hasBlockingModal?: boolean | undefined;
  onClose: () => void;
  onModelsChanged: () => Promise<void>;
  onImportPlugin: () => Promise<PluginRecord | null>;
  onInstallBuiltinPlugin?: ((pluginId: string) => Promise<void>) | undefined;
  onExtensionsChanged?: (() => Promise<void>) | undefined;
  onTogglePlugin: (pluginId: string, enabled: boolean) => Promise<void>;
  onTrustPluginHooks?: ((pluginId: string, contentHash: string, trusted: boolean) => Promise<void>) | undefined;
  onActivatePlugin: (pluginId: string, contentHash: string) => Promise<void>;
  onRemovePlugin: (pluginId: string) => Promise<void>;
  onToggleSkill: (qualifiedId: string, enabled: boolean) => Promise<void>;
  onRemoveSkill: (qualifiedId: string) => Promise<SkillRemoval>;
  onToggleMcp: (pluginId: string, serverId: string, enabled: boolean) => Promise<void>;
  onCreateMcp: (input: McpCreateInput) => Promise<void>;
  onUpdateMcp: (input: McpUpdateInput) => Promise<void>;
  onRemoveMcp: (serverId: string) => Promise<void>;
  onShowToast?: ((message: string, type?: ToastType, duration?: number) => void) | undefined;
}

export function SettingsPage({
  initialCategory = "model",
  sessionId,
  onOpenMemorySource,
  onTidyMemory,
  runtime,
  modelList,
  modelLoading,
  modelError,
  plugins,
  skills,
  mcpServers,
  extensionError,
  pendingAction,
  pendingSkillIds = EMPTY_PENDING_SKILL_IDS,
  hasBlockingModal = false,
  onClose,
  onModelsChanged,
  onImportPlugin,
  onInstallBuiltinPlugin,
  onExtensionsChanged,
  onTogglePlugin,
  onTrustPluginHooks,
  onActivatePlugin,
  onRemovePlugin,
  onToggleSkill,
  onRemoveSkill,
  onToggleMcp,
  onCreateMcp,
  onUpdateMcp,
  onRemoveMcp,
  onShowToast,
}: SettingsPageProps) {
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>(initialCategory);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [personalizationDirty, setPersonalizationDirty] = useState(false);
  const [personalizationBusy, setPersonalizationBusy] = useState(false);
  const [pendingNavigation, setPendingNavigation] = useState<SettingsCategory | "close">();

  const navigate = useCallback((target: SettingsCategory | "close") => {
    if (activeCategory === "personalization") {
      if (personalizationBusy) return;
      if (personalizationDirty) { setPendingNavigation(target); return; }
    }
    if (target === "close") onClose();
    else setActiveCategory(target);
  }, [activeCategory, personalizationBusy, personalizationDirty, onClose]);

  useEffect(() => {
    prefetchResourceStatus();
  }, []);

  useEffect(() => {
    if (!pendingNavigation || personalizationDirty || personalizationBusy) return;
    const target = pendingNavigation;
    setPendingNavigation(undefined);
    if (target === "close") onClose();
    else setActiveCategory(target);
  }, [pendingNavigation, personalizationDirty, personalizationBusy, onClose]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (
        event.key === "Escape"
        && !hasBlockingModal
        && !document.querySelector("[role='dialog'], [role='alertdialog']")
      ) {
        navigate("close");
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [hasBlockingModal, navigate]);

  function dismissToast(id: string) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }

  const showToast = useCallback((message: string, type: ToastType = "info", duration?: number) => {
    if (onShowToast) {
      onShowToast(message, type, duration);
      return;
    }
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev, { id, type, message, duration: duration ?? 3500 }]);
  }, [onShowToast]);

  useEffect(() => {
    if (extensionError) {
      showToast(extensionError, "error");
    }
  }, [extensionError, showToast]);

  useEffect(() => {
    if (modelError) {
      showToast(modelError, "error");
    }
  }, [modelError, showToast]);

  const storageReady = runtime.state === "ready" && runtime.storageHealth.state === "ready";
  const standaloneSkills = skills.filter((skill) => skill.sourceKind !== "plugin");
  const standaloneServers = mcpServers.filter((server) => server.pluginId === "manual");

  // Navigation badge counts & warnings
  const mcpHasError = standaloneServers.some((s) => Boolean(s.errorCode));
  const groups: SettingsNavGroup[] = [
    {
      title: t("使用偏好"),
      items: [
        { id: "general", label: t("通用") },
        { id: "personalization", label: t("个性化") },
        { id: "memory", label: t("记忆") },
      ],
    },
    {
      title: t("模型与智能体"),
      items: [
        { id: "model", label: t("模型", { context: "section" }) },
        { id: "agents", label: t("智能体") },
      ],
    },
    {
      title: t("工具与连接"),
      items: [
        { id: "web_search", label: t("网页搜索") },
        { id: "plugins", label: t("插件", { context: "section" }), count: plugins.length },
        { id: "skills", label: t("技能"), count: standaloneSkills.length },
        {
          id: "mcp",
          label: t("MCP 服务"),
          count: standaloneServers.length,
          badgeTone: mcpHasError ? "danger" : undefined,
        },
        { id: "channels", label: t("消息渠道") },
      ],
    },
    {
      title: t("工作环境"),
      items: [
        { id: "worktrees", label: t("Git 工作树") },
        { id: "remote_connections", label: t("连接") },
        { id: "runtime", label: t("运行环境") },
      ],
    },
  ];

  return (
    <div className="settings-page-wrapper">
      {/* The sidebar is the window's glass: it runs the full height and holds the window controls' row. */}
      <aside className="settings-sidebar">
        <div className="settings-sidebar-top">
          <Button
            variant="secondary"
            size="small"
            className="settings-back-button"
            onClick={() => navigate("close")}
            disabled={activeCategory === "personalization" && personalizationBusy}
            icon={<svg viewBox="0 0 20 20"><path d="M12.5 5L7.5 10L12.5 15" /></svg>}
          >
            {t("返回")}
          </Button>
        </div>
        <div className="settings-sidebar-col">
          <SettingsNavigation
            groups={groups}
            activeCategory={activeCategory}
            onSelectCategory={category => { if (category !== activeCategory) navigate(category); }}
          />
        </div>
      </aside>

      <main className="settings-main">
        <header className="settings-page-header">
          <span className="settings-header-title">{t("设置")}</span>
          <span className="version-pill">Eidos {runtime.state === "ready" ? runtime.runtimeVersion : "0.x"}</span>
        </header>
        <section className={`settings-content-col${activeCategory === "memory" ? " settings-content-col--wide" : ""}`}>
          {activeCategory === "general" && (storageReady ? <GeneralSettings /> : <p role="alert">{t("Runtime 尚未就绪。")}</p>)}
          {activeCategory === "personalization" && <PersonalizationSettings ready={storageReady} paused={pendingNavigation !== undefined} onShowToast={showToast} onDirtyChange={setPersonalizationDirty} onBusyChange={setPersonalizationBusy} />}
          {activeCategory === "web_search" && (storageReady ? <WebSearchSettings onShowToast={showToast}/> : <p role="alert">{t("Runtime 尚未就绪。")}</p>)}
          {activeCategory === "channels" && (storageReady ? <ChannelSettings modelList={modelList} onShowToast={showToast} /> : <p role="alert">{t("Runtime 尚未就绪。")}</p>)}
          {activeCategory === "memory" && storageReady && <MemorySettings onOpenSource={onOpenMemorySource} onShowToast={showToast} onTidy={onTidyMemory} />}
          {activeCategory === "memory" && !storageReady && <p role="alert">{t("Runtime 尚未就绪。")}</p>}
          {activeCategory === "model" && (
            <ModelSettings
              modelList={modelList}
              modelLoading={modelLoading}
              modelError={modelError}
              storageHealthReady={storageReady}
              onModelsChanged={onModelsChanged}
              onShowToast={showToast}
            />
          )}

          {activeCategory === "plugins" && (
            <PluginSettings
              sessionId={sessionId}
              plugins={plugins}
              skills={skills}
              mcpServers={mcpServers}
              storageReady={storageReady}
              resourceError={extensionError}
              pendingAction={pendingAction}
              pendingSkillIds={pendingSkillIds}
              onImportPlugin={onImportPlugin}
              onInstallBuiltinPlugin={onInstallBuiltinPlugin}
              onExtensionsChanged={onExtensionsChanged}
              onTogglePlugin={onTogglePlugin}
              onTrustPluginHooks={onTrustPluginHooks}
              onActivatePlugin={onActivatePlugin}
              onRemovePlugin={onRemovePlugin}
              onToggleSkill={onToggleSkill}
              onToggleMcp={onToggleMcp}
              onShowToast={showToast}
            />
          )}

          {activeCategory === "skills" && (
            <SkillSettings
              skills={standaloneSkills}
              pendingAction={pendingAction}
              pendingSkillIds={pendingSkillIds}
              storageReady={storageReady}
              onToggleSkill={onToggleSkill}
              onRemoveSkill={onRemoveSkill}
              onShowToast={showToast}
            />
          )}

          {activeCategory === "agents" && <AgentSettings ready={storageReady} onShowToast={showToast} />}

          {activeCategory === "mcp" && (
            <McpSettings
              servers={standaloneServers}
              pendingAction={pendingAction}
              onToggleMcp={onToggleMcp}
              onCreateMcp={onCreateMcp}
              onUpdateMcp={onUpdateMcp}
              onRemoveMcp={onRemoveMcp}
              onShowToast={showToast}
            />
          )}

          {activeCategory === "remote_connections" && <RemoteConnectionSettings ready={storageReady} onShowToast={showToast} />}
          {activeCategory === "runtime" && (
            <RuntimeSettings runtime={runtime} onShowToast={showToast} />
          )}

          {activeCategory === "worktrees" && <WorktreeSettings onShowToast={showToast} />}
        </section>
      </main>

      {!onShowToast && <ToastContainer toasts={toasts} onDismiss={dismissToast} />}
      <ConfirmDialog open={pendingNavigation !== undefined} title={t("离开个性化设置？")} description={t("你尚未保存的修改将被丢弃，已经自动保存的设置会保留。")} confirmLabel={t("丢弃并离开")} isDestructive busy={personalizationBusy}
        onCancel={() => setPendingNavigation(undefined)} onConfirm={() => {
          const target = pendingNavigation;
          discardPersonalizationDraft();
          setPendingNavigation(undefined); setPersonalizationDirty(false); setPersonalizationBusy(false);
          if (target === "close") onClose();
          else if (target) setActiveCategory(target);
        }} />
    </div>
  );
}

const EMPTY_PENDING_SKILL_IDS: ReadonlySet<string> = new Set();
