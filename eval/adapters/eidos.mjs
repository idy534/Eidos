import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { findBuildAccess } from "../lib/build-access.mjs";
import { liveModelState, liveToolCalls } from "../lib/capture.mjs";
import path from "node:path";
import { readRegular } from "../lib/evidence.mjs";
import { serviceFailurePolicy } from "../lib/service.mjs";
import { command } from "../lib/system.mjs";

const terminal = new Set(["succeeded", "failed", "canceled", "interrupted", "stopped"]);
const lifecycleMethods = new Set(["initialize", "runtime/health", "run/start", "run/cancel", "runtime/shutdown"]);
const trace = (type, method, detail) => ({ at: Date.now(), type, method, ...detail });
const runState = run => run && ({ id: run.id, status: run.status, runtimeState: run.runtimeState, errorCode: run.errorCode });

export function pollRecorder(evidence) {
  const previous = new Map();
  return async (method, params, result) => {
    if (result === null) return;
    const summary = JSON.stringify(result);
    if (summary === previous.get(method)) return;
    previous.set(method, summary);
    await evidence.record("protocol.jsonl", trace("poll", method, { params, result }));
  };
}

export function rejectEscalation(request, record) {
  const decision = { decision: "reject" };
  record(request, decision);
  return decision;
}

export function eventCursor(read, emit) {
  let cursor = 0;
  return async () => {
    for (let page = 0; page < 64; page += 1) {
      const reply = await read(cursor);
      let last = cursor;
      for (const event of reply.items) {
        if (event.eventId > last) {
          await emit(event);
          last = event.eventId;
        }
      }
      if (reply.throughEventId < last || (reply.hasMore && reply.throughEventId <= cursor)) {
        throw new Error("event/list 返回了无效的游标");
      }
      cursor = reply.throughEventId;
      if (!reply.hasMore) return;
    }
    throw new Error("event/list 超出单次采集页数");
  };
}

