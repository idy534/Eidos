import React, { useEffect, useId, useState } from "react";
import type { PersonalizationPreferences } from "../../../../shared/personalization.js";
import type { LanguagePreference } from "../../../../shared/i18n/language.js";
import { Button } from "../Button.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { Select } from "../Select.js";
import { MarkdownEditor } from "../MarkdownEditor.js";
import { applyThemePreference, readThemePreference, writeThemePreference, type ThemePreference } from "../../theme.js";
import {
  ACCENT_CHOICES,
  applyAccentPreference,
  applyGlassPreference,
  readAccentPreference,
  readGlassPreference,
  writeAccentPreference,
  writeGlassPreference,
  type AccentPreference,
  type GlassPreference,
} from "../../appearance.js";
import { SegmentedControl } from "../SegmentedControl.js";
import { SettingRow } from "./SettingRow.js";
import { SettingSection } from "./SettingSection.js";
import { usePersonalizationSettings } from "./usePersonalizationSettings.js";
import { t, msg, type MessageKey } from "../../../../shared/i18n/index.js";
export { discardPersonalizationDraft } from "./usePersonalizationSettings.js";

type ChoiceKey = "responseLanguage" | "tone" | "responseLength" | "outputFormat";
// Short, single-word choices read best as a segmented control; the rest stay pop-up menus.
const SEGMENTED_CHOICES = new Set<ChoiceKey>(["tone", "responseLength"]);
const themeOptions = [
  { value: "system", get label() { return t("跟随系统"); } },
  { value: "light", get label() { return t("浅色"); } },
  { value: "dark", get label() { return t("深色"); } },
] as const satisfies readonly { value: ThemePreference; label: string }[];
const glassOptions = [
  { value: "standard", get label() { return t("标准"); } },
  { value: "reduced", get label() { return t("降低透明度"); } },
] as const satisfies readonly { value: GlassPreference; label: string }[];
// Language names are shown in their own language; only "follow the system" is translated.
const languageOptions = [
  { value: "system", get label() { return t("跟随系统"); } },
  { value: "zh-CN", get label() { return t("简体中文"); } },
  { value: "en", label: "English" },
] as const satisfies readonly { value: LanguagePreference; label: string }[];
// English and Korean read the same in every interface language, so they have no catalog entry.
type Endonym = "English" | "한국어";
const optionLabel = (label: MessageKey | Endonym) => label === "English" || label === "한국어" ? label : t(label);
const choices: { key: ChoiceKey; label: string; fallback: string; options: [string, MessageKey | Endonym][] }[] = [
  { key: "responseLanguage", get label() { return t("回答语言"); }, fallback: "auto", options: [["auto", msg("自动跟随提问")], ["zh-CN", msg("简体中文")], ["zh-TW", msg("繁體中文")], ["en", "English"], ["ja", msg("日本語")], ["ko", "한국어"], ["custom", msg("其他语言")]] },
  { key: "tone", get label() { return t("语气"); }, fallback: "default", options: [["default", msg("默认")], ["direct", msg("直接")], ["friendly", msg("友好")], ["formal", msg("正式")]] },
  { key: "responseLength", get label() { return t("回答长度"); }, fallback: "auto", options: [["auto", msg("自动")], ["concise", msg("简短")], ["standard", msg("适中")], ["detailed", msg("详细")]] },
  { key: "outputFormat", get label() { return t("输出格式偏好"); }, fallback: "auto", options: [["auto", msg("自动")], ["conclusion_first", msg("先给结论")], ["paragraphs", msg("偏好段落")], ["lists", msg("偏好列表")]] },
];

