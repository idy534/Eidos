import type {
  AppUpdateErrorCode,
  AppUpdateManualReason,
  AppUpdatePhase,
  AppUpdateState,
} from "../shared/app-update.js";
import { isReleaseVersion } from "../shared/app-update.js";

/** GitHub repository that publishes Eidos App releases. Must match `publish` in electron-builder.yml. */
export const APP_UPDATE_REPOSITORY = { owner: "idy534", repo: "Eidos" } as const;
const RELEASES_URL = `https://github.com/${APP_UPDATE_REPOSITORY.owner}/${APP_UPDATE_REPOSITORY.repo}/releases`;

export const INITIAL_CHECK_DELAY_MS = 10_000;
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const PROGRESS_PUBLISH_INTERVAL_MS = 250;

export function appUpdateReleaseUrl(version?: string): string {
  return version !== undefined && isReleaseVersion(version) ? `${RELEASES_URL}/tag/v${version}` : `${RELEASES_URL}/latest`;
}

/** Squirrel.Mac only accepts an update signed by the same stable identity; ad-hoc requirements pin one build's cdhash. */
export function hasStableSigningRequirement(codesignOutput: string): boolean {
  return /^designated => .*\b(?:certificate|anchor)\b/m.test(codesignOutput);
}

/** Squirrel.Mac cannot replace a bundle on a read-only or translocated volume. */
export function isReadOnlyAppLocation(appBundlePath: string): boolean {
  return appBundlePath.startsWith("/Volumes/") || appBundlePath.includes("/AppTranslocation/");
}

export function classifySquirrelError(message: string): AppUpdateErrorCode {
  return /code requirement|code signature|did not pass validation/i.test(message) ? "signature_mismatch" : "install_failed";
}

export interface UpdateCheckResult {
  isUpdateAvailable: boolean;
  updateInfo: { version: string; files?: ReadonlyArray<{ url: string; size?: number }> };
}

export interface CancellationHandle {
  cancel(): void;
  readonly cancelled: boolean;
}

export interface ProgressInfo {
  transferred: number;
  total: number;
}

/** The subset of electron-updater and Electron's native autoUpdater the controller uses. */
export interface AppUpdaterPort {
  checkForUpdates(): Promise<UpdateCheckResult | null>;
  downloadUpdate(token: CancellationHandle): Promise<unknown>;
  quitAndInstall(): void;
  onDownloadProgress(listener: (progress: ProgressInfo) => void): void;
  /** Squirrel.Mac staged and verified the update. */
  onNativeDownloaded(listener: () => void): void;
  /** Squirrel.Mac rejected or failed to stage the update. */
  onNativeError(listener: (error: Error) => void): void;
}

export interface AppUpdateDependencies {
  enabled: boolean;
  currentVersion: string;
  updater(): AppUpdaterPort;
  createCancellation(): CancellationHandle;
  installEligibility(): Promise<"ok" | AppUpdateManualReason>;
  requestInstall(): void;
  openExternal(url: string): Promise<void>;
  publish(state: AppUpdateState): void;
  log(level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>): void;
  now?(): number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function zipBytes(result: UpdateCheckResult): number | undefined {
  const zip = result.updateInfo.files?.find((file) => file.url.endsWith(".zip"));
  return typeof zip?.size === "number" && Number.isSafeInteger(zip.size) && zip.size > 0 ? zip.size : undefined;
}

/**
 * Single owner of the desktop update state. Download and staging are delegated
 * to electron-updater and Squirrel.Mac; this class only sequences user intents.
 */
export class AppUpdateController {
  private phase: AppUpdatePhase;
  private port: AppUpdaterPort | undefined;
  private cancellation: CancellationHandle | undefined;
  private nativeReady = false;
  private lastProgressPublish = 0;
  private initialTimer: ReturnType<typeof setTimeout> | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(private readonly deps: AppUpdateDependencies) {
    this.phase = deps.enabled ? { status: "idle" } : { status: "disabled" };
  }

  getState(): AppUpdateState {
    return { ...this.phase, currentVersion: this.deps.currentVersion };
  }

  start(): void {
    if (!this.deps.enabled || this.stopped || this.initialTimer || this.intervalTimer) return;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      void this.check({ background: true });
    }, INITIAL_CHECK_DELAY_MS);
    this.intervalTimer = setInterval(() => void this.check({ background: true }), CHECK_INTERVAL_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.initialTimer = undefined;
    this.intervalTimer = undefined;
    this.cancellation?.cancel();
  }

