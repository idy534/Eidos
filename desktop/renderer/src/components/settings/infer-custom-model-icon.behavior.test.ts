import { describe, expect, it } from "vitest";
import { inferCustomModelIcon } from "./infer-custom-model-icon.js";

describe("inferCustomModelIcon", () => {
  it.each([
    ["openai/o4-mini", "openai"],
    ["gpt-5", "openai"],
    ["o3-mini", "openai"],
    ["anthropic/claude-sonnet-4", "anthropic"],
    ["google/gemini-2.5-pro", "gemini"],
    ["deepseek-ai/DeepSeek-V3", "deepseek"],
    ["qwen/qwen3-coder", "qwen"],
    ["z-ai/glm-4.5", "zhipu"],
    ["Pro/moonshotai/Kimi-K2", "kimi"],
    ["MiniMax-M1", "minimax"],
    ["doubao-1-5-pro", "doubao"],
    ["hunyuan-turbo", "hunyuan"],
    ["ernie-4.5", "wenxin"],
    ["x-ai/grok-3", "grok"],
    ["meta-llama/Llama-4-Scout", "meta"],
    ["mistralai/codestral-2501", "mistral"],
    ["cohere/command-a", "cohere"],
  ] as const)("infers %s -> %s from modelId", (modelId, expected) => {
    expect(inferCustomModelIcon(modelId)).toBe(expected);
  });

  it("falls back to displayName when modelId is generic", () => {
    expect(inferCustomModelIcon("my-gateway-v1", "通义千问 3")).toBe("qwen");
    expect(inferCustomModelIcon("custom-route-1", "智谱 GLM")).toBe("zhipu");
    expect(inferCustomModelIcon("", "豆包大模型")).toBe("doubao");
    expect(inferCustomModelIcon(undefined, "混元 Turbo")).toBe("hunyuan");
    expect(inferCustomModelIcon(null, "文心一言 4.5")).toBe("wenxin");
  });

  it("prioritizes modelId over displayName and earliest match index for distilled models", () => {
    expect(inferCustomModelIcon("openai/gpt-4o", "Claude Wrapper")).toBe("openai");
    expect(inferCustomModelIcon("deepseek-r1-distill-qwen-32b")).toBe("deepseek");
    expect(inferCustomModelIcon("deepseek-r1-distill-llama-70b")).toBe("deepseek");
  });

  it("guards against short-token false positives", () => {
    for (const candidate of ["pro3", "v1o3", "metadata", "maxai", "maya", "my-custom-seed-model", ""]) {
      expect(inferCustomModelIcon(candidate)).toBeNull();
    }
    expect(inferCustomModelIcon("company/reasoner", "公司推理模型")).toBeNull();
  });
});
