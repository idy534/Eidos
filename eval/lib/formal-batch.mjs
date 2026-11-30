import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, readFile, realpath, rmdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { batchTrials, readBatchAssessment } from "./batch.mjs";
import { Evidence, readRegular, redactor } from "./evidence.mjs";
import { collectFormalBatch, formalRuns, loadFormalBuild, publishFormalCalibrations } from "./formal.mjs";
import { fixturePaths, readTask } from "./fixtures.mjs";
import { calibrate, grade } from "./grading.mjs";
import { checkNetworkStartup, withNetworkProbes } from "./network-probe.mjs";
import { approvedPlan, createPlan } from "./plan.mjs";
import { requireFormalProbe } from "./probe.mjs";
import { report } from "./report.mjs";
import { servicePauseExitCode } from "./service.mjs";
import { checked, evalRoot, id, readJson, writeJson } from "./system.mjs";

const account = "eidoseval";
const sudoPath = "/usr/bin/sudo";
const cli = path.join(evalRoot, "bin", "eidos-eval.mjs");
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const missing = error => {
  if (error.code === "ENOENT") return null;
  throw error;
};

function startSudo(args, { key = false, interactive = false, signal } = {}) {
  const env = { ...process.env };
  if (!key) delete env.ARK_API_KEY;
  delete env.EIDOS_FAKE_MODEL;
  const child = spawn(sudoPath, args, { cwd: path.dirname(formalRuns), env, stdio: [interactive ? "inherit" : "ignore", "inherit", "inherit"] });
  const onAbort = () => child.kill("SIGINT");
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, exitSignal) => resolve({ code, exitSignal }));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  }).finally(() => signal?.removeEventListener("abort", onAbort));
  return { child, done };
}

export async function withBatchAwake(execute) {
  const child = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], {
    detached: true, env: {}, stdio: "ignore",
  });
  const lost = new AbortController();
  let stopping = false;
  const closed = new Promise(resolve => child.once("close", (code, signal) => {
    if (!stopping) lost.abort(new Error(`macOS 防空闲睡眠进程提前退出（${code ?? signal}）`));
    resolve();
  }));
  try {
    await once(child, "spawn");
    lost.signal.throwIfAborted();
    return await execute(lost.signal);
  } finally {
    stopping = true;
    child.kill();
    await closed;
    lost.signal.throwIfAborted();
  }
}

export async function withSudoLease({ signal, start = startSudo, renewMs = 60_000 }, execute) {
  signal?.throwIfAborted();
  const initial = await start(["-v"], { interactive: true, signal }).done;
  if (initial.code !== 0) throw new Error("sudo 初始授权失败");
  const lost = new AbortController();
  let renewal;
  const stats = { interactiveValidations: 1, renewals: 0 };
  const timer = setInterval(() => {
    if (renewal || lost.signal.aborted) return;
    renewal = Promise.resolve().then(() => start(["-n", "-v"]).done).then(result => {
      if (result.code !== 0) throw new Error("sudo 续期失败");
      stats.renewals += 1;
    }).catch(error => {
      lost.abort(error);
    }).finally(() => { renewal = undefined; });
  }, renewMs);
  const combined = signal ? AbortSignal.any([signal, lost.signal]) : lost.signal;
  try {
    return await execute({ start, signal: combined, stats });
  } finally {
    clearInterval(timer);
    await renewal;
    lost.signal.throwIfAborted();
  }
}

async function elevate(lease, ...args) {
  const result = await lease.start(["-n", ...args]).done;
  if (result.code !== 0) throw new Error("sudo 步骤失败（" + path.basename(args[0]) + "）");
}

async function prepareRules(build, evalUid, lease) {
  const rules = path.join(build.runtimeRoot, "eidos_runtime", "sandbox", "sensitive_rules.json");
  const info = await lstat(rules);
  if (!info.isFile() || info.nlink !== 1 || await realpath(rules) !== rules) throw new Error("冻结构建的敏感内容规则不是普通文件");
  const flags = (await checked("/usr/bin/stat", ["-f", "%Sf", rules])).toString().trim().split(",");
  if (info.uid === evalUid && (info.mode & 0o777) === 0o444 && flags.includes("schg")) return;
  await elevate(lease, "/usr/sbin/chown", "-h", account + ":staff", rules);
  await elevate(lease, "/bin/chmod", "0444", rules);
  await elevate(lease, "/usr/bin/chflags", "schg", rules);
}

