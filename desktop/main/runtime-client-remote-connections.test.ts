import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { RuntimeClient, RuntimeRequestError } from "./runtime-client.js";
import "./response-runtime-client.js";
import { validateSessionCreateOptions } from "./session-create-options.js";
import { isRemoteConnectionAddRequest, isRemoteConnectionsResponse } from "../shared/remote-connections.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function fixture() {
  return JSON.parse(await readFile(path.join(root, "protocol/fixtures/remote-connections-v1.json"), "utf8"));
}

void test("Remote SSH fixtures match the generated contract and the Session creation guard", async () => {
  const value = await fixture();
  assert.ok(isRemoteConnectionAddRequest(value.add));
  assert.ok(isRemoteConnectionsResponse(value.list));
  assert.deepEqual(validateSessionCreateOptions(value.create), value.create);
  assert.throws(() => validateSessionCreateOptions({ ...value.create, executionMode: "worktree" }));
  assert.throws(() => validateSessionCreateOptions({ ...value.create, projectId: "local-project" }));
  assert.throws(() => validateSessionCreateOptions({ remoteConnectionId: "missing-id" }));
});

void test("RuntimeClient saves an SSH connection, binds a Session and retains the target after removal", { timeout: 35_000 }, async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "eidos-remote-config-"));
  const value = await fixture();
  const events = new EventEmitter();
  const completedRuns = new Set<string>();
  const client = new RuntimeClient({
    pythonExecutable: path.join(root, ".venv/bin/python"),
    runtimeRoot: path.join(root, "runtime"),
    dataDirectory: path.join(temporary, "data"),
    environment: { EIDOS_FAKE_MODEL: "1", EIDOS_PROJECTLESS_ROOT: path.join(temporary, "workspaces"), SSH_AUTH_SOCK: path.join(temporary, "absent-agent") },
    onNotification: (notice) => {
      if (notice.method === "run/completed") {
        completedRuns.add(notice.params.run.id);
        events.emit(notice.params.run.id);
      }
    },
  });
  try {
    await client.initialize();
    assert.deepEqual(await client.listRemoteConnections(), { connections: [] });
    const saved = await client.addRemoteConnection(value.add);
    assert.deepEqual(await client.addRemoteConnection(value.add), saved);
    const target = saved.connections[0]!;
    assert.equal(target.host, "dev.example.test");
    assert.equal("hostPublicKey" in target, false);
    const session = await client.createSession(null, { remoteConnectionId: target.id });
    assert.equal(session.projectless, true);
    assert.deepEqual(session.remoteConnection, target);
    assert.deepEqual((await client.listSessions()).items[0]?.remoteConnection, target);
    await assert.rejects(client.testRemoteConnection({ id: target.id }), (cause: unknown) =>
      cause instanceof RuntimeRequestError && cause.businessCode === "SSH_AGENT_UNAVAILABLE");
    await writeFile(path.join(session.workspaceRoot, "README.md"), "SSH session fixture");
    const { userInput, modelId, approvalMode, fullAccessConfirmation, remoteFullAccessConnectionId } = value.startFullAccess;
    const missingConfirmation = (cause: unknown) =>
      cause instanceof RuntimeRequestError && cause.businessCode === "SSH_FULL_ACCESS_CONFIRMATION_REQUIRED";
    await assert.rejects(client.startRun(session.id, userInput, modelId, undefined, undefined, approvalMode,
      fullAccessConfirmation), missingConfirmation);
    await assert.rejects(client.startRun(session.id, userInput, modelId, undefined, undefined, approvalMode,
      fullAccessConfirmation, undefined, undefined, remoteFullAccessConnectionId), missingConfirmation);
    const operationId = crypto.randomUUID();
    const source = await client.startRun(session.id, userInput, modelId, operationId, undefined, approvalMode,
      fullAccessConfirmation, undefined, undefined, target.id);
    assert.equal(source.approvalMode, "full_access");
    if (!completedRuns.has(source.id)) await once(events, source.id, { signal: AbortSignal.timeout(10_000) });
    const resumed = await client.startRun(session.id, userInput, modelId, operationId, undefined, approvalMode,
      fullAccessConfirmation, undefined, undefined, target.id);
    assert.equal(resumed.id, source.id);
    await assert.rejects(client.startRun(session.id, userInput, modelId, operationId, undefined, approvalMode,
      fullAccessConfirmation, undefined, undefined, remoteFullAccessConnectionId), missingConfirmation);
    const revise = value.reviseFullAccess;
    await assert.rejects(client.reviseRun(source.id, undefined, undefined, undefined, revise.approvalMode,
      revise.fullAccessConfirmation), missingConfirmation);
    const revision = await client.reviseRun(source.id, undefined, undefined, undefined, revise.approvalMode,
      revise.fullAccessConfirmation, target.id);
    assert.equal(revision.run.approvalMode, "full_access");
    assert.deepEqual(await client.removeRemoteConnection({ id: target.id }), { connections: [] });
    assert.deepEqual((await client.listSessions()).items[0]?.remoteConnection, target);
    await assert.rejects(client.createSession(null, { remoteConnectionId: target.id }), (cause: unknown) =>
      cause instanceof RuntimeRequestError && cause.businessCode === "REMOTE_CONNECTION_UNAVAILABLE");
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
  } finally {
    client.terminate();
    await client.waitForExit().catch(() => undefined);
    await rm(temporary, { recursive: true, force: true });
  }
});
