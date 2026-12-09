import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  buildRuntimeEnvironment,
  RuntimeClient,
  RuntimeRequestError,
} from "./runtime-client.js";
import { QuitFlowController } from "./quit-flow.js";
import { shutdownRuntime } from "./runtime-shutdown.js";
import type { RuntimeNotification } from "./runtime-client.js";
import type { Session } from "../shared/domain-contracts.js";
import { isGitWorkspaceRequest, isProjectGitContext, isProjectGitContextBinding } from "../shared/project-workspaces.js";


const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const protocolV1Fixture = path.join(projectRoot, "protocol", "fixtures", "v1.json");
const toolResultsV1Fixture = path.join(projectRoot, "protocol", "fixtures", "tool-results-v1.json");
const extensionsV1Fixture = path.join(projectRoot, "protocol", "fixtures", "extensions-v1.json");
const pythonExecutable = process.env.EIDOS_PYTHON
  ?? (process.platform === "win32"
    ? path.join(projectRoot, ".venv", "Scripts", "python.exe")
    : path.join(projectRoot, ".venv", "bin", "python"));
const execFileAsync = promisify(execFile);


async function createGitRepository(prefix: string): Promise<string> {
  const repository = await mkdtemp(path.join(os.tmpdir(), prefix));
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: repository });
  await execFileAsync("git", ["config", "user.email", "eidos-tests@example.com"], {
    cwd: repository,
  });
  await execFileAsync("git", ["config", "user.name", "Eidos Tests"], {
    cwd: repository,
  });
  await writeFile(path.join(repository, "README.md"), "# Fixture\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: repository });
  await execFileAsync("git", ["commit", "-qm", "initial"], { cwd: repository });
  return repository;
}


async function managedWorktreeRoot(repository: string): Promise<string> {
  const result = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
    cwd: repository,
  });
  const repositoryRoot = await realpath(repository);
  const roots = result.stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  const managed = await (async () => {
    for (const root of roots) {
      const canonicalRoot = await realpath(root);
      if (canonicalRoot !== repositoryRoot) {
        return canonicalRoot;
      }
    }
    return undefined;
  })();
  assert.ok(managed, "session create did not create a managed worktree");
  return managed;
}


test("shares canonical ToolResult vectors with the Python runtime", async () => {
  const fixture = JSON.parse(await readFile(toolResultsV1Fixture, "utf8")) as {
    toolContractVersion: number;
    vectors: Array<{ result: unknown; canonicalJson: string }>;
  };
  assert.equal(fixture.toolContractVersion, 1);
  for (const vector of fixture.vectors) {
    assert.equal(JSON.stringify(sortJson(vector.result)), vector.canonicalJson);
  }
});

test("shares closed extension vectors with the Python runtime", async () => {
  const fixture = JSON.parse(await readFile(extensionsV1Fixture, "utf8")) as Record<string, unknown>;
  assert.equal(fixture.extensionContractVersion, 1);
  assert.equal((fixture.plugin as { id: string }).id, "demo");
  assert.equal((fixture.mcpServer as { permissionProfile: string }).permissionProfile, "connector");
  assert.deepEqual(
    (fixture.stepToolSnapshot as { deferredNames: string[] }).deferredNames,
    ["mcp__fixture__echo"],
  );
  assert.equal(
    (fixture.stepResolutionReview as { requestHash: string }).requestHash,
    "5".repeat(64),
  );
});


test("preserves a closed business error code without exposing runtime details", () => {
  const error = new RuntimeRequestError({
    code: -32000,
    message: "Request failed",
    data: { code: "RUN_ALREADY_ACTIVE", retryable: false },
  });

  assert.equal(error.message, "EIDOS_RUNTIME_ERROR:RUN_ALREADY_ACTIVE");
  assert.equal(error.businessCode, "RUN_ALREADY_ACTIVE");
});

test("preserves every workspace and lifecycle business code in the closed contract", () => {
  const codes = [
    "INVALID_PARAMS",
    "INVALID_CURSOR",
    "INVALID_EVENT_CURSOR",
    "REPOSITORY_NOT_FOUND",
    "NOT_A_GIT_REPOSITORY",
    "WORKTREE_REQUIRES_GIT",
    "BASE_REF_NOT_FOUND",
    "GIT_COMMAND_TIMEOUT",
    "GIT_COMPARE_REF_INVALID",
    "GIT_REMOTE_OUTCOME_UNCERTAIN",
    "LOCAL_REQUIRED",
    "GIT_BRANCH_NOT_FOUND",
    "GIT_BRANCH_SWITCH_FAILED",
    "GIT_BRANCH_CREATE_FAILED",
    "WORKTREE_CREATE_FAILED",
    "WORKTREE_PERSISTENCE_FAILED",
    "WORKTREE_RECOVERY_REQUIRED",
    "PROJECT_HAS_SESSIONS",
    "PROJECT_WORKTREE_RECOVERY_REQUIRED",
    "PROJECT_PERSISTENCE_FAILED",
    "PROJECT_WORKSPACE_INVALID",
    "WORKSPACE_IDENTITY_UNAVAILABLE",
    "WORKSPACE_BOUNDARY_VIOLATION",
    "WORKSPACE_SENSITIVE_PATH",
    "WORKSPACE_UNAVAILABLE",
    "WORKSPACE_IDENTITY_CHANGED",
    "WORKSPACE_READ_TIMEOUT",
    "WORKSPACE_FILE_TOO_LARGE",
    "WORKSPACE_FILE_NOT_FOUND",
    "WORKSPACE_SENSITIVE_CONTENT",
    "GIT_DISCARD_REQUIRES_UNSTAGED",
    "REVIEW_DIFF_CHANGED",
    "REVIEW_ANCHOR_INVALID",
    "REVIEW_COMMENT_ID_REUSED",
    "REVIEW_COMMENT_NOT_FOUND",
    "ASYNC_OPERATION_CANCELED",
    "ASYNC_OPERATION_INTERRUPTED",
  ];
  for (const code of codes) {
    const error = new RuntimeRequestError({
      code: -32000,
      message: "Request failed",
      data: { code, retryable: false },
    });
    assert.equal(error.businessCode, code);
    assert.equal(error.message, `EIDOS_RUNTIME_ERROR:${code}`);
  }
  const unknown = new RuntimeRequestError({
    code: -32000,
    message: "Request failed",
    data: { code: "UNRECOGNIZED_RUNTIME_CODE", retryable: false },
  });
  assert.equal(unknown.businessCode, "INTERNAL_ERROR");
});


test("development Runtime environment preserves inherited Python settings", () => {
  const environment = buildRuntimeEnvironment({
    runtimeRoot: "/workspace/runtime",
    baseEnvironment: {
      PYTHONPATH: "/developer/python",
      PYTHONHOME: "/developer/python-home",
      PYTHONNOUSERSITE: "0",
      PYTHONDONTWRITEBYTECODE: "0",
      EIDOS_PYTHON: "/developer/python/bin/python",
    },
    overrides: { EIDOS_FAKE_MODEL: "1" },
    policy: "development",
  });

  assert.equal(environment.PYTHONPATH, [
    "/workspace/runtime",
    "/developer/python",
  ].join(path.delimiter));
  assert.equal(environment.PYTHONHOME, "/developer/python-home");
  assert.equal(environment.PYTHONNOUSERSITE, "0");
  assert.equal(environment.PYTHONDONTWRITEBYTECODE, "0");
  assert.equal(environment.EIDOS_PYTHON, "/developer/python/bin/python");
  assert.equal(environment.EIDOS_FAKE_MODEL, "1");
});


test("Runtime environment drops variables added by a package-manager script", () => {
  const root = path.resolve("/checkout/eidos");
  const userBin = path.resolve("/opt/homebrew/bin");
  const environment = buildRuntimeEnvironment({
    runtimeRoot: path.join(root, "runtime"),
    baseEnvironment: {
      PATH: [
        path.join(root, "node_modules", ".bin"),
        path.join(path.dirname(root), "node_modules", ".bin"),
        userBin,
      ].join(path.delimiter),
      NODE_PATH: path.join(root, "node_modules"),
      INIT_CWD: root,
      PNPM_SCRIPT_SRC_DIR: root,
      npm_package_json: path.join(root, "package.json"),
      npm_package_name: "eidos",
      npm_lifecycle_event: "start",
      npm_execpath: "/pnpm/bin/pnpm.cjs",
      npm_config_registry: "https://registry.example.test/",
      NPM_CONFIG_PROXY: "http://proxy.example.test:8080",
      HOME: "/Users/someone",
    },
    policy: "development",
  });

  assert.equal(environment.PATH, userBin);
  for (const key of ["NODE_PATH", "INIT_CWD", "PNPM_SCRIPT_SRC_DIR", "npm_package_json", "npm_package_name", "npm_lifecycle_event", "npm_execpath"]) {
    assert.equal(environment[key], undefined, key);
  }
  assert.equal(environment.npm_config_registry, "https://registry.example.test/");
  assert.equal(environment.NPM_CONFIG_PROXY, "http://proxy.example.test:8080");
  assert.equal(environment.HOME, "/Users/someone");
});


test("Runtime environment keeps PATH and NODE_PATH outside a package-manager script", () => {
  const userPath = [path.resolve("/project/node_modules/.bin"), path.resolve("/usr/bin")].join(path.delimiter);
  const environment = buildRuntimeEnvironment({
    runtimeRoot: path.resolve("/Applications/Eidos.app/runtime"),
    baseEnvironment: { PATH: userPath, NODE_PATH: path.resolve("/project/lib"), INIT_CWD: "/project" },
    policy: "packaged",
  });

  assert.equal(environment.PATH, userPath);
  assert.equal(environment.NODE_PATH, path.resolve("/project/lib"));
  assert.equal(environment.INIT_CWD, "/project");
});


test("packaged Runtime environment is isolated to the bundled app root", () => {
  const environment = buildRuntimeEnvironment({
    runtimeRoot: "/Applications/Eidos.app/Contents/Resources/runtime/app",
    baseEnvironment: {
      PYTHONPATH: "/developer/python",
      PYTHONHOME: "/developer/python-home",
      PYTHONNOUSERSITE: "0",
      PYTHONDONTWRITEBYTECODE: "0",
      EIDOS_PYTHON: "/developer/python/bin/python",
    },
    overrides: { EIDOS_FAKE_MODEL: "1" },
    policy: "packaged",
  });

  assert.equal(
    environment.PYTHONPATH,
    "/Applications/Eidos.app/Contents/Resources/runtime/app",
  );
  assert.equal(environment.PYTHONHOME, undefined);
  assert.equal(environment.PYTHONNOUSERSITE, "1");
  assert.equal(environment.PYTHONDONTWRITEBYTECODE, "1");
  assert.equal(environment.EIDOS_PYTHON, undefined);
  assert.equal(environment.EIDOS_FAKE_MODEL, "1");
});


