import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import anthropicLogo from "../assets/providers/anthropic.svg";
import geminiLogo from "../assets/providers/gemini.svg";
import grokLogo from "../assets/providers/grok.svg";
import openaiLogo from "../assets/providers/openai.svg";
import qoderLogo from "../assets/providers/qoder.svg";
import qwenLogo from "../assets/providers/qwen.svg";
import { ProviderLogo } from "./ProviderLogo.js";

describe("ProviderLogo", () => {
  it("renders openai, qoder, and grok as monochrome masked icons", () => {
    const { container: openaiContainer } = render(<ProviderLogo provider="openai" className="custom-class" />);
    const openaiIcon = openaiContainer.querySelector("span.provider-logo.provider-logo--monochrome.custom-class");
    expect(openaiIcon).not.toBeNull();
    expect(openaiIcon).toHaveStyle({ maskImage: `url("${openaiLogo}")` });
    expect(openaiContainer.querySelector("svg")).toBeNull();

    const { container: qoderContainer } = render(<ProviderLogo provider="qoder" />);
    const qoderIcon = qoderContainer.querySelector("span.provider-logo.provider-logo--monochrome");
    expect(qoderIcon).not.toBeNull();
    expect(qoderIcon).toHaveStyle({ maskImage: `url("${qoderLogo}")` });

    const { container: grokContainer } = render(<ProviderLogo provider="custom" icon="grok" />);
    const grokIcon = grokContainer.querySelector("span.provider-logo.provider-logo--monochrome");
    expect(grokIcon).not.toBeNull();
    expect(grokIcon).toHaveStyle({ maskImage: `url("${grokLogo}")` });
  });

  it("renders kimi as an inline currentColor svg so dark mode stays legible", () => {
    const { container } = render(<ProviderLogo provider="custom" icon="kimi" />);
    const svg = container.querySelector("svg.provider-logo");
    expect(svg).not.toBeNull();
    expect(svg?.querySelector('path[fill="currentColor"]')).not.toBeNull();
    expect(svg?.querySelector('path[fill="#1783FF"]')).not.toBeNull();
  });

  it("renders anthropic, gemini, and custom vendor icon overrides as color img logos", () => {
    const { container: anthropicContainer } = render(<ProviderLogo provider="anthropic" className="model-vendor-icon" />);
    const anthropicImg = anthropicContainer.querySelector("img.provider-logo.model-vendor-icon");
    expect(anthropicImg).toHaveAttribute("src", anthropicLogo);
    expect(anthropicContainer.querySelector("svg")).toBeNull();

    const { container: geminiContainer } = render(<ProviderLogo provider="gemini" className="model-vendor-icon" />);
    const geminiImg = geminiContainer.querySelector("img.provider-logo.model-vendor-icon");
    expect(geminiImg).toHaveAttribute("src", geminiLogo);
    expect(geminiContainer.querySelector("svg")).toBeNull();

    const { container: qwenContainer } = render(<ProviderLogo provider="custom" icon="qwen" className="model-vendor-icon" />);
    const qwenImg = qwenContainer.querySelector("img.provider-logo.model-vendor-icon");
    expect(qwenImg).toHaveAttribute("src", qwenLogo);
  });

  it("keeps the inline svg for custom providers without icon or with unknown icon", () => {
    const { container } = render(<ProviderLogo provider="custom" />);
    expect(container.querySelector("svg.provider-logo")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();

    const { container: unknownContainer } = render(<ProviderLogo provider="custom" icon="unknown-vendor" />);
    expect(unknownContainer.querySelector("svg.provider-logo")).not.toBeNull();
    expect(unknownContainer.querySelector("img")).toBeNull();
  });
});
