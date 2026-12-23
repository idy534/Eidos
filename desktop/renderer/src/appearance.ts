import { t } from "../../shared/i18n/index.js";
// Accent colour and glass material, stored and applied like the theme preference.
export type AccentPreference = "blue" | "purple" | "pink" | "orange" | "lime" | "green" | "sky" | "slate";
export type GlassPreference = "standard" | "reduced";

export const ACCENT_STORAGE_KEY = "eidos.accentPreference";
export const GLASS_STORAGE_KEY = "eidos.glassPreference";

export const ACCENT_CHOICES: readonly { value: AccentPreference; label: string }[] = [
  { value: "blue", get label() { return t("蓝色"); } },
  { value: "purple", get label() { return t("紫色"); } },
  { value: "pink", get label() { return t("粉色"); } },
  { value: "orange", get label() { return t("橙色"); } },
  { value: "lime", get label() { return t("青柠色"); } },
  { value: "green", get label() { return t("绿色"); } },
  { value: "sky", get label() { return t("天蓝色"); } },
  { value: "slate", get label() { return t("石板蓝"); } },
];

export function isAccentPreference(value: unknown): value is AccentPreference {
  return ACCENT_CHOICES.some((choice) => choice.value === value);
}

export function isGlassPreference(value: unknown): value is GlassPreference {
  return value === "standard" || value === "reduced";
}

function readStored<T>(key: string, accept: (value: unknown) => value is T, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return accept(raw) ? raw : fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export function readAccentPreference(): AccentPreference {
  return readStored(ACCENT_STORAGE_KEY, isAccentPreference, "blue");
}

export function writeAccentPreference(preference: AccentPreference): void {
  writeStored(ACCENT_STORAGE_KEY, preference);
}

export function applyAccentPreference(preference: AccentPreference): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (preference === "blue") delete root.dataset.accent;
  else root.dataset.accent = preference;
}

export function readGlassPreference(): GlassPreference {
  return readStored(GLASS_STORAGE_KEY, isGlassPreference, "standard");
}

export function writeGlassPreference(preference: GlassPreference): void {
  writeStored(GLASS_STORAGE_KEY, preference);
}

export function applyGlassPreference(preference: GlassPreference): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (preference === "reduced") root.dataset.glass = "reduced";
  else delete root.dataset.glass;
}