test("spawns the Python runtime and completes initialize then shutdown", async () => {
  const stderrLines: string[] = [];
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  let client: RuntimeClient | undefined;

  try {
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
      onStderr: (line) => stderrLines.push(line),
    });

    const initialized = await client.initialize();
    const packageJson = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8")) as { version: string };
    assert.equal(initialized.protocolVersion, 1);
    assert.equal(initialized.runtimeVersion, packageJson.version);
    assert.equal(typeof initialized.capabilities.runShell, "boolean");
    assert.equal(initialized.capabilities.modelConfigured, false);
    assert.deepEqual(await client.health(), { state: "ready" });

    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
    assert.ok(stderrLines.some((line) => line.includes("Runtime initialized")));
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("document memory crosses stdio with metadata notices, version conflicts and restart persistence", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-document-memory-"));
  let client: RuntimeClient | undefined;
  const notices: RuntimeNotification[] = [];
  let changed!: (value: RuntimeNotification) => void;
  const firstChange = new Promise<RuntimeNotification>((resolve) => { changed = resolve; });
  const options = { pythonExecutable, runtimeRoot: path.join(projectRoot, "runtime"), dataDirectory,
    onNotification: (notice: RuntimeNotification) => {
      if (notice.method === "memory/changed") { notices.push(notice); changed(notice); }
    } };
  try {
    client = new RuntimeClient(options);
    await client.initialize();
    const request = { operationId: randomUUID(), scope: "global" as const, path: "feedback_testing.md",
      summary: "测试约定", content: "用户只在明确要求时运行全量测试。", expectedRevision: 0 };
    const saved = await client.memory("memory/edit", request);
    assert.equal(saved.code, "memory_saved");
    const notice = await withTimeout(firstChange, 5_000);
    assert.deepEqual(Object.keys(notice.params).sort(), ["generation", "scopeId"]);
    const index = await client.memory("memory/read", { scope: "global", path: "MEMORY.md" });
    assert.match(index.content, /feedback_testing.md/);
    await assert.rejects(client.memory("memory/edit", { ...request, operationId: randomUUID(), content: "stale update" }),
      (error: unknown) => error instanceof RuntimeRequestError && error.businessCode === "MEMORY_REVISION_CONFLICT");
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
    client = new RuntimeClient(options);
    await client.initialize();
    const body = await client.memory("memory/read", { scope: "global", path: request.path, offset: 0, limit: 16384 });
    assert.equal(body.content, request.content);
    assert.equal(body.revision, 1);
    assert.ok(notices.length >= 1);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("accepts saved model API keys and legacy responses without API keys or reasoning metadata", async () => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-volcengine-model-runtime-"));
  const packageRoot = path.join(runtimeRoot, "eidos_runtime");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "", "utf8");
  await writeFile(
    path.join(packageRoot, "__main__.py"),
    [
      "import json, sys",
      "model = {'id': 'deepseek-v4-flash-ga-260731', 'name': 'DeepSeek V4 Flash GA', 'vendor': 'Volcengine', 'provider': 'volcengine', 'url': 'https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions', 'supportsToolCall': True, 'supportsImages': False, 'supportsReasoning': False, 'reasoning': None}",
      "preset_model = {key: value for key, value in model.items() if key not in ('vendor', 'provider')}",
      "zhipu_model = {'id': 'glm-5.4', 'name': 'GLM 5.4', 'url': 'https://open.bigmodel.cn/api/paas/v4/chat/completions', 'supportsToolCall': True, 'supportsImages': True, 'supportsReasoning': True, 'reasoning': {'defaultSelection': 'max', 'selections': ['low', 'high', 'max']}}",
      "presets = {'providers': [{'id': 'volcengine', 'name': '火山引擎 / Volcengine', 'models': [preset_model]}, {'id': 'zhipu', 'name': '智谱 / Zhipu', 'models': [zhipu_model]}]}",
      "listed_model = dict(model)",
      "del listed_model['reasoning']",
      `with open(${JSON.stringify(path.join(projectRoot, "protocol/fixtures/custom-models-v1.json"))}) as fixture: saved_model = json.load(fixture)['modelOption']`,
      "def send(request, result):",
      "    print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': result}, ensure_ascii=False), flush=True)",
      "for line in sys.stdin:",
      "    request = json.loads(line)",
      "    if request['method'] == 'initialize':",
      "        send(request, {'protocolVersion': 1, 'runtimeVersion': 'fixture', 'capabilities': {'runShell': False, 'modelConfigured': False}})",
      "    elif request['method'] == 'model/presets':",
      "        send(request, presets)",
      "    elif request['method'] == 'model/list':",
      "        send(request, {'models': [listed_model, saved_model], 'defaultModelId': listed_model['id']})",
      "    elif request['method'] == 'runtime/shutdown':",
      "        send(request, {})",
      "        break",
    ].join("\n"),
    "utf8",
  );

  let client: RuntimeClient | undefined;
  try {
    client = new RuntimeClient({ pythonExecutable, runtimeRoot });
    await client.initialize();

    const presets = await client.listModelPresets();
    assert.equal(presets.providers[0]?.id, "volcengine");
    assert.equal(presets.providers[1]?.id, "zhipu");
    const models = await client.listModels();
    assert.equal(models.models[0]?.id, "deepseek-v4-flash-ga-260731");
    assert.equal(models.models[0]?.reasoning, undefined);
    assert.equal(models.models[0]?.apiKey, undefined);
    assert.equal(models.models[1]?.apiKey, "fixture-local-api-key");

    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("creates readable Projectless workspaces and replays creation across runtime restarts", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-projectless-"));
  const dataDirectory = path.join(temporaryRoot, "data");
  const workspaces = path.join(temporaryRoot, "Eidos");
  const fixture = JSON.parse(await readFile(path.join(projectRoot, "protocol/fixtures/projectless-v1.json"), "utf8")) as {
    request: { params: { workspaceNameHint: string; operationId: string } };
    response: { result: Session };
  };
  let firstClient: RuntimeClient | undefined;
  let secondClient: RuntimeClient | undefined;
  const options = { workspaceNameHint: fixture.request.params.workspaceNameHint, operationId: fixture.request.params.operationId };
  const runtimeOptions = {
    pythonExecutable, runtimeRoot: path.join(projectRoot, "runtime"), dataDirectory,
    environment: { EIDOS_PROJECTLESS_ROOT: workspaces },
  };
  try {
    firstClient = new RuntimeClient(runtimeOptions);
    await firstClient.initialize();
    const created = await firstClient.createSession(null, options);
    assert.equal(created.projectless, fixture.response.result.projectless);
    assert.equal(created.executionMode, fixture.response.result.executionMode);
    assert.equal(path.basename(created.workspaceRoot), "整理销售数据");
    assert.equal(path.dirname(path.dirname(created.workspaceRoot)), await realpath(workspaces));
    assert.deepEqual(await firstClient.createSession(null, options), created);
    const duplicate = await firstClient.createSession(null, { workspaceNameHint: options.workspaceNameHint });
    assert.equal(path.basename(duplicate.workspaceRoot), "整理销售数据-2");
    await firstClient.shutdown();
    assert.equal(await firstClient.waitForExit(), 0);
    secondClient = new RuntimeClient(runtimeOptions);
    await secondClient.initialize();
    assert.deepEqual(await secondClient.createSession(null, options), created);
    assert.equal((await secondClient.readSession(created.id)).session.workspaceRoot, created.workspaceRoot);
    await secondClient.shutdown();
    assert.equal(await secondClient.waitForExit(), 0);
  } finally {
    firstClient?.terminate();
    secondClient?.terminate();
    await firstClient?.waitForExit().catch(() => undefined);
    await secondClient?.waitForExit().catch(() => undefined);
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("creates and reads a persisted session across runtime restarts", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const workspaceRoot = await createGitRepository("eidos-workspace-");
  let firstClient: RuntimeClient | undefined;
  let secondClient: RuntimeClient | undefined;

  try {
    firstClient = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
    });
    await firstClient.initialize();
    const created = await firstClient.createSession(workspaceRoot);
    await firstClient.shutdown();
    assert.equal(await firstClient.waitForExit(), 0);

    secondClient = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
    });
    await secondClient.initialize();
    const listed = await secondClient.listSessions();
    const snapshot = await secondClient.readSession(created.id);
    await secondClient.shutdown();
    assert.equal(await secondClient.waitForExit(), 0);

    assert.deepEqual(listed, { items: [created] });
    assert.deepEqual(snapshot, {
      session: created, runs: [], items: [], stepResolutions: [], throughEventId: 1,
    });
  } finally {
    firstClient?.terminate();
    await firstClient?.waitForExit().catch(() => undefined);
    secondClient?.terminate();
    await secondClient?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("creates first-class Direct Workspace sessions without Git review state", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-direct-"));
  let client: RuntimeClient | undefined;

  try {
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
    });
    await client.initialize();
    assert.deepEqual(await client.readProjectGitContext(workspaceRoot), {
      gitAvailable: false,
      currentBranch: null,
      head: null,
      branches: [],
      dirty: false,
      changedFileCount: 0,
    });
    const first = await client.createSession(workspaceRoot);
    const second = await client.createSession(workspaceRoot);
    await mkdir(path.join(workspaceRoot, "nested folder"));
    await writeFile(path.join(workspaceRoot, "nested folder", "hello.ts"), "export const hello = true;\n", "utf8");
    assert.deepEqual(await client.listWorkspaceDirectory(first.id, "."), {
      path: ".",
      entries: [{
        name: "nested folder",
        relativePath: "nested folder",
        kind: "directory",
      }],
      truncated: false,
    });
    const preview = await client.readWorkspaceFilePreview(first.id, "nested folder/hello.ts");
    assert.deepEqual({ ...preview, version: undefined }, {
      path: "nested folder/hello.ts",
      kind: "code",
      sizeBytes: 27,
      truncated: false,
      content: "export const hello = true;\n",
      language: "typescript",
      version: undefined,
    });
    assert.match(preview.version ?? "", /^[a-f0-9]{64}$/);
    assert.equal(first.project?.workspaceRoot, await realpath(workspaceRoot));
    assert.equal(first.project?.gitAvailable, false);
    assert.equal(first.project?.id, second.project?.id);
    assert.equal(first.worktree, undefined);
    assert.equal(second.worktree, undefined);
    assert.deepEqual((await client.listSessions()).items.map((session) => session.project?.id), [
      first.project?.id,
      first.project?.id,
    ]);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("shares draft Git review request fixtures with the Runtime", async () => {
  const fixture = JSON.parse(await readFile(protocolV1Fixture, "utf8")) as {
    draftGitReview: Record<string, { method: string; params: { rootId: string } }>;
  };
  for (const { method, params } of Object.values(fixture.draftGitReview)) {
    const { rootId, ...parameters } = params;
    assert.equal(isGitWorkspaceRequest({ rootId, method, parameters }), true);
  }
});

test("shares draft Git branch fixtures with the Runtime", async () => {
  const { draftGitBranch: fixture } = JSON.parse(await readFile(protocolV1Fixture, "utf8"));
  assert.equal(isProjectGitContextBinding(fixture.contextRequest.params), true);
  assert.equal(isProjectGitContextBinding({ ...fixture.contextRequest.params, workspaceRoot: "/other" }), false);
  assert.equal(isProjectGitContext(fixture.contextResponse.result), true);
  const { rootId, ...parameters } = fixture.switchRequest.params;
  assert.equal(isGitWorkspaceRequest({ rootId, method: fixture.switchRequest.method, parameters }), true);
});

test("switches a clean draft checkout and creates a worktree from a different branch", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-draft-git-data-"));
  const repository = await createGitRepository("eidos-draft-git-repo-");
  let client: RuntimeClient | undefined;
  try {
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: repository });
    await git("switch", "-c", "topic");
    await writeFile(path.join(repository, "README.md"), "# Topic checkout\n");
    await git("commit", "-qam", "topic");
    await git("switch", "main");
    client = new RuntimeClient({ pythonExecutable, runtimeRoot: path.join(projectRoot, "runtime"), dataDirectory });
    await client.initialize();
    const rootId = "primary";
    const project = await client.createProjectFolders({
      operationId: randomUUID(), name: "Draft branch", primaryRootId: rootId,
      roots: [{ id: rootId, path: repository }],
    });
    const binding = { projectId: project.id, rootId };
    const before = await client.readProjectGitContext(binding);
    assert.equal(before.currentBranch, "main");
    assert.equal(before.repositoryRoot, await realpath(repository));
    assert.deepEqual(before.branches, ["main", "topic"]);
    const parameters = {
      sessionId: `draft-${randomUUID()}`, projectId: project.id, branch: "topic",
      operationId: randomUUID(), expectedBranch: before.currentBranch, expectedHead: before.head,
    };
    const result = await client.repositoryGit({ rootId, method: "session/gitSwitchBranch", parameters });
    assert.ok("status" in result);
    assert.equal(result.status.branch, "topic");
    assert.match(await readFile(path.join(repository, "README.md"), "utf8"), /Topic checkout/);
    assert.deepEqual((await client.listSessions()).items, []);

    await writeFile(path.join(repository, "README.md"), "# Dirty topic checkout\n");
    const dirty = await client.readProjectGitContext(binding);
    assert.equal(dirty.switchBlockedReason, "dirty");
    await assert.rejects(client.repositoryGit({
      rootId, method: "session/gitSwitchBranch", parameters: {
        ...parameters, branch: "main", operationId: randomUUID(), expectedBranch: dirty.currentBranch, expectedHead: dirty.head,
      },
    }), (error: unknown) => error instanceof RuntimeRequestError && error.businessCode === "GIT_WORKTREE_DIRTY");

    const created = await client.createSession(null, { projectId: project.id, executionMode: "worktree", baseRef: "refs/heads/main" });
    assert.equal(created.executionMode, "worktree");
    const worktree = await managedWorktreeRoot(repository);
    assert.equal(await readFile(path.join(worktree, "README.md"), "utf8"), "# Fixture\n");
    assert.equal((await git("branch", "--show-current")).stdout.trim(), "topic");
    assert.equal(await readFile(path.join(repository, "README.md"), "utf8"), "# Dirty topic checkout\n");
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
});

test("previews draft Git repositories through the typed Runtime without creating a session", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-draft-review-data-"));
  const firstRoot = await createGitRepository("eidos-draft-review-first-");
  const secondRoot = await createGitRepository("eidos-draft-review-second-");
  let client: RuntimeClient | undefined;
  try {
    client = new RuntimeClient({ pythonExecutable, runtimeRoot: path.join(projectRoot, "runtime"), dataDirectory });
    await client.initialize();
    const project = await client.createProjectFolders({
      operationId: randomUUID(), name: "Draft review", primaryRootId: "first",
      roots: [{ id: "first", path: firstRoot }, { id: "second", path: secondRoot }],
    });
    const sessionId = `draft-${randomUUID()}`;
    await writeFile(path.join(firstRoot, "README.md"), "# First draft change\n");
    await writeFile(path.join(secondRoot, "README.md"), "# Second draft change\n");
    for (const [rootId, marker] of [["first", "First draft change"], ["second", "Second draft change"]] as const) {
      const parameters = { sessionId, projectId: project.id };
      const status = await client.repositoryGit({ rootId, method: "session/gitStatus", parameters });
      assert.ok("unstagedFiles" in status);
      assert.deepEqual(status.unstagedFiles, ["README.md"]);
      const diff = await client.repositoryGit({ rootId, method: "session/gitDiff", parameters: { ...parameters, scope: "head", path: "README.md" } });
      assert.ok("unifiedDiff" in diff);
      assert.ok(diff.unifiedDiff.includes(marker));
    }
    assert.deepEqual((await client.listSessions()).items, []);
    assert.deepEqual((await client.listProjects()).items.map((entry) => entry.id), [project.id]);
    await assert.rejects(client.repositoryGit({
      rootId: "first", method: "session/gitStatus", parameters: { sessionId },
    }), (error: unknown) => error instanceof RuntimeRequestError && error.businessCode === "INVALID_PARAMS");
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(firstRoot, { recursive: true, force: true });
    await rm(secondRoot, { recursive: true, force: true });
  }
});

test("projects managed Worktrees and keeps Git review isolated per session", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const repositoryRoot = await createGitRepository("eidos-git-review-");
  let client: RuntimeClient | undefined;

  try {
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
    });
    await client.initialize();
    const gitContext = await client.readProjectGitContext(repositoryRoot);
    assert.equal(gitContext.gitAvailable, true);
    assert.equal(gitContext.currentBranch, "main");
    assert.ok(gitContext.head);
    assert.ok(gitContext.branches.includes("main"));
    const local = await client.createSession(repositoryRoot, { executionMode: "local" });
    await writeFile(path.join(repositoryRoot, "WORKFLOW.txt"), "workflow\n", "utf8");
    const localStatus = await client.readSessionGitStatus(local.id);
    assert.deepEqual(localStatus.untrackedFiles, ["WORKFLOW.txt"]);
    assert.equal(localStatus.untrackedCount, 1);
    const fileDiff = await client.readSessionGitDiff(local.id, "head", "WORKFLOW.txt");
    assert.deepEqual(fileDiff.changedFiles, ["WORKFLOW.txt"]);
    assert.equal(fileDiff.compareRef, null);
    assert.equal(fileDiff.additions, 1);
    assert.equal(fileDiff.deletions, 0);
    assert.equal(fileDiff.statsIncomplete, false);
    assert.match(fileDiff.unifiedDiff, /workflow/);
    const reviewComment = await client.createReviewComment(local.id, {
      commentId: randomUUID(),
      path: "WORKFLOW.txt",
      scope: "head",
      side: "new",
      line: 1,
      body: "Add a focused test.",
      baseHead: fileDiff.head,
      diffHash: fileDiff.diffHash,
    }, randomUUID());
    assert.equal(reviewComment.status, "active");
    assert.deepEqual(
      await client.listReviewComments(local.id, "WORKFLOW.txt", "head"),
      [reviewComment],
    );
    assert.equal(
      await client.deleteReviewComment(local.id, reviewComment.id, randomUUID()),
      reviewComment.id,
    );
    await writeFile(path.join(repositoryRoot, "WORKFLOW.txt"), "workflow\n", "utf8");
    assert.deepEqual(
      await client.suggestSessionGitCommitMessage(local.id, true, "unconfigured-model"),
      { message: "docs: add WORKFLOW.txt", source: "heuristic" },
    );
    const stageOperationId = "77777777-7777-4777-8777-777777777777";
    const staged = await client.stageSessionGit(
      local.id,
      ["WORKFLOW.txt"],
      stageOperationId,
    );
    assert.deepEqual(staged.status.stagedFiles, ["WORKFLOW.txt"]);
    assert.deepEqual(
      await client.stageSessionGit(local.id, ["WORKFLOW.txt"], stageOperationId),
      staged,
    );
    await client.stageSessionGit(local.id, ["WORKFLOW.txt"], randomUUID());
    const commitOperationId = "99999999-9999-4999-8999-999999999999";
    const committed = await client.commitSessionGit(
      local.id,
      "local workflow",
      commitOperationId,
    );
    assert.equal(committed.commit, committed.head);
    assert.deepEqual(
      await client.commitSessionGit(local.id, "local workflow", commitOperationId),
      committed,
    );
    await execFileAsync("git", ["branch", "text/aaa-0818"], { cwd: repositoryRoot });
    const switchOperationId = randomUUID();
    const switched = await client.switchSessionGitBranch(
      local.id,
      "text/aaa-0818",
      switchOperationId,
    );
    assert.equal(switched.branch, "text/aaa-0818");
    assert.deepEqual(
      await client.switchSessionGitBranch(local.id, "text/aaa-0818", switchOperationId),
      switched,
    );
    const createOperationId = randomUUID();
    const createdBranch = await client.createSessionGitBranch(
      local.id,
      "feature/from-text",
      createOperationId,
    );
    assert.equal(createdBranch.branch, "feature/from-text");
    assert.equal(createdBranch.head, switched.head);
    await assert.rejects(
      client.commitSessionGit(local.id, "nothing staged", randomUUID()),
      (error: unknown) => (
        error instanceof RuntimeRequestError
        && error.businessCode === "GIT_NOTHING_STAGED"
      ),
    );
    const first = await client.createSession(repositoryRoot, { executionMode: "worktree" });
    const second = await client.createSession(repositoryRoot, { executionMode: "worktree" });
    assert.ok(first.worktree);
    assert.ok(second.worktree);
    assert.equal(first.worktree.projectId, second.worktree.projectId);
    assert.equal(first.worktree.repositoryRoot, second.worktree.repositoryRoot);
    assert.notEqual(first.worktree.worktreeId, second.worktree.worktreeId);
    assert.notEqual(first.worktree.worktreeRoot, second.worktree.worktreeRoot);
    assert.equal(first.worktree.branch, null);
    assert.equal(second.worktree.branch, null);

    const firstSnapshot = await client.readSession(first.id);
    const listed = await client.listSessions();
    assert.deepEqual(firstSnapshot.session.worktree, first.worktree);
    assert.deepEqual(
      new Map(listed.items.map((session) => [session.id, session.worktree])),
      new Map([
        [local.id, undefined],
        [first.id, first.worktree],
        [second.id, second.worktree],
      ]),
    );

    await writeFile(path.join(first.worktree.worktreeRoot, "README.md"), "# Committed in A\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: first.worktree.worktreeRoot });
    await execFileAsync("git", ["commit", "-qm", "session A commit"], {
      cwd: first.worktree.worktreeRoot,
    });
    await writeFile(path.join(first.worktree.worktreeRoot, "ONLY_A.txt"), "isolated\n", "utf8");

    const [firstStatus, secondStatus, headDiff, baselineDiff] = await Promise.all([
      client.readSessionGitStatus(first.id),
      client.readSessionGitStatus(second.id),
      client.readSessionGitDiff(first.id, "head"),
      client.readSessionGitDiff(first.id, "baseline"),
    ]);

    assert.equal(firstStatus.dirty, true);
    assert.equal(secondStatus.dirty, false);
    assert.deepEqual(headDiff.changedFiles, ["ONLY_A.txt"]);
    assert.equal(headDiff.scope, "head");
    assert.equal(headDiff.compareRef, null);
    assert.equal(headDiff.additions, 1);
    assert.equal(headDiff.deletions, 0);
    assert.equal(headDiff.statsIncomplete, false);
    assert.equal(baselineDiff.scope, "baseline");
    assert.equal(baselineDiff.compareRef, first.worktree.baseRef);
    assert.equal(baselineDiff.additions, 2);
    assert.equal(baselineDiff.deletions, 1);
    assert.equal(baselineDiff.statsIncomplete, false);
    assert.ok(baselineDiff.changedFiles.includes("README.md"));
    assert.ok(baselineDiff.changedFiles.includes("ONLY_A.txt"));
    assert.match(headDiff.unifiedDiff, /ONLY_A\.txt/);

    const explicitCompare = await client.readSessionGitDiff(
      first.id,
      "baseline",
      undefined,
      headDiff.head,
    );
    assert.equal(explicitCompare.compareRef, headDiff.head);
    assert.equal(explicitCompare.baseCommit, headDiff.head);
    assert.deepEqual(explicitCompare.changedFiles, ["ONLY_A.txt"]);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(repositoryRoot, { recursive: true, force: true });
  }
});