async function seal(directory, evalUid, lease) {
  const info = await lstat(directory).catch(missing);
  if (!info) return false;
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || await realpath(directory) !== directory) throw new Error("尝试证据目录权限或路径异常");
  if (info.uid === evalUid) await elevate(lease, "/usr/sbin/chown", "-h", String(process.getuid()), directory);
  else if (info.uid !== process.getuid()) throw new Error("尝试证据目录属主异常");
  return true;
}

function frozenCommand(build, action, args) {
  return ["-n", "-u", account, "-H", ...args.environment, process.execPath, path.join(build.directory, "eval", "bin", "eidos-eval.mjs"), action, ...args.command];
}

async function interruptAfterStart(child, directory, signal) {
  const expires = performance.now() + 45_000;
  while (!signal.aborted && performance.now() < expires) {
    const lifecycle = await readRegular(path.join(directory, "lifecycle.jsonl")).catch(error => {
      if (error.message === "证据文件在采集时发生变化") return null;
      return missing(error);
    });
    if (lifecycle?.toString().includes('"type":"response","method":"run/start"')) {
      return child.kill("SIGINT");
    }
    await delay(150, undefined, { signal }).catch(error => { if (error.name !== "AbortError") throw error; });
  }
  return false;
}

async function driveTrials({ roots, build, plan, trials, lease, evalUid, steps }) {
  const publicPlan = path.join(build.directory, "plans", plan.batch + ".json");
  const input = path.join(formalRuns, "batches", plan.batch);
  const publish = activeTask => publishFormalCalibrations({ roots, build: build.directory, activeTask });
  for (const trial of trials) {
    if (lease.signal.aborted) return { state: "interrupted" };
    const directory = path.join(input, ...trial.parts);
    if (await seal(directory, evalUid, lease)) continue;
    const step = steps?.get(trial.label);
    const key = !plan.rehearsal;
    let result;
    try {
      await publish(trial.taskId);
      if (lease.signal.aborted) return { state: "interrupted" };
      const command = ["--plan", publicPlan, "--confirm-batch", plan.batch, "--trial", trial.label,
        ...(step ? ["--rehearsal-step", step] : ["--allow-runtime-key-file"])];
      const args = frozenCommand(build, "run", { environment: key ? ["--preserve-env=ARK_API_KEY"] : [], command });
      const job = lease.start(args, { key, signal: lease.signal });
      if (step === "interrupt") {
        const watch = new AbortController();
        const sent = interruptAfterStart(job.child, directory, watch.signal).catch(() => false);
        result = await job.done.finally(() => watch.abort());
        if (!await sent && !lease.signal.aborted) throw new Error("演练未能在 Run 启动后发送中断信号");
      } else result = await job.done;
    } finally {
      try { await seal(directory, evalUid, lease); }
      finally { await publish(); }
    }
    if (lease.signal.aborted || result.code === 130 || result.exitSignal === "SIGINT") return { state: "interrupted", trial: trial.label };
    const record = await readJson(path.join(directory, "result.json")).catch(missing);
    if (result.code === servicePauseExitCode && record?.servicePause) return { state: "paused", trial: trial.label, reason: record.servicePause };
    if (result.code !== 0 || !record) throw new Error("F 尝试已停止（" + trial.label + "）");
  }
  return { state: "complete" };
}

