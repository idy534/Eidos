import { useId } from "react";
import type { CustomModelSettings } from "../../../../shared/custom-models.js";
import type { ModelReasoningSelection } from "../../contracts.js";
import {
  CUSTOM_REASONING_EFFORTS,
  pickDefaultReasoningSelection,
  REASONING_SELECTION_LABELS,
} from "../../model-reasoning.js";
import { Select } from "../Select.js";
import { t } from "../../../../shared/i18n/index.js";

function customLabel(value: ModelReasoningSelection): string {
  if (value === "none") return t("关闭", { context: "off" });
  return value === "thinking" ? t("开启") : REASONING_SELECTION_LABELS[value];
}

interface Props { custom: CustomModelSettings; busy: boolean; onChange: (value: CustomModelSettings) => void; }

export function CustomReasoningFields({ custom, busy, onChange }: Props) {
  const titleId = useId();
  const reasoning = custom.reasoning;
  const selected = CUSTOM_REASONING_EFFORTS.filter((value) => reasoning?.selections.includes(value));
  const currentDefault = reasoning?.defaultSelection && (selected.includes(reasoning.defaultSelection) || reasoning.defaultSelection === "thinking")
    ? reasoning.defaultSelection
    : selected.length > 0
      ? pickDefaultReasoningSelection(selected)
      : undefined;

  const commit = (selections: ModelReasoningSelection[], nextDefault: ModelReasoningSelection) => {
    const nextSelections = selections.includes("thinking") || nextDefault !== "thinking"
      ? selections
      : [...selections, "thinking" as const];
    onChange({
      ...custom,
      reasoningFormat: "openai",
      reasoningControl: "configured",
      reasoning: { selections: nextSelections, defaultSelection: nextDefault },
    });
  };

  return <div className="custom-model-reasoning">
    <div className="custom-model-section-heading"><strong>{t("思考设置")}</strong></div>
    <div className="custom-model-efforts-head">
      <span id={titleId} className="custom-model-efforts-title">{t("支持的思考强度")}</span>
      {selected.length > 0 && currentDefault && (
        <label className="custom-model-default"><span>{t("默认思考强度")}</span><Select aria-label={t("默认思考强度")} value={currentDefault} disabled={busy}
          onChange={(event) => {
            commit(selected, event.target.value as ModelReasoningSelection);
          }}>
          {selected.map((value) => <option key={value} value={value}>{customLabel(value)}</option>)}
          {currentDefault === "thinking" && <option value="thinking">{customLabel("thinking")}</option>}
        </Select></label>
      )}
    </div>
    <fieldset disabled={busy} aria-labelledby={titleId}><div className="custom-model-efforts">
      {CUSTOM_REASONING_EFFORTS.map((selection) => <label className="custom-model-check" key={selection}
        data-default={selection === currentDefault ? t("默认") : undefined}><input type="checkbox"
        checked={selected.includes(selection)} onChange={(event) => {
          const nextSelections = event.target.checked
            ? CUSTOM_REASONING_EFFORTS.filter((value) => value === selection || selected.includes(value))
            : selected.filter((value) => value !== selection);
          if (nextSelections.length === 0) {
            onChange({ ...custom, reasoning: null, reasoningControl: "provider_default", reasoningFormat: "openai" });
            return;
          }
          const nextDefault = currentDefault && nextSelections.includes(currentDefault)
            ? currentDefault
            : pickDefaultReasoningSelection(nextSelections);
          commit(nextSelections, nextDefault);
        }} />{customLabel(selection)}</label>)}
    </div></fieldset>
  </div>;
}
