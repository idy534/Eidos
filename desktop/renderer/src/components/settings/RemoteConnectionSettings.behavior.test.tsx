import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteConnectionSettings } from "./RemoteConnectionSettings.js";

const entry = {
  id: "7a76f089-5b2e-444d-880c-4198ec37a694",
  name: "Build Box", host: "build.example.test", username: "dev", port: 22, directory: "/home/dev/project",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("adds a server, tests it and confirms removal", async () => {
  const list = vi.fn().mockResolvedValue({ connections: [] });
  const add = vi.fn().mockResolvedValue({ connections: [entry] });
  const test = vi.fn().mockResolvedValue({ status: "connected" });
  const remove = vi.fn().mockResolvedValue({ connections: [] });
  vi.stubGlobal("eidosRuntime", {
    listRemoteConnections: list, addRemoteConnection: add, testRemoteConnection: test, removeRemoteConnection: remove,
  });
  const user = userEvent.setup();
  render(<RemoteConnectionSettings ready />);
  expect(screen.getByRole("tab", { name: /SSH 连接/ })).toHaveAttribute("aria-selected", "true");
  expect(await screen.findByText("暂无 SSH 连接。")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "新增连接" }));
  const addDialog = screen.getByRole("dialog", { name: "新增 SSH 连接" });
  expect(addDialog).toBeVisible();
  await waitFor(() => expect(screen.getByLabelText("名称")).toHaveFocus());
  await user.type(screen.getByLabelText("名称"), entry.name);
  await user.type(screen.getByLabelText("主机"), entry.host);
  await user.type(screen.getByLabelText("SSH 用户名"), entry.username);
  await user.type(screen.getByLabelText("远端起始目录"), entry.directory);
  await user.type(screen.getByLabelText("主机公钥"), "ssh-ed25519 trusted-key");
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(screen.queryByRole("dialog", { name: "新增 SSH 连接" })).not.toBeInTheDocument();
  expect(await screen.findByText(entry.name)).toBeVisible();
  expect(add).toHaveBeenCalledWith({ connection: {
    name: entry.name, host: entry.host, username: entry.username, port: entry.port,
    directory: entry.directory, hostPublicKey: "ssh-ed25519 trusted-key",
  } });
  await user.click(screen.getByRole("button", { name: "测试 Build Box" }));
  expect(await screen.findByText("已连接「Build Box」并进入起始目录。")).toBeVisible();
  expect(test).toHaveBeenCalledWith({ id: entry.id });
  await user.click(screen.getByRole("button", { name: "移除 Build Box" }));
  const dialog = screen.getByRole("alertdialog");
  expect(dialog).toHaveTextContent("会话将保留历史");
  await waitFor(() => expect(screen.getByRole("button", { name: "取消" })).toHaveFocus());
  await user.click(screen.getByRole("button", { name: "移除", exact: true }));
  expect(await screen.findByText("暂无 SSH 连接。")).toBeVisible();
  expect(remove).toHaveBeenCalledWith({ id: entry.id });
});

it("shows waiting and host-key failure without interrupting settings", async () => {
  let rejectTest: (error: Error) => void;
  const test = vi.fn().mockImplementation(() => new Promise((_resolve, reject) => { rejectTest = reject; }));
  vi.stubGlobal("eidosRuntime", {
    listRemoteConnections: vi.fn().mockResolvedValue({ connections: [entry] }),
    testRemoteConnection: test,
  });
  const user = userEvent.setup();
  render(<RemoteConnectionSettings ready />);
  const button = await screen.findByRole("button", { name: "测试 Build Box" });
  await user.click(button);
  expect(button).toBeDisabled();
  expect(button).toHaveAttribute("aria-busy", "true");
  rejectTest!(new Error("EIDOS_RUNTIME_ERROR:SSH_HOST_KEY_MISMATCH"));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveClass("app-toast", "app-toast--error");
  expect(alert).toHaveTextContent("主机密钥与已保存的公钥不匹配");
  await waitFor(() => expect(button).toBeEnabled());
});

it("surfaces add-connection dialog errors via global toast instead of inline field errors", async () => {
  vi.stubGlobal("eidosRuntime", {
    listRemoteConnections: vi.fn().mockResolvedValue({ connections: [] }),
    addRemoteConnection: vi.fn().mockRejectedValue(new Error("EIDOS_RUNTIME_ERROR:SSH_HOST_KEY_INVALID")),
  });
  const user = userEvent.setup();
  render(<RemoteConnectionSettings ready />);
  expect(await screen.findByText("暂无 SSH 连接。")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "新增连接" }));
  const dialog = screen.getByRole("dialog", { name: "新增 SSH 连接" });
  await user.type(screen.getByLabelText("名称"), entry.name);
  await user.type(screen.getByLabelText("主机"), entry.host);
  await user.type(screen.getByLabelText("SSH 用户名"), entry.username);
  await user.type(screen.getByLabelText("远端起始目录"), entry.directory);
  await user.type(screen.getByLabelText("主机公钥"), "invalid-key");
  await user.click(screen.getByRole("button", { name: "保存" }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveClass("app-toast", "app-toast--error");
  expect(alert).toHaveTextContent("请输入有效的主机公钥。");
  expect(dialog.querySelector(".field-error")).toBeNull();
});

it("keeps draft open when clicking the dialog backdrop", async () => {
  vi.stubGlobal("eidosRuntime", {
    listRemoteConnections: vi.fn().mockResolvedValue({ connections: [] }),
  });
  const user = userEvent.setup();
  render(<RemoteConnectionSettings ready />);
  expect(await screen.findByText("暂无 SSH 连接。")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "新增连接" }));
  const dialog = screen.getByRole("dialog", { name: "新增 SSH 连接" });
  await user.type(screen.getByLabelText("名称"), "Draft Server");
  await user.type(screen.getByLabelText("主机"), "10.0.0.8");
  await user.click(dialog.closest(".modal-backdrop")!);
  expect(dialog).toBeInTheDocument();
  expect(screen.getByLabelText("名称")).toHaveValue("Draft Server");
  expect(screen.getByLabelText("主机")).toHaveValue("10.0.0.8");
  await user.click(screen.getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("dialog", { name: "新增 SSH 连接" })).not.toBeInTheDocument();
});
