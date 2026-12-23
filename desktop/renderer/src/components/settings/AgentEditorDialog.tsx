import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentDefinition, AgentDefinitionDocument, AgentModelSelection } from "../../../../shared/collaboration.generated.js";
import type { ModelOption } from "../../contracts.js";
import { Button } from "../Button.js";
import { FieldError } from "../FieldError.js";
import { ToastContainer } from "../ToastContainer.js";
import { Tooltip } from "../Tooltip.js";
import { ModelSelector } from "../ModelSelector.js";
import { useDialogFocusLifecycle } from "../useDialogFocusLifecycle.js";
import { userFacingError } from "../../session-state.js";
import { MarkdownEditor } from "../MarkdownEditor.js";
import { Select } from "../Select.js";
import { t } from "../../../../shared/i18n/index.js";

export const agentRoleLabels: Record<string, string> = { get default() { return t("通用"); }, get explorer() { return t("调查"); }, get worker() { return t("工作"); }, get verifier() { return t("核查"); } };
const emptyDefinition: AgentDefinition = { schemaVersion: 1, name: "", description: "", instructions: "", baseRole: "default", enabled: true };
const reasoningLabels = { get none() { return t("关闭思考"); }, get thinking() { return t("开启思考"); }, get low() { return t("低"); }, get medium() { return t("中"); }, get high() { return t("高"); }, get xhigh() { return t("超高"); }, get max() { return t("最高"); } };

