import type { ModelReasoningSelection } from "./contracts.js";
import { t } from "../../shared/i18n/index.js";

export const REASONING_SELECTION_ORDER: readonly ModelReasoningSelection[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "thinking",
];

export const CUSTOM_REASONING_EFFORTS: readonly ModelReasoningSelection[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const DEFAULT_REASONING_SELECTION_PRIORITY: readonly ModelReasoningSelection[] = [
  "medium",
  "high",
  "low",
  "thinking",
  "xhigh",
  "max",
  "none",
];

export const REASONING_SELECTION_LABELS: Record<ModelReasoningSelection, string> = {
  get none() { return t("关闭思考"); },
  get thinking() { return t("启用思考"); },
  get low() { return t("低"); },
  get medium() { return t("中"); },
  get high() { return t("高"); },
  get xhigh() { return t("超高"); },
  get max() { return t("最高"); },
};

export function sortReasoningSelections(
  selections: readonly ModelReasoningSelection[],
): ModelReasoningSelection[] {
  const available = new Set(selections);
  return REASONING_SELECTION_ORDER.filter((selection) => available.has(selection));
}

export function pickDefaultReasoningSelection(
  selections: readonly ModelReasoningSelection[],
): ModelReasoningSelection {
  const available = new Set(selections);
  for (const candidate of DEFAULT_REASONING_SELECTION_PRIORITY) {
    if (available.has(candidate)) return candidate;
  }
  return selections[0] ?? "none";
}
