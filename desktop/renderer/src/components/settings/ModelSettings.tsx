import { QODER_TOKEN_LIMITS } from "../../../../shared/qoder.js";
import { customModelAddressError } from "./custom-model-address.js";
import { useCallback, useEffect, useState } from "react";
import type {
  ModelId,
  ModelListResult,
  ModelOption,
  ModelPresetsResult,
} from "../../contracts.js";
import { Button } from "../Button.js";
import { getProviderName, ProviderLogo } from "../ProviderLogo.js";
import {
  DEFAULT_CUSTOM_CONTEXT_WINDOW_TOKENS,
  DEFAULT_CUSTOM_MAX_OUTPUT_TOKENS,
  emptyCustomSettings,
  ModelDialog,
  type ModelDraft,
} from "./ModelDialog.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { SettingSection } from "../SettingSection.js";
import { SettingRow } from "../SettingRow.js";
import { useModelListReorder } from "./useModelListReorder.js";
import { t } from "../../../../shared/i18n/index.js";

interface ModelSettingsProps {
  modelList?: ModelListResult | undefined;
  modelLoading?: boolean | undefined;
  modelError?: string | undefined;
  storageHealthReady: boolean;
  onModelsChanged: () => Promise<void>;
  onShowToast: (message: string, type: "success" | "info" | "error") => void;
}

const EMPTY_MODELS: ModelOption[] = [];


