// Accent colour and glass material, stored and applied like the theme preference.
export type AccentPreference = "blue" | "purple" | "pink" | "orange" | "lime" | "green" | "sky" | "slate";
export type GlassPreference = "standard" | "reduced";

export const ACCENT_STORAGE_KEY = "eidos.accentPreference";
export const GLASS_STORAGE_KEY = "eidos.glassPreference";

export const ACCENT_CHOICES: readonly { value: AccentPreference; label: string }[] = [
  { value: "blue", label: "蓝色" },
  { value: "purple", label: "紫色" },
  { value: "pink", label: "粉色" },
  { value: "orange", label: "橙色" },
  { value: "lime", label: "青柠色" },
  { value: "green", label: "绿色" },
  { value: "sky", label: "天蓝色" },
  { value: "slate", label: "石板蓝" },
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
