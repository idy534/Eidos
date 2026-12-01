export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "eidos.themePreference";

const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";
const resolvedThemeListeners = new Set<(theme: ResolvedTheme) => void>();
let mediaQuerySubscribed = false;

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function readThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

export function resolveTheme(preference?: ThemePreference): ResolvedTheme {
  if (preference === "light" || preference === "dark") {
    return preference;
  }
  if (preference === undefined && typeof document !== "undefined") {
    const explicit = document.documentElement.dataset.theme;
    if (explicit === "light" || explicit === "dark") {
      return explicit;
    }
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia(DARK_MEDIA_QUERY).matches ? "dark" : "light";
  }
  return "light";
}

function notifyResolvedThemeListeners(theme: ResolvedTheme): void {
  for (const listener of resolvedThemeListeners) {
    listener(theme);
  }
}

function ensureSystemThemeListener(): void {
  if (mediaQuerySubscribed) return;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  const media = window.matchMedia(DARK_MEDIA_QUERY);
  const handleChange = () => {
    if (typeof document !== "undefined") {
      const explicit = document.documentElement.dataset.theme;
      if (explicit === "light" || explicit === "dark") return;
    }
    notifyResolvedThemeListeners(media.matches ? "dark" : "light");
  };
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", handleChange);
    mediaQuerySubscribed = true;
  }
}

export function subscribeResolvedTheme(listener: (theme: ResolvedTheme) => void): () => void {
  ensureSystemThemeListener();
  resolvedThemeListeners.add(listener);
  return () => {
    resolvedThemeListeners.delete(listener);
  };
}

export function applyThemePreference(preference: ThemePreference): void {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (preference === "light" || preference === "dark") {
      root.dataset.theme = preference;
    } else {
      delete root.dataset.theme;
    }
  }
  notifyResolvedThemeListeners(resolveTheme(preference));
  if (typeof window !== "undefined") {
    const runtime = (window as {
      eidosRuntime?: { setThemeSource?: (source: ThemePreference) => Promise<void> };
    }).eidosRuntime;
    void runtime?.setThemeSource?.(preference)?.catch?.(() => undefined);
  }
}

export function writeThemePreference(preference: ThemePreference): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}
