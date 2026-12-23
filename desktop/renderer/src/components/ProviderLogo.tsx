import type { CustomModelSettings } from "../../../shared/custom-models.js";
import anthropicLogo from "../assets/providers/anthropic.svg";
import cohereLogo from "../assets/providers/cohere.svg";
import deepseekLogo from "../assets/providers/deepseek.svg";
import doubaoLogo from "../assets/providers/doubao.svg";
import geminiLogo from "../assets/providers/gemini.svg";
import grokLogo from "../assets/providers/grok.svg";
import hunyuanLogo from "../assets/providers/hunyuan.svg";
import kimiLogo from "../assets/providers/kimi.svg";
import langsearchLogo from "../assets/providers/langsearch.svg";
import metaLogo from "../assets/providers/meta.svg";
import minimaxLogo from "../assets/providers/minimax.svg";
import mistralLogo from "../assets/providers/mistral.svg";
import openaiLogo from "../assets/providers/openai.svg";
import qoderLogo from "../assets/providers/qoder.svg";
import qwenLogo from "../assets/providers/qwen.svg";
import volcengineLogo from "../assets/providers/volcengine.svg";
import wenxinLogo from "../assets/providers/wenxin.svg";
import zhipuLogo from "../assets/providers/zhipu.svg";
import { t } from "../../../shared/i18n/index.js";

export type CustomModelIcon = NonNullable<CustomModelSettings["icon"]>;

export interface CustomModelIconOption {
  id: CustomModelIcon | null;
  label: string;
}

export const CUSTOM_MODEL_ICON_OPTIONS: readonly CustomModelIconOption[] = [
  { id: null, get label() { return t("默认"); } },
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Claude" },
  { id: "gemini", label: "Gemini" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "qwen", get label() { return t("通义千问"); } },
  { id: "zhipu", get label() { return t("智谱"); } },
  { id: "kimi", label: "Kimi" },
  { id: "minimax", label: "MiniMax" },
  { id: "doubao", get label() { return t("豆包"); } },
  { id: "hunyuan", get label() { return t("混元"); } },
  { id: "wenxin", get label() { return t("文心"); } },
  { id: "grok", label: "Grok" },
  { id: "meta", label: "Meta" },
  { id: "mistral", label: "Mistral" },
  { id: "cohere", label: "Cohere" },
];

const providerLogos: Record<string, string> = {
  deepseek: deepseekLogo,
  minimax: minimaxLogo,
  kimi: kimiLogo,
  volcengine: volcengineLogo,
  qoder: qoderLogo,
  openai: openaiLogo,
  anthropic: anthropicLogo,
  gemini: geminiLogo,
  qwen: qwenLogo,
  zhipu: zhipuLogo,
  doubao: doubaoLogo,
  hunyuan: hunyuanLogo,
  wenxin: wenxinLogo,
  grok: grokLogo,
  meta: metaLogo,
  mistral: mistralLogo,
  cohere: cohereLogo,
  langsearch: langsearchLogo,
};

const monochromeProviders = new Set(["qoder", "openai", "grok"]);

const providerNames: Record<string, string> = {
  get custom() { return t("自定义"); },
  qoder: "Qoder",
  get deepseek() { return t("深度求索"); },
  minimax: "MiniMax",
  get kimi() { return t("月之暗面"); },
  get volcengine() { return t("火山引擎"); },
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  get qwen() { return t("通义千问"); },
  get zhipu() { return t("智谱"); },
  get doubao() { return t("豆包"); },
  get hunyuan() { return t("混元"); },
  get wenxin() { return t("文心"); },
  grok: "Grok",
  meta: "Meta",
  mistral: "Mistral",
  cohere: "Cohere",
};

export function getProviderName(provider: string): string {
  return providerNames[provider] ?? provider;
}

export function ProviderLogo({
  provider,
  icon,
  className,
}: {
  provider: string;
  icon?: string | null | undefined;
  className?: string;
}) {
  const resolved = provider === "custom" && icon ? icon : provider;
  const src = providerLogos[resolved];
  const badgeClass = className ? `provider-logo ${className}` : "provider-logo";
  if (monochromeProviders.has(resolved) && src) {
    return (
      <span
        className={`provider-logo provider-logo--monochrome${className ? ` ${className}` : ""}`}
        style={{ maskImage: `url("${src}")` }}
        aria-hidden="true"
      />
    );
  }
  if (resolved === "kimi") {
    return (
      <svg className={badgeClass} width="20" height="20" viewBox="0 0 24 25" fill="none" aria-hidden="true">
        <path d="M21.7202 0.939941C22.9502 0.939941 23.9502 1.93994 23.9502 3.16994C23.9502 4.39994 22.9502 5.39994 21.7202 5.39994H19.7502C19.6002 5.39994 19.4902 5.27994 19.4902 5.13994V3.16994C19.4902 1.93994 20.4902 0.939941 21.7202 0.939941Z" fill="#1783FF" />
        <path d="M9.39 13.9501L17.82 5.59012C17.98 5.43012 17.89 5.12012 17.68 5.12012H13.14C13.14 5.12012 13.04 5.14012 13 5.18012L3.92 14.1901C3.78 14.3301 3.57 14.2101 3.57 13.9801V5.39012C3.57 5.24012 3.47 5.12012 3.35 5.12012H0.219999C0.0999993 5.12012 0 5.24012 0 5.39012V23.9201C0 24.0701 0.0999993 24.1901 0.219999 24.1901H3.35C3.47 24.1901 3.57 24.0701 3.57 23.9201V20.1401C3.57 20.0601 3.6 19.9801 3.65 19.9301L6.47 17.1401C6.54 17.0701 6.63 17.0601 6.71 17.1101L14.24 22.6501C15.47 23.4801 16.85 23.9901 18.25 24.1401C18.37 24.1501 18.48 24.0301 18.48 23.8701V20.3101C18.48 20.1701 18.4 20.0601 18.29 20.0501C17.47 19.9201 16.66 19.6001 15.94 19.1101L9.42 14.3901C9.28 14.3001 9.27 14.0701 9.39 13.9501Z" fill="currentColor" />
      </svg>
    );
  }
  if (src) {
    return <img className={badgeClass} src={src} alt="" aria-hidden="true" />;
  }
  if (resolved === "custom" || provider === "custom") {
    return (
      <svg className={badgeClass} width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path fill="currentColor" opacity="0.14" d="M12 2.45 19.8 6.95 12 11.45 4.2 6.95Z" />
        <path fill="currentColor" opacity="0.08" d="M12 11.45 19.8 6.95 19.8 16.05 12 20.55Z" />
        <path fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round" d="M20.5 15.8V8.2a2 2 0 0 0-1-1.73l-6.5-3.75a2 2 0 0 0-2 0L4.5 6.47a2 2 0 0 0-1 1.73v7.6a2 2 0 0 0 1 1.73l6.5 3.75a2 2 0 0 0 2 0l6.5-3.75a2 2 0 0 0 1-1.73Z" />
        <path fill="currentColor" d="M12 7.1C12.42 9.65 14.35 11.58 16.9 12C14.35 12.42 12.42 14.35 12 16.9C11.58 14.35 9.65 12.42 7.1 12C9.65 11.58 11.58 9.65 12 7.1Z" />
      </svg>
    );
  }
  return null;
}
