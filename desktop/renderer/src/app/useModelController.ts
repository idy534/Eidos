import { useCallback, useEffect, useRef, useState } from "react";
import type { ModelId, ModelListResult, ModelReasoningSelection } from "../contracts.js";
import { pickDefaultReasoningSelection } from "../model-reasoning.js";
import { userFacingError } from "../session-state.js";

const REASONING_OVERRIDES_KEY = "eidos.modelReasoningOverrides.v1";
const REASONING_SELECTIONS = new Set<ModelReasoningSelection>([
  "none",
  "thinking",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function isReasoningSelection(value: unknown): value is ModelReasoningSelection {
  return typeof value === "string" && REASONING_SELECTIONS.has(value as ModelReasoningSelection);
}

function loadReasoningOverrides(): Record<string, ModelReasoningSelection> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(REASONING_OVERRIDES_KEY) ?? "{}");
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    return Object.fromEntries(
      Object.entries(stored).filter((entry): entry is [string, ModelReasoningSelection] =>
        isReasoningSelection(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

function saveReasoningOverrides(overrides: Record<string, ModelReasoningSelection>): void {
  try {
    window.localStorage.setItem(REASONING_OVERRIDES_KEY, JSON.stringify(overrides));
  } catch {
    // Model preference persistence is non-critical.
  }
}

export interface ModelControllerState {
  list: ModelListResult | undefined;
  selectedModelId: ModelId | undefined;
  reasoningSelection: ModelReasoningSelection | undefined;
  /** The saved or default thinking level of any listed model. */
  reasoningFor(modelId: ModelId | undefined): ModelReasoningSelection | undefined;
  loading: boolean;
  error: string | undefined;
}

export interface ModelControllerActions {
  initialize(list: ModelListResult, currentSessionModelId?: ModelId, defaultModelId?: ModelId): void;
  load(currentSessionModelId?: ModelId, defaultModelId?: ModelId): Promise<void>;
  selectModel(modelId: ModelId): void;
  setReasoningSelection(modelId: ModelId, selection: ModelReasoningSelection | undefined): void;
  clearError(): void;
}

export function resolveSelectedModel(
  list: ModelListResult | undefined,
  currentSessionModelId?: ModelId,
  currentSelectedModelId?: ModelId,
  defaultModelId?: ModelId,
): { selectedModelId: ModelId | undefined } {
  const ids = new Set(list?.models.map((model) => model.id) ?? []);
  if (currentSessionModelId && ids.has(currentSessionModelId)) {
    return { selectedModelId: currentSessionModelId };
  }
  if (defaultModelId && ids.has(defaultModelId)) {
    return { selectedModelId: defaultModelId };
  }
  if (currentSelectedModelId && ids.has(currentSelectedModelId)) {
    return { selectedModelId: currentSelectedModelId };
  }
  return { selectedModelId: list?.models[0]?.id };
}

export function useModelController(): [ModelControllerState, ModelControllerActions] {
  const [list, setList] = useState<ModelListResult | undefined>(undefined);
  const [selectedModelId, setSelectedModelId] = useState<ModelId | undefined>(undefined);
  const [reasoningOverrides, setReasoningOverrides] = useState(loadReasoningOverrides);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const selectedRef = useRef<ModelId | undefined>(undefined);
  const listRef = useRef<ModelListResult | undefined>(undefined);
  selectedRef.current = selectedModelId;
  listRef.current = list;

  useEffect(() => {
    saveReasoningOverrides(reasoningOverrides);
  }, [reasoningOverrides]);

  const applyList = useCallback((next: ModelListResult, sessionModelId?: ModelId, defaultModelId?: ModelId) => {
    setList(next);
    const resolved = resolveSelectedModel(next, sessionModelId, selectedRef.current, defaultModelId);
    setSelectedModelId(resolved.selectedModelId);
    selectedRef.current = resolved.selectedModelId;
    setError(undefined);
  }, []);

  const initialize = useCallback((next: ModelListResult, sessionModelId?: ModelId, defaultModelId?: ModelId) => {
    setList(next);
    const resolved = resolveSelectedModel(next, sessionModelId, selectedRef.current, defaultModelId);
    setSelectedModelId(resolved.selectedModelId);
    selectedRef.current = resolved.selectedModelId;
    setError(undefined);
  }, []);

  const load = useCallback(async (sessionModelId?: ModelId, defaultModelId?: ModelId) => {
    setLoading(true);
    setError(undefined);
    try {
      applyList(await window.eidosRuntime.listModels(), sessionModelId, defaultModelId);
    } catch (cause) {
      setError(userFacingError(cause));
    } finally {
      setLoading(false);
    }
  }, [applyList]);

  const selectModel = useCallback((modelId: ModelId) => {
    if (!listRef.current?.models.some((model) => model.id === modelId)) {
      setError(`Model ${modelId} is not configured`);
      return;
    }
    setSelectedModelId(modelId);
    selectedRef.current = modelId;
    setError(undefined);
  }, []);

  const setReasoningSelection = useCallback((modelId: ModelId, selection: ModelReasoningSelection | undefined) => {
    const model = listRef.current?.models.find((candidate) => candidate.id === modelId);
    const reasoning = model?.reasoning;
    if (!reasoning || (selection !== undefined && !reasoning.selections.includes(selection))) return;
    setReasoningOverrides((previous) => {
      if (selection === undefined || selection === reasoning.defaultSelection) {
        if (previous[modelId] === undefined) return previous;
        const next = { ...previous };
        delete next[modelId];
        return next;
      }
      return { ...previous, [modelId]: selection };
    });
  }, []);

  const reasoningFor = (modelId: ModelId | undefined): ModelReasoningSelection | undefined => {
    const reasoning = list?.models.find((model) => model.id === modelId)?.reasoning;
    if (!modelId || !reasoning) return undefined;
    const saved = reasoningOverrides[modelId];
    if (saved && reasoning.selections.includes(saved)) return saved;
    return reasoning.defaultSelection && reasoning.selections.includes(reasoning.defaultSelection)
      ? reasoning.defaultSelection
      : pickDefaultReasoningSelection(reasoning.selections);
  };

  return [
    { list, selectedModelId, reasoningSelection: reasoningFor(selectedModelId), reasoningFor, loading, error },
    {
      initialize,
      load,
      selectModel,
      setReasoningSelection,
      clearError: useCallback(() => setError(undefined), []),
    },
  ];
}
