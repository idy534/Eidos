import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentCatalogItem, AgentDefinition, AgentDefinitionDocument } from "../../../../shared/collaboration.generated.js";
import type { ModelOption } from "../../contracts.js";
import { formatAgentModelDisplay } from "../AgentPanel.js";
import { AgentEditorDialog, AgentRoleIcon, agentRoleLabels } from "./AgentEditorDialog.js";
import { Button } from "../Button.js";
import { DropdownMenu } from "../DropdownMenu.js";
import { FieldError } from "../FieldError.js";
import { getProviderName, ProviderLogo } from "../ProviderLogo.js";
import { Toggle } from "../Toggle.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { EmptyState } from "../EmptyState.js";
import { SearchInput } from "../SearchInput.js";
import { SettingSection } from "./SettingSection.js";

import { userFacingError } from "../../session-state.js";
import { CopyIcon, TrashIcon } from "../MenuIcons.js";
import { t } from "../../../../shared/i18n/index.js";

type Editor = { document?: AgentDefinitionDocument; initialDefinition?: AgentDefinition };

const builtinDescriptions: Record<string, string> = {
  get default() { return t("继承父任务的模型与执行上下文，承担通用型任务调度与执行。"); },
  get explorer() { return t("专注于只读探索、源码搜索与证据收集。"); },
  get worker() { return t("负责范围明确的实现、修复与验证。"); },
  get verifier() { return t("依据证据核对结论与改动，给出接受或退回的理由。"); },
};