test("completes Git fetch, pull, push, merge, and rebase through typed contracts", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-fetch-data-"));
  const repositoryRoot = await createGitRepository("eidos-fetch-repo-");
  const remoteRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-fetch-remote-"));
  const peerParent = await mkdtemp(path.join(os.tmpdir(), "eidos-fetch-peer-"));
  const peerRoot = path.join(peerParent, "peer");
  await execFileAsync("git", ["init", "--bare", "-q"], { cwd: remoteRoot });
  await execFileAsync("git", ["remote", "add", "origin", remoteRoot], {
    cwd: repositoryRoot,
  });
  await execFileAsync("git", ["push", "-qu", "origin", "main"], {
    cwd: repositoryRoot,
  });
  await execFileAsync("git", ["clone", "-q", "--branch", "main", remoteRoot, peerRoot]);
  await execFileAsync("git", ["config", "user.name", "Eidos Tests"], { cwd: peerRoot });
  await execFileAsync("git", ["config", "user.email", "eidos-tests@example.com"], {
    cwd: peerRoot,
  });
  await writeFile(path.join(peerRoot, "REMOTE.txt"), "remote\n", "utf8");
  await execFileAsync("git", ["add", "REMOTE.txt"], { cwd: peerRoot });
  await execFileAsync("git", ["commit", "-qm", "remote commit"], { cwd: peerRoot });
  await execFileAsync("git", ["push", "-q", "origin", "main"], { cwd: peerRoot });
  let client: RuntimeClient | undefined;

  try {
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
    });
    await client.initialize();
    const session = await client.createSession(repositoryRoot, { executionMode: "local" });
    const before = await client.readSessionGitRemoteStatus(session.id);
    const headBefore = (await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: repositoryRoot,
    })).stdout.trim();
    assert.equal(before.upstream?.remote, "origin");
    assert.equal(before.behind, 0);

    const fetched = await client.fetchSessionGit(session.id, randomUUID());

    assert.equal(fetched.remote, "origin");
    assert.equal(fetched.head, headBefore);
    assert.equal(fetched.behind, 1);
    assert.equal((await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: repositoryRoot,
    })).stdout.trim(), headBefore);

    const pulled = await client.pullSessionGit(session.id, randomUUID());
    assert.equal(pulled.behind, 0);
    assert.equal(pulled.status.dirty, false);
    assert.notEqual(pulled.head, headBefore);

    await writeFile(path.join(repositoryRoot, "LOCAL.txt"), "local\n", "utf8");
    await execFileAsync("git", ["add", "LOCAL.txt"], { cwd: repositoryRoot });
    await execFileAsync("git", ["commit", "-qm", "local commit"], {
      cwd: repositoryRoot,
    });
    const pushed = await client.pushSessionGit(session.id, randomUUID());
    assert.equal(pushed.ahead, 0);
    assert.equal(pushed.behind, 0);
    const remoteHead = (await execFileAsync(
      "git", ["ls-remote", "origin", "refs/heads/main"], { cwd: repositoryRoot },
    )).stdout.trim().split(/\s+/)[0];
    assert.equal(remoteHead, pushed.head);

    await execFileAsync("git", ["switch", "-qc", "topic"], { cwd: repositoryRoot });
    await writeFile(path.join(repositoryRoot, "TOPIC.txt"), "topic\n", "utf8");
    await execFileAsync("git", ["add", "TOPIC.txt"], { cwd: repositoryRoot });
    await execFileAsync("git", ["commit", "-qm", "topic"], { cwd: repositoryRoot });
    await execFileAsync("git", ["switch", "-q", "main"], { cwd: repositoryRoot });
    await writeFile(path.join(repositoryRoot, "MAIN.txt"), "main\n", "utf8");
    await execFileAsync("git", ["add", "MAIN.txt"], { cwd: repositoryRoot });
    await execFileAsync("git", ["commit", "-qm", "main"], { cwd: repositoryRoot });

    const merged = await client.mergeSessionGit(session.id, "topic", randomUUID());
    assert.equal(merged.operationState, "none");
    assert.deepEqual(merged.conflictFiles, []);
    assert.equal(merged.head, (await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: repositoryRoot,
    })).stdout.trim());

    await execFileAsync("git", ["switch", "-qc", "rebase-feature"], {
      cwd: repositoryRoot,
    });
    await writeFile(path.join(repositoryRoot, "REBASE.txt"), "feature\n", "utf8");
    await execFileAsync("git", ["add", "REBASE.txt"], { cwd: repositoryRoot });
    await execFileAsync("git", ["commit", "-qm", "rebase feature"], {
      cwd: repositoryRoot,
    });
    await execFileAsync("git", ["switch", "-q", "main"], { cwd: repositoryRoot });
    await writeFile(path.join(repositoryRoot, "BASE.txt"), "base\n", "utf8");
    await execFileAsync("git", ["add", "BASE.txt"], { cwd: repositoryRoot });
    await execFileAsync("git", ["commit", "-qm", "rebase base"], {
      cwd: repositoryRoot,
    });
    await execFileAsync("git", ["switch", "-q", "rebase-feature"], {
      cwd: repositoryRoot,
    });

    const rebased = await client.rebaseSessionGit(session.id, "main", randomUUID());
    assert.equal(rebased.operationState, "none");
    assert.equal(rebased.branch, "rebase-feature");
    assert.equal(rebased.head, (await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: repositoryRoot,
    })).stdout.trim());
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(repositoryRoot, { recursive: true, force: true });
    await rm(remoteRoot, { recursive: true, force: true });
    await rm(peerParent, { recursive: true, force: true });
  }
});

