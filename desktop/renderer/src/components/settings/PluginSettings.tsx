import { useRef, useState } from "react";
import type { McpServerRecord, PluginRecord, SkillMetadata } from "../../contracts";
import type { SettingsPendingAction } from "./settings-types";
import { Button } from "../Button.js";
import { DropdownMenu, type DropdownMenuItem } from "../DropdownMenu.js";
import { FinderIcon, TrashIcon } from "../MenuIcons.js";
import { SettingSection } from "../SettingSection.js";
import { currentOsUserLabel } from "../../platform.js";
import { SettingRow } from "../SettingRow.js";
import { Toggle } from "../Toggle.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { EmptyState } from "../EmptyState.js";
import { StatusBadge } from "../StatusBadge.js";
import { PluginDetailDialog } from "./PluginDetailDialog.js";
import { BROWSER_PLUGIN_ID } from "./BrowserSettingsSection.js";
import { chromeIconSrc } from "../ChromeIcon.js";
import { HookSourceSettings } from "./HookSourceSettings.js";
import { compatibilityIssue } from "./plugin-compatibility.js";
import { PluginMarketplaceDialog } from "./PluginMarketplaceDialog.js";
import { PluginsSettingsIcon, githubIcon } from "./SettingsIcons.js";
import { ChevronDownIcon } from "./MemoryIcons.js";
import { mcpCommandLabel } from "./mcpCommand.js";
import { hookCommandText } from "./hook-command.js";
import { t } from "../../../../shared/i18n/index.js";

interface PluginSettingsProps {
  sessionId?: string | undefined;
  plugins: PluginRecord[];
  skills?: SkillMetadata[] | undefined;
  mcpServers?: McpServerRecord[] | undefined;
  storageReady?: boolean | undefined;
  resourceError?: string | undefined;
  pendingSkillIds?: ReadonlySet<string> | undefined;
  onToggleSkill?: ((qualifiedId: string, enabled: boolean) => Promise<void>) | undefined;
  onToggleMcp?: ((pluginId: string, serverId: string, enabled: boolean) => Promise<void>) | undefined;
  pendingAction: SettingsPendingAction;
  onImportPlugin: () => Promise<PluginRecord | null>;
  onInstallBuiltinPlugin?: ((pluginId: string) => Promise<void>) | undefined;
  onExtensionsChanged?: (() => Promise<void>) | undefined;
  onTogglePlugin: (pluginId: string, enabled: boolean) => Promise<void>;
  onTrustPluginHooks?: ((pluginId: string, contentHash: string, trusted: boolean) => Promise<void>) | undefined;
  onActivatePlugin: (pluginId: string, contentHash: string) => Promise<void>;
  onRemovePlugin: (pluginId: string) => Promise<void>;
  onShowToast: (message: string, type: "success" | "info" | "error") => void;
}

function needsHookTrust(plugin: PluginRecord): boolean {
  return Boolean(plugin.hookReview && (plugin.hookReview.executableCount ?? 0) > 0 && !plugin.hookReview.trusted);
}

