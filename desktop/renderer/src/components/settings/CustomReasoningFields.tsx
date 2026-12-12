import { useId } from "react";
import type { CustomModelSettings } from "../../../../shared/custom-models.js";
import type { ModelReasoningSelection } from "../../contracts.js";
import {
  CUSTOM_REASONING_EFFORTS,
  pickDefaultReasoningSelection,
  REASONING_SELECTION_LABELS,
} from "../../model-reasoning.js";
import { Select } from "../Select.js";

const CUSTOM_LABELS: Record<ModelReasoningSelection, string> = {
  ...REASONING_SELECTION_LABELS,
  thinking: "开启",
};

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
    <div className="custom-model-section-heading"><strong>思考设置</strong></div>
    <div className="custom-model-efforts-head">
      <span id={titleId} className="custom-model-efforts-title">支持的思考强度</span>
      {selected.length > 0 && currentDefault && (
        <label className="custom-model-default"><span>默认思考强度</span><Select aria-label="默认思考强度" value={currentDefault} disabled={busy}
          onChange={(event) => {
            commit(selected, event.target.value as ModelReasoningSelection);
          }}>
          {selected.map((value) => <option key={value} value={value}>{CUSTOM_LABELS[value]}</option>)}
          {currentDefault === "thinking" && <option value="thinking">{CUSTOM_LABELS.thinking}</option>}
        </Select></label>
      )}
    </div>
    <fieldset disabled={busy} aria-labelledby={titleId}><div className="custom-model-efforts">
      {CUSTOM_REASONING_EFFORTS.map((selection) => <label className="custom-model-check" key={selection}
        data-default={selection === currentDefault ? "" : undefined}><input type="checkbox"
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
        }} /><svg className="custom-model-check__mark" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3.5 8.4 3 3 6-6.8" /></svg>{CUSTOM_LABELS[selection]}</label>)}
    </div></fieldset>
  </div>;
}
