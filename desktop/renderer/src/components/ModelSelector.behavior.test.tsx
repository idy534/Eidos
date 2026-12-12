import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import deepseekLogo from "../assets/providers/deepseek.svg";
import anthropicLogo from "../assets/providers/anthropic.svg";
import minimaxLogo from "../assets/providers/minimax.svg";
import qoderLogo from "../assets/providers/qoder.svg";
import type { ModelOption } from "../contracts.js";
import { ModelSelector } from "./ModelSelector.js";

const models: ModelOption[] = [
  {
    id: "deepseek-flash",
    name: "DeepSeek Flash",
    vendor: "DeepSeek",
    provider: "deepseek",
    url: "https://api.deepseek.com/chat/completions",
    supportsToolCall: true,
    supportsImages: false,
    supportsReasoning: true,
    reasoning: { defaultSelection: "high", selections: ["none", "low", "high", "max"] },
  },
  {
    id: "MiniMax-M3",
    name: "MiniMax M3",
    vendor: "MiniMax",
    provider: "minimax",
    url: "https://api.minimaxi.com/v1/chat/completions",
    supportsToolCall: true,
    supportsImages: false,
    supportsReasoning: true,
    reasoning: { defaultSelection: "thinking", selections: ["none", "thinking"] },
  },
];