export function AgentRoleIcon({ role, size = 18 }: { role: string; size?: number }) {
  if (role === "worker") {
    return (
      <svg viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m6 7-4 3 4 3" />
        <path d="m14 7 4 3-4 3" />
        <path d="m11 5-2 10" />
      </svg>
    );
  }
  if (role === "verifier") {
    return (
      <svg viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10 2.5 16 5v4.5c0 3.8-2.6 6.6-6 8-3.4-1.4-6-4.2-6-8V5l6-2.5Z" />
        <path d="m7.2 10.2 2 2 3.8-4" />
      </svg>
    );
  }
  if (role === "explorer") {
    return (
      <svg viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" />
        <polygon points="13.5,6.5 11.5,11.5 6.5,13.5 8.5,8.5" fill="currentColor" fillOpacity="0.25" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="5" width="13" height="11" rx="3" />
      <circle cx="7.5" cy="10.5" r="1.2" fill="currentColor" />
      <circle cx="12.5" cy="10.5" r="1.2" fill="currentColor" />
      <path d="M10 2v3" />
    </svg>
  );
}

export function AgentEditorDialog({ document: original, initialDefinition, referenceAfterSave = false, onSaved, onClose }: {
  document?: AgentDefinitionDocument | undefined;
  initialDefinition?: AgentDefinition | undefined;
  referenceAfterSave?: boolean;
  onSaved(document: AgentDefinitionDocument): void;
  onClose(): void;
}) {
  const [draft, setDraft] = useState<AgentDefinition>(() => original?.definition ?? initialDefinition ?? emptyDefinition);
  const [configured, setConfigured] = useState(Boolean(draft.model?.configId || draft.model?.providerId));
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelLoading, setModelLoading] = useState(true);
  const [modelError, setModelError] = useState<string>();
  const [error, setError] = useState<string>();
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expandedMd, setExpandedMd] = useState(false);
  const [viewMode, setViewMode] = useState<"edit" | "preview">("edit");
  const nameRef = useRef<HTMLInputElement>(null);
  const instructionsRef = useRef<HTMLTextAreaElement>(null);
  const dialogRef = useRef<HTMLFormElement>(null);
  const titleId = useId();
  useDialogFocusLifecycle({ open: true, initialFocusRef: nameRef });

  useEffect(() => {
    let active = true;
    void window.eidosRuntime.listModels().then((result) => {
      if (active) { setModels(result.models); setModelLoading(false); }
    }, (cause) => { if (active) { setModelError(userFacingError(cause)); setModelLoading(false); } });
    return () => { active = false; };
  }, []);

  const selection = draft.model;
  const selectableModels = models.filter((model) => model.supportsToolCall);
  const model = selectableModels.find((model) => model.id === selection?.configId && model.provider === selection?.providerId);
  const nameError = !/^[a-z][a-z0-9_-]{0,63}$/.test(draft.name) ? t("名称需要以小写字母开头，并且只包含小写字母、数字、下划线或连字符。")
    : Object.hasOwn(agentRoleLabels, draft.name) ? t("名称不能与内置智能体重复。")
    : undefined;
  const descriptionError = !draft.description.trim() ? t("请填写用途说明。") : undefined;
  const instructionsError = !draft.instructions.trim() ? t("请填写智能体指令。")
    : new TextEncoder().encode(draft.instructions).length > 48 * 1024 ? t("指令超过 48 KiB，请缩短内容。") : undefined;
  const modelValidationError = configured && (!model || !model.supportsToolCall) ? t("请选择已配置且支持工具调用的模型。")
    : configured && selection?.reasoningSelection && !model?.reasoning?.selections.includes(selection.reasoningSelection) ? t("所选模型不支持这个思考档位，请重新选择。") : undefined;

  function chooseModel(configId: string) {
    const chosen = selectableModels.find((option) => option.id === configId);
    setDraft((previous) => ({ ...previous, model: chosen ? { providerId: chosen.provider, configId: chosen.id } : {} }));
  }

  function updateReasoning(value: string) {
    const next = { ...selection };
    if (value) next.reasoningSelection = value as NonNullable<AgentModelSelection["reasoningSelection"]>;
    else delete next.reasoningSelection;
    setDraft({ ...draft, model: configured || value ? next : null });
  }

  async function save() {
    if (busy) return;
    setAttempted(true); setError(undefined);
    if (instructionsError && viewMode === "preview") {
      setViewMode("edit");
    }
    if (nameError || descriptionError || instructionsError || modelValidationError) return;
    setBusy(true);
    try {
      const saved = await window.eidosRuntime.saveAgentDefinition({ definition: draft,
        ...(original ? { source: original.source, expectedVersion: original.version } : {}) });
      onSaved(saved);
    } catch (cause) { setError(userFacingError(cause)); }
    finally { setBusy(false); }
  }

  return createPortal(
    <>
      <div className="modal-backdrop agent-editor-backdrop" aria-hidden={expandedMd}>
        <form
          ref={dialogRef}
          noValidate
          className="modal-dialog agent-editor"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); void save(); }}
          onKeyDown={(event) => {
            if (expandedMd) return;
            if (event.key === "Escape") {
              event.stopPropagation();
              if (!busy) onClose();
            }
          if (event.key !== "Tab") return;
          const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex='0']") ?? [])
            .filter((element) => element.parentElement?.tagName !== "SELECT");
          const panel = (event.target as HTMLElement).closest?.(".model-selector__panel");
          if (panel) {
            // Tab stops only: the model radio Tab lands on (the checked one, or the first when the saved model is
            // gone and none is checked) and the chosen 思考强度 segment.
            const radios = Array.from(panel.querySelectorAll<HTMLInputElement>("input[type='radio']:not([disabled])"));
            const modelStop = radios.find((radio) => radio.checked) ?? radios[0];
            const items = Array.from(panel.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])"))
              .filter((element) => element.getAttribute("tabindex") !== "-1"
                && !(element instanceof HTMLInputElement && element.type === "radio" && element !== modelStop));
            const trigger = dialogRef.current?.querySelector<HTMLButtonElement>(".model-selector__trigger");
            if (event.shiftKey && (document.activeElement === items[0] || document.activeElement?.getAttribute("tabindex") === "-1")) {
              event.preventDefault(); trigger?.focus();
            } else if (!event.shiftKey && document.activeElement === items.at(-1)) {
              event.preventDefault(); (instructionsRef.current ?? controls[controls.indexOf(trigger!) + 1])?.focus();
            }
            return;
          }
          const first = controls[0]; const last = controls.at(-1);
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }}
      >
        <header className="modal-header agent-editor-header">
          <div className="agent-editor-header__icon" aria-hidden="true">
            <AgentRoleIcon role={draft.baseRole ?? "default"} size={22} />
          </div>
          <div className="agent-editor-header__text">
            <h2 id={titleId}>{original ? t("编辑智能体") : t("创建智能体")}</h2>
            <p className="modal-subtitle">{t("设置智能体的职责、基础角色、模型与执行指令。")}</p>
          </div>
        </header>

        <div className="modal-body agent-editor__body">
          {error && (
            <ToastContainer
              toasts={[{ id: `agent-editor-error-${error}`, message: error, type: "error", duration: 4000 }]}
            />
          )}
          <fieldset disabled={busy} className="agent-editor__fieldset">
            {/* 紧凑基本配置区块 */}
            <div className="agent-editor__section agent-editor__section--compact">
              <div className="agent-editor__grid-row">
                {/* 名称 */}
                <label className="agent-editor__field agent-editor__field--flex-grow">
                  <span className="agent-editor__label-row">
                    <span className="agent-editor__label-title">{t("名称")} <span className="field-required" aria-hidden="true">*</span></span>
                  </span>
                  <div className="agent-editor__input-affix">
                    <span className="agent-editor__affix-text" aria-hidden="true">@</span>
                    <input
                      ref={nameRef}
                      aria-label={t("名称")}
                      required
                      maxLength={64}
                      value={draft.name}
                      readOnly={Boolean(original)}
                      placeholder={t("例如 luna-work")}
                      className="agent-editor__text-input"
                      onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                    />
                  </div>
                  {attempted && <FieldError error={nameError} inline />}
                </label>

                {/* 基础角色 */}
                <label className="agent-editor__field agent-editor__field--role">
                  <span className="agent-editor__label-row">
                    <span className="agent-editor__label-title">{t("基础角色")}</span>
                  </span>
                  <div className="model-select-control model-select-control--with-prefix agent-role-select-control">
                    <span className="model-select-control__prefix" aria-hidden="true">
                      <AgentRoleIcon role={draft.baseRole ?? "default"} size={16} />
                    </span>
                    <Select
                      aria-label={t("基础角色")}
                      value={draft.baseRole ?? "default"}
                      onChange={(event) => setDraft({ ...draft, baseRole: event.target.value as NonNullable<AgentDefinition["baseRole"]> })}
                    >
                      {Object.entries(agentRoleLabels).map(([value, label]) => (
                        <option value={value} key={value}>{t("{{label}}（{{value}}）", { label, value })}</option>
                      ))}
                    </Select>
                    <span className="model-select-control__chevron" aria-hidden="true">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </span>
                  </div>
                </label>
              </div>

              {/* 用途说明 */}
              <label className="agent-editor__field">
                <span className="agent-editor__label-row">
                  <span className="agent-editor__label-title">{t("用途说明")} <span className="field-required" aria-hidden="true">*</span></span>
                </span>
                <input
                  aria-label={t("用途说明")}
                  required
                  maxLength={1000}
                  value={draft.description}
                  placeholder={t("说明父任务在什么情况下使用它，例如：负责定向代码实现与验证")}
                  className="agent-editor__text-input"
                  onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                />
                {attempted && <FieldError error={descriptionError} inline />}
              </label>

              {/* 模型选择 */}
              <div className="agent-editor__model-selection-group">
                <div className="agent-editor__model-mode-row">
                  <span className="agent-editor__label-title">{t("模型选择")}</span>
                  <div className="agent-editor__model-controls">
                    <div className="agent-editor__segmented-bar" role="group" aria-label={t("模型选择")}>
                      <label className={`agent-editor__segment ${!configured ? "agent-editor__segment--active" : ""}`}>
                        <input
                          type="radio"
                          name={`${titleId}-model`}
                          aria-label={t("继承父任务")}
                          checked={!configured}
                          onChange={() => { setConfigured(false); setDraft({ ...draft, model: null }); }}
                          className="agent-editor__segment-input"
                        />
                        <span className="agent-editor__segment-pill">
                          {t("继承父任务")}
                        </span>
                      </label>
                      <label className={`agent-editor__segment ${configured ? "agent-editor__segment--active" : ""}`}>
                        <input
                          type="radio"
                          name={`${titleId}-model`}
                          aria-label={t("指定")}
                          checked={configured}
                          onChange={() => { setConfigured(true); chooseModel(selectableModels[0]?.id ?? ""); }}
                          className="agent-editor__segment-input"
                        />
                        <span className="agent-editor__segment-pill">
                          {t("指定")}
                        </span>
                      </label>
                    </div>

                    <div
                      className={`agent-editor__model-animator ${configured ? "agent-editor__model-animator--open" : ""}`}
                      aria-hidden={!configured}
                    >
                      <div className="agent-editor__model-animator-inner">
                        <ModelSelector
                          models={selectableModels}
                          selectedModelId={model?.id}
                          selection={selection?.reasoningSelection ?? undefined}
                          disabled={!configured || busy || modelLoading}
                          onModelChange={chooseModel}
                          onChange={(value) => updateReasoning(value ?? "")}
                        />
                      </div>
                    </div>
                  </div>
                </div>

                {configured && selection?.configId && !model && (
                  <FieldError as="small">{t("已保存的模型配置不可用或提供商不匹配，请重新选择。")}</FieldError>
                )}
                {configured && selection?.reasoningSelection && (
                  <div className="agent-editor__reasoning-action">
                    <Button variant="ghost" size="small" onClick={() => updateReasoning("")}>
                      {t("使用模型默认思考设置")}
                    </Button>
                  </div>
                )}

                {!configured && selection?.reasoningSelection && (
                  <p className="agent-editor__hint">
                    {t("当前配置继承父任务模型，并单独指定思考强度：{{effort}}。", { effort: reasoningLabels[selection.reasoningSelection] })}
                    <Button variant="ghost" size="small" onClick={() => updateReasoning("")}>{t("一并继承思考设置")}</Button>
                  </p>
                )}
                {modelLoading && <p role="status" className="agent-editor__status-hint">{t("正在读取模型配置…")}</p>}
                <FieldError error={modelError} />
                {attempted && <FieldError error={modelValidationError} />}
                {!modelLoading && !models.length && <p className="agent-editor__hint">{t("你还没有配置模型。智能体可以先继承父任务模型。")}</p>}
              </div>
            </div>

            {/* Agent.md 格式指令区块 */}
            <div className="agent-editor__section agent-editor__section--instructions">
              <MarkdownEditor
                title="Agent.md"
                titleCodeStyle
                required
                ariaLabel="Agent.md"
                maxLength={49152}
                rows={9}
                value={draft.instructions}
                placeholder={t("# 角色定位\n你负责范围明确的实现、修复与验证。\n\n## 工作约束\n- 先探索并理解已有代码架构\n- 每次改动保持定向测试覆盖\n- 报告关键证据与改动点")}
                onChange={(instructions) => setDraft((previous) => ({ ...previous, instructions }))}
                viewMode={viewMode}
                onViewModeChange={setViewMode}
                onExpandChange={setExpandedMd}
                textareaRef={instructionsRef}
                error={attempted ? instructionsError : undefined}
                emptyPreviewText={t("暂无内容，请切换至「源码」编写 Markdown 格式的 Agent 指令。")}
              />
            </div>
          </fieldset>
        </div>

        <footer className="modal-footer agent-editor__footer">
          <Button variant="ghost" disabled={busy} onClick={onClose}>{t("取消")}</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? t("正在保存…") : original ? t("保存修改") : referenceAfterSave ? t("创建并引用") : t("创建智能体")}
          </Button>
        </footer>
      </form>
    </div>
  </>, document.body,
  );
}