export function PersonalizationSettings({ ready = true, paused = false, onShowToast, onDirtyChange, onBusyChange }: {
  ready?: boolean | undefined;
  paused?: boolean | undefined;
  onShowToast?: ((message: string, type: "success" | "info" | "error") => void) | undefined;
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  onBusyChange?: ((busy: boolean) => void) | undefined;
}) {
  const id = useId();
  const [reloadOpen, setReloadOpen] = useState(false);
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => readThemePreference());
  const [accentPreference, setAccentPreference] = useState<AccentPreference>(() => readAccentPreference());
  const [glassPreference, setGlassPreference] = useState<GlassPreference>(() => readGlassPreference());
  const { saved, draft, busy, error, dirty, languageError, load, update, handleBlur } = usePersonalizationSettings({ ready, paused, onShowToast, onDirtyChange, onBusyChange });

  return (
    <div className="settings-panel personalization-settings" aria-busy={busy !== null}>
      <header className="settings-panel-header">
        <h1>{t("个性化")}</h1>
        <p className="settings-panel-subtitle">{t("设置 Eidos 的回答方式和个人偏好。保存后的设置会用于新任务。")}</p>
      </header>
      {!ready && <p role="status">{t("Runtime 暂不可用。Eidos 会保留你尚未保存的修改。")}</p>}
      {busy === "load" && <p role="status">{t("Eidos 正在读取个性化设置…")}</p>}
      {error && (
        <div className="personalization-status" role="alert">
          <span>{error}</span>
          <Button variant="secondary" size="small" disabled={!ready || busy !== null} onClick={() => dirty ? setReloadOpen(true) : void load()}>{t("重新读取")}</Button>
        </div>
      )}
      <SettingSection title={t("外观")}>
        <InterfaceLanguageRow labelId={`${id}-language`} onShowToast={onShowToast} />
        <SettingRow
          title={<span id={`${id}-theme`}>{t("主题")}</span>}
          action={
            <SegmentedControl
              ariaLabelledBy={`${id}-theme`}
              value={themePreference}
              options={themeOptions}
              onChange={(next) => {
                setThemePreference(next);
                writeThemePreference(next);
                applyThemePreference(next);
              }}
            />
          }
        />
        <SettingRow
          title={<span id={`${id}-accent`}>{t("强调色")}</span>}
          action={
            <AccentSwatches
              labelledBy={`${id}-accent`}
              value={accentPreference}
              onChange={(next) => {
                setAccentPreference(next);
                writeAccentPreference(next);
                applyAccentPreference(next);
              }}
            />
          }
        />
        <SettingRow
          title={<span id={`${id}-glass`}>{t("玻璃效果")}</span>}
          description={t("默认跟随系统的“降低透明度”")}
          action={
            <SegmentedControl
              ariaLabelledBy={`${id}-glass`}
              value={glassPreference}
              options={glassOptions}
              onChange={(next) => {
                setGlassPreference(next);
                writeGlassPreference(next);
                applyGlassPreference(next);
              }}
            />
          }
        />
      </SettingSection>
      <form onSubmit={event => { event.preventDefault(); handleBlur(); }}>
        <fieldset className="personalization-fields" disabled={!ready || !saved || busy === "load"}>
          <SettingSection title={t("语言与表达")}>
            {choices.map(choice => SEGMENTED_CHOICES.has(choice.key) ? (
              <SettingRow
                key={choice.key}
                title={<span id={`${id}-${choice.key}`}>{choice.label}</span>}
                action={
                  <SegmentedControl
                    ariaLabelledBy={`${id}-${choice.key}`}
                    value={draft[choice.key] ?? choice.fallback}
                    options={choice.options.map(([value, label]) => ({ value, label: optionLabel(label) }))}
                    onChange={value => update(choice.key, value as PersonalizationPreferences[ChoiceKey], true)}
                  />
                }
              />
            ) : (
              <SettingRow
                key={choice.key}
                title={<label htmlFor={`${id}-${choice.key}`}>{choice.label}</label>}
                action={
                  <Select
                    id={`${id}-${choice.key}`}
                    value={draft[choice.key] ?? choice.fallback}
                    onChange={event => update(choice.key, event.target.value as PersonalizationPreferences[ChoiceKey], true)}
                  >
                    {choice.options.map(([value, label]) => <option key={value} value={value}>{optionLabel(label)}</option>)}
                  </Select>
                }
              />
            ))}
            {draft.responseLanguage === "custom" && (
              <SettingRow
                title={<label htmlFor={`${id}-custom-language`}>{t("其他回答语言")}</label>}
                action={
                  <input
                    id={`${id}-custom-language`}
                    className="personalization-inline-field personalization-inline-field--short"
                    value={draft.customLanguage ?? ""}
                    maxLength={80}
                    placeholder={t("例如：Español")}
                    aria-invalid={Boolean(languageError)}
                    aria-describedby={languageError ? `${id}-language-error` : undefined}
                    onChange={event => update("customLanguage", event.target.value)}
                    onBlur={handleBlur}
                  />
                }
              >
                {languageError && <p id={`${id}-language-error`} className="field-error" role="alert">{t("请填写回答语言。")}</p>}
              </SettingRow>
            )}
          </SettingSection>
          <SettingSection title={t("关于你")}>
            <SettingRow
              title={<label htmlFor={`${id}-name`}>{t("称呼")}</label>}
              action={
                <input
                  id={`${id}-name`}
                  className="personalization-inline-field"
                  value={draft.preferredName ?? ""}
                  maxLength={100}
                  placeholder={t("你希望 Eidos 如何称呼你")}
                  onChange={event => update("preferredName", event.target.value)}
                  onBlur={handleBlur}
                />
              }
            />
            <SettingRow
              title={<label htmlFor={`${id}-role`}>{t("角色")}</label>}
              action={
                <input
                  id={`${id}-role`}
                  className="personalization-inline-field"
                  value={draft.role ?? ""}
                  maxLength={300}
                  placeholder={t("例如：产品经理、开发者、学生")}
                  onChange={event => update("role", event.target.value)}
                  onBlur={handleBlur}
                />
              }
            />
            <SettingRow title={<label htmlFor={`${id}-topics`}>{t("熟悉的领域")}</label>}>
              <textarea
                id={`${id}-topics`}
                rows={3}
                value={draft.familiarTopics ?? ""}
                maxLength={2000}
                placeholder={t("例如：我熟悉 TypeScript 和产品设计，正在学习 Python。")}
                onChange={event => update("familiarTopics", event.target.value)}
                onBlur={handleBlur}
              />
            </SettingRow>
          </SettingSection>
          <SettingSection title={t("自定义指令")}>
            <MarkdownEditor
              ariaLabel={t("自定义指令")}
              value={draft.customInstructions ?? ""}
              maxLength={16384}
              rows={8}
              disabled={!ready || !saved || busy === "load"}
              allowExpand={false}
              placeholder={t("例如：请使用短句。你给出建议时，请说明依据。")}
              onChange={value => update("customInstructions", value)}
              onBlur={handleBlur}
              hideCount
            />
          </SettingSection>
        </fieldset>
      </form>
      <ConfirmDialog
        open={reloadOpen}
        title={t("重新读取个性化设置？")}
        description={t("Eidos 会载入最新设置。你尚未保存的修改将被丢弃。")}
        confirmLabel={t("丢弃并重新读取")}
        isDestructive
        onCancel={() => setReloadOpen(false)}
        onConfirm={() => { setReloadOpen(false); void load(); }}
      />
    </div>
  );
}

