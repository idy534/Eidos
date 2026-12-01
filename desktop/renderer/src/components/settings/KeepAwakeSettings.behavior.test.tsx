import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { KeepAwakeSettings } from "./KeepAwakeSettings.js";

const toggle = () => screen.getByRole("switch", { name: "任务执行时防止休眠" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("disables the switch while loading and displays the saved value", async () => {
  const read = Promise.withResolvers<{ enabled: boolean }>();
  vi.stubGlobal("eidosRuntime", { readKeepAwake: () => read.promise });
  render(<KeepAwakeSettings />);
  expect(toggle()).toBeDisabled();
  await act(async () => read.resolve({ enabled: true }));
  expect(toggle()).toBeEnabled();
  expect(toggle()).toBeChecked();
});

it("saves the toggled value, disables repeat actions during save and does not show a success toast", async () => {
  const save = Promise.withResolvers<{ enabled: boolean }>();
  const saveKeepAwake = vi.fn(() => save.promise);
  const toast = vi.fn();
  vi.stubGlobal("eidosRuntime", { readKeepAwake: async () => ({ enabled: false }), saveKeepAwake });
  const user = userEvent.setup();
  render(<KeepAwakeSettings onShowToast={toast} />);
  await waitFor(() => expect(toggle()).toBeEnabled());
  expect(toggle()).not.toBeChecked();
  await user.click(toggle());
  expect(saveKeepAwake).toHaveBeenCalledExactlyOnceWith({ enabled: true });
  expect(toggle()).toBeDisabled();
  await user.click(toggle());
  expect(saveKeepAwake).toHaveBeenCalledOnce();
  await act(async () => save.resolve({ enabled: true }));
  expect(toggle()).toBeChecked();
  expect(toggle()).toBeEnabled();
  expect(toast).not.toHaveBeenCalled();
});

it("restores the previous value after a failed save triggered by keyboard", async () => {
  const toast = vi.fn();
  vi.stubGlobal("eidosRuntime", {
    readKeepAwake: async () => ({ enabled: true }),
    saveKeepAwake: vi.fn().mockRejectedValue(new Error("write failed")),
  });
  const user = userEvent.setup();
  render(<KeepAwakeSettings onShowToast={toast} />);
  await waitFor(() => expect(toggle()).toBeEnabled());
  await user.tab();
  expect(toggle()).toHaveFocus();
  await user.keyboard(" ");
  await waitFor(() => expect(toast).toHaveBeenCalledExactlyOnceWith("电源设置保存失败", "error"));
  expect(toggle()).toBeChecked();
  expect(toggle()).toBeEnabled();
});

it("shows a read failure without rendering the switch", async () => {
  vi.stubGlobal("eidosRuntime", { readKeepAwake: vi.fn().mockRejectedValue(new Error("read failed")) });
  render(<KeepAwakeSettings />);
  expect(await screen.findByRole("alert")).toHaveTextContent("无法读取电源设置。");
  expect(screen.queryByRole("switch")).not.toBeInTheDocument();
});