  async check({ background }: { background: boolean }): Promise<AppUpdateState> {
    if (!this.deps.enabled || this.stopped) return this.getState();
    const status = this.phase.status;
    if (status === "checking" || status === "downloading" || status === "verifying" || status === "ready") {
      return this.getState();
    }
    const previous = this.phase;
    this.setPhase({ status: "checking" });
    try {
      const result = await this.updaterPort().checkForUpdates();
      if (!result?.isUpdateAvailable) {
        this.setPhase({ status: "idle" });
        return this.getState();
      }
      const version = result.updateInfo.version;
      if (!isReleaseVersion(version)) throw new Error("update version is not a release version");
      const eligibility = await this.deps.installEligibility();
      if (eligibility !== "ok") {
        this.deps.log("info", "Update requires manual installation", { version, reason: eligibility });
        this.setPhase({ status: "manual", version, reason: eligibility });
        return this.getState();
      }
      const downloadBytes = zipBytes(result);
      this.setPhase(downloadBytes === undefined ? { status: "available", version } : { status: "available", version, downloadBytes });
    } catch (error) {
      this.deps.log("warn", "Update check failed", { background, error: errorMessage(error) });
      // A quiet background check must not replace an offer the user already sees.
      if (background) this.setPhase(previous.status === "error" ? { status: "idle" } : previous);
      else this.setPhase({ status: "error", code: "check_failed" });
    }
    return this.getState();
  }

  async download(): Promise<AppUpdateState> {
    const phase = this.phase;
    const version = phase.status === "available"
      ? phase.version
      : phase.status === "error" && phase.code === "download_failed" ? phase.version : undefined;
    if (!version || this.stopped) return this.getState();
    const token = this.deps.createCancellation();
    this.cancellation = token;
    this.nativeReady = false;
    this.lastProgressPublish = 0;
    this.setPhase({ status: "downloading", version, transferredBytes: 0, totalBytes: phase.status === "available" ? phase.downloadBytes ?? 0 : 0 });
    try {
      await this.updaterPort().downloadUpdate(token);
      if (this.cancellation !== token) return this.getState();
      this.cancellation = undefined;
      if (this.nativeReady) this.staged(version);
      else this.setPhase({ status: "verifying", version });
    } catch (error) {
      if (this.cancellation !== token) return this.getState();
      this.cancellation = undefined;
      if (token.cancelled) {
        this.deps.log("info", "Update download canceled", { version });
        this.setPhase({ status: "available", version });
      } else {
        this.deps.log("warn", "Update download failed", { version, error: errorMessage(error) });
        this.setPhase({ status: "error", code: "download_failed", version });
      }
    }
    return this.getState();
  }

  cancelDownload(): AppUpdateState {
    if (this.phase.status === "downloading") this.cancellation?.cancel();
    return this.getState();
  }

  install(): AppUpdateState {
    if (this.phase.status === "ready" && !this.stopped) {
      this.deps.log("info", "Restarting to install update", { version: this.phase.version });
      this.deps.requestInstall();
    }
    return this.getState();
  }

  /** Called at the end of the quit flow once Runtime has shut down. */
  quitAndInstall(): void {
    this.updaterPort().quitAndInstall();
  }

  async openReleasePage(): Promise<void> {
    const phase = this.phase;
    await this.deps.openExternal(appUpdateReleaseUrl("version" in phase ? phase.version : undefined));
  }

  private updaterPort(): AppUpdaterPort {
    if (this.port) return this.port;
    const port = this.deps.updater();
    port.onDownloadProgress((progress) => this.handleProgress(progress));
    port.onNativeDownloaded(() => this.handleNativeDownloaded());
    port.onNativeError((error) => this.handleNativeError(error));
    this.port = port;
    return port;
  }

  private handleProgress({ transferred, total }: ProgressInfo): void {
    if (this.phase.status !== "downloading") return;
    const now = this.deps.now?.() ?? Date.now();
    const complete = total > 0 && transferred >= total;
    if (!complete && now - this.lastProgressPublish < PROGRESS_PUBLISH_INTERVAL_MS) return;
    this.lastProgressPublish = now;
    const safe = (value: number) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
    this.setPhase({ ...this.phase, transferredBytes: safe(transferred), totalBytes: safe(total) });
  }

  private handleNativeDownloaded(): void {
    this.nativeReady = true;
    if (this.phase.status === "verifying") this.staged(this.phase.version);
  }

  /**
   * The user already confirmed the update when the download started, so a
   * verified update restarts right away. The quit flow still asks before
   * stopping active runs; if the user keeps them, the update stays `ready`.
   */
  private staged(version: string): void {
    this.deps.log("info", "Update staged", { version });
    this.setPhase({ status: "ready", version });
    this.install();
  }

  private handleNativeError(error: Error): void {
    const phase = this.phase;
    if (phase.status !== "verifying" && phase.status !== "downloading" && phase.status !== "ready") {
      this.deps.log("warn", "Ignoring native updater error outside an install", { error: errorMessage(error) });
      return;
    }
    const code = classifySquirrelError(errorMessage(error));
    this.deps.log("error", "Update staging failed", { version: phase.version, code, error: errorMessage(error) });
    this.cancellation = undefined;
    this.nativeReady = false;
    this.setPhase({ status: "error", code, version: phase.version });
  }

  private setPhase(phase: AppUpdatePhase): void {
    this.phase = phase;
    this.deps.publish(this.getState());
  }
}
