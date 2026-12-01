import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  KeepAwakeController,
  loadKeepAwakePreference,
  parseKeepAwakeSaveInput,
  saveKeepAwakePreference,
  shouldKeepAwake,
} from "./keep-awake.js";

const run = (status: string, id = "one") => ({ id, status });

void test("only the known working statuses keep the system awake", () => {
  for (const status of ["queued", "running", "finalizing", "waiting_agents"]) {
    assert.equal(shouldKeepAwake([run(status)], new Set()), true, status);
  }
  for (const status of ["waiting_input", "succeeded", "failed", "stopped", "canceled", "interrupted", "unknown"]) {
    assert.equal(shouldKeepAwake([run(status)], new Set()), false, status);
  }
  assert.equal(shouldKeepAwake([], new Set()), false);
});

void test("only a manual approval for the same run makes waiting_approval idle", () => {
  const reviewing = run("waiting_approval");
  assert.equal(shouldKeepAwake([reviewing], new Set()), true);
  assert.equal(shouldKeepAwake([reviewing], new Set(["two"])), true);
  assert.equal(shouldKeepAwake([reviewing], new Set(["one"])), false);
  assert.equal(shouldKeepAwake([reviewing, run("running", "two")], new Set(["one"])), true);
});

function harness() {
  const snapshot = { runs: [] as ReturnType<typeof run>[], humanWaitRunIds: new Set<string>() };
  const calls: Array<[string, string | number]> = [];
  const logs: Array<[string, string, Record<string, unknown> | undefined]> = [];
  let nextId = 0;
  let failNext = false;
  const controller = new KeepAwakeController({
    start(type) {
      calls.push(["start", type]);
      if (failNext) {
        failNext = false;
        throw new Error("assertion unavailable");
      }
      return nextId++;
    },
    stop(id) { calls.push(["stop", id]); },
  }, () => snapshot, (level, message, meta) => { logs.push([level, message, meta]); });
  return { controller, snapshot, calls, logs, failNextStart: () => { failNext = true; } };
}

const start = ["start", "prevent-app-suspension"];

void test("all running tasks share one blocker, released when the last task ends", () => {
  const { controller, snapshot, calls, logs } = harness();
  assert.equal(controller.isEnabled(), true);
  controller.refresh();
  assert.deepEqual(calls, []);
  snapshot.runs = [run("queued")];
  controller.refresh();
  snapshot.runs.push(run("running", "two"));
  controller.refresh();
  snapshot.runs = [run("failed"), run("running", "two")];
  controller.refresh();
  assert.deepEqual(calls, [start]);
  snapshot.runs = [run("succeeded", "two")];
  controller.refresh();
  controller.refresh();
  assert.deepEqual(calls, [start, ["stop", 0]]);
  assert.deepEqual(logs, [
    ["info", "keep_awake_acquired", { workingRunCount: 1 }],
    ["info", "keep_awake_released", { reason: "no_working_runs" }],
  ]);
});

void test("auto review holds the blocker; a human approval releases it until answered", () => {
  const { controller, snapshot, calls } = harness();
  snapshot.runs = [run("running")];
  controller.refresh();
  snapshot.runs = [run("waiting_approval")];
  controller.refresh();
  assert.deepEqual(calls, [start]);
  snapshot.humanWaitRunIds.add("one");
  controller.refresh();
  assert.deepEqual(calls, [start, ["stop", 0]]);
  snapshot.humanWaitRunIds.delete("one");
  controller.refresh();
  snapshot.runs = [run("running")];
  controller.refresh();
  assert.deepEqual(calls, [start, ["stop", 0], start]);
  snapshot.runs = [run("waiting_input")];
  controller.refresh();
  assert.deepEqual(calls, [start, ["stop", 0], start, ["stop", 1]]);
});

void test("toggling and Runtime resets change only the current assertion", () => {
  const { controller, snapshot, calls, logs } = harness();
  snapshot.runs = [run("running"), run("queued", "two")];
  controller.refresh();
  controller.setEnabled(false);
  controller.refresh();
  assert.equal(controller.isEnabled(), false);
  assert.deepEqual(calls, [start, ["stop", 0]]);
  controller.setEnabled(true);
  snapshot.runs = [];
  controller.refresh();
  assert.deepEqual(calls, [start, ["stop", 0], start, ["stop", 1]]);
  snapshot.runs = [run("queued", "two")];
  controller.refresh();
  assert.deepEqual(calls, [start, ["stop", 0], start, ["stop", 1], start]);
  assert.deepEqual(logs.slice(0, 2), [
    ["info", "keep_awake_acquired", { workingRunCount: 2 }],
    ["info", "keep_awake_released", { reason: "disabled" }],
  ]);
});

