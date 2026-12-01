import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { RuntimeClient } from "./runtime-client.js";
import { isTodoListData, isTodoListSnapshot } from "../shared/todos.js";
import type { RuntimeNotification } from "../shared/domain-contracts.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

void test("step list fixtures validate in the generated Desktop contract", async () => {
  const fixture = JSON.parse(await readFile(path.join(root, "protocol/fixtures/todos-v1.json"), "utf8"));
  for (const value of fixture.validSnapshots) assert.equal(isTodoListSnapshot(value), true);
  for (const value of fixture.invalidSnapshots) assert.equal(isTodoListSnapshot(value), false);
  for (const value of fixture.validData) assert.equal(isTodoListData(value), true);
  for (const value of fixture.invalidData) assert.equal(isTodoListData(value), false);
});

void test("update_todos crosses stdio and session/read returns the current list", { timeout: 30000 }, async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "eidos-todos-"));
  const workspace = path.join(temporary, "workspace");
  await mkdir(workspace);
  const notices: RuntimeNotification[] = [];
  const client = new RuntimeClient({
    pythonExecutable: path.join(root, ".venv/bin/python"), runtimeRoot: path.join(root, "runtime"), dataDirectory: path.join(temporary, "data"),
    environment: { EIDOS_FAKE_MODEL: "todos", EIDOS_PROJECTLESS_ROOT: path.join(temporary, "workspaces") },
    onNotification: (notice: RuntimeNotification) => notices.push(notice),
  });
  try {
    await client.initialize();
    const session = await client.createSession(workspace);
    const started = await client.startRun(session.id, "给会话列表加项目筛选", "deepseek-v4-flash", crypto.randomUUID(), undefined, "manual");
    const deadline = Date.now() + 12000;
    let snapshot = await client.readSession(session.id);
    while (snapshot.runs.find((run) => run.id === started.id)?.status !== "succeeded" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      snapshot = await client.readSession(session.id);
    }
    assert.equal(snapshot.runs.find((run) => run.id === started.id)?.status, "succeeded");
    const call = snapshot.items.find((item) => item.toolCall?.toolName === "update_todos");
    assert.equal(call?.toolCall?.status, "completed");
    assert.equal(call?.toolCall?.provenance?.sourceId, "eidos.todos");
    assert.deepEqual(snapshot.currentTodoList, {
      runId: started.id, itemId: call?.id,
      items: [
        { content: "梳理现有筛选逻辑", status: "completed" },
        { content: "补充行为测试", status: "in_progress" },
        { content: "运行定向测试", status: "pending" },
      ],
      completed: 1, total: 3,
    });
    // Live notifications carry the same result, so the tray can follow a running Run.
    const completed = notices.find((notice) => notice.method === "item/completed"
      && notice.params.item.toolCall?.toolName === "update_todos");
    assert.ok(completed && completed.method === "item/completed");
    assert.equal(JSON.parse(completed.params.item.toolCall?.resultJson ?? "{}").data.total, 3);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
  } finally {
    client.terminate();
    await client.waitForExit().catch(() => undefined);
    await rm(temporary, { recursive: true, force: true });
  }
});