async function demonstrate(options, output, redact) {
  const { trials, plan, lease } = options;
  if (trials.length !== 4) throw new Error("演练需要两题各两轮");
  const evidenceRoot = path.join(formalRuns, "batches", plan.batch);
  const resultFile = trial => path.join(evidenceRoot, ...trial.parts, "result.json");
  const verifyPending = async trial => {
    if (await lstat(path.dirname(resultFile(trial))).catch(missing)) throw new Error("批次暂停后仍安排了下一次尝试");
  };
  const steps = new Map(trials.map((trial, i) => [trial.label, ["normal", "interrupt", "rate-limit", "normal"][i]]));
  const existingCanceled = await readJson(resultFile(trials[1])).catch(missing);
  const interrupted = existingCanceled ? { state: "interrupted", trial: trials[1].label } : await driveTrials({ ...options, steps });
  if (lease.signal.aborted) return interrupted;
  const canceled = await readJson(resultFile(trials[1]));
  if (interrupted.state !== "interrupted" || canceled.runStatus !== "canceled" || !canceled.failureReasons.includes("operator_stop")) throw new Error("演练中断未取消当前 Run");
  if (!existingCanceled) await verifyPending(trials[2]);
  const before = await Promise.all(trials.slice(0, 2).map(trial => readFile(resultFile(trial), "utf8")));
  const existingLimited = await readJson(resultFile(trials[2])).catch(missing);
  const paused = existingLimited ? { state: "paused", trial: trials[2].label, reason: existingLimited.servicePause }
    : await driveTrials({ ...options, steps });
  if (lease.signal.aborted) return paused;
  const limited = await readJson(resultFile(trials[2]));
  if (paused.state !== "paused" || paused.reason !== "rate_limit" || limited.status !== "service_error" || limited.service?.kind !== "rate_limit") {
    throw new Error("演练未在限流后暂停");
  }
  if (!existingLimited) await verifyPending(trials[3]);
  before.push(await readFile(resultFile(trials[2]), "utf8"));
  const completed = await driveTrials({ ...options, steps });
  if (lease.signal.aborted) return completed;
  if (completed.state !== "complete" || (await readJson(resultFile(trials[3]))).runStatus !== "succeeded") throw new Error("演练未能从暂停点续跑");
  for (const [index, text] of before.entries()) {
    if (await readFile(resultFile(trials[index]), "utf8") !== text) throw new Error("演练续跑覆盖了已有尝试");
  }
  await new Evidence(output, redact).json("rehearsal.json", { batch: plan.batch, seed: plan.schedule.seed, order: trials.map(trial => trial.label),
    interrupted, paused, completed, priorResultsPreserved: true, reusedEarlierRehearsal: Boolean(existingCanceled || existingLimited),
    sudo: { ...lease.stats }, at: new Date().toISOString() });
  console.log(path.join(output, "rehearsal.json"));
  return completed;
}