function AccentSwatches({ value, onChange, labelledBy }: {
  value: AccentPreference;
  onChange: (value: AccentPreference) => void;
  labelledBy: string;
}) {
  const move = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = ACCENT_CHOICES[(index + step + ACCENT_CHOICES.length) % ACCENT_CHOICES.length];
    if (!next) return;
    onChange(next.value);
    const group = event.currentTarget.parentElement;
    group?.querySelector<HTMLButtonElement>(`[data-accent-choice="${next.value}"]`)?.focus();
  };
  return (
    <div className="accent-swatches" role="radiogroup" aria-labelledby={labelledBy}>
      {ACCENT_CHOICES.map((choice, index) => (
        <button
          key={choice.value}
          type="button"
          role="radio"
          aria-checked={choice.value === value}
          aria-label={choice.label}
          title={choice.label}
          tabIndex={choice.value === value ? 0 : -1}
          data-accent-choice={choice.value}
          className={`accent-swatch accent-swatch--${choice.value}`}
          onClick={() => onChange(choice.value)}
          onKeyDown={(event) => move(event, index)}
        />
      ))}
    </div>
  );
}

/** The language of Eidos itself. The reply language is a separate preference further down. */
function InterfaceLanguageRow({ labelId, onShowToast }: {
  labelId: string;
  onShowToast?: ((message: string, type: "success" | "info" | "error") => void) | undefined;
}) {
  const [preference, setPreference] = useState<LanguagePreference | null>(null);
  useEffect(() => {
    let current = true;
    void window.eidosRuntime?.readLanguageSettings?.().then(
      (settings) => { if (current) setPreference(settings.preference); },
      () => undefined,
    );
    return () => { current = false; };
  }, []);
  if (preference === null) return null;
  return (
    <SettingRow
      title={<span id={labelId}>{t("界面语言")}</span>}
      action={
        <SegmentedControl
          ariaLabelledBy={labelId}
          value={preference}
          options={languageOptions}
          onChange={(next) => {
            const previous = preference;
            setPreference(next);
            window.eidosRuntime.saveLanguagePreference(next).catch(() => {
              setPreference(previous);
              onShowToast?.(t("无法保存界面语言。请重试。"), "error");
            });
          }}
        />
      }
    />
  );
}
