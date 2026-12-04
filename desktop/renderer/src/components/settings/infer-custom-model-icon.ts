import type { CustomModelIcon } from "../ProviderLogo.js";

const VENDOR_ICON_RULES: ReadonlyArray<readonly [CustomModelIcon, RegExp]> = [
  ["openai", /(?<![a-z0-9])(?:openai|chatgpt|codex|gpt(?:[-_.\s]?(?:\d|oss))?(?![a-z])|o[134](?=$|[-_.\s:/]))/i],
  ["anthropic", /(?<![a-z0-9])(?:anthropic|claude)(?![a-z])/i],
  ["gemini", /(?<![a-z0-9])(?:gemini|gemma|google(?=[/:-]))(?![a-z])/i],
  ["deepseek", /(?<![a-z0-9])deepseek(?![a-z])/i],
  ["qwen", /(?<![a-z0-9])(?:qwen|qwq|qvq|tongyi)(?![a-z])|通义|千问/i],
  ["zhipu", /(?<![a-z0-9])(?:zhipu|chatglm|codegeex|glm(?=$|[-_.\s:\d/])|z-ai(?=$|[-_.\s:/])|zai(?=$|[-_.\s:/]))|智谱/i],
  ["kimi", /(?<![a-z0-9])(?:kimi|moonshot(?:ai)?)(?![a-z])|月之暗面/i],
  ["minimax", /(?<![a-z0-9])(?:minimax|abab)(?![a-z])/i],
  ["doubao", /(?<![a-z0-9])(?:doubao|bytedance-seed|seed(?=[-_.\s]\d))(?![a-z])|豆包/i],
  ["hunyuan", /(?<![a-z0-9])hunyuan(?![a-z])|混元/i],
  ["wenxin", /(?<![a-z0-9])(?:ernie|wenxin)(?![a-z])|文心/i],
  ["grok", /(?<![a-z0-9])(?:grok|x-ai(?=$|[-_.\s:/])|xai(?=$|[-_.\s:/]))(?![a-z])/i],
  ["meta", /(?<![a-z0-9])(?:meta-llama|llama|meta(?=[/:-]))(?![a-z])/i],
  ["mistral", /(?<![a-z0-9])(?:mistral(?:ai)?|mixtral|codestral|devstral|pixtral|ministral|magistral)(?![a-z])/i],
  ["cohere", /(?<![a-z0-9])(?:cohere|command-[ra]|aya(?=$|[-_.\s:\d/]))(?![a-z])/i],
];

function matchVendorIcon(text: string | null | undefined): CustomModelIcon | null {
  const normalized = text?.trim();
  if (!normalized) return null;

  let bestIcon: CustomModelIcon | null = null;
  let bestIndex = Number.POSITIVE_INFINITY;

  for (const [icon, pattern] of VENDOR_ICON_RULES) {
    const match = pattern.exec(normalized);
    if (match && match.index < bestIndex) {
      bestIcon = icon;
      bestIndex = match.index;
    }
  }
  return bestIcon;
}

/** Infer a vendor icon from remote `modelId` first, then fall back to `displayName`. */
export function inferCustomModelIcon(
  modelId?: string | null,
  displayName?: string | null,
): CustomModelIcon | null {
  return matchVendorIcon(modelId) ?? matchVendorIcon(displayName);
}
