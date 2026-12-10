import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyAccentPreference,
  applyGlassPreference,
  readAccentPreference,
  readGlassPreference,
  writeAccentPreference,
  writeGlassPreference,
} from "./appearance.js";

afterEach(() => {
  delete document.documentElement.dataset.accent;
  delete document.documentElement.dataset.glass;
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("appearance preferences", () => {
  it("defaults to the blue accent and standard glass, ignoring unknown stored values", () => {
    expect(readAccentPreference()).toBe("blue");
    expect(readGlassPreference()).toBe("standard");
    window.localStorage.setItem("eidos.accentPreference", "teal");
    window.localStorage.setItem("eidos.glassPreference", "clear");
    expect(readAccentPreference()).toBe("blue");
    expect(readGlassPreference()).toBe("standard");
  });

  it("round-trips stored choices and maps them onto the root element", () => {
    writeAccentPreference("pink");
    writeGlassPreference("reduced");
    expect(readAccentPreference()).toBe("pink");
    expect(readGlassPreference()).toBe("reduced");
    applyAccentPreference("pink");
    applyGlassPreference("reduced");
    expect(document.documentElement.dataset.accent).toBe("pink");
    expect(document.documentElement.dataset.glass).toBe("reduced");
    applyAccentPreference("blue");
    applyGlassPreference("standard");
    expect(document.documentElement.dataset.accent).toBeUndefined();
    expect(document.documentElement.dataset.glass).toBeUndefined();
  });

  it("falls back to defaults when storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(readAccentPreference()).toBe("blue");
    expect(() => writeGlassPreference("reduced")).not.toThrow();
  });
});
