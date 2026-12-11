import { formatTokenCount } from "../context-usage.js";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  ModelId,
  ModelOption,
  ModelReasoningSelection,
} from "../contracts.js";
import {
  REASONING_SELECTION_LABELS,
  sortReasoningSelections,
} from "../model-reasoning.js";
import { getProviderName, ProviderLogo } from "./ProviderLogo.js";
import { SegmentedControl } from "./SegmentedControl.js";
import { CAPSULE_GROW_INSET, useCapsuleGrow } from "./useCapsuleGrow.js";

export interface ModelSelectorProps {
  models: ModelOption[];
  selectedModelId: ModelId | undefined;
  selection: ModelReasoningSelection | undefined;
  disabled: boolean;
  onModelChange: (id: ModelId) => void;
  onChange: (selection: ModelReasoningSelection | undefined) => void;
}

const INPUT_MODALITY_LABELS: Record<"text" | "image" | "audio" | "video", string> = {
  text: "文本",
  image: "图像",
  audio: "音频",
  video: "视频",
};

function getModelProviderDisplay(model: ModelOption): string {
  return model.custom ? model.vendor : getProviderName(model.provider) || model.vendor;
}

function getModelInputDisplay(model: ModelOption): string {
  if (model.inputModalities && model.inputModalities.length > 0) {
    return model.inputModalities.map((modality) => INPUT_MODALITY_LABELS[modality] ?? modality).join(", ");
  }
  if (model.supportsImages) {
    return "文本, 图像";
  }
  return "文本";
}

function getModelReasoningDisplay(model: ModelOption): string {
  if (model.custom) {
    if (!model.custom.reasoningControl || model.custom.reasoningControl === "provider_default") return "由服务商决定";
    if (model.reasoning?.selections.length === 1 && model.reasoning.selections[0] === "none") return "已关闭思考";
  }
  return model.supportsReasoning ? "支持推理" : "不支持推理";
}

function getModelContextDisplay(model: ModelOption): string {
  if (model.contextWindowTokens) return formatTokenCount(model.contextWindowTokens);
  return "--";
}

