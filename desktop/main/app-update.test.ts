import assert from "node:assert/strict";
import test from "node:test";

import {
  AppUpdateController,
  appUpdateReleaseUrl,
  classifySquirrelError,
  hasStableSigningRequirement,
  isReadOnlyAppLocation,
  type AppUpdateDependencies,
  type AppUpdaterPort,
  type CancellationHandle,
  type ProgressInfo,
  type UpdateCheckResult,
} from "./app-update.js";
import { appUpdateProgressPercent, isReleaseVersion, type AppUpdateState } from "../shared/app-update.js";

interface Harness {
  controller: AppUpdateController;
  published: AppUpdateState[];
  calls: { check: number; download: number; install: number; quitAndInstall: number; opened: string[] };
  progress(info: ProgressInfo): void;
  nativeDownloaded(): void;
  nativeError(error: Error): void;
  resolveDownload(): void;
  rejectDownload(error: Error): void;
  lastToken(): CancellationHandle | undefined;
  setNow(value: number): void;
}

const AVAILABLE: UpdateCheckResult = {
  isUpdateAvailable: true,
  updateInfo: {
    version: "0.5.9",
    files: [
      { url: "Eidos-0.5.9-mac-arm64.zip", size: 240_000_000 },
      { url: "Eidos-0.5.9-mac-arm64.dmg", size: 250_000_000 },
    ],
  },
};