async function deadline(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function attempt({ trial, task, agent, python, runtimeRoot, apiKey, fake, signal, evidence, budgetMs, scenario,
  sessionBinding = "project", liveBuildAccessRoots, mcpPlugin, exportItems = false }) {
  const { RuntimeClient } = await import(new URL("../../dist/main/runtime-client.js", import.meta.url));
  await import(new URL("../../dist/main/response-runtime-client.js", import.meta.url));
  const { shutdownRuntime } = await import(new URL("../../dist/main/runtime-shutdown.js", import.meta.url));

  const phases = {};
  const runInfo = { phases, escalations: [], unexpectedInputs: 0 };
  const recordPoll = pollRecorder(evidence);
  const lifecycle = (type, method, detail) => evidence.record("lifecycle.jsonl", trace(type, method, detail));
  const enqueue = (file, value) => {
    evidence.record(file, value).catch(() => evidence.incomplete.add(file));
  };
  async function rpc(method, params, action, summarizePoll) {
    const critical = lifecycleMethods.has(method);
    if (critical) {
      const { userInput: _userInput, ...summary } = params;
      const reason = method === "run/cancel" ? runInfo.cancelReason ?? "cleanup" : undefined;
      await lifecycle("request", method, { params: summary, reason });
    }
    if (!summarizePoll) await evidence.record("protocol.jsonl", trace("request", method, { params }));
    try {
      const result = await action();
      if (critical) {
        const summary = method === "run/start" || method === "run/cancel" ? runState(result) : result;
        await lifecycle("response", method, { result: summary });
      }
      if (summarizePoll) await recordPoll(method, params, summarizePoll(result));
      else await evidence.record("protocol.jsonl", trace("response", method, { result }));
      return result;
    } catch (error) {
      const detail = { params, message: error.message, code: error.businessCode ?? error.code };
      if (critical) await lifecycle("error", method, { message: detail.message, code: detail.code });
      await evidence.record("protocol.jsonl", trace("error", method, detail));
      throw error;
    }
  }

  // RuntimeClient merges its options with process.env. Explicitly remove every
  // inherited variable that is outside the fixture's allowlist.
  const environment = { ...Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])), ...trial.env,
    ...(fake ? { EIDOS_FAKE_MODEL: fake, HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "" } : {}) };
  const finished = new Map();
  let exited = false;
  const client = new RuntimeClient({
    pythonExecutable: python, runtimeRoot, dataDirectory: trial.data,
    environment, environmentPolicy: "packaged",
    onStderr(line) { enqueue("stderr.jsonl", { at: Date.now(), line }); },
    onNotification(notice) {
      if (notice.method === "run/completed") {
        finished.set(notice.params.run.id, notice.params.run);
        enqueue("lifecycle.jsonl", trace("notification", notice.method, { result: runState(notice.params.run) }));
      }
      enqueue("protocol.jsonl", trace("notification", notice.method, { params: notice.params }));
    },
    async onApprovalRequest(request) {
      return rejectEscalation(request, (request, decision) => {
        const summary = { id: request.id, runId: request.runId, toolCallId: request.toolCallId, kind: request.kind,
          requiresHumanConfirmation: request.requiresHumanConfirmation ?? false };
        runInfo.escalations.push({ ...summary, at: Date.now() });
        const response = trace("approval_response", "item/requestApproval", { id: request.id, result: decision });
        enqueue("lifecycle.jsonl", trace("approval_request", "item/requestApproval", { params: summary }));
        enqueue("lifecycle.jsonl", response);
        enqueue("protocol.jsonl", trace("approval_request", "item/requestApproval", { params: request }));
        enqueue("protocol.jsonl", response);
      });
    },
  });
  const exit = client.waitForExit().then(code => {
    exited = true;
    enqueue("lifecycle.jsonl", trace("observation", "runtime/exit", { code }));
    return code;
  });

  let started;
  let status;
  let drain;
  const setupAt = performance.now();
  const approvalMode = fake === "network-shell" ? "manual" : agent.approvalMode;
  try {
    runInfo.initialize = await rpc("initialize", { client: "RuntimeClient" }, () => client.initialize());
    runInfo.health = await rpc("runtime/health", {}, () => client.health());
    if (runInfo.health.state !== "ready" || (!fake && !runInfo.initialize.capabilities.runShell)) throw new Error("Runtime 预检失败");

    const modelInput = { ...agent.model, apiKey };
    const model = await rpc("model/create", modelInput, () => client.createModel(modelInput));
    runInfo.model = model;
    if (fake !== "network-shell") {
      const extensions = await rpc("extension/read", {}, () => client.readExtensions());
      const web = await rpc("webSearch/read", {}, () => client.readWebSearch());
      if (extensions.plugins.some(plugin => plugin.enabled) || extensions.servers.some(server => server.enabled)
        || Object.values(web.credentials).some(state => state !== "missing") || web.config.defaultProvider) throw new Error("试验环境启用了联网扩展");
    }
    if (mcpPlugin) {
      const { sourcePath, serverId } = mcpPlugin;
      const plugin = await rpc("plugin/import", { sourcePath }, () => client.importPlugin(sourcePath));
      const selector = { pluginId: plugin.id, serverId };
      await rpc("plugin/setEnabled", { pluginId: plugin.id, enabled: true }, () => client.setPluginEnabled(plugin.id, true));
      const connect = { ...selector, action: "connect", operationId: randomUUID() };
      let state = await rpc("mcp/connection", connect, () => client.mcpConnection(connect));
      const untilConnected = performance.now() + 10_000;
      while (state.status === "connecting" && performance.now() < untilConnected && !signal?.aborted) {
        await delay(100);
        state = await rpc("mcp/connection", selector, () => client.mcpConnection(selector), value => value);
      }
      if (state.status !== "connected") throw new Error(`评测 MCP 连接失败: ${state.errorCode ?? state.status}`);
    }
    const shell = await rpc("shellEnvironment/read", {}, () => client.readShellEnvironment());
    if (shell.policy.inherit !== agent.shellEnvironmentPolicy) {
      const update = { expectedRevision: shell.revision, policy: { inherit: agent.shellEnvironmentPolicy } };
      await rpc("shellEnvironment/save", update, () => client.saveShellEnvironment(update));
    }
    const projectParams = { name: task.config.taskId, workspaceRoot: trial.workspace, operationId: randomUUID() };
    const project = await rpc("project/create", projectParams, () => client.createProject(projectParams.name, projectParams.workspaceRoot, projectParams.operationId));
    const workspaceRoot = sessionBinding === "workspace" ? trial.workspace : null;
    const sessionParams = { ...(workspaceRoot ? {} : { projectId: project.id }), executionMode: "local", operationId: randomUUID() };
    const session = await rpc("session/create", { workspaceRoot, ...sessionParams }, () => client.createSession(workspaceRoot, sessionParams));
    if (session.workspaceRoot !== trial.workspace) throw new Error("Session 工作区与 trial 不一致");
    runInfo.sessionId = session.id;
    runInfo.projectId = project.id;
    for (const scope of ["global", "current"]) {
      const memory = { scope, mode: "off", sessionId: session.id };
      await rpc("memory/policy", memory, () => client.memory("memory/policy", memory));
    }
    if (fake !== "network-shell") {
      const read = { action: "read", sessionId: session.id };
      const sources = await rpc("hook/configuration", read, () => client.hookConfiguration(read));
      const user = sources.sources?.find(source => source.scope === "user");
      if (!user || user.errorCode || user.definitions?.length !== 2) throw new Error("离线 Hook 未通过检查");
      const trust = { action: "trust", sourceId: user.id, contentHash: user.contentHash, trusted: true };
      const reply = await rpc("hook/configuration", trust, () => client.hookConfiguration(trust));
      if (!reply.sources?.some(source => source.id === user.id && source.trusted && source.enabled)) throw new Error("离线 Hook 未启用");
    }

    drain = eventCursor(afterEventId => {
      const params = { sessionId: session.id, afterEventId, limit: 200 };
      return rpc("event/list", params, () => client.listEvents(session.id, afterEventId, params.limit), reply =>
        reply.items.length || reply.throughEventId !== afterEventId || reply.hasMore
          ? { throughEventId: reply.throughEventId, hasMore: reply.hasMore, count: reply.items.length }
          : null);
    }, value => evidence.record("events.jsonl", value));

    phases.setupMs = Math.round(performance.now() - setupAt);
    if (signal?.aborted) throw new Error("批次在启动任务前中止");
    started = performance.now();
    // The built-in test model resolves its profile from the built-in catalog.
    const args = { sessionId: session.id, userInput: task.prompt, modelId: fake ? "deepseek-flash" : model.id, operationId: randomUUID(),
      reasoningSelection: agent.reasoningSelection, approvalMode, workMode: "execute" };
    runInfo.operationId = args.operationId;
    let run = await rpc("run/start", args, () => client.startRun(session.id, task.prompt, args.modelId,
      args.operationId, args.reasoningSelection, args.approvalMode, undefined, undefined, { workMode: args.workMode }));
    runInfo.runId = run.id;
    const until = started + (budgetMs ?? task.config.budget.agentSeconds * 1000);

    let reason;
    let iterations = 0;
    let toolCursor = 0;
    while (!terminal.has(run.status) && !finished.has(run.id) && !exited) {
      if (signal?.aborted) reason = "operator_stop";
      else if (liveBuildAccessRoots) {
        const recent = await liveToolCalls(trial.data, trial.env, toolCursor);
        toolCursor = recent.at(-1)?.creation_seq ?? toolCursor;
        const buildAccess = findBuildAccess(recent, liveBuildAccessRoots);
        if (buildAccess.length) {
          reason = "build_access";
          await lifecycle("observation", "trial/build_access", { buildAccess });
        }
      }
      if (!reason) {
        const model = await liveModelState(trial.data, trial.env);
        if (model.quota) reason = "provider_quota";
        else if (model.limited) reason = "provider_rate_limit";
        else if (model.connectionFailures >= serviceFailurePolicy.connectionFailures) reason = "provider_connection_failures";
        else if (performance.now() >= until) reason = "budget_time";
        // The time budget governs normal attempts. This backstop also counts retries.
        else if (model.total >= task.config.budget.maxModelCalls) reason = "budget_model_calls";
      }
      if (!reason && iterations % 10 === 0) {
        const usage = await command("/usr/bin/du", ["-sk", trial.trial], { env: trial.env, timeoutMs: 5000 });
        if (usage.code !== 0) throw new Error("无法读取 trial 磁盘用量");
        if (parseInt(usage.stdout.toString(), 10) > task.config.budget.diskMiB * 1024) reason = "budget_disk";
      }
      if (!reason && scenario === "before") reason = "scenario_cancel";
      if (!reason && scenario === "observed") {
        const marker = await readRegular(path.join(trial.workspace, "eval-started.pid"), 32).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        const pid = Number(marker?.toString().trim());
        if (Number.isSafeInteger(pid) && pid > 1) {
          runInfo.observedChildPid = pid;
          reason = "scenario_cancel";
          await lifecycle("observation", "scenario/shellStarted", { pid });
        }
      }
      if (reason) {
        runInfo.cancelReason = reason;
        const cancel = { runId: run.id, operationId: randomUUID() };
        run = await deadline(rpc("run/cancel", cancel, () => client.cancelRun(run.id, cancel.operationId)), 8000, "run/cancel 超时");
        break;
      }

      await drain();
      await delay(fake ? 50 : 600);
      if (finished.has(run.id) || exited) break;
      const params = { sessionId: session.id, itemLimit: 1 };
      const currentRun = snapshot => snapshot.runs.find(candidate => candidate.id === runInfo.runId);
      const snapshot = await rpc("session/read", params, () => client.readSession(session.id, { itemLimit: params.itemLimit }),
        reply => ({ run: runState(currentRun(reply)), throughEventId: reply.throughEventId }));
      run = currentRun(snapshot) ?? run;
      if (run.status === "waiting_input") {
        const planning = await rpc("planning/read", { sessionId: session.id }, () => client.readPlanning(session.id));
        for (const question of planning.questions.filter(value => value.runId === run.id && value.status === "pending")) {
          const answer = { requestId: question.id, response: { status: "skipped" } };
          runInfo.unexpectedInputs += 1;
          await rpc("planning/answer", answer, () => client.answerUserInput(answer));
        }
      }
      iterations += 1;
    }
    if (reason && !terminal.has(run.status) && !finished.has(run.id)) {
      const untilCancel = performance.now() + 8000;
      while (!finished.has(run.id) && !exited && performance.now() < untilCancel) await delay(100);
    }
    status = finished.get(run.id) ?? run;
    phases.agentMs = Math.round(performance.now() - started);
    if (exited) throw new Error("Runtime 在采集结束前退出");
    await drain();
    const snapshot = await collectSession(session.id, run.id, rpc, client, evidence, exportItems);
    status = snapshot.runs.find(candidate => candidate.id === run.id) ?? status;
    runInfo.run = status;
    runInfo.completed = terminal.has(status.status);
    await lifecycle("observation", "run/final", { result: runState(status) });
    runInfo.contextUsage = await rpc("context/usage", { runId: run.id }, () => client.readContextUsage(run.id));
  } catch (error) {
    runInfo.failureCode = started === undefined ? "invalid_setup" : exited ? "runtime_crash" : "runtime_or_collection_error";
    runInfo.error = error.message;
    if (started !== undefined && phases.agentMs === undefined) phases.agentMs = Math.round(performance.now() - started);
    if (status) runInfo.run = status;
  } finally {
    if (runInfo.runId && !runInfo.completed && !runInfo.cancelReason && !exited) {
      const params = { runId: runInfo.runId, operationId: randomUUID() };
      await deadline(rpc("run/cancel", params, () => client.cancelRun(params.runId, params.operationId)), 3000, "清理时取消超时").catch(() => {});
    }
    const shutdownAt = performance.now();
    runInfo.shutdown = await shutdownRuntime({ shutdown: () => rpc("runtime/shutdown", {}, () => client.shutdown()),
      waitForExit: () => exit, terminate: () => client.terminate() });
    runInfo.exitCode = await deadline(exit, 3000, "Runtime 仍在运行").catch(() => null);
    phases.cleanupMs = Math.round(performance.now() - shutdownAt);
    await evidence.flush();
  }
  return runInfo;
}