export function AgentSettings({ ready, onCountChange, onShowToast }: {
  ready: boolean;
  onCountChange?(count: number): void;
  onShowToast(message: string, type: "success" | "info" | "error"): void;
}) {
  const [agents, setAgents] = useState<AgentCatalogItem[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [removing, setRemoving] = useState<AgentDefinitionDocument>();
  const searchRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    if (ready && typeof window.eidosRuntime?.listModels === "function") {
      void window.eidosRuntime.listModels().then(
        (result) => {
          if (active && result.models) setModels(result.models);
        },
        () => {},
      );
    }
    return () => { active = false; };
  }, [ready]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await window.eidosRuntime.listAgentTypes();
      if (!mounted.current) return;
      setAgents(result.agents ?? []);
      onCountChange?.(result.agents?.length ?? 0);
      if (result.error) {
        setError(result.error);
        onShowToast(result.error, "error");
      } else {
        setError(undefined);
      }
    } catch (cause) {
      if (mounted.current) {
        const msg = userFacingError(cause);
        setError(msg);
        onShowToast(msg, "error");
      }
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [onCountChange]);

  useEffect(() => {
    if (ready) void load();
    else setLoading(false);
  }, [ready, load]);

  async function action(run: () => Promise<void>) {
    setError(undefined);
    setBusy(true);
    try {
      await run();
    } catch (cause) {
      if (mounted.current) setError(userFacingError(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function read(agent: AgentCatalogItem, next: (document: AgentDefinitionDocument) => void) {
    void action(async () => {
      const document = await window.eidosRuntime.readAgentDefinition(agent.source);
      if (mounted.current) next(document);
    });
  }

  const needle = query.trim().toLocaleLowerCase();
  const visible = agents.filter((agent) =>
    `${agent.name} ${agent.description}`.toLocaleLowerCase().includes(needle),
  );

  return (
    <div className="settings-panel agent-settings">
      <div inert={Boolean(editor || removing)}>
        <header className="settings-panel-header header-title-with-stats">
          <div>
            <h1>{t("智能体")}</h1>
            <p className="settings-panel-subtitle">{t("定义子任务的模型与工作方式。")}</p>
          </div>
          <Button variant="primary" disabled={!ready || busy} onClick={() => setEditor({})}>
            {t("+ 创建智能体")}
          </Button>
        </header>

        <div className="agent-settings__toolbar">
          <SearchInput
            className="agent-settings__search-box"
            ariaLabel={t("搜索智能体")}
            placeholder={t("搜索智能体名称或用途…")}
            value={query}
            onChange={setQuery}
          />
          <Button
            variant="secondary"
            size="small"
            disabled={!ready || loading || busy}
            onClick={() => void load()}
          >
            {t("刷新")}
          </Button>
        </div>

        {!ready && <FieldError>{t("Runtime 尚未就绪。")}</FieldError>}
        {loading && <p role="status" className="agent-settings__loading">{t("正在读取智能体…")}</p>}

        {/* 自定义智能体列表 */}
        {visible.length > 0 && (
          <SettingSection title="" className="agent-section">
            <div className="agent-settings__list" aria-label={t("自定义智能体")}>
              {visible.map((agent) => {
                const role = agent.baseRole ?? "default";
                const unavailable = Boolean(agent.enabled && !agent.available);
                const modelDisplay = agent.modelId
                  ? formatAgentModelDisplay(agent.providerId, agent.modelId, models)
                  : undefined;
                return (
                  <article className={`agent-row${agent.enabled ? "" : " agent-row--off"}`} key={agent.source}>
                    <div className="agent-role-avatar" aria-hidden="true">
                      <AgentRoleIcon role={role} size={18} />
                    </div>

                    <div className="agent-row-content">
                      <div className="agent-row-header-line">
                        <h2 className="agent-name">{agent.name}</h2>
                        <span className="agent-role-tag">{role}</span>
                        {unavailable && (
                          <span className="status-badge status-badge--danger">
                            <span className="status-badge-dot" />
                            {agent.reason ?? t("不可用")}
                          </span>
                        )}
                      </div>

                      <p className="agent-desc">{agent.description || t("配置尚未提供有效的用途说明。")}</p>

                      {(agent.modelId || agent.definitionVersion) && (
                        <div className="agent-row-meta">
                          {agent.modelId && (
                            <span className="agent-meta-model" title={modelDisplay?.fullDisplay}>
                              {agent.providerId ? (
                                <ProviderLogo provider={agent.providerId} icon={modelDisplay?.icon} className="agent-provider-logo" />
                              ) : null}
                              {modelDisplay
                                ? modelDisplay.fullDisplay
                                : `${agent.providerId ? `${getProviderName(agent.providerId)} / ` : ""}${agent.modelId}`}
                            </span>
                          )}
                          {agent.definitionVersion && (
                            <span className="agent-meta-source" title={agent.source}>
                              ~/{agent.source.split(/[\\/]/).filter(Boolean).slice(-2).join("/")}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="agent-row-actions">
                      <Toggle
                        label={t("启用 {{name}}", { name: agent.name })}
                        checked={agent.enabled ?? false}
                        disabled={!ready || busy || !agent.definitionVersion}
                        onChange={(enabled) => void action(async () => {
                          const current = await window.eidosRuntime.readAgentDefinition(agent.source);
                          await window.eidosRuntime.saveAgentDefinition({
                            source: current.source,
                            expectedVersion: current.version,
                            definition: { ...current.definition, enabled },
                          });
                          await load();
                        })}
                      />
                      <Button
                        variant="secondary"
                        size="small"
                        disabled={!ready || busy || !agent.definitionVersion}
                        onClick={() => read(agent, (document) => setEditor({ document }))}
                      >
                        {t("编辑")}
                      </Button>
                      <AgentActionMenu
                        agent={agent}
                        busy={busy}
                        onCopy={() => read(agent, (document) => setEditor({
                          initialDefinition: {
                            ...document.definition,
                            enabled: true,
                            name: `${document.definition.name.slice(0, 59)}-copy`,
                          },
                        }))}
                        onDelete={() => read(agent, setRemoving)}
                      />
                    </div>
                  </article>
                );
              })}
            </div>
          </SettingSection>
        )}

        {!loading && ready && !visible.length && (
          <EmptyState
            title={needle ? t("没有匹配的智能体") : t("还没有自定义智能体")}
            description={
              needle
                ? t("请尝试其他名称或关键词。")
                : t("你可以创建智能体，也可以继续通过 TOML 文件手动配置。")
            }
          />
        )}

        {/* 内置智能体模板 */}
        <details className="agent-builtin">
          <summary className="agent-builtin-summary">
            <svg
              className="agent-builtin-chevron"
              viewBox="0 0 16 16"
              width="12"
              height="12"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m6 4 4 4-4 4" />
            </svg>
            {t("内置智能体 ·")} {Object.keys(agentRoleLabels).length}
          </summary>
          <div className="setting-section-content agent-builtin-list">
            {Object.entries(agentRoleLabels).map(([role, label]) => (
              <article className="agent-row" key={role}>
                <div className="agent-role-avatar" aria-hidden="true">
                  <AgentRoleIcon role={role} size={18} />
                </div>
                <div className="agent-row-content">
                  <div className="agent-row-header-line">
                    <h2 className="agent-name">{label}</h2>
                    <span className="agent-role-tag">{role}</span>
                  </div>
                  <p className="agent-desc">{builtinDescriptions[role] ?? label}</p>
                </div>
                <div className="agent-row-actions">
                  <Button
                    variant="secondary"
                    size="small"
                    disabled={!ready || busy}
                    onClick={() => setEditor({
                      initialDefinition: {
                        schemaVersion: 1,
                        name: `${role}-custom`,
                        description: label,
                        baseRole: role as NonNullable<AgentDefinition["baseRole"]>,
                        enabled: true,
                        instructions: t("你需要完成父任务分配的工作，并报告结果、证据和未完成事项。"),
                      },
                    })}
                  >
                    {t("复制")}
                  </Button>
                </div>
              </article>
            ))}
          </div>
        </details>
      </div>

      {editor && (
        <AgentEditorDialog
          {...editor}
          onClose={() => {
            setEditor(undefined);
            requestAnimationFrame(() => searchRef.current?.focus());
          }}
          onSaved={() => {
            setEditor(undefined);
            requestAnimationFrame(() => searchRef.current?.focus());
            onShowToast(t("智能体已保存，将用于后续新任务。"), "success");
            void load();
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(removing)}
        title={t("删除智能体“{{name}}”？", { name: removing?.definition.name ?? "" })}
        description={t("删除后，新任务将无法选择该智能体。已经开始的任务会继续使用保存的定义。")}
        confirmLabel={t("删除")}
        isDestructive
        busy={busy}
        error={error}
        getFallbackFocus={() => searchRef.current}
        onCancel={() => {
          setRemoving(undefined);
          setError(undefined);
        }}
        onConfirm={() => {
          if (removing) {
            void action(async () => {
              await window.eidosRuntime.removeAgentDefinition({
                source: removing.source,
                expectedVersion: removing.version,
              });
              setRemoving(undefined);
              await load();
              onShowToast(t("智能体已删除。"), "success");
            });
          }
        }}
      />
    </div>
  );
}

interface AgentActionMenuProps {
  agent: AgentCatalogItem;
  busy: boolean;
  onCopy: () => void;
  onDelete: () => void;
}

function AgentActionMenu({ agent, busy, onCopy, onDelete }: AgentActionMenuProps) {
  return (
    <DropdownMenu
      trigger="⋯"
      className="agent-settings__more"
      triggerClassName="agent-more-trigger"
      triggerAriaLabel={t("{{name}} 的更多操作", { name: agent.name })}
      label={t("{{name}} 选项", { name: agent.name })}
      items={[
        {
          key: "copy",
          label: t("复制为新智能体"),
          icon: <CopyIcon />,
          disabled: busy || !agent.definitionVersion,
          onClick: onCopy,
        },
        {
          key: "delete",
          label: t("删除"),
          icon: <TrashIcon />,
          danger: true,
          disabled: busy || !agent.definitionVersion,
          onClick: onDelete,
        },
      ]}
    />
  );
}