export function ModelSelector({
  models,
  selectedModelId,
  selection,
  disabled,
  onModelChange,
  onChange,
}: ModelSelectorProps) {
  const panelId = useId();
  const modelRadioName = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [panelPosition, setPanelPosition] = useState({ left: 0, top: 0 });
  const [hoveredModel, setHoveredModel] = useState<ModelOption | null>(null);
  const [cardTop, setCardTop] = useState(0);
  const [cardPlacement, setCardPlacement] = useState<"right" | "left">("right");
  // In the composer the chip itself grows into the menu: the panel starts as the chip's outline and expands,
  // with a copy of the chip at its edge, so the capsule and the menu read as one piece of glass.
  const [morph, setMorph] = useState<{ width: number; edge: "bottom" | "top" } | null>(null);

  const selectedModel = models.find((model) => model.id === selectedModelId);
  const selections = getSelections(selectedModel?.reasoning);
  const canAdjustReasoning = selections.length > 1;
  const fallbackSelection = selectedModel?.reasoning?.defaultSelection && selections.includes(selectedModel.reasoning.defaultSelection)
    ? selectedModel.reasoning.defaultSelection
    : selections[0];
  const selectedSelection = selection && selections.includes(selection)
    ? selection
    : fallbackSelection;
  const invalidSelection = Boolean(selectedModel && selection && !selections.includes(selection));
  const currentLabel = invalidSelection ? "思考配置已变更" : REASONING_SELECTION_LABELS[selectedSelection ?? "none"];
  const modelName = selectedModel?.name ?? (selectedModelId ? "已保存的模型不可用" : "选择模型");
  const providerName = selectedModel ? getModelProviderDisplay(selectedModel) : "";
  const modelLabel = providerName ? `${modelName}，${providerName}` : modelName;
  const effortOptions = selections.map((value) => ({ value, label: REASONING_SELECTION_LABELS[value] }));

  useEffect(() => {
    if (!open) {
      setHoveredModel(null);
      return;
    }

    const closeOnOutsideInteraction = (event: Event) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target) && !panelRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };

    document.addEventListener("pointerdown", closeOnOutsideInteraction, true);
    document.addEventListener("focusin", closeOnOutsideInteraction, true);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideInteraction, true);
      document.removeEventListener("focusin", closeOnOutsideInteraction, true);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setMorph(null);
      return;
    }
    const trigger = triggerRef.current;
    if (!trigger?.closest(".composer")) return;
    const rect = trigger.getBoundingClientRect();
    const panelHeight = panelRef.current?.getBoundingClientRect().height ?? 0;
    // The panel is about one chip taller once the chip's copy joins it.
    const grownHeight = panelHeight + rect.height + CAPSULE_GROW_INSET;
    setMorph({ width: rect.width, edge: rect.bottom + CAPSULE_GROW_INSET - grownHeight >= 8 ? "bottom" : "top" });
  }, [open]);

  // Picking another model keeps the menu open while it still offers 思考强度; the chip behind the panel
  // then changes width, and its copy follows.
  useLayoutEffect(() => {
    if (!open) return;
    const width = triggerRef.current?.getBoundingClientRect().width;
    if (width === undefined) return;
    setMorph((current) => (current && current.width !== width ? { ...current, width } : current));
  }, [open, selectedModelId, currentLabel]);

  useLayoutEffect(() => {
    if (!open) return;
    const positionPanel = () => {
      const trigger = triggerRef.current?.getBoundingClientRect();
      const panel = panelRef.current?.getBoundingClientRect();
      if (!trigger || !panel) return;
      const margin = 8;
      if (morph) {
        // The copy of the chip inside the panel lands exactly on the chip.
        const left = Math.max(margin, Math.min(trigger.right + CAPSULE_GROW_INSET - panel.width, window.innerWidth - panel.width - margin));
        const top = morph.edge === "bottom" ? trigger.bottom + CAPSULE_GROW_INSET - panel.height : trigger.top - CAPSULE_GROW_INSET;
        // Applied at once as well, so the grow animation measures the panel where it will be painted.
        panelRef.current!.style.left = `${left}px`;
        panelRef.current!.style.top = `${top}px`;
        setPanelPosition({ left, top });
        return;
      }
      const left = Math.max(margin, Math.min(trigger.right - panel.width, window.innerWidth - panel.width - margin));
      const above = trigger.top - panel.height - margin;
      const top = above >= margin ? above : Math.max(margin, Math.min(trigger.bottom + margin, window.innerHeight - panel.height - margin));
      setPanelPosition({ left, top });
    };
    positionPanel();
    window.addEventListener("resize", positionPanel);
    window.addEventListener("scroll", positionPanel, true);
    return () => {
      window.removeEventListener("resize", positionPanel);
      window.removeEventListener("scroll", positionPanel, true);
    };
  }, [open, morph, canAdjustReasoning, models.length]);

  useCapsuleGrow(open && morph !== null, panelRef, triggerRef, morph?.edge ?? "bottom");

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const chosen = panel?.querySelector<HTMLInputElement>("input[type='radio']:checked")
      ?? panel?.querySelector<HTMLInputElement>("input[type='radio']");
    chosen?.focus();
    // The info card follows hover and keyboard moves, not the focus that comes with opening.
    setHoveredModel(null);
    // Only when the panel opens; later choices keep focus where the user put it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const selectModel = (modelId: ModelId) => {
    setHoveredModel(null);
    const nextModel = models.find((model) => model.id === modelId);
    onModelChange(modelId);
    // The panel stays open while the new model still offers a 思考强度 choice.
    if (getSelections(nextModel?.reasoning).length <= 1) {
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const handleModelHover = (model: ModelOption, element: HTMLElement | null) => {
    setHoveredModel(model);
    if (element && panelRef.current) {
      const panelRect = panelRef.current.getBoundingClientRect();
      const spaceOnRight = window.innerWidth - panelRect.right;
      setCardPlacement(spaceOnRight >= 230 ? "right" : "left");

      const cardHeight = 148;
      const viewportMargin = 8;
      const itemTop = element.offsetTop;
      let top = itemTop - 4;

      const cardBottomInViewport = panelRect.top + top + cardHeight;
      if (cardBottomInViewport > window.innerHeight - viewportMargin) {
        top = window.innerHeight - viewportMargin - panelRect.top - cardHeight;
      }

      setCardTop(Math.max(0, top));
    }
  };

  const handleModelLeave = (modelId: ModelId) => {
    setHoveredModel((current) => (current?.id === modelId ? null : current));
  };

  return (
    <div ref={rootRef} className="model-selector">
      <button
        ref={triggerRef}
        type="button"
        className="model-selector__trigger"
        aria-label={canAdjustReasoning
          ? `${modelLabel}，思考强度 ${currentLabel}，打开模型和思考强度菜单`
          : `${modelLabel}，选择模型`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        disabled={disabled || models.length === 0}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="model-selector__trigger-model">
          {selectedModel && <ProviderLogo provider={selectedModel.provider} icon={selectedModel.custom?.icon} className="model-selector__trigger-logo" />}
          <span className="model-selector__trigger-model-name">{modelName}</span>
        </span>
        {canAdjustReasoning && (
          <span className="model-selector__trigger-selection">
            {currentLabel}
          </span>
        )}
        <ChevronIcon />
      </button>

      {open && createPortal(
        <div
          id={panelId}
          ref={panelRef}
          className={`model-selector model-selector__panel${morph ? ` model-selector__panel--morph model-selector__panel--from-${morph.edge}` : ""}`}
          style={panelPosition}
          role="dialog"
          aria-label="模型与思考强度"
        >
          <h2 className="model-selector__section-title" id={`${panelId}-models`}>模型</h2>
          <fieldset className="model-selector__model-list" aria-labelledby={`${panelId}-models`}>
            {models.map((model) => (
              <label
                key={model.id}
                className={`model-selector__model-choice${model.id === selectedModelId ? " is-selected" : ""}`}
                onMouseEnter={(event) => handleModelHover(model, event.currentTarget)}
                onMouseLeave={() => handleModelLeave(model.id)}
                onFocus={(event) => handleModelHover(model, event.currentTarget)}
                onBlur={() => handleModelLeave(model.id)}
              >
                <input
                  type="radio"
                  name={modelRadioName}
                  value={model.id}
                  aria-label={`${model.name}，${getModelProviderDisplay(model)}`}
                  checked={model.id === selectedModelId}
                  disabled={disabled}
                  onChange={() => selectModel(model.id)}
                />
                <ProviderLogo provider={model.provider} icon={model.custom?.icon} className="model-selector__model-logo" />
                <span className="model-selector__model-name">{model.name}</span>
                {model.id === selectedModelId && (
                  <span className="model-selector__check" aria-hidden="true">✓</span>
                )}
              </label>
            ))}
          </fieldset>
          {hoveredModel && (
            <div
              className={`model-selector__info-card model-selector__info-card--${cardPlacement}`}
              style={{ top: `${cardTop}px` }}
              role="tooltip"
              aria-live="polite"
            >
              <div className="model-selector__info-row">
                <span className="model-selector__info-label">模型</span>
                <span className="model-selector__info-value" title={hoveredModel.name}>
                  {hoveredModel.name}
                </span>
              </div>
              <div className="model-selector__info-row">
                <span className="model-selector__info-label">提供商</span>
                <span className="model-selector__info-value" title={getModelProviderDisplay(hoveredModel)}>
                  {getModelProviderDisplay(hoveredModel)}
                </span>
              </div>
              <div className="model-selector__info-row">
                <span className="model-selector__info-label">输入</span>
                <span className="model-selector__info-value">
                  {getModelInputDisplay(hoveredModel)}
                </span>
              </div>
              <div className="model-selector__info-row">
                <span className="model-selector__info-label">推理</span>
                <span className="model-selector__info-value">
                  {getModelReasoningDisplay(hoveredModel)}
                </span>
              </div>
              <div className="model-selector__info-row">
                <span className="model-selector__info-label">上下文</span>
                <span className="model-selector__info-value">
                  {getModelContextDisplay(hoveredModel)}
                </span>
              </div>
            </div>
          )}
          {canAdjustReasoning && (
            <div className="model-selector__effort">
              <h2 className="model-selector__section-title">思考强度</h2>
              <SegmentedControl
                ariaLabel={`${modelName} 思考强度`}
                className="eidos-segmented--fill"
                value={(selectedSelection ?? "none") as ModelReasoningSelection}
                options={effortOptions}
                disabled={disabled}
                allowReselect={invalidSelection}
                onChange={(next) => onChange(next)}
              />
            </div>
          )}
          {morph && (
            // The chip, now part of the panel; clicking it folds the menu back.
            <div
              className="model-selector__trigger model-selector__echo"
              style={{ width: morph.width }}
              data-capsule-echo=""
              aria-hidden="true"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
            >
              <span className="model-selector__trigger-model">
                {selectedModel && <ProviderLogo provider={selectedModel.provider} icon={selectedModel.custom?.icon} className="model-selector__trigger-logo" />}
                <span className="model-selector__trigger-model-name">{modelName}</span>
              </span>
              {canAdjustReasoning && <span className="model-selector__trigger-selection">{currentLabel}</span>}
              <ChevronIcon />
            </div>
          )}
        </div>, document.body
      )}
    </div>
  );
}

function getSelections(reasoning: ModelOption["reasoning"]): ModelReasoningSelection[] {
  return sortReasoningSelections(reasoning?.selections ?? []);
}

function ChevronIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