test("lists and reads the project Skills of a Session workspace", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const workspaceRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "eidos-project-skills-")));
  await mkdir(path.join(workspaceRoot, ".eidos", "skills", "deploy"), { recursive: true });
  await writeFile(
    path.join(workspaceRoot, ".eidos", "skills", "deploy", "SKILL.md"),
    "---\nname: deploy\ndescription: Deploy this project.\n---\nRun the deploy checklist.\n",
    "utf8",
  );
  let client: RuntimeClient | undefined;
  try {
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
    });
    await client.initialize();
    const session = await client.createSession(workspaceRoot);

    const scoped = await client.listSkills({ sessionId: session.id });
    const project = scoped.skills.find((skill) => skill.qualifiedId === "project:deploy");
    assert.equal(project?.sourceKind, "project");
    assert.equal((await client.listSkills()).skills.some((skill) => skill.sourceKind === "project"), false);
    const detail = await client.readSkillDetail("project:deploy", { sessionId: session.id });
    assert.match(detail.body, /Run the deploy checklist\./);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("imports and manages closed Plugin Skill and MCP records", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const pluginRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-plugin-"));
  await mkdir(path.join(pluginRoot, "skills", "review"), { recursive: true });
  await writeFile(
    path.join(pluginRoot, "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: Review files.\n---\nInspect first.\n",
    "utf8",
  );
  await writeFile(path.join(pluginRoot, "server.py"), "# fixture\n", "utf8");
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify({
    schemaVersion: 1,
    id: "desktop_fixture",
    name: "Desktop Fixture",
    version: "1.0.0",
    description: "Fixture",
    skills: [{ root: "skills/review" }],
    mcpServers: [{
      id: "fixture",
      executable: "python3",
      argv: ["server.py"],
      envNames: [],
      permissionProfile: "workspace_read",
      startupTimeoutSeconds: 5,
      toolTimeoutSeconds: 10,
      enabled: true,
    }],
  }), "utf8");

  let client: RuntimeClient | undefined;
  try {
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
    });
    await client.initialize();
    const imported = await client.importPlugin(pluginRoot);
    await client.setPluginEnabled(imported.id, true);
    const skills = await client.listSkills();
    const detail = await client.readSkillDetail("desktop_fixture:review");
    const disabled = await client.setSkillEnabled("desktop_fixture:review", false);
    const removedSkill = await client.removeSkill("desktop_fixture:review");
    const skillsAfterRemoval = await client.listSkills();
    const servers = await client.listMcpServers();
    const enabled = await client.setMcpEnabled(imported.id, "fixture", true);
    const manual = await client.createMcpServer({
      serverId: "manual_fixture",
      executable: "python3",
      argv: ["server.py"],
      env: { MCP_SECRET: "secret-value" },
      envNames: ["PATH"],
      cwd: pluginRoot,
      permissionProfile: "workspace_read",
      startupTimeoutSeconds: 5,
      toolTimeoutSeconds: 10,
    });
    const updatedManual = await client.updateMcpServer({
      serverId: "manual_fixture",
      executable: "python3",
      argv: ["server.py", "--updated"],
      env: { MCP_SECRET: "secret-value" },
      envNames: ["PATH"],
      cwd: pluginRoot,
      permissionProfile: "connector",
      startupTimeoutSeconds: 6,
      toolTimeoutSeconds: 12,
    });
    const removedManual = await client.removeMcpServer("manual_fixture");
    const serversAfterRemoval = await client.listMcpServers();
    const extensionSnapshot = await client.readExtensions();
    const extensionEvents = await client.readExtensionEvents(0);

    assert.equal((await client.listPlugins()).plugins[0]?.id, "desktop_fixture");
    assert.equal(skills.skills[0]?.qualifiedId, "desktop_fixture:review");
    assert.equal(detail.body, "Inspect first.\n");
    assert.equal(detail.content.includes("name: review"), true);
    assert.equal(detail.directory.endsWith(path.join("skills", "review")), true);
    assert.equal(disabled.enabled, false);
    assert.deepEqual(removedSkill, {
      qualifiedId: "desktop_fixture:review", removed: true, cleanupPending: false,
    });
    assert.equal(
      skillsAfterRemoval.skills.some(
        (skill) => skill.qualifiedId === "desktop_fixture:review",
      ),
      false,
    );
    assert.ok(skillsAfterRemoval.skills.every((skill) => skill.sourceKind === "system"));
    assert.equal(servers.servers[0]?.permissionProfile, "workspace_read");
    assert.equal(enabled.consented, true);
    assert.equal(manual.pluginId, "manual");
    assert.equal(manual.consented, false);
    assert.deepEqual(updatedManual.argv, ["server.py", "--updated"]);
    assert.equal(updatedManual.permissionProfile, "connector");
    assert.equal(updatedManual.consented, false);
    assert.deepEqual(removedManual, { serverId: "manual_fixture", removed: true });
    assert.equal(
      serversAfterRemoval.servers.some((server) => server.serverId === "manual_fixture"),
      false,
    );
    assert.equal(manual.cwd, await realpath(pluginRoot));
    assert.equal(extensionSnapshot.plugins[0]?.id, "desktop_fixture");
    assert.ok(extensionEvents.items.some((event) => event.eventType === "mcp_server.state_changed"));
    assert.ok(extensionEvents.items.some((event) => event.eventType === "skill.state_changed"));
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(pluginRoot, { recursive: true, force: true });
  }
});

