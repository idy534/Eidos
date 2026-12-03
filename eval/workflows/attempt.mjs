import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { freezeData } from "../lib/capture.mjs";
import { auditEvidence, Evidence, initEvidence, redactor } from "../lib/evidence.mjs";
import { createTrial, makeGoldenHome, offlineHooks, removeModelFiles } from "../lib/fixtures.mjs";
import { withLocalModel } from "../lib/local-model.mjs";
import { runWorker } from "../lib/runner.mjs";
import { readJson, repo, writeJson } from "../lib/system.mjs";

process.umask(0o077);
const config = await readJson(process.argv[2]);
let model;
if (!config.script) {
  const profiles = await readJson(path.join(homedir(), ".eidos", "models.json"));
  const matches = profiles.filter(value => value.name === config.modelName || value.id === config.modelName);
  if (matches.length !== 1 || !matches[0].custom || !matches[0].supportsToolCall) {
    throw new Error("请选择一个已配置且支持工具调用的自定义 Eidos 模型");
  }
  [model] = matches;
  const matchesIdentity = (current, expected) => Object.entries(expected).every(([key, value]) => {
    const actual = current?.[key] ?? null;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return actual !== null && matchesIdentity(actual, value);
    }
    return isDeepStrictEqual(actual, value);
  });
  if (!config.modelIdentity || !matchesIdentity(model, config.modelIdentity)) {
    throw new Error("受测模型配置与批次记录不一致");
  }
  if (model.apiKey && !config.allowRuntimeKeyFile) {
    throw new Error("评测需要确认隔离目录中的临时模型凭据文件");
  }
}
const apiKey = config.script ? "eidos-workflow-test-key" : model.apiKey ?? "";

const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());

const redact = await redactor(apiKey);
const evidenceDir = path.dirname(process.argv[2]);
const evidence = new Evidence(evidenceDir, redact);
const python = path.join(repo, ".venv", "bin", "python");
const scratch = await mkdtemp(path.join(config.privateRoot, "workflow-trial-"));
try {
  await initEvidence(evidenceDir);
  const directory = path.join(scratch, "run");
  await mkdir(directory, { mode: 0o700 });
  const { home } = await makeGoldenHome(scratch);
  const trial = await createTrial(directory, home, null, { runtimePython: python });
  const hooks = structuredClone(offlineHooks);
  const allowed = config.allowShell ? ["Bash", "WriteStdin", "write_stdin", "control_shell"] : [];
  if (config.pluginPath) allowed.push("tool_search");
  const decision = { hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: "This evaluation only allows the tools declared for this case.",
  } };
  const policy = [
    "import json, sys",
    'name = json.load(sys.stdin)["tool_name"]',
    `if name not in ${JSON.stringify(allowed)} and not name.startswith("mcp__fixture__"):`,
    `    print(json.dumps(${JSON.stringify(decision)}))`,
  ].join("\n");
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  hooks.hooks.PreToolUse = [{
    matcher: "*",
    hooks: [{ type: "command", command: `${quote(python)} -I -B -c ${quote(policy)}`, timeout: 5 }],
  }];
  await writeJson(path.join(trial.data, "hooks.json"), hooks);

  const task = { prompt: config.prompt, config: { taskId: config.taskId, budget: config.budget } };
  const exercise = agent => runWorker({
    trial, task, agent: { ...agent, shellEnvironmentPolicy: "core" }, python,
    runtimeRoot: path.join(repo, "runtime"), apiKey, evidenceDir, exportItems: true,
    mcpPlugin: config.pluginPath ? { sourcePath: config.pluginPath, serverId: "fixture" } : undefined,
  }, abort.signal);
  let record;
  try {
    if (config.script) {
      record = await withLocalModel(config.script.calls, exercise, {
        finalText: config.script.answer, approveMockActions: true,
      });
    } else {
      const { custom, modelId, name, vendor, url, reasoning, supportsToolCall, supportsImages } = model;
      record = await exercise({
        model: { provider: "custom", modelId, custom: {
          ...custom, name, baseUrl: url, providerName: vendor, reasoning,
          supportsToolCall, supportsImages,
        } },
        reasoningSelection: reasoning?.defaultSelection,
        approvalMode: "auto_review",
      });
    }
  } finally {
    await removeModelFiles(trial.data);
  }
  const snapshot = await freezeData(trial, evidence);
  const credentials = await auditEvidence(evidenceDir, redact);
  await evidence.json("runtime.json", {
    record, metrics: snapshot?.metrics ?? null,
    incomplete: [...new Set([...(record.incomplete ?? []), ...evidence.incomplete])],
    credentials,
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
}
