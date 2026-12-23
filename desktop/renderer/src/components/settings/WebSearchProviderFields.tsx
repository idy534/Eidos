import { useEffect, useState } from "react";
import type { DeepSeekSearchOptions, DoubaoSearchOptions, LangSearchOptions, Provider } from "../../../../shared/web-search.generated.js";
import { Select } from "../Select.js";
import { Toggle } from "./Toggle.js";
import { t } from "../../../../shared/i18n/index.js";

export const searchOptionDefaults = {
  defaultCount: 5,
  timeoutSeconds: 30,
  includePageContent: false,
  maxExcerptCharacters: 3000,
};

export const FRESHNESS_PRESETS = [
  { value: "noLimit", get label() { return t("不限时间"); } },
  { value: "oneDay", get label() { return t("过去 24 小时（一天内）"); } },
  { value: "oneWeek", get label() { return t("过去 1 周"); } },
  { value: "oneMonth", get label() { return t("过去 1 个月"); } },
  { value: "oneYear", get label() { return t("过去 1 年"); } },
  { value: "custom", get label() { return t("指定日期范围..."); } },
] as const;

type FreshnessPreset = (typeof FRESHNESS_PRESETS)[number]["value"];

function getLocalDateString(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseFreshness(freshness: string | undefined): {
  preset: FreshnessPreset;
  start: string;
  end: string;
} {
  const value = freshness?.trim() || "noLimit";
  const standardPresets = new Set(["noLimit", "oneDay", "oneWeek", "oneMonth", "oneYear"]);
  if (standardPresets.has(value)) {
    return { preset: value as FreshnessPreset, start: "", end: "" };
  }
  const parts = value.split("..");
  return {
    preset: "custom",
    start: parts[0]?.trim() || "",
    end: parts[1]?.trim() || "",
  };
}

function SearchNumberInput({ value, min, max, onChange }: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <input
      type="number"
      min={min}
      max={max}
      step={1}
      required
      value={text}
      onChange={(event) => {
        const input = event.currentTarget;
        setText(input.value);
        if (input.validity.valid && Number.isInteger(input.valueAsNumber)) {
          onChange(input.valueAsNumber);
        }
      }}
      onBlur={(event) => { event.currentTarget.reportValidity(); }}
    />
  );
}