test("lists only configured models and keeps task model history during session mutations", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const workspaceRoot = await createGitRepository("eidos-workspace-");
  await writeFile(path.join(workspaceRoot, "README.md"), "# Keep me\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: workspaceRoot });
  await execFileAsync("git", ["commit", "-qm", "fixture"], { cwd: workspaceRoot });

  let client: RuntimeClient | undefined;
  try {
    let completeRun: ((notification: RuntimeNotification) => void) | undefined;
    const runCompleted = new Promise<RuntimeNotification>((resolve) => {
      completeRun = resolve;
    });
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
      environment: { EIDOS_FAKE_MODEL: "1" },
      onNotification: (notification) => {
        if (notification.method === "run/completed") {
          completeRun?.(notification);
        }
      },
    });

    await client.initialize();
    const models = await client.listModels();
    const session = await client.createSession(workspaceRoot);
    const projectId = session.project?.id;
    assert.ok(projectId);
    const started = await client.startRun(
      session.id, "Read README.md", "deepseek-v4-pro",
    );
    await withTimeout(runCompleted, 5_000);
    const listed = await client.listSessions();
    const renamed = await client.renameSession(session.id, "检查项目");
    const deleted = await client.deleteSession(session.id);
    const retainedProjects = await client.listProjects();
    const deletedProject = await client.deleteProject(projectId);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);

    assert.deepEqual(models.models, []);
    assert.equal(models.defaultModelId, undefined);
    assert.equal(started.modelId, "deepseek-v4-pro");
    assert.equal(listed.items[0]?.taskStatus, "completed");
    assert.equal(renamed.title, "检查项目");
    assert.deepEqual(deleted, { deletedSessionId: session.id });
    assert.equal(retainedProjects.items[0]?.id, projectId);
    assert.deepEqual(deletedProject, { deletedProjectId: projectId });
    assert.equal(await readFile(path.join(workspaceRoot, "README.md"), "utf8"), "# Keep me\n");
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("passes reasoning selection while preserving the operation ID argument", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-reasoning-data-"));
  const workspaceRoot = await createGitRepository("eidos-reasoning-workspace-");
  let client: RuntimeClient | undefined;
  try {
    let completeRun: ((notification: RuntimeNotification) => void) | undefined;
    const runCompleted = new Promise<RuntimeNotification>((resolve) => {
      completeRun = resolve;
    });
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
      environment: { EIDOS_FAKE_MODEL: "1" },
      onNotification: (notification) => {
        if (notification.method === "run/completed") completeRun?.(notification);
      },
    });

    await client.initialize();
    const session = await client.createSession(workspaceRoot);
    const operationId = randomUUID();
    const started = await client.startRun(
      session.id,
      "Read README.md",
      "deepseek-flash",
      operationId,
      "max",
      "auto_review",
    );
    const completed = await withTimeout(runCompleted, 5_000);
    const replay = await client.startRun(
      session.id,
      "Read README.md",
      "deepseek-flash",
      operationId,
      "max",
      "auto_review",
    );
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);

    const { stdout } = await execFileAsync(pythonExecutable, [
      "-c",
      "import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); print(db.execute('SELECT model_profile_json FROM runs WHERE id=?',(sys.argv[2],)).fetchone()[0])",
      path.join(dataDirectory, "state.sqlite"),
      started.id,
    ]);
    const profile = JSON.parse(stdout) as {
      reasoning_selection?: string;
    };
    const { stdout: runMode } = await execFileAsync(pythonExecutable, [
      "-c",
      "import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); print(db.execute('SELECT approval_mode FROM runs WHERE id=?',(sys.argv[2],)).fetchone()[0])",
      path.join(dataDirectory, "state.sqlite"),
      started.id,
    ]);
    assert.equal(replay.id, started.id);
    assert.equal(profile.reasoning_selection, "max");
    assert.equal(runMode.trim(), "auto_review");
    assert.equal(completed.method, "run/completed");
    if (completed.method === "run/completed") {
      assert.equal(completed.params.run.id, started.id);
      assert.equal(completed.params.run.status, "succeeded");
    }
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("routes runtime notifications during a fake model read loop", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const workspaceRoot = await createGitRepository("eidos-workspace-");
  const notifications: RuntimeNotification[] = [];
  let client: RuntimeClient | undefined;

  try {
    let completeRun: ((notification: RuntimeNotification) => void) | undefined;
    const runCompleted = new Promise<RuntimeNotification>((resolve) => {
      completeRun = resolve;
    });
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
      environment: { EIDOS_FAKE_MODEL: "1" },
      onNotification: (notification) => {
        notifications.push(notification);
        if (notification.method === "run/completed") {
          completeRun?.(notification);
        }
      },
    });

    await client.initialize();
    const session = await client.createSession(workspaceRoot);
    const started = await client.startRun(session.id, "Read README.md", "deepseek-v4-flash");
    const completed = await withTimeout(runCompleted, 5_000);
    const snapshot = await client.readSession(session.id);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);

    assert.equal(started.status, "running");
    assert.equal(completed.method, "run/completed");
    assert.equal(
      notifications.filter(
        (notification) => notification.method === "session/titleUpdated",
      ).length,
      1,
    );
    assert.deepEqual(
      notifications
        .filter(
          (notification) => notification.method !== "session/titleUpdated",
        )
        .map((notification) => notification.method),
      [
        "run/started",
        "item/started",
        "item/completed",
        "item/started",
        "item/completed",
        "run/updated",
        "item/started",
        "item/delta",
        "item/completed",
        "run/completed",
      ],
    );
    assert.equal(snapshot.runs[0]?.status, "succeeded");
    assert.equal(snapshot.session.title, "Fixture task");
    assert.deepEqual(
      snapshot.items.map((item) => item.kind),
      ["user_message", "tool_call", "assistant_message"],
    );
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("commits an ordinary workspace file change without approval", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const workspaceRoot = await createGitRepository("eidos-workspace-");
  const approvals: string[] = [];
  const approvalNotifications: string[] = [];
  let client: RuntimeClient | undefined;

  try {
    let completeRun: ((notification: RuntimeNotification) => void) | undefined;
    const runCompleted = new Promise<RuntimeNotification>((resolve) => {
      completeRun = resolve;
    });
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
      environment: { EIDOS_FAKE_MODEL: "write" },
      onApprovalRequest: async (request) => {
        assert.equal(request.kind, "file_change");
        if (request.kind === "file_change") {
          approvals.push(request.diff);
        }
        return { decision: "approve" };
      },
      onNotification: (notification) => {
        if (notification.method.startsWith("approval/")) {
          approvalNotifications.push(notification.method);
        }
        if (notification.method === "run/completed") {
          completeRun?.(notification);
        }
      },
    });

    await client.initialize();
    const session = await client.createSession(workspaceRoot, { executionMode: "worktree" });
    const executionRoot = await managedWorktreeRoot(workspaceRoot);
    assert.notEqual(executionRoot, path.resolve(workspaceRoot));
    await client.startRun(session.id, "Create approved.txt", "deepseek-v4-flash");
    const completed = await withTimeout(runCompleted, 5_000);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);

    assert.equal(completed.method, "run/completed");
    assert.equal(await readFile(path.join(executionRoot, "approved.txt"), "utf8"), "approved\n");
    await assert.rejects(readFile(path.join(workspaceRoot, "approved.txt"), "utf8"));
    assert.deepEqual(approvals, []);
    assert.deepEqual(approvalNotifications, []);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("cancel while awaiting approval ignores a late approve response", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const workspaceRoot = await createGitRepository("eidos-workspace-");
  let client: RuntimeClient | undefined;

  try {
    let resolveApproval: ((decision: { decision: "approve" }) => void) | undefined;
    let approvalStarted: (() => void) | undefined;
    const approvalRequested = new Promise<void>((resolve) => {
      approvalStarted = resolve;
    });
    const delayedApproval = new Promise<{ decision: "approve" }>((resolve) => {
      resolveApproval = resolve;
    });
    let completeRun: ((notification: RuntimeNotification) => void) | undefined;
    const runCompleted = new Promise<RuntimeNotification>((resolve) => {
      completeRun = resolve;
    });
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
      environment: { EIDOS_FAKE_MODEL: "network-shell" },
      onApprovalRequest: async (request) => {
        assert.equal(request.kind, "command_execution");
        if (request.kind === "command_execution") {
          assert.equal(request.networkEnabled, true);
        }
        approvalStarted?.();
        return delayedApproval;
      },
      onNotification: (notification) => {
        if (notification.method === "run/completed") {
          completeRun?.(notification);
        }
      },
    });

    await client.initialize();
    const session = await client.createSession(workspaceRoot, { executionMode: "worktree" });
    const run = await client.startRun(
      session.id,
      "Run a command with network access",
      "deepseek-v4-flash",
    );
    await withTimeout(approvalRequested, 5_000);
    await client.cancelRun(run.id);
    const completed = await withTimeout(runCompleted, 5_000);
    resolveApproval?.({ decision: "approve" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const snapshot = await client.readSession(session.id);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);

    assert.equal(completed.method, "run/completed");
    assert.equal(completed.params.run.status, "canceled");
    assert.equal(snapshot.runs[0]?.status, "canceled");
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("quitting while a Run waits for approval cancels the approval instead of recording a user rejection", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-quit-approval-data-"));
  const workspaceRoot = await createGitRepository("eidos-quit-approval-repo-");
  let client: RuntimeClient | undefined;
  let verifier: RuntimeClient | undefined;
  try {
    let approvalStarted: (() => void) | undefined;
    const approvalRequested = new Promise<void>((resolve) => {
      approvalStarted = resolve;
    });
    const pendingApprovals = new Map<string, (decision: { decision: "approve" | "reject" }) => void>();
    const approvalEvents: Array<{ method: string; status: string }> = [];
    const activeRunIds = new Set<string>();
    let finalQuitRequested: (() => void) | undefined;
    const quitDone = new Promise<void>((resolve) => {
      finalQuitRequested = resolve;
    });

    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
      environment: { EIDOS_FAKE_MODEL: "network-shell" },
      onApprovalRequest: (request) => new Promise((resolve) => {
        pendingApprovals.set(request.id, resolve);
        approvalStarted?.();
      }),
      onNotification: (notification) => {
        if (notification.method === "run/started" || notification.method === "run/updated") {
          activeRunIds.add(notification.params.run.id);
        } else if (notification.method === "run/completed") {
          activeRunIds.delete(notification.params.run.id);
        } else if (
          notification.method === "approval/requested"
          || notification.method === "approval/resolved"
          || notification.method === "approval/canceled"
        ) {
          approvalEvents.push({ method: notification.method, status: notification.params.status });
        }
      },
    });

    await client.initialize();
    const session = await client.createSession(workspaceRoot, { executionMode: "worktree" });
    await client.startRun(
      session.id,
      "Run a command with network access",
      "deepseek-v4-flash",
    );
    await withTimeout(approvalRequested, 5_000);
    assert.equal(pendingApprovals.size, 1);

    const activeClient = client;
    const controller = new QuitFlowController(
      { runIds: () => Array.from(activeRunIds), count: () => activeRunIds.size },
      {
        hasRuntimeClient: () => true,
        showQuitDialog: async () => "stop_and_exit",
        onQuitCommitted: () => {
          // Match main.ts: clear UI map without sending a synthetic reject decision.
          pendingApprovals.clear();
        },
        cancelRun: (runId) => activeClient.cancelRun(runId),
        shutdownRuntime: async () => {
          await shutdownRuntime({
            shutdown: () => activeClient.shutdown(),
            waitForExit: () => activeClient.waitForExit(),
            terminate: () => activeClient.terminate(),
          });
        },
        requestFinalQuit: () => finalQuitRequested?.(),
        log: () => {},
      },
    );

    controller.handleBeforeQuit({ preventDefault: () => {} });
    await withTimeout(quitDone, 10_000);
    assert.equal(await client.waitForExit(), 0);

    assert.ok(
      approvalEvents.some((event) => event.method === "approval/canceled" && event.status === "canceled"),
      `expected approval/canceled event, got ${JSON.stringify(approvalEvents)}`,
    );
    assert.equal(
      approvalEvents.some((event) => event.status === "rejected"),
      false,
      `quit must not record approval rejection: ${JSON.stringify(approvalEvents)}`,
    );

    // Reopen Runtime against the same SQLite store to verify persisted facts.
    verifier = new RuntimeClient({
      pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
    });
    await verifier.initialize();
    const snapshot = await verifier.readSession(session.id);
    assert.equal(snapshot.runs[0]?.status, "canceled");
    const commandItem = snapshot.items.find((item) => item.kind === "command_execution");
    assert.equal(commandItem?.status, "canceled");
    assert.notEqual(commandItem?.toolCall?.approvalDecision, "reject");
    await verifier.shutdown();
    assert.equal(await verifier.waitForExit(), 0);
  } finally {
    client?.terminate();
    verifier?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await verifier?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("late approval responses after shutdown begins are not written to stdin", async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "eidos-late-approval-shutdown-"));
  const runtimeRoot = path.join(temporary, "runtime");
  await mkdir(path.join(runtimeRoot, "eidos_runtime"), { recursive: true });
  await writeFile(path.join(runtimeRoot, "eidos_runtime/__init__.py"), "");
  const receivedPath = path.join(temporary, "received.jsonl");
  await writeFile(
    path.join(runtimeRoot, "eidos_runtime/__main__.py"),
    [
      "import json, os, sys, time",
      "for line in sys.stdin:",
      "    message = json.loads(line)",
      "    with open(os.environ['TEST_RECEIVED'], 'a') as output:",
      "        output.write(json.dumps(message) + '\\n')",
      "    if message.get('method') == 'initialize':",
      "        print(json.dumps({'jsonrpc':'2.0','id':'server-approval-1','method':'item/requestApproval','params':{'sessionId':'s1','runId':'r1','itemId':'i1','toolCallId':'t1','kind':'command_execution','summary':'cmd','command':'echo hi','cwd':'/tmp','networkEnabled':False,'timeoutSeconds':10}}), flush=True)",
      "        print(json.dumps({'jsonrpc':'2.0','id':message['id'],'result':{'protocolVersion':1,'runtimeVersion':'fixture','capabilities':{'runShell':True,'modelConfigured':False}}}), flush=True)",
      "    elif message.get('method') == 'runtime/shutdown':",
      "        print(json.dumps({'jsonrpc':'2.0','id':message['id'],'result':{}}), flush=True)",
      "        time.sleep(0.05)",
      "        break",
    ].join("\n"),
    "utf8",
  );
  let client: RuntimeClient | undefined;
  try {
    let resolveApproval: ((decision: { decision: "approve" | "reject" }) => void) | undefined;
    let approvalArrived: (() => void) | undefined;
    const waitingApproval = new Promise<void>((resolve) => {
      approvalArrived = resolve;
    });
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot,
      environment: { TEST_RECEIVED: receivedPath },
      onApprovalRequest: () => new Promise((resolve) => {
        resolveApproval = resolve;
        approvalArrived?.();
      }),
    });
    await client.initialize();
    await withTimeout(waitingApproval, 5_000);
    const shutdown = client.shutdown();
    resolveApproval?.({ decision: "reject" });
    await shutdown;
    assert.equal(await client.waitForExit(), 0);
    const received = (await readFile(receivedPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; id?: string });
    assert.deepEqual(
      received.map((entry) => entry.method ?? entry.id),
      ["initialize", "runtime/shutdown"],
    );
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(temporary, { recursive: true, force: true });
  }
});