export function PluginSettings({
  sessionId,
  plugins,
  skills = [],
  mcpServers = [],
  storageReady = true,
  resourceError,
  pendingSkillIds,
  onToggleSkill,
  onToggleMcp,
  pendingAction,
  onImportPlugin,
  onInstallBuiltinPlugin,
  onExtensionsChanged,
  onTogglePlugin,
  onTrustPluginHooks,
  onActivatePlugin,
  onRemovePlugin,
  onShowToast,
}: PluginSettingsProps) {
  const [pluginToRemove, setPluginToRemove] = useState<PluginRecord | null>(null);
  const [review, setReview] = useState<{ plugin: PluginRecord; enable: boolean } | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [marketplaceOpen, setMarketplaceOpen] = useState(false);
  const importRef = useRef<HTMLButtonElement>(null);
  const selected = plugins.find((plugin) => plugin.id === selectedId);
  const pendingServers = (plugin: PluginRecord): McpServerRecord[] => mcpServers.filter((server) =>
    server.pluginId === plugin.id && server.pluginHash === plugin.contentHash
    && !server.remote && server.declaredEnabled && !server.consented);
  const reviewServers = review?.enable ? pendingServers(review.plugin) : [];
  const reviewHooks = Boolean(review && (!review.enable || needsHookTrust(review.plugin)));
  // Opening the Hook review on its own only grants trust when it is still needed.
  const hookReviewOnly = Boolean(review && !review.enable && !needsHookTrust(review.plugin));

  const isImporting = pendingAction?.type === "import_plugin";
  const enabledCount = plugins.filter((p) => p.enabled).length;

  const importMenuItems: DropdownMenuItem[] = [
    {
      key: "import-local",
      label: t("导入本地 Plugin"),
      icon: <FinderIcon width={14} height={14} />,
      disabled: isImporting,
      onClick: () => void handleImport(),
    },
  ];

  async function handleImport() {
    try {
      const imported = await onImportPlugin();
      if (imported) {
        const previous = plugins.find(plugin => plugin.id === imported.id);
        const updated = previous && previous.version !== imported.version;
        onShowToast(updated ? t("Plugin 已更新至 v{{version}}，请重新启用并审阅授权。", { version: imported.version }) : t("Plugin 导入成功"), "success");
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : t("导入 Plugin 失败");
      onShowToast(msg, "error");
    }
  }

  async function enablePlugin(plugin: PluginRecord) {
    // Activation is bound to the displayed version and grants its Hook trust and local MCP consent together.
    await onActivatePlugin(plugin.id, plugin.contentHash);
    const remote = mcpServers.filter((server) => server.pluginId === plugin.id && server.remote && !server.available);
    onShowToast(remote.length > 0
      ? t("Plugin “{{name}}” 已启用，{{map}} 需要在插件详情中连接账号。", { name: plugin.name, map: remote.map((server) => server.serverId).join(t("、")) })
      : t("Plugin “{{name}}” 已启用", { name: plugin.name }), "info");
  }

  async function handleToggle(plugin: PluginRecord, nextState: boolean) {
    if (nextState && (needsHookTrust(plugin) || pendingServers(plugin).length > 0)) {
      setReview({ plugin, enable: true });
      return;
    }
    try {
      if (nextState) {
        await enablePlugin(plugin);
      } else {
        await onTogglePlugin(plugin.id, false);
        onShowToast(t("Plugin “{{name}}” 已停用", { name: plugin.name }), "info");
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : t("更新 Plugin 状态失败");
      onShowToast(msg, "error");
    }
  }

  async function confirmReview() {
    if (!review) return;
    setReviewBusy(true);
    try {
      if (review.enable) {
        await enablePlugin(review.plugin);
      } else {
        if (!onTrustPluginHooks || !review.plugin.hookReview) return;
        await onTrustPluginHooks(review.plugin.id, review.plugin.hookReview.contentHash, true);
        onShowToast(t("Hook 已信任，将在后续任务中自动运行。"), "success");
      }
      setReview(null);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : review.enable ? t("启用 Plugin 失败") : t("保存 Hook 信任失败");
      onShowToast(msg, "error");
    } finally {
      setReviewBusy(false);
    }
  }

  async function revokeHooks(plugin: PluginRecord) {
    if (!onTrustPluginHooks) return;
    try {
      await onTrustPluginHooks(plugin.id, plugin.contentHash, false);
      onShowToast(t("Hook 信任已撤销，后续调用将跳过。"), "info");
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : t("撤销 Hook 信任失败");
      onShowToast(msg, "error");
    }
  }

  async function confirmRemove() {
    if (!pluginToRemove) return;
    try {
      await onRemovePlugin(pluginToRemove.id);
      onShowToast(t("Plugin “{{name}}” 已移除", { name: pluginToRemove.name }), "info");
      setPluginToRemove(null);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : t("移除 Plugin 失败");
      onShowToast(msg, "error");
    }
  }

  return (
    <div className="settings-panel plugin-settings">
      <div className="plugin-settings-content" inert={Boolean(selected || review || pluginToRemove || marketplaceOpen)}>
      <div className="settings-panel-header">
        <div className="header-title-with-stats">
          <div>
            <h1>{t("插件", { context: "section" })}</h1>
            <p className="settings-panel-subtitle">
              {t("导入本地Eidos插件(兼容Codex)，也可以导入新版本完成更新。")}
            </p>
          </div>
          <div className="plugin-header-actions">
            <div className="split-button-group">
              <Button
                ref={importRef}
                size="medium"
                className="split-button-main"
                icon={<PluginsSettingsIcon width={14} height={14} className="split-button-icon" />}
                disabled={isImporting}
                loading={isImporting}
                onClick={() => setMarketplaceOpen(true)}
              >
                {t("插件市场")}
              </Button>
              <DropdownMenu
                className="split-button-dropdown"
                triggerClassName="split-button-caret"
                triggerAriaLabel={t("更多插件选项")}
                align="right"
                trigger={<ChevronDownIcon width={13} height={13} className="split-button-caret-icon" />}
                items={importMenuItems}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="plugin-stats-summary">
        <div className="stat-badge">{t("已导入 {{count}} 项", { count: plugins.length })}</div>
        <div className="stat-badge stat-badge--active">{t("已启用 {{count}} 项", { count: enabledCount })}</div>
      </div>

      <SettingSection title={t("已安装的插件")}>
        {plugins.length === 0 ? (
          <EmptyState
            title={t("尚未导入任何插件")}
            description={t("您可以在插件市场查看随应用提供的官方内置插件，也可以导入本地开发的插件包。")}
            action={
              <div className="empty-state-actions">
                <Button
                  variant="primary"
                  size="medium"
                  onClick={() => setMarketplaceOpen(true)}
                >
                  {t("浏览插件市场")}
                </Button>
                <Button
                  variant="secondary"
                  size="medium"
                  disabled={isImporting}
                  loading={isImporting}
                  onClick={() => void handleImport()}
                >
                  {t("导入本地 Plugin")}
                </Button>
              </div>
            }
          />
        ) : (
          plugins.map((plugin) => {
            const isToggling =
              pendingAction?.type === "toggle_plugin" &&
              pendingAction.pluginId === plugin.id;
            const isRemoving =
              pendingAction?.type === "remove_plugin" &&
              pendingAction.pluginId === plugin.id;
            const isRowPending = isToggling || isRemoving;
            const isGitHub = plugin.id === "eidos-github" || plugin.name.toLowerCase() === "github";
            const iconSrc = plugin.id === BROWSER_PLUGIN_ID ? chromeIconSrc : plugin.presentation?.icon || (isGitHub ? githubIcon : undefined);

            return (
              <SettingRow
                key={plugin.id}
                disabled={isRowPending}
                title={
                  <div className="plugin-row-header">
                    {iconSrc && <img className="plugin-icon" src={iconSrc} alt={plugin.name} />}
                    <button type="button" className="plugin-name plugin-name-button" aria-label={t("查看 {{name}} 的资源", { name: plugin.name })} disabled={isRowPending} onClick={() => setSelectedId(plugin.id)}>{plugin.name}</button>
                    <span className="plugin-version">{plugin.compatibility && !plugin.compatibility.declaredVersion ? t("未声明版本") : `v${plugin.version}`}</span>
                    {plugin.enabled ? (
                      <StatusBadge tone="success" dot>{t("已启用")}</StatusBadge>
                    ) : (
                      <StatusBadge tone="neutral" dot={false}>{t("已停用")}</StatusBadge>
                    )}
                  </div>
                }
                description={<>
                  <span>{plugin.description || t("未提供描述")}</span>
                  {plugin.hookReview && (plugin.hookReview.definitions?.length ?? 0) > 0 && <div className="plugin-hook-status">
                    {t("Hook：{{status}} · {{count}} 项", { status: plugin.hookReview.trusted ? t("已信任") : t("等待审阅"), count: plugin.hookReview.definitions?.length ?? 0 })}
                    {plugin.hookReview.latest && <span>{t(" · 最近执行：{{value}}{{value2}}", { value: (plugin.hookReview.latest.status ?? "completed") === "completed" ? t("已完成") : t("未完成"), value2: plugin.hookReview.latest.errorCode ? t("（{{errorCode}}）", { errorCode: plugin.hookReview.latest.errorCode }) : "" })}</span>}
                  </div>}
                  {Boolean(plugin.compatibility?.issues?.length) && <div className="plugin-hook-status">{t("此插件包含当前版本暂不支持的能力，请查看兼容信息。")}</div>}
                </>}
                action={
                  <div className="plugin-actions-group">
                    {plugin.hookReview && (plugin.hookReview.definitions?.length ?? 0) > 0 && <Button variant="secondary" size="small" disabled={isRowPending} onClick={() => setReview({ plugin, enable: false })}>{t("审阅 Hook")}</Button>}
                    <Toggle
                      checked={plugin.enabled}
                      disabled={isRowPending}
                      label={t("启用或停用 {{name}}", { name: plugin.name })}
                      onChange={(next) => void handleToggle(plugin, next)}
                    />
                    <DropdownMenu
                      trigger="⋯"
                      label={t("{{name}} 选项", { name: plugin.name })}
                      items={[
                        ...(plugin.hookReview?.trusted ? [{ key: "revoke-hooks", label: t("撤销 Hook 信任"), disabled: isRowPending, onClick: () => void revokeHooks(plugin) }] : []),
                        {
                          key: "remove",
                          label: t("移除 Plugin"),
                          icon: <TrashIcon />,
                          danger: true,
                          disabled: isRowPending,
                          onClick: () => setPluginToRemove(plugin),
                        },
                      ]}
                    />
                  </div>
                }
              />
            );
          })
        )}
      </SettingSection>
      {storageReady && <HookSourceSettings sessionId={sessionId} />}
      </div>

      <PluginMarketplaceDialog
        open={marketplaceOpen}
        onClose={() => setMarketplaceOpen(false)}
        onInstall={onInstallBuiltinPlugin}
        onImportLocal={() => void handleImport()}
        onShowToast={onShowToast}
        catalogRevision={plugins.map(plugin => `${plugin.id}:${plugin.version}:${plugin.contentHash}`).join("|")}
        getFallbackFocus={() => importRef.current}
      />

      <PluginDetailDialog
        plugin={selected}
        skills={skills}
        servers={mcpServers}
        pendingAction={pendingAction}
        pendingSkillIds={pendingSkillIds}
        storageReady={storageReady}
        resourceError={resourceError}
        obscured={Boolean(review)}
        onToggleSkill={onToggleSkill}
        onToggleMcp={onToggleMcp}
        onExtensionsChanged={onExtensionsChanged}
        onReviewHooks={() => { if (selected) setReview({ plugin: selected, enable: false }); }}
        onShowToast={onShowToast}
        onClose={() => setSelectedId(undefined)}
        getFallbackFocus={() => importRef.current}
      />

      <ConfirmDialog
        className="plugin-review-dialog"
        open={Boolean(review)} title={review?.enable ? t("启用 {{name}}", { name: review.plugin.name }) : t("审阅 {{name}} 的 Hook", { name: review?.plugin.name ?? "" })}
        description={review && <div className="plugin-hook-review">
          {review.enable && reviewServers.map((server) => <div key={server.serverId}>
            <strong>MCP · {server.serverId}</strong>
            <pre className="plugin-hook-command">{mcpCommandLabel(server)}</pre>
            <p>{t("权限：{{permissionProfile}}{{value}}", { permissionProfile: server.permissionProfile, value: server.envNames.length > 0 ? t("；环境变量：{{envNames}}", { envNames: server.envNames.join(", ") }) : "" })}</p>
          </div>)}
          {reviewHooks && <>
            <p>{review.enable ? t("启用后，插件会在匹配的任务阶段自动执行以下 Hook 命令。") : t("您信任后，插件会在匹配的任务阶段自动执行以下命令。")}</p>
            <p>{t("脚本使用当前任务的工作区和网络权限。脚本还可以读取本插件的安装目录，并写入本插件的私有数据目录。完全访问任务使用{{currentOsUserLabel}}的权限。", { currentOsUserLabel: currentOsUserLabel() })}</p>
            <p>{t("安装目录：")}<code>{review.plugin.hookReview?.installedRoot}</code><br />{t("可写数据目录：")}<code>{review.plugin.hookReview?.dataDirectory}</code></p>
            {review.plugin.hookReview?.definitions?.map((hook) => <div key={hook.key}>
              <strong>{hook.event}{hook.matcher ? ` · ${hook.matcher}` : ""}</strong>
              <pre className="plugin-hook-command">{hookCommandText(hook)}</pre>
            </div>)}
            {!review.enable && review.plugin.hookReview?.latest && <p>{t("最近结果：{{systemMessage}}", { systemMessage: review.plugin.hookReview.latest.systemMessage || review.plugin.hookReview.latest.message || review.plugin.hookReview.latest.errorCode || t("脚本已完成。") })}</p>}
          </>}
          {Boolean(review.plugin.compatibility?.issues?.length) && <div><p>{t("以下能力暂不支持：")}</p><ul>{review.plugin.compatibility?.issues?.map((issue) => <li key={issue}>{compatibilityIssue(issue)}</li>)}</ul></div>}
        </div>}
        confirmLabel={review?.enable ? t("启用") : hookReviewOnly ? t("关闭") : t("信任此版本的 Hook")}
        cancelLabel={t("取消")} isDestructive={Boolean(review && !hookReviewOnly)} busy={reviewBusy}
        onConfirm={() => hookReviewOnly ? setReview(null) : void confirmReview()}
        onCancel={() => { if (!reviewBusy) { setReview(null); } }}
      />

      <ConfirmDialog
        open={Boolean(pluginToRemove)}
        title={t("移除 Plugin “{{name}}”？", { name: pluginToRemove?.name ?? "" })}
        description={
          <div>
            <p>{t("确定要从 Eidos 中移除此 Plugin 吗？")}</p>
            <p className="dialog-note">
              {t("注意：移除后相关 Skill 与 MCP Server 将失效，但历史 Task / Run 的来源记录会被保留。")}
            </p>
          </div>
        }
        confirmLabel={t("移除")}
        cancelLabel={t("取消")}
        isDestructive
        busy={pendingAction?.type === "remove_plugin"}
        onConfirm={() => void confirmRemove()}
        onCancel={() => setPluginToRemove(null)}
      />
    </div>
  );
}
