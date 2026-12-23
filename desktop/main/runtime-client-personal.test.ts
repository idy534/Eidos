import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { RuntimeClient } from "./runtime-client.js";
import { isPersonalMethod, isPersonalRequest, isPersonalResponse, isPersonalReplyDelta } from "../shared/personal.js";

test("personal IPC admits only known requests and validated notices", () => {
  assert.ok(!isPersonalMethod("personal/approve"));
  assert.ok(isPersonalMethod("personal/reset"));
  assert.ok(!isPersonalRequest("personal/reset", {}));
  assert.ok(isPersonalRequest("personal/reset", { operationId: randomUUID() }));
  assert.ok(
    !isPersonalRequest("personal/send", { operationId: randomUUID(), text: "hello", modelId: "m", permissions: {} }),
  );
  assert.ok(!isPersonalRequest("personal/cancel", { messageId: "message" }));
  assert.ok(!isPersonalRequest("personal/resolve", {
    operationId: randomUUID(), messageId: "message", expectedRevision: 1, choiceId: "redirect", workId: "other",
  }));
  assert.ok(!isPersonalResponse("personal/read", { works: [] }));
  assert.ok(!isPersonalReplyDelta({ messageId: "m", attemptId: "t", offset: -1, text: "hi" }));
});

test("personal receipts, result links and completion survive a real Runtime restart", { timeout: 45000 }, async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "eidos-personal-"));
  const notices: string[] = [];
  const options = {
    pythonExecutable: path.resolve(".venv/bin/python"),
    runtimeRoot: path.resolve("runtime"),
    dataDirectory: path.join(temp, "data"),
    environment: { EIDOS_FAKE_MODEL: "1", EIDOS_PROJECTLESS_ROOT: path.join(temp, "workspaces") },
  };
  let client = new RuntimeClient({ ...options, onNotification: (n) => notices.push(n.method) });
  try {
    await client.initialize();
    const request = {
      text: "请检查项目",
      operationId: randomUUID(),
      modelId: "deepseek-flash",
      intent: "new" as const,
    };
    const receipt = await client.personal("personal/send", request);
    let snap = await client.personal("personal/read", {});
    for (let i = 0; i < 200 && !snap.entries.some((e) => e.kind === "result"); i++) {
      await delay(30);
      snap = await client.personal("personal/read", {});
    }
    assert.ok(notices.includes("personal/changed"));
    assert.equal(snap.entries.at(-1)?.kind, "result", JSON.stringify(snap));
    const work = snap.works[0]!;
    assert.equal(snap.entries.at(-1)?.workId, work.id);
    assert.equal(work.status, "succeeded");
    await client.personal("personal/setCompleted", {
      operationId: randomUUID(),
      workId: work.id,
      completed: true,
      expectedRevision: work.revision,
    });
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
    client = new RuntimeClient(options);
    await client.initialize();
    assert.deepEqual(await client.personal("personal/send", request), receipt);
    const resumed = await client.personal("personal/read", {});
    assert.equal(resumed.entries.length, 2);
    assert.equal(resumed.works.length, 1);
    assert.equal(resumed.works[0]?.completed, true);
    const page = await client.personal("personal/listActivities", { limit: 1 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.id, work.runId);
    const detail = await client.personal("personal/readActivity", { activityId: page.items[0]!.id });
    assert.equal(detail.activity.sessionId, work.sessionId);
    assert.equal(detail.steps[0]?.text, request.text);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
  } finally {
    client.terminate();
    await client.waitForExit().catch(() => undefined);
    await rm(temp, { recursive: true, force: true });
  }
});