export async function formalBatch({ roots, planFile, batch, confirmation, allowRuntimeKeyFile, rehearsalBuild, signal, apiKey }) {
  const rehearsal = Boolean(rehearsalBuild);
  const approved = rehearsal ? null : await approvedPlan(planFile, confirmation);
  if (approved && (approved.plan.lane !== "F" || approved.plan.rehearsal || !approved.plan.schedule)) throw new Error("编排需要新的 F 通道正式计划");
  if (!rehearsal && (!allowRuntimeKeyFile || !apiKey || apiKey.trim() !== apiKey || apiKey.length > 512)) {
    throw new Error("请在终端设置 ARK_API_KEY，并确认 Runtime 在 trial 内临时写入 models.json");
  }
  const name = rehearsal ? id(batch) : approved.plan.batch;
  const batchOutput = path.join(roots.runs, "batches", name);
  if (!rehearsal && (await readBatchAssessment(batchOutput))?.usableAsBaseline === false) throw new Error(`批次 ${name} 已标为服务异常，请使用新计划`);
  const build = await loadFormalBuild(rehearsalBuild ?? approved.plan.build.directory);
  if (build.identity.maintainerUid !== process.getuid() || process.getuid() === 0) throw new Error("请以受测构建维护者的标准身份运行编排");
  if (approved && !build.taskDependencies) throw new Error("此 F 构建的任务依赖仍位于受限目录，请使用修正后的构建和新批次计划");
  if (approved && (approved.plan.build.revision !== build.identity.revision || approved.plan.build.id !== build.identity.id
    || approved.plan.build.taskDependencies !== build.taskDependencies)) throw new Error("计划与受测构建不匹配");
  const evalUid = Number((await checked("/usr/bin/id", ["-u", account])).toString().trim());
  if (approved) await requireFormalProbe({ runs: formalRuns, formal: build }, evalUid);
  const redact = await redactor(rehearsal ? null : apiKey);
  const args = rehearsal ? ["--rehearse", "--build", build.directory, "--batch", name]
    : ["--plan", path.resolve(planFile), "--confirm-batch", name, "--allow-runtime-key-file"];
  const recovery = ["/usr/bin/env", "-u", "EIDOS_FAKE_MODEL", ...(rehearsal ? ["-u", "ARK_API_KEY"] : []),
    "EIDOS_EVAL_RUNS_DIR=" + roots.runs, "EIDOS_EVAL_PRIVATE_DIR=" + roots.privateRoot, process.execPath, cli, "batch-f", ...args].map(quote).join(" ");
  const lock = path.join(roots.runs, ".batch-f-active");
  await mkdir(lock, { mode: 0o700 });
  try {
    let endpoint;
    let probeEvidence;
    let startup;
    if (!rehearsal) {
      endpoint = new URL(approved.plan.agent.model.custom.baseUrl.replace(/\/$/, "") + "/chat/completions");
      if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw new Error("网络探测需要不含凭据的方舟 HTTPS 地址");
      }
      await mkdir(batchOutput, { recursive: true, mode: 0o700 });
      probeEvidence = new Evidence(batchOutput, redact);
      startup = await checkNetworkStartup({ url: endpoint, batch: name, evidence: probeEvidence, signal });
      signal?.throwIfAborted();
      if (!startup.passed) throw new Error(`方舟网络检查未通过。请检查 DNS、连接和代理。见 ${path.join(batchOutput, "network-preflight.json")}`);
      if (startup.dns.some(entry => entry.possibleFakeIP)) console.log("方舟解析含疑似假 IP，已记录 DNS 和路由。无凭据请求均通过。");
    }
    const run = async lease => {
      await prepareRules(build, evalUid, lease);
      await publishFormalCalibrations({ roots, build: build.directory });
      let plan = approved?.plan;
      if (rehearsal) {
        const probe = await lease.start(frozenCommand(build, "probe-f", { environment: [], command: ["--build", build.directory] }), { signal: lease.signal }).done;
        if (probe.code !== 0) throw new Error("F 通道探针未通过");
        const scenario = "reliability-cancel-shell";
        const reliability = await readJson(fixturePaths(roots, scenario).calibration).catch(missing);
        const { config } = await readTask(scenario);
        if (reliability?.status !== "passed" || reliability.revision !== build.identity.revision
          || reliability.taskVersion !== config.taskVersion || reliability.graderId !== config.graderId) {
          await calibrate({ roots, taskIds: [scenario], build, redact, signal: lease.signal });
        }
        plan = await createPlan({ roots, batch: name, lane: "F", build: build.directory, repeat: 2,
          taskIds: ["eidos-snapshot-arguments", "swe-pytest"], rehearsal: true });
      }
      await publishFormalCalibrations({ roots, build: build.directory, plan });
      if (plan.networkProbe) {
        const snapshot = path.join(build.directory, "plans", `${name}.network.json`);
        await writeJson(snapshot, startup, redact.json);
        await checked("/bin/chmod", ["0644", snapshot]);
      }
      const trials = batchTrials({ taskIds: plan.tasks.map(task => task.config.taskId), repeat: plan.repeat, trialLayout: "numbered", plan });
      const options = { roots, build, plan, trials, lease, evalUid };
      const output = path.join(roots.runs, "batches", name + "-rehearsal-record");
      if (rehearsal) await mkdir(output, { recursive: true, mode: 0o700 });
      const result = rehearsal ? await demonstrate(options, output, redact) : await withNetworkProbes({ url: endpoint,
        evidence: probeEvidence, signal: lease.signal }, active => driveTrials({ ...options, lease: { ...lease, signal: active } }));
      if (result.state === "interrupted" || lease.signal.aborted) return result;
      await collectFormalBatch({ roots, batch: name });
      if (!rehearsal && result.state === "complete") await grade({ roots, batch: name, redact, signal: lease.signal, judgeConfirmed: name, pendingOnly: true });
      await report({ roots, batch: name, redact, keyAvailable: !rehearsal });
      return result;
    };
    const result = await withBatchAwake(awake => withSudoLease({ signal: signal ? AbortSignal.any([signal, awake]) : awake }, run));
    if (result.state === "complete") return result;
    console.log(result.state === "paused" ? "批次已暂停（" + result.reason + "）" : "批次已中断，已有尝试保留");
    if (["connection_failures", "service_degraded", "provider_error"].includes(result.reason)) console.log("请检查方舟 DNS、出站连接和代理后再续跑。");
    console.log("恢复命令\n" + recovery);
    return result;
  } catch (error) {
    console.error("恢复命令\n" + recovery);
    throw error;
  } finally {
    await rmdir(lock);
  }
}
