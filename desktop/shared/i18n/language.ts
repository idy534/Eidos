export type Language = "zh-CN" | "en";
export type LanguagePreference = "system" | Language;

export interface LanguageSettings {
  preference: LanguagePreference;
  language: Language;
}

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === "system" || value === "zh-CN" || value === "en";
}

/** "system" follows the first preferred system language: Chinese stays Chinese, anything else English. */
export function resolveLanguage(preference: LanguagePreference, systemLanguages: readonly string[]): Language {
  if (preference !== "system") return preference;
  return systemLanguages[0]?.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}