function harness(overrides: Partial<AppUpdateDependencies> & {
  checkResult?: () => Promise<UpdateCheckResult | null>;
} = {}): Harness {
  const published: AppUpdateState[] = [];
  const calls = { check: 0, download: 0, install: 0, quitAndInstall: 0, opened: [] as string[] };
  let progressListener: ((info: ProgressInfo) => void) | undefined;
  let nativeDownloadedListener: (() => void) | undefined;
  let nativeErrorListener: ((error: Error) => void) | undefined;
  let downloadSettle: { resolve(): void; reject(error: Error): void } | undefined;
  let token: CancellationHandle | undefined;
  let now = 0;

  const port: AppUpdaterPort = {
    checkForUpdates: () => {
      calls.check++;
      return overrides.checkResult ? overrides.checkResult() : Promise.resolve(AVAILABLE);
    },
    downloadUpdate: (cancellation) => {
      calls.download++;
      token = cancellation;
      return new Promise<void>((resolve, reject) => {
        downloadSettle = { resolve, reject };
      });
    },
    quitAndInstall: () => { calls.quitAndInstall++; },
    onDownloadProgress: (listener) => { progressListener = listener; },
    onNativeDownloaded: (listener) => { nativeDownloadedListener = listener; },
    onNativeError: (listener) => { nativeErrorListener = listener; },
  };

  const controller = new AppUpdateController({
    enabled: true,
    currentVersion: "0.5.8",
    updater: () => port,
    createCancellation: () => {
      let cancelled = false;
      const handle: CancellationHandle = {
        cancel: () => {
          cancelled = true;
          downloadSettle?.reject(new Error("cancelled"));
        },
        get cancelled() { return cancelled; },
      };
      return handle;
    },
    installEligibility: async () => "ok",
    requestInstall: () => { calls.install++; },
    openExternal: async (url) => { calls.opened.push(url); },
    publish: (state) => { published.push(state); },
    log: () => undefined,
    now: () => now,
    ...overrides,
  });

  return {
    controller,
    published,
    calls,
    progress: (info) => progressListener?.(info),
    nativeDownloaded: () => nativeDownloadedListener?.(),
    nativeError: (error) => nativeErrorListener?.(error),
    resolveDownload: () => downloadSettle?.resolve(),
    rejectDownload: (error) => downloadSettle?.reject(error),
    lastToken: () => token,
    setNow: (value) => { now = value; },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("disabled controller never contacts the update feed", async () => {
  const h = harness({ enabled: false });
  assert.deepEqual(h.controller.getState(), { status: "disabled", currentVersion: "0.5.8" });
  assert.equal((await h.controller.check({ background: false })).status, "disabled");
  assert.equal((await h.controller.download()).status, "disabled");
  assert.equal(h.calls.check, 0);
});

test("a check without a newer release returns to idle", async () => {
  const h = harness({ checkResult: async () => ({ isUpdateAvailable: false, updateInfo: { version: "0.5.8" } }) });
  const state = await h.controller.check({ background: true });
  assert.deepEqual(state, { status: "idle", currentVersion: "0.5.8" });
  assert.deepEqual(h.published.map((s) => s.status), ["checking", "idle"]);
});

test("an eligible update is offered with the zip download size", async () => {
  const h = harness();
  const state = await h.controller.check({ background: true });
  assert.deepEqual(state, { status: "available", version: "0.5.9", downloadBytes: 240_000_000, currentVersion: "0.5.8" });
});

test("an update that cannot be installed in place becomes a manual offer", async () => {
  const h = harness({ installEligibility: async () => "unsigned_build" });
  const state = await h.controller.check({ background: true });
  assert.deepEqual(state, { status: "manual", version: "0.5.9", reason: "unsigned_build", currentVersion: "0.5.8" });
  assert.equal((await h.controller.download()).status, "manual");
  assert.equal(h.calls.download, 0);
  await h.controller.openReleasePage();
  assert.deepEqual(h.calls.opened, ["https://github.com/idy534/Eidos/releases/tag/v0.5.9"]);
});

test("a feed version that is not a release version is rejected", async () => {
  const h = harness({ checkResult: async () => ({ isUpdateAvailable: true, updateInfo: { version: "../../evil" } }) });
  const state = await h.controller.check({ background: false });
  assert.deepEqual(state, { status: "error", code: "check_failed", currentVersion: "0.5.8" });
});

test("a failed background check keeps the offer already shown; a user check reports the failure", async () => {
  let fail = false;
  const h = harness({ checkResult: async () => { if (fail) throw new Error("offline"); return AVAILABLE; } });
  await h.controller.check({ background: true });
  fail = true;
  assert.equal((await h.controller.check({ background: true })).status, "available");
  assert.deepEqual(await h.controller.check({ background: false }), { status: "error", code: "check_failed", currentVersion: "0.5.8" });
  assert.equal((await h.controller.check({ background: true })).status, "idle");
});

test("download publishes throttled progress, then restarts once Squirrel.Mac has staged the update", async () => {
  const h = harness();
  await h.controller.check({ background: true });
  const download = h.controller.download();
  assert.deepEqual(h.controller.getState(), { status: "downloading", version: "0.5.9", transferredBytes: 0, totalBytes: 240_000_000, currentVersion: "0.5.8" });

  // A second check or download while downloading is ignored.
  assert.equal((await h.controller.check({ background: false })).status, "downloading");
  assert.equal((await h.controller.download()).status, "downloading");
  assert.equal(h.calls.download, 1);

  h.setNow(1_000);
  h.progress({ transferred: 60_000_000, total: 240_000_000 });
  h.setNow(1_100);
  h.progress({ transferred: 70_000_000, total: 240_000_000 });
  const progressStates = h.published.filter((s) => s.status === "downloading");
  assert.equal(progressStates.length, 2);
  assert.equal(appUpdateProgressPercent(h.controller.getState()), 25);

  assert.equal(h.controller.install().status, "downloading");
  assert.equal(h.calls.install, 0);

  h.resolveDownload();
  await download;
  assert.equal(h.controller.getState().status, "verifying");
  assert.equal(h.calls.install, 0);
  h.nativeDownloaded();
  assert.deepEqual(h.controller.getState(), { status: "ready", version: "0.5.9", currentVersion: "0.5.8" });
  // The user confirmed before the download, so the verified update restarts without another prompt.
  assert.equal(h.calls.install, 1);

  // If the quit flow is abandoned (active runs kept), the update stays ready for a later restart.
  assert.equal((await h.controller.check({ background: true })).status, "ready");
  h.controller.install();
  assert.equal(h.calls.install, 2);
  h.controller.quitAndInstall();
  assert.equal(h.calls.quitAndInstall, 1);
});

test("Squirrel.Mac finishing before the download promise settles goes straight to ready", async () => {
  const h = harness();
  await h.controller.check({ background: true });
  void h.controller.download();
  h.nativeDownloaded();
  h.resolveDownload();
  await flush();
  assert.equal(h.controller.getState().status, "ready");
  assert.equal(h.calls.install, 1);
});

test("a download finishing after quit has been committed does not request another restart", async () => {
  const h = harness();
  await h.controller.check({ background: true });
  void h.controller.download();
  h.resolveDownload();
  await flush();
  h.controller.stop();
  h.nativeDownloaded();
  assert.equal(h.calls.install, 0);
});

test("canceling a download returns to the offer", async () => {
  const h = harness();
  await h.controller.check({ background: true });
  const download = h.controller.download();
  h.controller.cancelDownload();
  assert.equal(h.lastToken()?.cancelled, true);
  assert.deepEqual(await download, { status: "available", version: "0.5.9", currentVersion: "0.5.8" });
});

test("a failed download can be retried", async () => {
  const h = harness();
  await h.controller.check({ background: true });
  const download = h.controller.download();
  h.rejectDownload(new Error("sha512 checksum mismatch"));
  assert.deepEqual(await download, { status: "error", code: "download_failed", version: "0.5.9", currentVersion: "0.5.8" });
  const retry = h.controller.download();
  assert.equal(h.controller.getState().status, "downloading");
  assert.equal(h.calls.download, 2);
  h.resolveDownload();
  await retry;
});

test("a signature rejection from Squirrel.Mac is reported and the restart is never offered", async () => {
  const h = harness();
  await h.controller.check({ background: true });
  void h.controller.download();
  h.resolveDownload();
  await flush();
  h.nativeError(new Error("Code signature at URL file:///… did not pass validation: code failed to satisfy specified code requirement(s)"));
  assert.deepEqual(h.controller.getState(), { status: "error", code: "signature_mismatch", version: "0.5.9", currentVersion: "0.5.8" });
  h.controller.install();
  assert.equal(h.calls.install, 0);
  // A late native success after the failure does not resurrect the restart offer.
  h.nativeDownloaded();
  assert.equal(h.controller.getState().status, "error");
});

test("native errors outside an install are ignored", async () => {
  const h = harness();
  await h.controller.check({ background: true });
  h.nativeError(new Error("stray"));
  assert.equal(h.controller.getState().status, "available");
});

test("stop cancels an active download and disables later intents", async () => {
  const h = harness();
  await h.controller.check({ background: true });
  const download = h.controller.download();
  h.controller.stop();
  await download;
  assert.equal(h.lastToken()?.cancelled, true);
  assert.equal((await h.controller.check({ background: false })).status, "available");
  assert.equal(h.calls.check, 1);
});

test("signing requirement detection accepts stable identities and rejects ad-hoc builds", () => {
  assert.equal(hasStableSigningRequirement('Executable=/Applications/Eidos.app/Contents/MacOS/Eidos\ndesignated => identifier "com.idy.eidos" and certificate leaf = H"1e72713dab6940a60de9575aaf8a889ea9b4eaaf"\n'), true);
  assert.equal(hasStableSigningRequirement('designated => anchor apple generic and identifier "com.idy.eidos" and certificate leaf[subject.OU] = ABCDE12345\n'), true);
  assert.equal(hasStableSigningRequirement('# designated => cdhash H"040b6682a1b95aeadde15dec88a93d649d30189a"\n'), false);
  assert.equal(hasStableSigningRequirement("code object is not signed at all"), false);
});

test("read-only locations, release URLs and Squirrel errors are classified", () => {
  assert.equal(isReadOnlyAppLocation("/Volumes/Eidos 0.5.9-arm64/Eidos.app"), true);
  assert.equal(isReadOnlyAppLocation("/private/var/folders/x/AppTranslocation/ABC/d/Eidos.app"), true);
  assert.equal(isReadOnlyAppLocation("/Applications/Eidos.app"), false);
  assert.equal(appUpdateReleaseUrl("0.5.9"), "https://github.com/idy534/Eidos/releases/tag/v0.5.9");
  assert.equal(appUpdateReleaseUrl("0.5.9/../../x"), "https://github.com/idy534/Eidos/releases/latest");
  assert.equal(appUpdateReleaseUrl(), "https://github.com/idy534/Eidos/releases/latest");
  assert.equal(classifySquirrelError("The operation couldn’t be completed. (Cocoa error 4.)"), "install_failed");
  assert.equal(isReleaseVersion("1.2.3-beta.1"), true);
  assert.equal(isReleaseVersion("v1.2.3"), false);
  assert.equal(isReleaseVersion("1.2.3+build"), false);
});
