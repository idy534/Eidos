// Interface language for Electron main and the renderer. The Chinese source text is the message
// key, so the Chinese UI needs no catalog and ./en holds the English. Call t() when the text is
// shown, never at module load, so a language switch reaches it.
import i18next from "i18next";
import { en } from "./en/index.js";
import type { Language, LanguagePreference } from "./language.js";

export type { Language, LanguagePreference } from "./language.js";
export { isLanguagePreference, resolveLanguage } from "./language.js";

export type MessageKey = keyof typeof en;
export type MessageParams = Record<string, string | number | null | undefined>;
export type CatalogEntry = string | { one: string; other: string };

function resources(catalog: Record<string, CatalogEntry>): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [key, entry] of Object.entries(catalog)) {
    if (typeof entry === "string") flat[key] = entry;
    else {
      flat[`${key}_one`] = entry.one;
      flat[`${key}_other`] = entry.other;
    }
  }
  return flat;
}

const instance = i18next.createInstance();
void instance.init({
  lng: "zh-CN",
  fallbackLng: false,
  initAsync: false,
  keySeparator: false,
  nsSeparator: false,
  interpolation: { escapeValue: false },
  resources: { en: { translation: resources(en) } },
});

let language: Language = "zh-CN";
const listeners = new Set<() => void>();

export function getLanguage(): Language {
  return language;
}

export function setLanguage(next: Language): void {
  if (next === language) return;
  language = next;
  void instance.changeLanguage(next);
  for (const listener of listeners) listener();
}

export function subscribeLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The message in the current language. A `count` param picks the English plural form. */
export function t(key: MessageKey, params?: MessageParams): string {
  return instance.t(key as string, (params ?? {}) as Record<string, unknown>) as unknown as string;
}

/** Marks a key stored in a constant; translate it with t() where it is shown. */
export function msg<Key extends MessageKey>(key: Key): Key {
  return key;
}

/** A space between two separately rendered pieces in languages that separate words. */
export function wordSpace(): string {
  return language === "en" ? " " : "";
}

/** Locale for date and number formatting. Chinese keeps following the system, as before. */
export function uiLocale(): string | undefined {
  return language === "en" ? "en-US" : undefined;
}
