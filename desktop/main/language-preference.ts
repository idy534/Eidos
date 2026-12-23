import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { t } from "../shared/i18n/index.js";
import { isLanguagePreference, type LanguagePreference } from "../shared/i18n/language.js";

// Its own file: the keep-awake preference file is rewritten whole on every save.
const MAX_PREFERENCE_BYTES = 4_096;

/**
 * The saved interface language. Without one, an install that already has data stays Chinese and a
 * new install follows the system. That first decision is saved, so it still holds once data exists.
 */
export function loadLanguagePreference(filePath: string, databasePath: string): LanguagePreference {
  try {
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (fstatSync(fd).isFile()) {
        const buffer = Buffer.alloc(MAX_PREFERENCE_BYTES + 1);
        const count = readSync(fd, buffer, 0, buffer.length, 0);
        const data: unknown = count > MAX_PREFERENCE_BYTES ? null : JSON.parse(buffer.toString("utf8", 0, count));
        if (data && typeof data === "object" && "version" in data && data.version === 1
          && "language" in data && isLanguagePreference(data.language)) {
          return data.language;
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const preference = existsSync(databasePath) ? "zh-CN" : "system";
      try {
        saveLanguagePreference(filePath, preference);
      } catch {
        // Not saved: the next launch decides again.
      }
      return preference;
    }
  }
  // Unreadable or unrecognised: decide without overwriting the file.
  return existsSync(databasePath) ? "zh-CN" : "system";
}

export function saveLanguagePreference(filePath: string, preference: LanguagePreference): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, language: preference }, null, 2), "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, filePath);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* Preserve the original save error. */ }
    throw error;
  }
}

export function parseLanguagePreference(input: unknown): LanguagePreference {
  if (isLanguagePreference(input)) return input;
  throw new Error(t("设置参数无效。"));
}