void test("dispose releases once and subsequent changes cannot acquire", () => {
  const { controller, snapshot, calls, logs } = harness();
  snapshot.runs = [run("running")];
  controller.refresh();
  controller.dispose();
  controller.dispose();
  controller.refresh();
  controller.setEnabled(true);
  assert.deepEqual(calls, [start, ["stop", 0]]);
  assert.deepEqual(logs.at(-1), ["info", "keep_awake_released", { reason: "disposed" }]);
});

void test("start failures are logged without throwing and retried on refresh", () => {
  const { controller, snapshot, calls, logs, failNextStart } = harness();
  snapshot.runs = [run("running")];
  failNextStart();
  assert.doesNotThrow(() => controller.refresh());
  assert.deepEqual(logs, [["warn", "keep_awake_start_failed", { errorType: "Error", message: "assertion unavailable" }]]);
  controller.refresh();
  controller.dispose();
  assert.deepEqual(calls, [start, start, ["stop", 0]]);
});

void test("missing or invalid preference defaults to enabled without a rewrite", (t) => {
  const filePath = path.join(mkdtempSync(path.join(os.tmpdir(), "eidos-power-")), "desktop-preferences.json");
  t.after(() => rm(path.dirname(filePath), { recursive: true, force: true }));
  assert.equal(loadKeepAwakePreference(filePath), true);
  assert.throws(() => readFileSync(filePath), { code: "ENOENT" });
  for (const raw of ["{", "null", '{"version":2,"keepAwakeDuringRuns":false}', '{"version":1,"keepAwakeDuringRuns":"false"}', '{"version":1}',
    '{"version":1,"keepAwakeDuringRuns":false}' + " ".repeat(4_096)]) {
    writeFileSync(filePath, raw, "utf8");
    assert.equal(loadKeepAwakePreference(filePath), true);
    assert.equal(readFileSync(filePath, "utf8"), raw);
  }
});

void test("preferences round trip through the file and a failed write leaves the prior value", (t) => {
  const filePath = path.join(mkdtempSync(path.join(os.tmpdir(), "eidos-power-")), "desktop-preferences.json");
  t.after(() => rm(path.dirname(filePath), { recursive: true, force: true }));
  for (const enabled of [true, false]) {
    saveKeepAwakePreference(filePath, enabled);
    assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), { version: 1, keepAwakeDuringRuns: enabled });
    assert.equal(loadKeepAwakePreference(filePath), enabled);
    assert.deepEqual(readdirSync(path.dirname(filePath)), [path.basename(filePath)]);
  }
  assert.throws(() => saveKeepAwakePreference(path.join(filePath, "blocked"), true));
  assert.equal(loadKeepAwakePreference(filePath), false);
});

void test("saving never overwrites a file linked at the old fixed temporary path", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "eidos-power-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "desktop-preferences.json");
  const otherFile = path.join(directory, "other.json");
  writeFileSync(otherFile, "unchanged", "utf8");
  linkSync(otherFile, `${filePath}.tmp`);

  saveKeepAwakePreference(filePath, false);

  assert.equal(loadKeepAwakePreference(filePath), false);
  assert.equal(readFileSync(otherFile, "utf8"), "unchanged");
  assert.equal(readFileSync(`${filePath}.tmp`, "utf8"), "unchanged");
});

void test("save IPC accepts only a plain object with exactly one boolean enabled field", () => {
  assert.deepEqual(parseKeepAwakeSaveInput({ enabled: true }), { enabled: true });
  assert.deepEqual(parseKeepAwakeSaveInput({ enabled: false }), { enabled: false });
  for (const input of [null, [], undefined, true, {}, { enabled: "true" }, { enabled: true, extra: 1 },
    { enabled: true, [Symbol()]: 1 }, Object.create({ enabled: true })]) {
    assert.throws(() => parseKeepAwakeSaveInput(input), { message: "设置参数无效。" });
  }
});