export function ModelSettings({
  modelList,
  modelLoading,
  modelError,
  storageHealthReady,
  onModelsChanged,
  onShowToast,
}: ModelSettingsProps) {
  const [presets, setPresets] = useState<ModelPresetsResult | undefined>(undefined);
  const [draft, setDraft] = useState<ModelDraft | undefined>(undefined);
  const [modelToDelete, setModelToDelete] = useState<ModelOption | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | undefined>(undefined);

  useEffect(() => {
    let active = true;
    void window.eidosRuntime.listModelPresets().then((result) => {
      if (active) setPresets(result);
    }).catch(() => {
      if (active) onShowToast(t("内置模型目录加载失败"), "error");
    });
    return () => { active = false; };
  }, [onShowToast]);

  const openCreate = () => {
    const provider = presets?.providers[0];
    const model = provider?.models[0];
    if (!provider || !model) return;
    setLocalError(undefined);
    setModelToDelete(undefined);
    setDraft({ provider: provider.id, modelId: model.id, apiKey: "" });
  };

  const openEdit = (model: ModelOption) => {
    setLocalError(undefined);
    setModelToDelete(undefined);
    setDraft({
      originalId: model.id,
      provider: model.custom ? "custom" : model.provider as ModelDraft["provider"],
      modelId: model.modelId ?? model.id,
      ...(model.qoder ? { qoder: { accountRef: "default", contextWindowTokens: 128000, maxOutputTokens: 8192, ...model.qoder } } : {}),
      ...(model.custom ? { custom: { ...model.custom }, originalBaseUrl: model.custom.baseUrl } : {}),
      apiKey: model.apiKey ?? "",
    });
  };
  const openCopy = (model: ModelOption) => {
    if (!model.custom) return;
    setLocalError(undefined);
    setModelToDelete(undefined);
    setDraft({
      provider: "custom",
      modelId: "",
      apiKey: "",
      custom: {
        ...emptyCustomSettings(),
        ...(model.custom.providerId ? { providerId: model.custom.providerId } : {}),
        providerName: model.custom.providerName,
        baseUrl: model.custom.baseUrl,
        ...(model.custom.wireApi ? { wireApi: model.custom.wireApi } : {}),
      },
    });
  };

  async function save() {
    if (!draft || (!draft.custom && !draft.qoder && !draft.apiKey.trim())) {
      setLocalError(t("API Key 必填"));
      return;
    }
    if (draft.custom && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(draft.custom.providerId ?? "")) {
      setLocalError(t("请填写提供商 ID，只能使用字母、数字、点、下划线和短横线，并以字母或数字开头。"));
      return;
    }
    const resolveTokenLimit = (value: number | undefined, defaultValue: number): number => {
      if (value === undefined || value === null || value === 0) {
        return defaultValue;
      }
      return value;
    };

    const resolvedCustom = draft.custom ? {
      ...draft.custom,
      contextWindowTokens: resolveTokenLimit(draft.custom.contextWindowTokens, DEFAULT_CUSTOM_CONTEXT_WINDOW_TOKENS),
      maxOutputTokens: resolveTokenLimit(draft.custom.maxOutputTokens, DEFAULT_CUSTOM_MAX_OUTPUT_TOKENS),
    } : undefined;

    if (resolvedCustom && (!draft.modelId.trim() || !resolvedCustom.baseUrl.trim() || !resolvedCustom.name.trim()
      || !resolvedCustom.providerName.trim() || !Number.isSafeInteger(resolvedCustom.contextWindowTokens) || !Number.isSafeInteger(resolvedCustom.maxOutputTokens)
      || resolvedCustom.contextWindowTokens <= 0 || resolvedCustom.maxOutputTokens <= 0
      || resolvedCustom.contextWindowTokens > 100000000 || resolvedCustom.maxOutputTokens > 100000000)) {
      setLocalError(t("请填写模型 ID、展示名、接口地址和有效的 Token 上限。"));
      return;
    }
    if (resolvedCustom && resolvedCustom.contextWindowTokens <= resolvedCustom.maxOutputTokens) {
      setLocalError(t("上下文窗口必须大于最大输出。"));
      return;
    }
    if (resolvedCustom) {
      const addressError = customModelAddressError(resolvedCustom.baseUrl);
      if (addressError) { setLocalError(addressError); return; }
    }
    const resolvedQoder = draft.qoder ? {
      ...draft.qoder,
      contextWindowTokens: resolveTokenLimit(draft.qoder.contextWindowTokens, 128000),
      maxOutputTokens: resolveTokenLimit(draft.qoder.maxOutputTokens, 8192),
    } : undefined;

    if (resolvedQoder && (!draft.modelId.trim() || !Number.isSafeInteger(resolvedQoder.contextWindowTokens)
        || !Number.isSafeInteger(resolvedQoder.maxOutputTokens))) {
      setLocalError(t("请先登录并选择模型，检查上下文和输出上限。"));
      return;
    }
    if (resolvedQoder && (resolvedQoder.contextWindowTokens < QODER_TOKEN_LIMITS.contextMin
        || resolvedQoder.contextWindowTokens > (resolvedQoder.contextWindowLimit ?? QODER_TOKEN_LIMITS.contextMax))) {
      setLocalError(t("Qoder 上下文窗口必须在 {{contextMin}}～{{contextWindowLimit}} Tokens 之间。", { contextMin: QODER_TOKEN_LIMITS.contextMin, contextWindowLimit: resolvedQoder.contextWindowLimit ?? QODER_TOKEN_LIMITS.contextMax }));
      return;
    }
    if (resolvedQoder && (resolvedQoder.maxOutputTokens < QODER_TOKEN_LIMITS.outputMin
        || resolvedQoder.maxOutputTokens > (resolvedQoder.outputTokenLimit ?? QODER_TOKEN_LIMITS.outputMax))) {
      setLocalError(t("Qoder 最大输出必须在 {{outputMin}}～{{outputTokenLimit}} Tokens 之间。", { outputMin: QODER_TOKEN_LIMITS.outputMin, outputTokenLimit: resolvedQoder.outputTokenLimit ?? QODER_TOKEN_LIMITS.outputMax }));
      return;
    }
    if (resolvedQoder && resolvedQoder.contextWindowTokens <= resolvedQoder.maxOutputTokens) {
      setLocalError(t("上下文窗口必须大于最大输出。"));
      return;
    }
    setBusy(true);
    setLocalError(undefined);
    try {
      const extra = resolvedQoder ? { qoder: resolvedQoder } : resolvedCustom ? { custom: resolvedCustom } : {};
      if (draft.originalId) {
        await window.eidosRuntime.updateModel({
          id: draft.originalId,
          provider: draft.provider,
          modelId: draft.modelId,
          ...extra,
          apiKey: draft.apiKey.trim(),
        });
      } else {
        await window.eidosRuntime.createModel({
          provider: draft.provider,
          modelId: draft.modelId,
          apiKey: draft.apiKey.trim(),
          ...extra,
        });
      }
      await onModelsChanged();
      setDraft(undefined);
      onShowToast(t("模型已保存"), "success");
    } catch {
      onShowToast(t("模型保存失败，请检查配置后重试。"), "error");
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!modelToDelete) return;
    setBusy(true);
    setLocalError(undefined);
    try {
      await window.eidosRuntime.deleteModel(modelToDelete.id);
      await onModelsChanged();
      setModelToDelete(undefined);
      onShowToast(t("模型已删除"), "success");
    } catch {
      onShowToast(t("模型删除失败，请稍后重试。"), "error");
    } finally {
      setBusy(false);
    }
  }

  const commitReorder = useCallback(async (nextOrder: ModelId[]) => {
    setBusy(true);
    setLocalError(undefined);
    try {
      await window.eidosRuntime.reorderModels(nextOrder);
      await onModelsChanged();
      onShowToast(t("模型顺序已保存"), "success");
    } catch {
      onShowToast(t("模型顺序保存失败，请稍后重试。"), "error");
    } finally {
      setBusy(false);
    }
  }, [onModelsChanged, onShowToast]);

  const savedModels = modelList?.models ?? EMPTY_MODELS;
  const reorderAvailable = storageHealthReady && savedModels.length > 1;
  const canReorder = reorderAvailable && !busy;
  const {
    listRef,
    orderedModels,
    grabbedModelId,
    liveAnnouncement,
    setRowRef,
    handleRowPointerDown,
    handleRowLostPointerCapture,
    handleRowKeyDown,
    handleRowBlur,
    handleRowFocus,
  } = useModelListReorder({
    models: savedModels,
    enabled: canReorder,
    onCommitOrder: commitReorder,
  });

  return (
    <div className="settings-panel model-settings-panel">
      <div className="settings-panel-header">
        <h1>{t("模型", { context: "section" })}</h1>
      </div>

      <SettingSection title="">
        <SettingRow
          title={t("本地配置文件")}
          description={t("管理写入 ~/.eidos/models.json")}
          action={
            <Button variant="primary" disabled={!storageHealthReady || !presets || busy} onClick={openCreate}>
              {t("添加模型")}
            </Button>
          }
        />
      </SettingSection>

      <SettingSection title={t("已保存模型")} className="saved-models-section">
        {modelLoading && !orderedModels.length ? (
          <SettingRow title={t("正在加载模型…")} />
        ) : orderedModels.length ? (
          <>
            <ul
              ref={listRef}
              className="saved-model-list"
              aria-label={t("已保存模型")}
            >
              {orderedModels.map((model, index) => {
                const isGrabbed = grabbedModelId === model.id;
                return (
                  <li
                    key={model.id}
                    ref={setRowRef(model.id)}
                    className="setting-row saved-model-row"
                    data-reorderable={canReorder ? "true" : undefined}
                    data-grabbed={isGrabbed ? "true" : undefined}
                    tabIndex={reorderAvailable ? 0 : undefined}
                    aria-label={reorderAvailable ? t("调整 {{name}} 的顺序，当前第 {{index}} 项，共 {{count}} 项", { name: model.name, index: index + 1, count: orderedModels.length }) : undefined}
                    onPointerDown={handleRowPointerDown(model, index)}
                    onLostPointerCapture={handleRowLostPointerCapture}
                    onKeyDown={handleRowKeyDown(model, index)}
                    onBlur={handleRowBlur(model)}
                    onFocus={handleRowFocus}
                  >
                    <div className="setting-row-main">
                      <div className="setting-row-info">
                        <div className="setting-row-title">
                          <div className="saved-model">
                            <ProviderLogo provider={model.provider} icon={model.custom?.icon} className="model-vendor-icon" />
                            <span className="saved-model-copy">
                              <strong>{model.name}</strong>
                              <span>{model.custom ? model.vendor : getProviderName(model.provider)}</span>
                            </span>
                            {canReorder && (
                              <span className="saved-model-kbd-hint" aria-hidden="true">
                                {isGrabbed ? t("↑↓ 移动 · 空格放下 · Esc 取消") : t("空格排序")}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="setting-row-action">
                        <div className="saved-model-actions">
                          {model.custom && (
                            <Button
                              size="small"
                              variant="secondary"
                              aria-label={t("复制 {{name}}", { name: model.name })}
                              disabled={busy}
                              onClick={() => openCopy(model)}
                            >{t("复制")}</Button>
                          )}
                          <Button
                            size="small"
                            variant="secondary"
                            aria-label={t("编辑 {{name}}", { name: model.name })}
                            disabled={busy}
                            onClick={() => openEdit(model)}
                          >{t("编辑")}</Button>
                          <Button
                            size="small"
                            variant="ghost"
                            aria-label={t("删除 {{name}}", { name: model.name })}
                            disabled={busy}
                            onClick={() => {
                              setLocalError(undefined);
                              setModelToDelete(model);
                            }}
                          >{t("删除")}</Button>
                        </div>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="saved-model-sr-live" aria-live="polite" aria-atomic="true">
              {liveAnnouncement}
            </div>
          </>
        ) : (
          <SettingRow title={t("尚未添加模型")} description={t("添加后即可在 Session 的模型选择器中使用。")} />
        )}
      </SettingSection>

      <ModelDialog
        draft={draft}
        presets={presets}
        busy={busy}
        error={localError}
        onChange={setDraft}
        onCatalogUpdated={onModelsChanged}
        onCancel={() => { if (!busy) { setDraft(undefined); setLocalError(undefined); } }}
        onSave={() => void save()}
      />
      <ConfirmDialog
        open={Boolean(modelToDelete)}
        title={t("删除模型 “{{name}}”？", { name: modelToDelete?.name ?? "" })}
        description={t("确定要删除模型 “{{name}}” 吗？删除后该模型将从本地配置中移除，无法在会话中继续使用。", { name: modelToDelete?.name ?? "" })}
        confirmLabel={t("删除")}
        cancelLabel={t("取消")}
        isDestructive
        busy={busy}
        onConfirm={() => void confirmDelete()}
        onCancel={() => {
          if (!busy) {
            setModelToDelete(undefined);
          }
        }}
      />
    </div>
  );
}
