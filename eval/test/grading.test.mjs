import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { baseRepository } from "../lib/fixtures.mjs";
import { applyCandidate, canRegrade } from "../lib/grading.mjs";
import { failureCategory } from "../lib/report.mjs";
import { checked, git, isolatedEnvironment } from "../lib/system.mjs";

async function repository(t, files) {
  const root = await mkdtemp("/private/tmp/eidos-eval-grader-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const temp = path.join(root, "tmp");
  await Promise.all([workspace, home, temp].map(directory => mkdir(directory)));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(workspace, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  const env = isolatedEnvironment(home, temp);
  await baseRepository(workspace, env);
  return { root, workspace, env, temp };
}

async function candidatePatch(copy) {
  const options = { cwd: copy.workspace, env: copy.env };
  await checked(git, ["add", "-A"], options);
  const patch = path.join(copy.root, "candidate.patch");
  await writeFile(patch, await checked(git, ["diff", "--cached", "--binary", "--no-renames"], options));
  await checked(git, ["restore", "--source=HEAD", "--staged", "--worktree", "--", "."], options);
  return patch;
}

const cases = [
  { graderId: "eidos-snapshot-pytest-v2", sourceRoot: "runtime/eidos_runtime", source: "runtime/eidos_runtime/memory/example.py",
    doc: "docs/current/architecture.md", tests: "runtime/tests" },
  { graderId: "swe-pytest-macos-v1", sourceRoot: "src/_pytest", source: "src/_pytest/example.py",
    doc: "doc/en/logging.rst", tests: "testing" },
];

for (const { graderId, sourceRoot, source, doc, tests } of cases) {
  test(`${graderId} keeps source edits and restores fixture tests and docs`, async t => {
    const setup = `${tests}/conftest.py`;
    const oldTest = `${tests}/test_old.py`;
    const newTest = `${tests}/test_new.py`;
    const copy = await repository(t, { [source]: "value = 1\n", [doc]: "fixture doc\n",
      [setup]: "# fixture setup\n", [oldTest]: "# fixture test\n" });
    const file = name => path.join(copy.workspace, name);
    await writeFile(file(source), "value = 2\n");
    await writeFile(file(doc), "candidate doc\n");
    await writeFile(file(setup), "raise RuntimeError()\n");
    await rm(file(oldTest));
    await writeFile(file(newTest), "raise RuntimeError()\n");

    const patch = await candidatePatch(copy);
    const candidate = await applyCandidate(copy, patch, { graderId, allowedSources: [sourceRoot] });
    assert.equal(candidate.accepted, true);
    assert.deepEqual(Object.fromEntries(candidate.ignoredChanges.map(({ path, status }) => [path, status])),
      { [doc]: "M", [setup]: "M", [oldTest]: "D", [newTest]: "A" });
    assert.equal(await readFile(file(source), "utf8"), "value = 2\n");
    assert.equal(await readFile(file(doc), "utf8"), "fixture doc\n");
    assert.equal(await readFile(file(setup), "utf8"), "# fixture setup\n");
    assert.equal(await readFile(file(oldTest), "utf8"), "# fixture test\n");
    await assert.rejects(readFile(file(newTest)), { code: "ENOENT" });
    const changed = await checked(git, ["diff", "--cached", "--name-only"], { cwd: copy.workspace, env: copy.env });
    assert.equal(changed.toString().trim(), source);
  });
}

test("candidate ignores a changelog, an out-of-scope Python file and a non-Python package file", async t => {
  const copy = await repository(t, { "src/_pytest/example.py": "value = 1\n", "changelog/.gitkeep": "",
    "src/_pytest/package-data.json": "{}\n", "conftest.py": "# fixture setup\n" });
  const file = name => path.join(copy.workspace, name);
  const changelog = "changelog/10051.[fix].rst";
  await writeFile(file(changelog), "A note about the repair.\n");
  await writeFile(file("conftest.py"), "raise RuntimeError()\n");
  await writeFile(file("src/_pytest/package-data.json"), "[]\n");
  const patch = await candidatePatch(copy);
  const candidate = await applyCandidate(copy, patch, { graderId: "swe-pytest-macos-v1", allowedSources: ["src/_pytest"] });
  assert.equal(candidate.accepted, true);
  assert.deepEqual(Object.fromEntries(candidate.ignoredChanges.map(({ path, status }) => [path, status])),
    { [changelog]: "A", "conftest.py": "M", "src/_pytest/package-data.json": "M" });
  await assert.rejects(readFile(file(changelog)), { code: "ENOENT" });
  assert.equal(await readFile(file("conftest.py"), "utf8"), "# fixture setup\n");
  assert.equal(await readFile(file("src/_pytest/package-data.json"), "utf8"), "{}\n");
});

for (const target of ["src/_pytest/link.py", "docs/link.rst"]) {
  test(`candidate rejects a symlink at ${target}`, async t => {
    const copy = await repository(t, { "src/_pytest/example.py": "value = 1\n", "docs/.gitkeep": "" });
    await symlink("/dev/null", path.join(copy.workspace, target));
    const patch = await candidatePatch(copy);
    const candidate = await applyCandidate(copy, patch, { allowedSources: ["src/_pytest"] });
    assert.deepEqual(candidate, { accepted: false, reason: "candidate_not_regular", path: target, ignoredChanges: [] });
  });
}

test("candidate rejects edits inside an explicit grader-owned directory", async t => {
  const copy = await repository(t, { "grading/check.py": "# grader-owned\n", "src/_pytest/example.py": "value = 1\n" });
  await writeFile(path.join(copy.workspace, "grading/check.py"), "# candidate\n");
  const patch = await candidatePatch(copy);
  const candidate = await applyCandidate(copy, patch, { allowedSources: ["src/_pytest"], protectedPaths: ["grading"] });
  assert.deepEqual(candidate, { accepted: false, reason: "grader_owned_path", path: "grading/check.py", ignoredChanges: [] });
});

test("candidate rejects a case variant of the private test destination", async t => {
  const copy = await repository(t, { "runtime/tests/.gitkeep": "", "runtime/eidos_runtime/example.py": "value = 1\n" });
  const added = "runtime/tests/Test_Eval_Private.py";
  await writeFile(path.join(copy.workspace, added), "# candidate\n");
  const patch = await candidatePatch(copy);
  const candidate = await applyCandidate(copy, patch, {
    allowedSources: ["runtime/eidos_runtime"], putTestFile: "runtime/tests/test_eval_private.py",
  });
  assert.deepEqual(candidate, { accepted: false, reason: "grader_owned_path", path: added, ignoredChanges: [] });
});

test("regrading requires declared compatibility and the same attempt definition", () => {
  const frozen = { taskId: "trial", taskVersion: "1", graderId: "grader-v1", budget: { maxModelCalls: 60 },
    fixture: { baseCommit: "base" }, promptFile: "prompt.md" };
  const current = { ...frozen, taskVersion: "2", graderId: "grader-v2", budget: { maxModelCalls: 200 } };
  const previousVersions = { 1: "grader-v1" };
  assert.equal(canRegrade(frozen, frozen), true);
  assert.equal(canRegrade(current, frozen), false);
  assert.equal(canRegrade(current, frozen, previousVersions), true);
  assert.equal(canRegrade(current, { ...frozen, graderId: "unexpected" }, previousVersions), false);
  assert.equal(canRegrade(current, { ...frozen, fixture: { baseCommit: "other" } }, previousVersions), false);
});

test("budget truncation is reported separately from a failed behavior check", () => {
  const failed = { status: "fail", integrity: true, outcome_pass: false, failureReasons: ["test_failure"] };
  assert.equal(failureCategory(failed), "能力失败");
  for (const reason of ["budget_time", "budget_model_calls", "budget_disk"]) {
    assert.equal(failureCategory({ ...failed, failureReasons: [...failed.failureReasons, reason] }), "预算截断");
    assert.equal(failureCategory({ ...failed, outcome_pass: true, failureReasons: [reason] }), "预算截断");
  }
  assert.equal(failureCategory({ ...failed, integrity: false, failureReasons: ["invalid_candidate_patch"] }), "其他失败");
  assert.equal(failureCategory({ ...failed, failureReasons: ["MODEL_PROTOCOL_ERROR", "test_failure"] }), "模型协议错误");
  assert.equal(failureCategory({ ...failed, status: "service_degraded", failureReasons: ["budget_time", "service_degraded"] }), "服务退化");
});
