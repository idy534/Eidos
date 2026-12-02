import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { AppUpdateState } from "../../../shared/app-update.js";
import { AppUpdateIndicator } from "./AppUpdateIndicator.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubUpdateApi(initial: AppUpdateState) {
  let listener: ((state: AppUpdateState) => void) | undefined;
  const api = {
    getAppUpdateState: vi.fn(async () => initial),
    onAppUpdateState: vi.fn((callback: (state: AppUpdateState) => void) => {
      listener = callback;
      return () => { listener = undefined; };
    }),
    checkAppUpdate: vi.fn(async () => initial),
    downloadAppUpdate: vi.fn(async () => initial),
    cancelAppUpdate: vi.fn(async () => initial),
    installAppUpdate: vi.fn(async () => initial),
    openAppUpdateRelease: vi.fn(async () => undefined),
  };
  vi.stubGlobal("eidosRuntime", api);
  return { api, push: (state: AppUpdateState) => act(() => listener?.(state)) };
}

const base = { currentVersion: "0.5.8" } as const;

it("stays hidden when updates are disabled, idle or unsupported by the host", async () => {
  const { api } = stubUpdateApi({ ...base, status: "idle" });
  const { container, unmount } = render(<AppUpdateIndicator />);
  await waitFor(() => expect(api.getAppUpdateState).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
  unmount();

  vi.stubGlobal("eidosRuntime", {});
  const bare = render(<AppUpdateIndicator />);
  expect(bare.container).toBeEmptyDOMElement();
});

it("closes the dialog once the update is confirmed and shows download progress on the indicator", async () => {
  const { api, push } = stubUpdateApi({ ...base, status: "available", version: "0.5.9", downloadBytes: 240 * 1024 * 1024 });
  const user = userEvent.setup();
  render(<AppUpdateIndicator />);

  await user.click(await screen.findByRole("button", { name: "新版本 0.5.9" }));
  expect(screen.getByRole("alertdialog", { name: "Eidos 0.5.9 可用" })).toBeInTheDocument();
  expect(screen.getByText("更新将在后台下载，完成后自动重启。")).toBeInTheDocument();
  expect(screen.getByText("当前版本 0.5.8")).toBeInTheDocument();
  expect(screen.queryByText(/MB/)).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "更新" }));
  expect(api.downloadAppUpdate).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());

  push({ ...base, status: "downloading", version: "0.5.9", transferredBytes: 60 * 1024 * 1024, totalBytes: 240 * 1024 * 1024 });
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  push({ ...base, status: "downloading", version: "0.5.9", transferredBytes: 120 * 1024 * 1024, totalBytes: 240 * 1024 * 1024 });
  const indicator = screen.getByRole("button", { name: "正在下载更新 50%" });

  // The progress dialog is still available on demand, for canceling.
  await user.click(indicator);
  expect(screen.getByRole("progressbar", { name: "下载进度" })).toHaveAttribute("aria-valuenow", "50");
  await user.click(screen.getByRole("button", { name: "取消下载" }));
  expect(api.cancelAppUpdate).toHaveBeenCalledOnce();
});

it("opens nothing while Squirrel.Mac verifies, and offers a restart if the automatic one was abandoned", async () => {
  const { api, push } = stubUpdateApi({ ...base, status: "verifying", version: "0.5.9" });
  const user = userEvent.setup();
  render(<AppUpdateIndicator />);

  const verifying = await screen.findByRole("button", { name: "正在校验更新" });
  expect(verifying).not.toHaveAttribute("aria-haspopup");
  // Only the arc spins; the track is a separate, static circle.
  expect(verifying.querySelector(".app-update-ring__track")).not.toBeNull();
  expect(verifying.querySelector(".app-update-ring__value--spinning")).not.toBeNull();
  await user.click(verifying);
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

  push({ ...base, status: "ready", version: "0.5.9" });
  await user.click(screen.getByRole("button", { name: "重启以完成更新" }));
  expect(screen.getByRole("alertdialog", { name: "0.5.9 已准备好" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "重启更新" }));
  expect(api.installAppUpdate).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
});

it("sends builds that cannot update in place to the download page", async () => {
  const { api } = stubUpdateApi({ ...base, status: "manual", version: "0.5.9", reason: "unsigned_build" });
  const user = userEvent.setup();
  render(<AppUpdateIndicator />);

  await user.click(await screen.findByRole("button", { name: "新版本 0.5.9" }));
  expect(screen.getByText("当前安装不支持应用内更新，请下载安装新版本。")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "前往下载页" }));
  expect(api.openAppUpdateRelease).toHaveBeenCalledOnce();
  expect(api.downloadAppUpdate).not.toHaveBeenCalled();
});

it("retries recoverable failures and redirects signature failures to the download page", async () => {
  const { api, push } = stubUpdateApi({ ...base, status: "error", code: "check_failed" });
  const user = userEvent.setup();
  render(<AppUpdateIndicator />);

  await user.click(await screen.findByRole("button", { name: "更新失败" }));
  await user.click(screen.getByRole("button", { name: "重试" }));
  expect(api.checkAppUpdate).toHaveBeenCalledOnce();

  push({ ...base, status: "error", code: "signature_mismatch", version: "0.5.9" });
  await user.click(screen.getByRole("button", { name: "更新失败" }));
  expect(screen.getByText("新版本的签名与当前安装不一致，请从下载页手动安装。")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "前往下载页" }));
  expect(api.openAppUpdateRelease).toHaveBeenCalledOnce();
});

it("closes the dialog when the update state no longer needs attention", async () => {
  const { push } = stubUpdateApi({ ...base, status: "available", version: "0.5.9" });
  const user = userEvent.setup();
  render(<AppUpdateIndicator />);
  await user.click(await screen.findByRole("button", { name: "新版本 0.5.9" }));
  push({ ...base, status: "idle" });
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(screen.queryByRole("button", { name: /新版本/ })).not.toBeInTheDocument();
});