describe("ModelSelector", () => {
  it("shows Qoder catalog names while selecting by the saved config ID", () => {
    const onModelChange = vi.fn();
    const qoderModels: ModelOption[] = [
      { ...models[0]!, id: "qoder-one", modelId: "dfmodel", name: "DeepSeek-Flash", provider: "qoder", vendor: "Qoder" },
      { ...models[0]!, id: "qoder-two", modelId: "kmodel_latest", name: "Kimi-K3.1-Pro", provider: "qoder", vendor: "Qoder" },
    ];
    render(<ModelSelector models={qoderModels} selectedModelId="qoder-one" selection="high" disabled={false}
      onModelChange={onModelChange} onChange={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: /DeepSeek-Flash，Qoder/ });
    expect(trigger.querySelector(".provider-logo")).toHaveStyle({ maskImage: `url("${qoderLogo}")` });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("radio", { name: "Kimi-K3.1-Pro，Qoder" }));
    expect(onModelChange).toHaveBeenCalledWith("qoder-two");
    expect(screen.queryByText("dfmodel")).not.toBeInTheDocument();
    expect(screen.queryByText("kmodel_latest")).not.toBeInTheDocument();
  });
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("shows provider logos and names in the current model and model list", () => {
    const onModelChange = vi.fn();
    const { baseElement: container } = render(
      <ModelSelector
        models={models}
        selectedModelId="deepseek-flash"
        selection="high"
        disabled={false}
        onModelChange={onModelChange}
        onChange={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: /DeepSeek Flash，深度求索/ });
    expect(trigger.querySelector("img")).toHaveAttribute("src", deepseekLogo);
    expect(trigger).not.toHaveTextContent("深度求索");
    fireEvent.click(trigger);

    const minimaxChoice = screen.getByRole("radio", { name: "MiniMax M3，MiniMax" });
    expect(minimaxChoice.closest("label")).toHaveTextContent("MiniMax M3");
    expect(container.querySelector(".model-selector__model-provider")).not.toBeInTheDocument();
    expect(Array.from(container.querySelectorAll("img.provider-logo")).map((logo) => logo.getAttribute("src"))).toContain(minimaxLogo);
    fireEvent.click(minimaxChoice);
    expect(onModelChange).toHaveBeenCalledWith("MiniMax-M3");
  });

  it("shows models above a 思考强度 segmented control in one panel", () => {
    const onChange = vi.fn();
    const onModelChange = vi.fn();
    render(
      <ModelSelector
        models={models}
        selectedModelId="MiniMax-M3"
        selection="thinking"
        disabled={false}
        onModelChange={onModelChange}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /MiniMax M3，MiniMax/ }));
    const panel = screen.getByRole("dialog", { name: "模型与思考强度" });
    expect(panel).toHaveTextContent(/^模型.*思考强度/);
    const effort = screen.getByRole("radiogroup", { name: "MiniMax M3 思考强度" });
    expect(Array.from(effort.querySelectorAll("[role='radio']")).map((option) => option.textContent)).toEqual(["关闭思考", "启用思考"]);
    expect(screen.getByRole("radio", { name: "启用思考" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "MiniMax M3，MiniMax" })).toHaveFocus();
    // Opening moves focus to the chosen model without popping its info card.
    expect(panel.querySelector(".model-selector__info-card")).toBeNull();
    fireEvent.mouseEnter(screen.getByRole("radio", { name: "MiniMax M3，MiniMax" }).closest("label")!);
    expect(panel.querySelector(".model-selector__info-card")).toHaveTextContent("上下文");
    fireEvent.click(screen.getByRole("radio", { name: "关闭思考" }));
    expect(onChange).toHaveBeenCalledWith("none");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "DeepSeek Flash，深度求索" }));
    expect(onModelChange).toHaveBeenCalledWith("deepseek-flash");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("renders only declared reasoning stops without auto and preserves 关闭思考 only when configured", () => {
    const withoutNone: ModelOption = { ...models[0]!, reasoning: { defaultSelection: "high", selections: ["low", "high", "max"] } };
    const onChange = vi.fn();
    const { rerender } = render(<ModelSelector models={[withoutNone]} selectedModelId={withoutNone.id} selection={undefined} disabled={false} onModelChange={vi.fn()} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: /DeepSeek Flash，深度求索/ }));
    const effort = () => Array.from(screen.getByRole("radiogroup", { name: "DeepSeek Flash 思考强度" }).querySelectorAll("[role='radio']"));
    expect(effort().map((option) => option.textContent)).toEqual(["低", "高", "最高"]);
    expect(screen.getByRole("radio", { name: "高" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText("自动")).not.toBeInTheDocument();
    expect(screen.queryByText("关闭思考")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "低" }));
    expect(onChange).toHaveBeenLastCalledWith("low");

    const withNone: ModelOption = { ...models[0]!, reasoning: { defaultSelection: "high", selections: ["none", "low", "high"] } };
    rerender(<ModelSelector models={[withNone]} selectedModelId={withNone.id} selection="high" disabled={false} onModelChange={vi.fn()} onChange={onChange} />);
    expect(effort().map((option) => option.textContent)).toEqual(["关闭思考", "低", "高"]);
    fireEvent.click(screen.getByRole("radio", { name: "关闭思考" }));
    expect(onChange).toHaveBeenLastCalledWith("none");
  });

  it("moves between 思考强度 options with the arrow keys", () => {
    const onChange = vi.fn();
    render(<ModelSelector models={models} selectedModelId="deepseek-flash" selection="high" disabled={false} onModelChange={vi.fn()} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: /DeepSeek Flash.*思考强度/ }));
    const high = screen.getByRole("radio", { name: "高" });
    expect(high).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(high, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("max");
    fireEvent.keyDown(high, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith("low");
  });

  it("omits 思考强度 and shows 已关闭思考 in the info card for none-only custom models", () => {
    const noneOnly: ModelOption = {
      ...models[0]!,
      id: "custom-none-only",
      name: "仅关闭思考",
      vendor: "公司网关",
      provider: "custom",
      supportsReasoning: true,
      reasoning: { defaultSelection: "none", selections: ["none"] },
      custom: {
        providerName: "公司网关",
        baseUrl: "https://gateway.invalid/v1",
        name: "仅关闭思考",
        contextWindowTokens: 64000,
        maxOutputTokens: 4096,
        reasoningControl: "configured",
      },
    };
    render(<ModelSelector models={[noneOnly]} selectedModelId={noneOnly.id} selection="none" disabled={false} onModelChange={vi.fn()} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "仅关闭思考，公司网关，选择模型" }));
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByRole("radio", { name: "仅关闭思考，公司网关" }).closest("label")!);
    expect(screen.getByRole("tooltip")).toHaveTextContent("已关闭思考");
  });

  it("grows from its composer chip over the chip, marking the chosen model without a copy of the chip", () => {
    render(<div className="composer"><ModelSelector models={models} selectedModelId="deepseek-flash" selection="high"
      disabled={false} onModelChange={vi.fn()} onChange={vi.fn()} /></div>);
    const trigger = screen.getByRole("button", { name: /DeepSeek Flash，深度求索/ });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "模型与思考强度" });
    expect(dialog).toHaveClass("model-selector__panel--morph");
    expect(dialog.querySelector(".model-selector__trigger")).toBeNull();
    expect(within(dialog).getAllByText("DeepSeek Flash")).toHaveLength(1);
    expect(within(dialog).getByRole("radio", { name: /DeepSeek Flash/ })).toBeChecked();
  });

  it("lets a quick second click through to the chip while the panel grows over it", () => {
    vi.useFakeTimers();
    const animate = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "animate", { value: animate, configurable: true, writable: true });
    try {
      render(<div className="composer"><ModelSelector models={models} selectedModelId="deepseek-flash" selection="high"
        disabled={false} onModelChange={vi.fn()} onChange={vi.fn()} /></div>);
      fireEvent.click(screen.getByRole("button", { name: /DeepSeek Flash，深度求索/ }));
      const dialog = screen.getByRole("dialog", { name: "模型与思考强度" });
      expect(animate).toHaveBeenCalled();
      expect(dialog.style.pointerEvents).toBe("none");
      act(() => { vi.advanceTimersByTime(360); });
      expect(dialog.style.pointerEvents).toBe("");
    } finally {
      delete (HTMLElement.prototype as { animate?: unknown }).animate;
      vi.useRealTimers();
    }
  });

  it("opens a plain menu above the chip outside the composer", () => {
    render(<ModelSelector models={models} selectedModelId="deepseek-flash" selection="high" disabled={false}
      onModelChange={vi.fn()} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /DeepSeek Flash，深度求索/ }));
    const dialog = screen.getByRole("dialog", { name: "模型与思考强度" });
    expect(dialog).not.toHaveClass("model-selector__panel--morph");
  });

  it("renders its menu outside forms and closes on Escape or disabled state", () => {
    const props = { models, selectedModelId: models[0]!.id, selection: "high" as const, disabled: false, onModelChange: vi.fn(), onChange: vi.fn() };
    const { rerender } = render(<form><ModelSelector {...props} /></form>);
    const trigger = screen.getByRole("button", { name: /DeepSeek Flash.*思考强度/ });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog").parentElement).toBe(document.body);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    rerender(<form><ModelSelector {...props} disabled /></form>);
    expect(trigger).toBeDisabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps missing models visible and uses defaults without changing stored values", () => {
    const onChange = vi.fn();
    const props = { models, selectedModelId: "deleted", selection: undefined, disabled: false, onModelChange: vi.fn(), onChange };
    const { rerender } = render(<ModelSelector {...props} />);
    fireEvent.click(screen.getByRole("button", { name: /已保存的模型不可用/ }));
    expect(screen.getAllByRole("radio")).toHaveLength(models.length);
    fireEvent.keyDown(document, { key: "Escape" });
    rerender(<ModelSelector {...props} selectedModelId="deepseek-flash" />);
    fireEvent.click(screen.getByRole("button", { name: /思考强度 高/ }));
    expect(screen.getByRole("radio", { name: "高" })).toHaveAttribute("aria-checked", "true");
    expect(onChange).not.toHaveBeenCalled();
    rerender(<ModelSelector {...props} selectedModelId="deepseek-flash" selection="medium" />);
    expect(screen.getByRole("button", { name: /思考配置已变更/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "高" }));
    expect(onChange).toHaveBeenCalledWith("high");
  });

  it("shows custom metadata and leaves undeclared reasoning to the provider", () => {
    const custom: ModelOption = { ...models[0]!, id: "custom-config", modelId: "MiniMax-M3", name: "公司模型", vendor: "公司网关", provider: "custom",
      supportsImages: false, supportsReasoning: false, reasoning: null, contextWindowTokens: 64000,
      custom: { providerName: "公司网关", baseUrl: "https://gateway.invalid/v1", name: "公司模型", contextWindowTokens: 64000, maxOutputTokens: 4096, reasoningControl: "provider_default" } };
    render(<ModelSelector models={[custom]} selectedModelId={custom.id} selection={undefined} disabled={false} onModelChange={vi.fn()} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "公司模型，公司网关，选择模型" }));
    const choice = screen.getByRole("radio", { name: "公司模型，公司网关" });
    fireEvent.mouseEnter(choice.closest("label")!);
    const info = screen.getByRole("tooltip");
    expect(info).toHaveTextContent("64K");
    expect(info).toHaveTextContent("由服务商决定");
    expect(info).not.toHaveTextContent("不支持推理");
    expect(info).not.toHaveTextContent("视频");
  });

  it("renders runtime-driven context windows and input modalities without hardcoded model tables", () => {
    const dynamicModel: ModelOption = {
      id: "brand-new-model-2026",
      name: "Future Model",
      vendor: "Custom",
      provider: "custom",
      url: "https://example.invalid/v1/chat/completions",
      supportsToolCall: true,
      supportsImages: true,
      supportsReasoning: true,
      contextWindowTokens: 2_000_000,
      inputModalities: ["text", "image", "audio", "video"],
      custom: {
        providerName: "Custom",
        baseUrl: "https://example.invalid/v1",
        name: "Future Model",
        contextWindowTokens: 2_000_000,
        maxOutputTokens: 32_768,
        reasoningControl: "provider_default",
      },
    };
    const unknownWindowModel: ModelOption = {
      id: "deepseek-flash",
      name: "Unknown Window",
      vendor: "DeepSeek",
      provider: "deepseek",
      url: "https://api.deepseek.com/chat/completions",
      supportsToolCall: true,
      supportsImages: false,
      supportsReasoning: false,
    };
    render(
      <ModelSelector
        models={[dynamicModel, unknownWindowModel]}
        selectedModelId={dynamicModel.id}
        selection={undefined}
        disabled={false}
        onModelChange={vi.fn()}
        onChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Future Model/ }));
    fireEvent.mouseEnter(screen.getByRole("radio", { name: "Future Model，Custom" }).closest("label")!);
    let info = screen.getByRole("tooltip");
    expect(info).toHaveTextContent("2M");
    expect(info).toHaveTextContent("文本, 图像, 音频, 视频");

    fireEvent.mouseEnter(screen.getByRole("radio", { name: "Unknown Window，深度求索" }).closest("label")!);
    info = screen.getByRole("tooltip");
    expect(info).toHaveTextContent("--");
    expect(info).not.toHaveTextContent("800K");
    expect(info).toHaveTextContent("文本");
  });

  it("renders custom model vendor icon overrides in the trigger and model list", () => {
    const customWithIcon: ModelOption = {
      id: "custom-claude",
      name: "Claude Sonnet 4",
      vendor: "OpenRouter",
      provider: "custom",
      url: "https://openrouter.ai/api/v1/chat/completions",
      supportsToolCall: true,
      supportsImages: false,
      supportsReasoning: false,
      custom: {
        providerId: "openrouter",
        providerName: "OpenRouter",
        icon: "anthropic",
        baseUrl: "https://openrouter.ai/api/v1",
        name: "Claude Sonnet 4",
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        reasoningControl: "provider_default",
      },
    };
    const { baseElement: container } = render(
      <ModelSelector
        models={[customWithIcon, models[0]!]}
        selectedModelId={customWithIcon.id}
        selection={undefined}
        disabled={false}
        onModelChange={vi.fn()}
        onChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: /Claude Sonnet 4/ });
    expect(trigger.querySelector("img")).toHaveAttribute("src", anthropicLogo);
    fireEvent.click(trigger);
    const choice = screen.getByRole("radio", { name: "Claude Sonnet 4，OpenRouter" }).closest("label")!;
    expect(choice.querySelector("img")).toHaveAttribute("src", anthropicLogo);
    expect(container.querySelector(".model-selector__model-logo")).toBeInTheDocument();
  });

  it("shows the trigger chevron by default and hides it when showChevron is false", () => {
    const props = {
      models,
      selectedModelId: "deepseek-flash",
      selection: "high" as const,
      disabled: false,
      onModelChange: vi.fn(),
      onChange: vi.fn(),
    };
    const { rerender } = render(<ModelSelector {...props} />);
    const trigger = screen.getByRole("button", { name: /DeepSeek Flash，深度求索/ });
    expect(trigger.querySelector(".model-selector__trigger-chevron")).toBeInTheDocument();

    rerender(<ModelSelector {...props} showChevron={false} />);
    expect(trigger.querySelector(".model-selector__trigger-chevron")).toBeNull();
  });

});
