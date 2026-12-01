import { afterEach, describe, expect, it, vi } from "vitest";
import { applyThemePreference, resolveTheme, subscribeResolvedTheme } from "./theme.js";

describe("theme resolution and subscription", () => {
  const originalMatchMedia = window.matchMedia;
  const runtimeDescriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");

  afterEach(() => {
    delete document.documentElement.dataset.theme;
    window.matchMedia = originalMatchMedia;
    if (runtimeDescriptor) {
      Object.defineProperty(window, "eidosRuntime", runtimeDescriptor);
    } else {
      delete (window as Partial<Window>).eidosRuntime;
    }
    vi.restoreAllMocks();
  });

  it("resolves explicit preferences and falls back to system media query", () => {
    window.matchMedia = vi.fn().mockImplementation(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("dark")).toBe("dark");
    expect(resolveTheme("system")).toBe("dark");

    applyThemePreference("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(resolveTheme()).toBe("light");

    applyThemePreference("system");
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(resolveTheme()).toBe("dark");
  });

  it("notifies subscribers and syncs nativeTheme source via eidosRuntime", () => {
    const setThemeSource = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { eidosRuntime: { setThemeSource: typeof setThemeSource } }).eidosRuntime = {
      setThemeSource,
    };

    const listener = vi.fn();
    const unsubscribe = subscribeResolvedTheme(listener);

    applyThemePreference("dark");
    expect(listener).toHaveBeenCalledWith("dark");
    expect(setThemeSource).toHaveBeenCalledWith("dark");

    applyThemePreference("light");
    expect(listener).toHaveBeenCalledWith("light");
    expect(setThemeSource).toHaveBeenCalledWith("light");

    unsubscribe();
    listener.mockClear();
    applyThemePreference("dark");
    expect(listener).not.toHaveBeenCalled();
  });
});