test("degraded Shell capability rejects execution without approval or workspace mutation", async () => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-shell-unavailable-runtime-"));
  const packageRoot = path.join(runtimeRoot, "eidos_runtime");
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-shell-unavailable-workspace-"));
  const sentinel = path.join(workspaceRoot, "sentinel.txt");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "", "utf8");
  await writeFile(sentinel, "unchanged\n", "utf8");
  await writeFile(
    path.join(packageRoot, "__main__.py"),
    [
      "import json, sys",
      "request = json.loads(sys.stdin.readline())",
      "print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':{'protocolVersion':1,'runtimeVersion':'fixture','capabilities':{'runShell':False,'modelConfigured':False}}}), flush=True)",
      "request = json.loads(sys.stdin.readline())",
      "print(json.dumps({'jsonrpc':'2.0','id':request['id'],'error':{'code':-32000,'message':'Request failed','data':{'code':'SANDBOX_UNAVAILABLE','retryable':False}}}), flush=True)",
      "request = json.loads(sys.stdin.readline())",
      "print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':None}), flush=True)",
    ].join("\n"),
    "utf8",
  );

  let client: RuntimeClient | undefined;
  try {
    const approvals: unknown[] = [];
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot,
      onApprovalRequest: async (request) => {
        approvals.push(request);
        return { decision: "approve" };
      },
    });
    const initialized = await client.initialize();
    assert.equal(initialized.capabilities.runShell, false);
    await assert.rejects(
      client.startRun("session-1", "Run printf", "deepseek-v4-flash"),
      (error: unknown) => (
        error instanceof RuntimeRequestError
        && error.businessCode === "SANDBOX_UNAVAILABLE"
      ),
    );
    assert.deepEqual(approvals, []);
    assert.equal(await readFile(sentinel, "utf8"), "unchanged\n");
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(runtimeRoot, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("runs a default sandboxed shell command without approval", async (context) => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "eidos-data-"));
  const workspaceRoot = await createGitRepository("eidos-workspace-");
  const approvals: string[] = [];
  let client: RuntimeClient | undefined;

  try {
    let completeRun: ((notification: RuntimeNotification) => void) | undefined;
    const runCompleted = new Promise<RuntimeNotification>((resolve) => {
      completeRun = resolve;
    });
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot: path.join(projectRoot, "runtime"),
      dataDirectory,
      environment: { EIDOS_FAKE_MODEL: "shell" },
      onApprovalRequest: async (request) => {
        assert.equal(request.kind, "command_execution");
        if (request.kind === "command_execution") {
          approvals.push(request.command);
          assert.equal(request.networkEnabled, false);
        }
        return { decision: "approve" };
      },
      onNotification: (notification) => {
        if (notification.method === "run/completed") {
          completeRun?.(notification);
        }
      },
    });

    const initialized = await client.initialize();
    if (initialized.capabilities.runShell === false) {
      context.skip("real Seatbelt Self-Test is unavailable in this environment");
      await client.shutdown();
      assert.equal(await client.waitForExit(), 0);
      return;
    }
    const session = await client.createSession(workspaceRoot);
    await client.startRun(session.id, "Run printf", "deepseek-v4-flash");
    await withTimeout(runCompleted, 5_000);
    const snapshot = await client.readSession(session.id);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);

    assert.deepEqual(approvals, []);
    const commandItem = snapshot.items.find((item) => item.kind === "command_execution");
    assert.ok(commandItem?.toolCall?.resultJson?.includes("desktop-shell-ok"));
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(`${dataDirectory}-worktrees`, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, item]) => [key, sortJson(item)]),
    );
  }
  return value;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("run completion timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

test("terminates a runtime that writes non-protocol stdout", async () => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-invalid-runtime-"));
  const packageRoot = path.join(runtimeRoot, "eidos_runtime");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "", "utf8");
  await writeFile(
    path.join(packageRoot, "__main__.py"),
    [
      "import sys",
      "sys.stdin.readline()",
      "print('not-json', flush=True)",
      "sys.stdin.read()",
    ].join("\n"),
    "utf8",
  );

  let client: RuntimeClient | undefined;
  try {
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot,
    });

    await assert.rejects(
      client.initialize(),
      /Runtime wrote invalid JSON to stdout/,
    );
    await client.waitForExit();
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("keeps the Runtime alive when a timed-out response arrives late", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-late-response-runtime-"));
  const packageRoot = path.join(runtimeRoot, "eidos_runtime");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "", "utf8");
  await writeFile(
    path.join(packageRoot, "__main__.py"),
    [
      "import json, sys, time",
      "def send(request, result):",
      "    print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':result}), flush=True)",
      "first = json.loads(sys.stdin.readline())",
      "time.sleep(0.05)",
      "send(first, {'protocolVersion':1,'runtimeVersion':'fixture','capabilities':{'runShell':False,'modelConfigured':False}})",
      "second = json.loads(sys.stdin.readline())",
      "send(second, {'state':'ready'})",
      "third = json.loads(sys.stdin.readline())",
      "send(third, {})",
    ].join("\n"),
    "utf8",
  );

  let client: RuntimeClient | undefined;
  try {
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot,
    });
    const initialize = client.initialize();
    let timedOut = false;
    void initialize.catch(() => { timedOut = true; });
    const initializeTimeoutMs = process.platform === "win32" ? 60_000 : 30_000;
    context.mock.timers.tick(initializeTimeoutMs - 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(timedOut, false);
    context.mock.timers.tick(1);
    await assert.rejects(initialize, /Runtime request timed out: initialize/);

    assert.deepEqual(await client.health(), { state: "ready" });
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("uses the shared v1 vectors for requests, approvals, and notifications", async () => {
  const vectors = JSON.parse(await readFile(protocolV1Fixture, "utf8")) as {
    initialize: { request: object; response: object };
    shutdown: { request: object; response: object };
    approval: { request: object; approveResponse: object };
    notifications: object[];
    workspaceExplorer: { changedNotification: object };
  };
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-vector-runtime-"));
  const packageRoot = path.join(runtimeRoot, "eidos_runtime");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "", "utf8");
  await writeFile(
    path.join(packageRoot, "__main__.py"),
    [
      "import json, pathlib, sys",
      `vectors = json.loads(pathlib.Path(${JSON.stringify(protocolV1Fixture)}).read_text(encoding='utf-8'))`,
      "def receive(expected):",
      "    actual = json.loads(sys.stdin.readline())",
      "    if actual != expected: raise SystemExit(2)",
      "def send(message): print(json.dumps(message, separators=(',', ':')), flush=True)",
      "receive(vectors['initialize']['request'])",
      "send(vectors['initialize']['response'])",
      "send(vectors['approval']['request'])",
      "receive(vectors['approval']['approveResponse'])",
      "for notification in vectors['notifications']: send(notification)",
      "send(vectors['workspaceExplorer']['changedNotification'])",
      "receive(vectors['shutdown']['request'])",
      "send(vectors['shutdown']['response'])",
    ].join("\n"),
    "utf8",
  );

  // The vector pins the initialize request byte for byte, client version included.
  const vectorClientVersion = (vectors.initialize.request as { params: { client: { version: string } } }).params.client.version;
  let client: RuntimeClient | undefined;
  try {
    const notifications: RuntimeNotification[] = [];
    let approvalSeen: (() => void) | undefined;
    const approvalReceived = new Promise<void>((resolve) => {
      approvalSeen = resolve;
    });
    let runFinished: (() => void) | undefined;
    const runCompleted = new Promise<void>((resolve) => {
      runFinished = resolve;
    });
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot,
      clientVersion: vectorClientVersion,
      onApprovalRequest: async (request) => {
        assert.equal(request.kind, "file_change");
        if (request.kind === "file_change") {
          assert.equal(request.sandboxPermissions, "with_additional_permissions");
          assert.deepEqual(request.additionalFileSystemAccess, [{ path: "/tmp/README.md", access: "write", recursive: false }]);
        }
        approvalSeen?.();
        return { decision: "approve" };
      },
      onNotification: (notification) => {
        notifications.push(notification);
        if (notification.method === "run/completed") {
          runFinished?.();
        }
      },
    });

    assert.equal((await client.initialize()).protocolVersion, 1);
    await withTimeout(approvalReceived, 5_000);
    await withTimeout(runCompleted, 5_000);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
    assert.deepEqual(
      notifications.map((notification) => notification.method),
      [
        "run/started", "item/started", "item/delta", "item/completed", "run/completed",
        "workspace/changed",
      ],
    );
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("rejects an oversized unterminated frame before waiting for a newline", async () => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-oversize-runtime-"));
  const packageRoot = path.join(runtimeRoot, "eidos_runtime");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "", "utf8");
  await writeFile(
    path.join(packageRoot, "__main__.py"),
    [
      "import sys, time",
      "sys.stdin.readline()",
      "for _ in range(17):",
      "    sys.stdout.buffer.write(b'x' * (64 * 1024))",
      "    sys.stdout.buffer.flush()",
      "    time.sleep(0.005)",
      "time.sleep(5)",
    ].join("\n"),
    "utf8",
  );

  let client: RuntimeClient | undefined;
  try {
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot,
    });
    await assert.rejects(
      withTimeout(client.initialize(), 3_000),
      /Runtime response exceeds 1 MiB/,
    );
    await client.waitForExit();
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("drains a bounded notification burst even when its consumer is slow", async () => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-slow-consumer-runtime-"));
  const packageRoot = path.join(runtimeRoot, "eidos_runtime");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "", "utf8");
  await writeFile(
    path.join(packageRoot, "__main__.py"),
    [
      "import json, pathlib, sys",
      `vectors = json.loads(pathlib.Path(${JSON.stringify(protocolV1Fixture)}).read_text(encoding='utf-8'))`,
      "json.loads(sys.stdin.readline())",
      "def send(message): print(json.dumps(message, separators=(',', ':')), flush=True)",
      "send(vectors['initialize']['response'])",
      "send(vectors['notifications'][0])",
      "send(vectors['notifications'][1])",
      "for sequence in range(1, 129):",
      "    message = json.loads(json.dumps(vectors['notifications'][2]))",
      "    message['params']['sequence'] = sequence",
      "    message['params']['delta'] = 'x' * 512",
      "    send(message)",
      "send(vectors['notifications'][3])",
      "send(vectors['notifications'][4])",
      "json.loads(sys.stdin.readline())",
      "send(vectors['shutdown']['response'])",
    ].join("\n"),
    "utf8",
  );

  let client: RuntimeClient | undefined;
  try {
    let deltaCount = 0;
    let finish: (() => void) | undefined;
    const completed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot,
      onNotification: (notification) => {
        const busyUntil = Date.now() + 1;
        while (Date.now() < busyUntil) {
          // Exercise bounded stdout backpressure with a deliberately slow callback.
        }
        if (notification.method === "item/delta") {
          deltaCount += 1;
        } else if (notification.method === "run/completed") {
          finish?.();
        }
      },
    });

    await client.initialize();
    await withTimeout(completed, 5_000);
    assert.equal(deltaCount, 128);
    await client.shutdown();
    assert.equal(await client.waitForExit(), 0);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("projects Approval requests strictly, strips unknown fields, and respects message.id authority", async () => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-approval-proj-runtime-"));
  const packageRoot = path.join(runtimeRoot, "eidos_runtime");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "", "utf8");

  await writeFile(
    path.join(packageRoot, "__main__.py"),
    [
      "import json, sys",
      `shell_item=json.load(open(${JSON.stringify(protocolV1Fixture)}, encoding='utf-8'))['shellDisplayIntent']['item']`,
      "def send(message): print(json.dumps(message, separators=(',', ':')), flush=True)",
      "json.loads(sys.stdin.readline())",
      "send({'jsonrpc':'2.0','id':'client-1','result':{'protocolVersion':1,'runtimeVersion':'0.3.0','capabilities':{'runShell':True,'modelConfigured':False}}})",
      "send({'jsonrpc':'2.0','method':'item/started','params':{'sessionId':shell_item['sessionId'],'runId':shell_item['runId'],'item':shell_item}})",
      "send({'jsonrpc':'2.0','id':'server-file-1','method':'item/requestApproval','params':{'id':'forged-id','sessionId':'s1','runId':'r1','itemId':'i1','toolCallId':'tc1','summary':'file summary','kind':'file_change','diff':'diff text','reviewFallback':'自动审批超时','requiresHumanConfirmation':True,'riskWarning':'此操作会修改受保护路径。','apiKey':'secret-key','environment':{'PRIVATE_TOKEN':'secret'}}})",
      "sys.stdin.readline()",
      "send({'jsonrpc':'2.0','id':'server-cmd-1','method':'item/requestApproval','params':{'id':'forged-id','sessionId':'s1','runId':'r1','itemId':'i2','toolCallId':'tc2','summary':'cmd summary','kind':'command_execution','command':'ls','cwd':'/tmp','networkEnabled':False,'timeoutSeconds':30,'displayIntent':'List files','token':'secret-token'}})",
      "sys.stdin.readline()",
      "send({'jsonrpc':'2.0','id':'server-ext-1','method':'item/requestApproval','params':{'id':'forged-id','sessionId':'s1','runId':'r1','itemId':'i3','toolCallId':'tc3','summary':'ext summary','kind':'external_tool','toolName':'my_tool','arguments':{'foo':'bar'},'provenance':{'kind':'mcp','sourceId':'srv1','sourceVersion':'1.0','contentHash':'h1','extraProvField':'secret'},'permissionProfile':'connector','timeoutSeconds':60,'envNames':['PATH'],'grantScope':'run','internalDiagnostics':{'stack':'path'}}})",
      "sys.stdin.readline()",
      "send({'jsonrpc':'2.0','id':'server-net-1','method':'item/requestApproval','params':{'id':'forged-id','sessionId':'s1','runId':'r1','itemId':'i4','toolCallId':'tc4','summary':'net summary','kind':'network_access','toolName':'fetch','hosts':['api.example.com'],'target':'https://api.example.com','grantScope':'run','secretHeader':'Bearer ...'}})",
      "sys.stdin.readline()",
      "send({'jsonrpc':'2.0','id':'server-permission-1','method':'item/requestApproval','params':{'sessionId':'s1','runId':'r1','itemId':'i5','toolCallId':'tc5','summary':'permissions','kind':'permission_request','grantScope':'run','permissions':{'network':{'enabled':True,'secret':'omit'},'fileSystem':[]},'command':'npm install','completedResult':{'secret':'omit'}}})",
      "sys.stdin.readline()",
      "send({'jsonrpc':'2.0','id':'server-invalid-path','method':'item/requestApproval','params':{'sessionId':'s1','runId':'r1','itemId':'i6','toolCallId':'tc6','summary':'invalid','kind':'command_execution','command':'ls','cwd':'.','networkEnabled':False,'timeoutSeconds':30,'additionalFileSystemAccess':[{'path':'relative','access':'read','recursive':True}]}})",
      "assert 'error' in json.loads(sys.stdin.readline())",
      "send({'jsonrpc':'2.0','id':'server-invalid-scope','method':'item/requestApproval','params':{'sessionId':'s1','runId':'r1','itemId':'i6','toolCallId':'tc6','summary':'invalid','kind':'command_execution','command':'ls','cwd':'.','networkEnabled':False,'timeoutSeconds':30,'additionalFileSystemAccess':[{'path':'/tmp/output','access':'write','recursive':'false'}]}})",
      "assert 'error' in json.loads(sys.stdin.readline())",
      "send({'jsonrpc':'2.0','id':'server-invalid-grant','method':'item/requestApproval','params':{'sessionId':'s1','runId':'r1','itemId':'i6','toolCallId':'tc6','summary':'invalid','kind':'command_execution','command':'ls','cwd':'.','networkEnabled':False,'timeoutSeconds':30,'grantScope':'forever'}})",
      "assert 'error' in json.loads(sys.stdin.readline())",
      "send({'jsonrpc':'2.0','id':'server-cmd-scopes','method':'item/requestApproval','params':{'sessionId':'s1','runId':'r1','itemId':'i6','toolCallId':'tc6','summary':'scopes','kind':'command_execution','command':'ls','cwd':'.','networkEnabled':True,'timeoutSeconds':30,'grantScope':'run','additionalFileSystemAccess':[{'path':'/tmp/output','access':'write','recursive':False,'internal':'omit'}]}})",
      "sys.stdin.readline()",
      "json.loads(sys.stdin.readline())",
      "send({'jsonrpc':'2.0','id':'client-2','result':None})",
    ].join("\n"),
    "utf8",
  );

  const receivedRequests: Array<Record<string, unknown>> = [];
  const notifications: RuntimeNotification[] = [];
  let client: RuntimeClient | undefined;
  try {
    client = new RuntimeClient({
      pythonExecutable: pythonExecutable,
      runtimeRoot,
      onNotification: (notification) => notifications.push(notification),
      onApprovalRequest: async (req) => {
        receivedRequests.push(req as unknown as Record<string, unknown>);
        return { decision: "approve" };
      },
    });

    await client.initialize();
    for (let i = 0; i < 50 && receivedRequests.length < 6; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.equal(receivedRequests.length, 6);

    // 1. file_change
    const req1 = receivedRequests[0]!;
    assert.equal(req1.id, "server-file-1");
    assert.equal(req1.kind, "file_change");
    assert.equal(req1.diff, "diff text");
    assert.equal(req1.reviewFallback, "自动审批超时");
    assert.equal(req1.requiresHumanConfirmation, true);
    assert.equal(req1.riskWarning, "此操作会修改受保护路径。");
    assert.equal(req1.apiKey, undefined);
    assert.equal(req1.environment, undefined);
    assert.equal(req1.diffBytes, undefined);
    assert.equal(req1.diffHash, undefined);
    assert.deepEqual(Object.keys(req1).sort(), [
      "additionalFileSystemAccess", "diff", "diffBytes", "diffHash", "grantScope", "id", "itemId", "kind", "reviewFallback", "runId", "sandboxPermissions", "sessionId", "summary", "toolCallId",
      "requiresHumanConfirmation", "riskWarning",
    ].sort());

    // 2. command_execution
    const req2 = receivedRequests[1]!;
    assert.equal(req2.id, "server-cmd-1");
    assert.equal(req2.kind, "command_execution");
    assert.equal(req2.command, "ls");
    assert.equal(req2.displayIntent, "List files");
    const shellStarted = notifications.find((notification) => notification.method === "item/started");
    assert.equal(shellStarted?.params.item.toolCall?.displayIntent, "检查当前工作区有哪些未提交的改动");
    assert.equal(req2.networkEnabled, false);
    assert.equal(req2.token, undefined);
    assert.deepEqual(Object.keys(req2).sort(), [
      "additionalExecutableAccess", "additionalFileSystemAccess", "additionalReadAccess", "additionalWriteAccess",
      "attemptOrdinal", "command", "cwd", "displayIntent", "escalationReason", "executionMode",
      "grantScope", "id", "itemId", "kind", "networkEnabled", "reason", "remoteTarget", "reviewFallback", "runId",
      "sandboxPermissions", "sessionId", "summary", "timeoutSeconds", "toolCallId",
      "requiresHumanConfirmation", "riskWarning",
    ].sort());

    // 3. external_tool
    const req3 = receivedRequests[2]!;
    assert.equal(req3.id, "server-ext-1");
    assert.equal(req3.kind, "external_tool");
    assert.deepEqual(req3.arguments, { foo: "bar" });
    assert.deepEqual(req3.envNames, ["PATH"]);
    assert.equal(req3.internalDiagnostics, undefined);
    const prov = req3.provenance as Record<string, unknown>;
    assert.equal(prov.extraProvField, undefined);
    assert.deepEqual(Object.keys(req3).sort(), [
      "arguments", "envNames", "grantScope", "id", "itemId", "kind", "permissionProfile", "provenance", "reviewFallback", "runId", "sessionId", "summary", "timeoutSeconds", "toolCallId", "toolName",
      "requiresHumanConfirmation", "riskWarning",
    ].sort());

    // 4. network_access
    const req4 = receivedRequests[3]!;
    assert.equal(req4.id, "server-net-1");
    assert.equal(req4.kind, "network_access");
    assert.deepEqual(req4.hosts, ["api.example.com"]);
    assert.equal(req4.grantScope, "run");
    assert.equal(req4.secretHeader, undefined);
    assert.deepEqual(Object.keys(req4).sort(), [
      "grantScope", "hosts", "id", "itemId", "kind", "reviewFallback", "runId", "sessionId", "summary", "target", "toolCallId", "toolName",
      "requiresHumanConfirmation", "riskWarning",
    ].sort());

    const req5 = receivedRequests[4]!;
    assert.equal(req5.kind, "permission_request");
    assert.equal(req5.id, "server-permission-1");
    assert.equal(req5.grantScope, "run");
    assert.deepEqual(req5.permissions, { network: { enabled: true }, fileSystem: [] });
    assert.equal(req5.completedResult, undefined);
    assert.equal(req2.additionalFileSystemAccess, undefined);
    assert.equal(req1.grantScope, undefined);
    assert.equal(req2.grantScope, undefined);
    assert.equal(req3.grantScope, "run");
    assert.deepEqual(receivedRequests[5]!.additionalFileSystemAccess, [{ path: "/tmp/output", access: "write", recursive: false }]);
    // A task-scoped command approval survives projection; an unknown scope is rejected.
    assert.equal(receivedRequests[5]!.grantScope, "run");
    assert.equal(receivedRequests.some((request) => request.id === "server-invalid-grant"), false);

    await client.shutdown();
    await client.waitForExit();
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("rejects ordinary ToolCall unknown provenance at the Runtime Client boundary", async () => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "eidos-invalid-tool-runtime-"));
  const packageRoot = path.join(runtimeRoot, "eidos_runtime");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "", "utf8");
  await writeFile(
    path.join(packageRoot, "__main__.py"),
    [
      "import json, sys",
      "request = json.loads(sys.stdin.readline())",
      "print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':{'protocolVersion':1,'runtimeVersion':'fixture','capabilities':{'runShell':False,'modelConfigured':False}}}), flush=True)",
      "request = json.loads(sys.stdin.readline())",
      "snapshot = {'session':{'id':'session-1','workspaceRoot':'/tmp','taskStatus':'new','createdAt':0,'updatedAt':0},'runs':[],'items':[{'id':'item-1','sessionId':'session-1','runId':'run-1','ordinal':0,'modelStepIndex':0,'kind':'tool_call','status':'completed','createdAt':0,'completedAt':1,'toolCall':{'id':'tool-1','itemId':'item-1','modelStepIndex':0,'batchOrder':0,'providerCallId':'provider-1','toolName':'mcp__server__tool','status':'completed','startedAt':0,'completedAt':1,'provenance':{'kind':'mcp','sourceId':'server-a','sourceVersion':'1','contentHash':'hash','apiKey':'secret','internalDiagnostics':{'path':'/private/path'}}}}],'throughEventId':1}",
      "print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':snapshot}), flush=True)",
      "sys.stdin.read()",
    ].join("\n"),
    "utf8",
  );

  let client: RuntimeClient | undefined;
  try {
    const notifications: RuntimeNotification[] = [];
    client = new RuntimeClient({
      pythonExecutable,
      runtimeRoot,
      onNotification: (notification) => notifications.push(notification),
    });
    await client.initialize();

    let snapshot: unknown;
    await assert.rejects(
      client.readSession("session-1").then((value) => { snapshot = value; }),
      /invalid result for session\/read/,
    );
    assert.equal(snapshot, undefined);
    assert.deepEqual(notifications, []);
    assert.notEqual(await client.waitForExit(), 0);
    await assert.rejects(client.health(), /Runtime (client is closed|process is not available)/);
  } finally {
    client?.terminate();
    await client?.waitForExit().catch(() => undefined);
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("JSON-RPC invalid params stays INVALID_PARAMS without exposing remote messages", () => {
  const error = new RuntimeRequestError({ code: -32602, message: "untrusted-secret" });
  assert.equal(error.businessCode, "INVALID_PARAMS");
  assert.equal(error.rpcCode, -32602);
  assert.equal(error.message, "EIDOS_RUNTIME_ERROR:INVALID_PARAMS");
  const internal = new RuntimeRequestError({ code: -32603, message: "untrusted-secret" });
  assert.equal(internal.businessCode, "INTERNAL_ERROR");
});
