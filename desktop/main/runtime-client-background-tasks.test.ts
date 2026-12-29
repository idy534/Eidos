import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { RuntimeClient, RuntimeRequestError } from "./runtime-client.js";
import {
  isBackgroundTaskChangedNotice, isBackgroundTaskList, isBackgroundTaskPromoteResult, isBackgroundTaskSummary,
} from "../shared/background-tasks.js";
import type { RuntimeNotification } from "../shared/domain-contracts.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

void test("background task fixtures validate in the generated Desktop contract", async () => {
  const fixture = JSON.parse(await readFile(path.join(root, "protocol/fixtures/background-tasks-v1.json"), "utf8"));
  assert.equal(isBackgroundTaskList(fixture.list), true);
  for (const value of fixture.invalidLists) assert.equal(isBackgroundTaskList(value), false);
  for (const task of fixture.list.tasks) assert.equal(isBackgroundTaskSummary(task), true);
  assert.equal(isBackgroundTaskChangedNotice(fixture.notice), true);
  assert.equal(isBackgroundTaskPromoteResult(fixture.promoteResult), true);
  for (const value of fixture.invalidPromoteResults) assert.equal(isBackgroundTaskPromoteResult(value), false);
});

void test("a background command wakes its Run across stdio and stays listed after it ends", { timeout: 30000 }, async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "eidos-background-"));
  const workspace = path.join(temporary, "workspace"); await mkdir(workspace);
  const notices: RuntimeNotification[] = [];
  const client = new RuntimeClient({
    pythonExecutable: path.join(root, ".venv/bin/python"), runtimeRoot: path.join(root, "runtime"),
    dataDirectory: path.join(temporary, "data"),
    environment: { EIDOS_FAKE_MODEL: "background", EIDOS_PROJECTLESS_ROOT: path.join(temporary, "workspaces") },
    onNotification: (notice: RuntimeNotification) => notices.push(notice),
  });
  try {
    await client.initialize();
    const session = await client.createSession(workspace);
    const started = await client.startRun(session.id, "在后台构建", "deepseek-v4-flash", crypto.randomUUID(), undefined, "manual");
    const deadline = Date.now() + 20000;
    let snapshot = await client.readSession(session.id);
    let released = false;
    while (snapshot.runs[0]?.status !== "succeeded" && Date.now() < deadline) {
      // The command cannot exit before the Run is waiting for it.
      if (!released && snapshot.runs[0]?.waitingFor === "background_tasks") {
        await writeFile(path.join(workspace, "release-build"), "");
        released = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      snapshot = await client.readSession(session.id);
    }
    assert.equal(snapshot.runs[0]?.status, "succeeded");
    assert.equal(snapshot.runs[0]?.waitingFor, undefined);
    // The Run answered, waited without a model call, then answered again once the result arrived.
    assert.deepEqual(snapshot.items.filter((item) => item.kind === "assistant_message").map((item) => item.content),
      ["构建在后台运行，结束后继续。", "后台构建已完成。"]);
    assert.ok(notices.some((notice) => notice.method === "run/updated" && notice.params.run.waitingFor === "background_tasks"));
    assert.ok(notices.some((notice) => notice.method === "backgroundTask/changed" && notice.params.runId === started.id));
    const listed = await client.readBackgroundTasks(session.id);
    assert.equal(listed.runningCount, 0);
    assert.equal(listed.waitingRunId ?? null, null);
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.tasks[0]?.origin, "explicit");
    assert.equal(listed.tasks[0]?.status, "succeeded");
    assert.equal(listed.tasks[0]?.delivery, "notice");
    assert.match(listed.tasks[0]?.outputPreview ?? "", /built/u);
    // Stopping a finished command is harmless; another Run cannot stop it.
    assert.equal((await client.stopBackgroundTask(started.id, listed.tasks[0]!.toolCallId)).status, "succeeded");
    await assert.rejects(client.stopBackgroundTask(crypto.randomUUID(), listed.tasks[0]!.toolCallId),
      (error: unknown) => error instanceof RuntimeRequestError);
    await client.shutdown(); assert.equal(await client.waitForExit(), 0);
  } finally { client.terminate(); await client.waitForExit().catch(() => undefined); await rm(temporary, { recursive: true, force: true }); }
});
