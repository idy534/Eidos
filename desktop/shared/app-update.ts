/**
 * Desktop application update contract shared by Main, preload and Renderer.
 *
 * Main owns the only update state. Renderer reads snapshots and sends intents;
 * it never supplies URLs, file paths or versions.
 */

export type AppUpdateErrorCode =
  | "check_failed"
  | "download_failed"
  | "signature_mismatch"
  | "install_failed";

export type AppUpdateManualReason =
  | "unsigned_build"
  | "read_only_location";

export type AppUpdatePhase =
  | { status: "disabled" }
  | { status: "idle" }
  | { status: "checking" }
  | { status: "available"; version: string; downloadBytes?: number }
  | { status: "downloading"; version: string; transferredBytes: number; totalBytes: number }
  | { status: "verifying"; version: string }
  | { status: "ready"; version: string }
  | { status: "manual"; version: string; reason: AppUpdateManualReason }
  | { status: "error"; code: AppUpdateErrorCode; version?: string };

export type AppUpdateState = AppUpdatePhase & { currentVersion: string };

/** Strict `major.minor.patch` with an optional pre-release; no build metadata or path characters. */
const RELEASE_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.]{1,32})?$/;

export function isReleaseVersion(value: unknown): value is string {
  return typeof value === "string" && RELEASE_VERSION.test(value);
}

/** Visible progress, clamped to 0–100. Unknown totals report 0. */
export function appUpdateProgressPercent(state: AppUpdatePhase): number {
  if (state.status !== "downloading" || state.totalBytes <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((state.transferredBytes / state.totalBytes) * 100)));
}