export function WebSearchProviderFields({
  provider,
  options,
  onChange,
}: {
  provider: Provider;
  options: DeepSeekSearchOptions | LangSearchOptions | DoubaoSearchOptions;
  onChange: (options: DeepSeekSearchOptions | LangSearchOptions | DoubaoSearchOptions) => void;
}) {
  const values = { ...searchOptionDefaults, ...options };
  const lang = options as LangSearchOptions;

  const [includeText, setIncludeText] = useState((lang.includeDomains ?? []).join(", "));
  const [excludeText, setExcludeText] = useState((lang.excludeDomains ?? []).join(", "));

  const parsedFreshness = parseFreshness(lang.freshness);
  const [freshnessPreset, setFreshnessPreset] = useState<FreshnessPreset>(parsedFreshness.preset);
  const [customStart, setCustomStart] = useState(parsedFreshness.start);
  const [customEnd, setCustomEnd] = useState(parsedFreshness.end);

  useEffect(() => {
    const next = parseFreshness(lang.freshness);
    setFreshnessPreset(next.preset);
    if (next.preset === "custom") {
      setCustomStart((prev) => (prev !== next.start ? next.start : prev));
      setCustomEnd((prev) => (prev !== next.end ? next.end : prev));
    }
  }, [lang.freshness]);

  const update = (change: Partial<DeepSeekSearchOptions & LangSearchOptions>) =>
    onChange({ ...options, ...change });

  const handlePresetChange = (newPreset: FreshnessPreset) => {
    setFreshnessPreset(newPreset);
    if (newPreset !== "custom") {
      update({ freshness: newPreset });
    } else {
      const today = getLocalDateString();
      const nextStart = customStart || today;
      setCustomStart(nextStart);
      const nextFreshness = customEnd ? `${nextStart}..${customEnd}` : nextStart;
      update({ freshness: nextFreshness });
    }
  };

  const handleStartChange = (val: string) => {
    setCustomStart(val);
    if (!val) return;
    let nextEnd = customEnd;
    if (nextEnd && nextEnd < val) {
      nextEnd = val;
      setCustomEnd(nextEnd);
    }
    const nextFreshness = nextEnd ? `${val}..${nextEnd}` : val;
    update({ freshness: nextFreshness });
  };

  const handleEndChange = (val: string) => {
    setCustomEnd(val);
    const start = customStart || getLocalDateString();
    if (!customStart) {
      setCustomStart(start);
    }
    if (!val) {
      update({ freshness: start });
    } else if (val >= start) {
      update({ freshness: `${start}..${val}` });
    }
  };

  const chevron = (
    <span className="model-select-control__chevron" aria-hidden="true">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </span>
  );

  return (
    <div className="web-search-options">
      <label className="web-search-option">
        <span className="web-search-option-label">{t("默认结果条数")}</span>
        <SearchNumberInput min={1} max={50} value={values.defaultCount} onChange={(value) => update({ defaultCount: value })} />
      </label>
      <label className="web-search-option">
        <span className="web-search-option-label">{t("请求超时（秒）")}</span>
        <SearchNumberInput min={5} max={120} value={values.timeoutSeconds} onChange={(value) => update({ timeoutSeconds: value })} />
      </label>
      <label className="web-search-option">
        <span className="web-search-option-label">{t("每条结果最多字符数")}</span>
        <SearchNumberInput min={100} max={10000} value={values.maxExcerptCharacters} onChange={(value) => update({ maxExcerptCharacters: value })} />
      </label>
      <div className="web-search-option">
        <span className="web-search-option-text">
          <span className="web-search-option-label">{t("返回网页正文")}</span>
          <span className="web-search-hint">{provider === "doubao"
            ? t("Eidos 会优先使用服务返回的正文；正文缺失时仍使用摘要。正文会占用更多上下文。")
            : t("提取完整正文有助于理解复杂页面，但会消耗更多上下文 Token。")}</span>
        </span>
        <Toggle
          label={t("返回网页正文")}
          checked={values.includePageContent}
          onChange={(checked) => update({ includePageContent: checked })}
        />
      </div>

      {(provider === "langsearch" || provider === "doubao") && (
        <>
          <div className="web-search-option">
            <span className="web-search-option-label">{t("时间范围")}</span>
            <div className="model-select-control web-search-option-select">
              <Select
                aria-label={t("时间范围")}
                value={freshnessPreset}
                onChange={(event) => handlePresetChange(event.target.value as FreshnessPreset)}
              >
                {FRESHNESS_PRESETS.map((preset) => (
                  <option key={preset.value} value={preset.value}>
                    {preset.label}
                  </option>
                ))}
              </Select>
              {chevron}
            </div>
          </div>
          {freshnessPreset === "custom" && (
            <div className="web-search-option web-search-option--sub">
              <span className="web-search-option-text">
                <span className="web-search-option-label">{t("日期范围")}</span>
                <span className="web-search-hint">
                  {provider === "doubao"
                    ? t("用户只填写起始日期时，系统搜索当天发布的内容。用户也可以填写起止日期范围。")
                    : t("支持指定单个起始日期或起止区间（例如 2026-01-01 至 2026-10-21）。")}
                </span>
              </span>
              <span className="web-search-date-range">
                <input
                  type="date"
                  aria-label={t("起始日期")}
                  required
                  value={customStart}
                  onChange={(event) => handleStartChange(event.target.value)}
                />
                <span className="web-search-date-sep">{t("至")}</span>
                <input
                  type="date"
                  aria-label={t("截止日期（可选）")}
                  value={customEnd}
                  min={customStart || undefined}
                  onChange={(event) => handleEndChange(event.target.value)}
                />
              </span>
            </div>
          )}
          <label className="web-search-option">
            <span className="web-search-option-label">{t("仅搜索这些域名")}</span>
            <input
              className="web-search-option-wide"
              aria-label={t("仅搜索这些域名（可选）")}
              value={includeText}
              placeholder="github.com, python.org"
              onChange={(event) => {
                setIncludeText(event.target.value);
                update({
                  includeDomains: event.target.value
                    .split(/[,，\n]/)
                    .map((v) => v.trim())
                    .filter(Boolean),
                });
              }}
            />
          </label>
          <label className="web-search-option">
            <span className="web-search-option-text">
              <span className="web-search-option-label">{t("排除这些域名")}</span>
              {provider === "doubao" && <span className="web-search-hint">{t("豆包搜索最多支持排除 5 个域名。")}</span>}
            </span>
            <input
              className="web-search-option-wide"
              aria-label={t("排除这些域名（可选）")}
              value={excludeText}
              placeholder="adsite.com, spam.org"
              onChange={(event) => {
                setExcludeText(event.target.value);
                update({
                  excludeDomains: event.target.value
                    .split(/[,，\n]/)
                    .map((v) => v.trim())
                    .filter(Boolean),
                });
              }}
            />
          </label>
        </>
      )}
    </div>
  );
}