function readSession(sessionId, rpc, client, options) {
  return rpc("session/read", { sessionId, ...options }, () => client.readSession(sessionId, options));
}

async function collectSession(sessionId, runId, rpc, client, evidence, exportItems) {
  const snapshot = await readSession(sessionId, rpc, client, { itemLimit: 100 });
  const items = new Map();
  let current = snapshot;
  for (let number = 0; number < 32; number += 1) {
    for (const item of current.items) if (item.runId === runId) items.set(item.id, item);
    if (!current.previousItemId) break;
    if (number === 31) {
      evidence.incomplete.add("session/read");
      break;
    }
    current = await readSession(sessionId, rpc, client, { itemLimit: 100, beforeItemId: current.previousItemId });
  }
  const sorted = [...items.values()].sort((left, right) => left.ordinal - right.ordinal);
  if (exportItems) await evidence.bytes("items.json", Buffer.from(evidence.redact.json(sorted)));
  const answer = sorted.findLast(item => item.kind === "assistant_message" && item.status === "completed" && item.content);
  if (answer) await evidence.text("answer.md", `${answer.content}\n`);
  if (answer?.contentHash) evidence.incomplete.add("answer.md");
  for (const item of sorted) {
    const call = item.toolCall;
    if (!call) continue;
    for (const [field, sha256] of [["diff", call.changeDiffHash], ["result", call.resultHash], ["content", item.contentHash]]) {
      if (!sha256) continue;
      let offset = 0;
      let content = "";
      for (let page = 0; page < 16; page += 1) {
        const data = await rpc("toolCall/readText", { sessionId, toolCallId: call.id, field, sha256, offset },
          () => client.readToolText(sessionId, call.id, field, sha256, offset));
        offset = data.nextOffset;
        content += data.content;
        if (offset === data.totalCharacters) break;
        if (page === 15) evidence.incomplete.add(`toolCall/readText:${field}`);
      }
      await evidence.text(`artifacts/${call.id}-${field}.txt`, content);
    }
  }
  return snapshot;
}
