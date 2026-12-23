import { useCallback, useState } from "react";
import type { ModelId } from "../contracts.js";
import type { ModelControllerState } from "./useModelController.js";

export const PERSONAL_MODEL_KEY = "eidos.personalModel";

function savedModel(): ModelId | undefined {
  try {
    return window.localStorage.getItem(PERSONAL_MODEL_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The assistant's own model. The shared selection follows whichever session is open, and the assistant
 * only sees and answers earlier messages with the model that wrote them.
 */
export function usePersonalModel(shared: ModelControllerState) {
  const [own, setOwn] = useState(savedModel);
  const listed = shared.list?.models.some((model) => model.id === own);
  const selectedModelId = listed ? own : shared.selectedModelId;
  const select = useCallback((modelId: ModelId) => {
    setOwn(modelId);
    try {
      window.localStorage.setItem(PERSONAL_MODEL_KEY, modelId);
    } catch {
      // Model preference persistence is non-critical.
    }
  }, []);
  return {
    list: shared.list,
    loading: shared.loading,
    selectedModelId,
    reasoningSelection: shared.reasoningFor(selectedModelId),
    select,
    /** The first message fixes the model it was sent with. */
    keep: () => {
      if (selectedModelId && selectedModelId !== own) select(selectedModelId);
    },
  };
}
