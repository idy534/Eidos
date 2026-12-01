import { randomInt } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { batchTrials, readBatchAssessment, repeatCount } from "./batch.mjs";
import { fixturePaths, readTask } from "./fixtures.mjs";
import { networkProbePolicy } from "./network-probe.mjs";
import { batchDirectory } from "./runner.mjs";
import { serviceFailurePolicy } from "./service.mjs";
import { evalRoot, id, readJson, writeJson } from "./system.mjs";

async function readOptional(file) {
  return readJson(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function usageSamples(roots, batch) {
  if (!batch) return [];
  const directory = batchDirectory(roots, batch);
  if ((await readBatchAssessment(directory))?.usableAsBaseline === false) throw new Error(`服务异常批次不能用作预算样本（${batch}）`);
  const identity = await readJson(path.join(directory, "manifest.json"));
  if (identity.fake) throw new Error("预算样本需要来自真实批次");
  const rows = await Promise.all(batchTrials(identity).map(async ({ parts }) => {
    const root = path.join(directory, ...parts);
    const [result, manifest] = await Promise.all([
      readOptional(path.join(root, "result.json")),
      readOptional(path.join(root, "manifest.json")),
    ]);
    return result && !["service_error", "service_degraded"].includes(result.status) && result.modelSource !== "local_fixture" && manifest?.task && {
      task: manifest.task, metrics: result.metrics, seconds: result.timingMs?.agentMs / 1000,
    };
  }));
  return rows.filter(row => row?.seconds > 0 && row.metrics?.modelTokens.input_tokens.tokens != null
    && row.metrics.modelTokens.output_tokens.tokens != null && row.metrics.modelCalls > 0);
}

export function estimateUsage(tasks, repeat, samples) {
  const rows = tasks.map(({ config, judgeCriteria = 0 }) => {
    if (config.kind === "reliability") return {
      taskId: config.taskId, attempts: repeat, sampleCount: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, modelCalls: 0,
      judgeCalls: 0, judgeMaxCalls: 0, modelCallLimit: 0, agentSecondsLimit: config.budget.agentSeconds * repeat,
    };
    const sameTask = samples.filter(sample => sample.task.taskId === config.taskId);
    const sameSource = samples.filter(sample => sample.task.source === config.source);
    const pool = sameTask.length ? sameTask : sameSource.length ? sameSource : samples;
    const budget = config.budget;
    const runs = pool.map(sample => {
      const scale = Math.min(budget.agentSeconds / sample.seconds, budget.maxModelCalls / sample.metrics.modelCalls);
      const cache = sample.metrics.modelTokens.cache_read_tokens?.tokens;
      return {
        input: sample.metrics.modelTokens.input_tokens.tokens * scale,
        output: sample.metrics.modelTokens.output_tokens.tokens * scale,
        cache: Number.isSafeInteger(cache) ? cache * scale : null,
        calls: sample.metrics.modelCalls * scale,
      };
    });
    const estimate = name => runs.length && runs.every(run => run[name] !== null)
      ? Math.ceil(Math.max(...runs.map(run => run[name])) * repeat) : null;
    return {
      taskId: config.taskId, attempts: repeat, sampleCount: runs.length,
      inputTokens: estimate("input"), outputTokens: estimate("output"), cacheReadTokens: estimate("cache"), modelCalls: estimate("calls"),
      judgeCalls: judgeCriteria * 5 * repeat, judgeMaxCalls: judgeCriteria * 7 * repeat, modelCallLimit: budget.maxModelCalls * repeat,
      agentSecondsLimit: budget.agentSeconds * repeat,
    };
  });
  const total = name => rows.every(row => row[name] !== null) ? rows.reduce((sum, row) => sum + row[name], 0) : null;
  return { rows, inputTokens: total("inputTokens"), outputTokens: total("outputTokens"), modelCalls: total("modelCalls"),
    cacheReadTokens: total("cacheReadTokens"),
    judgeCalls: total("judgeCalls"), judgeMaxCalls: total("judgeMaxCalls"),
    modelCallLimit: total("modelCallLimit"), agentSecondsLimit: total("agentSecondsLimit") };
}

export async function createPlan({ roots, batch, lane, taskIds, repeat, samplesBatch, build, rehearsal = false }) {
  id(batch);
  if (!["D", "F"].includes(lane)) throw new Error("阶段一支持 D 或 F 通道");
  if (lane === "F" && !path.isAbsolute(build ?? "")) throw new Error("F 通道需要受测构建的绝对路径");
  const identity = lane === "F" ? await readJson(path.join(build, "build.json")) : null;
  const tasks = await Promise.all(taskIds.map(async taskId => {
    const config = (await readTask(taskId)).config;
    const fixture = fixturePaths(roots, taskId);
    const calibration = await readOptional(fixture.calibration);
    const calibrated = calibration?.status === "passed" && calibration.taskVersion === config.taskVersion
      && calibration.graderId === config.graderId && calibration.baseCommit === config.fixture.baseCommit
      && (!identity || config.kind !== "reliability" || calibration.revision === identity.revision);
    const material = config.kind === "qa" ? await readJson(path.join(fixture.material, "rubric.json")) : null;
    return { config, calibrated, judgeCriteria: material?.criteria.length ?? 0 };
  }));
  const agent = await readJson(path.join(evalRoot, "agents", "ark-coding-plan.json"));
  const judge = tasks.some(task => task.judgeCriteria > 0) ? await readJson(path.join(evalRoot, "agents", "atlas-judge.json")) : null;
  const count = repeatCount(repeat);
  const directory = path.join(roots.runs, "plans");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${batch}.json`);
  const existing = await readOptional(file);
  const schedule = existing ? existing.schedule : { order: "rounds-v1", seed: randomInt(0x100000000) };
  const plan = {
    schemaVersion: 1, batch, lane, repeat: count, attemptCount: count * tasks.length, agent, judge,
    ...(schedule ? { schedule } : {}),
    ...(rehearsal ? { rehearsal: true } : {}),
    ...(lane === "F" && !rehearsal && (!existing || existing.networkProbe) ? { networkProbe: networkProbePolicy, serviceFailurePolicy } : {}),
    build: identity ? { directory: build, id: identity.id, revision: identity.revision,
      ...(identity.taskDependencies ? { taskDependencies: identity.taskDependencies } : {}) } : null,
    tasks, samplesBatch: samplesBatch ?? null,
    estimate: estimateUsage(tasks, count, await usageSamples(roots, samplesBatch)),
  };
  if (existing && !isDeepStrictEqual(plan, existing)) throw new Error("批次计划已存在，请使用新的批次编号");
  if (!existing) await writeJson(file, plan);
  console.log(`批次 ${batch}（${lane}）有 ${tasks.length} 题，计划 ${plan.attemptCount} 次尝试。`);
  if (plan.schedule) console.log(`批次按轮运行，每轮随机排序。种子 ${plan.schedule.seed}。`);
  const estimate = plan.estimate;
  const value = number => number === null ? "缺少实测样本" : number.toLocaleString("en-US");
  console.log(`估算主模型 ${value(estimate.modelCalls)} 次、输入 ${value(estimate.inputTokens)} token、输出 ${value(estimate.outputTokens)} token，评审 ${estimate.judgeCalls} 次。`);
  if (estimate.cacheReadTokens !== null) console.log(`主模型估算输入含 ${value(estimate.cacheReadTokens)} 个已读缓存 token。`);
  console.log(`主模型保护上限 ${estimate.modelCallLimit} 次。评审含重试最多 ${estimate.judgeMaxCalls} 次。套餐抵扣按控制台，估算未计辅助调用和自动审查。`);
  const pending = tasks.filter(task => !task.calibrated).map(task => task.config.taskId);
  if (pending.length) console.log(`待校准 ${pending.join("、")}。`);
  console.log(file);
  return plan;
}

export async function approvedPlan(file, confirmation) {
  const plan = await readJson(file);
  if (plan.schemaVersion !== 1 || id(plan.batch) !== confirmation) throw new Error("请先核对预算计划，再用 --confirm-batch 确认批次编号");
  const agent = await readJson(path.join(evalRoot, "agents", "ark-coding-plan.json"));
  if (!isDeepStrictEqual(plan.agent, agent)) throw new Error("受测模型配置与计划不一致");
  if (!Array.isArray(plan.tasks) || !plan.tasks.length || plan.attemptCount !== plan.tasks.length * repeatCount(plan.repeat)
    || !["D", "F"].includes(plan.lane) || plan.tasks.some(task => !task.calibrated)) throw new Error("计划中的任务需要通过校准");
  if (plan.networkProbe && (!isDeepStrictEqual(plan.networkProbe, networkProbePolicy) || !isDeepStrictEqual(plan.serviceFailurePolicy, serviceFailurePolicy))) {
    throw new Error("批次计划的网络检查或暂停规则已变化");
  }
  if (plan.tasks.some(task => task.config.kind === "qa")
    && !isDeepStrictEqual(plan.judge, await readJson(path.join(evalRoot, "agents", "atlas-judge.json")))) {
    throw new Error("评审模型配置与批次计划不一致");
  }
  const taskIds = await Promise.all(plan.tasks.map(async ({ config }) => {
    const current = await readTask(config.taskId);
    if (!isDeepStrictEqual(current.config, config)) throw new Error(`任务配置已变化（${config.taskId}）`);
    return config.taskId;
  }));
  if (new Set(taskIds).size !== taskIds.length) throw new Error("计划包含重复题号");
  if (plan.schedule) batchTrials({ taskIds, repeat: plan.repeat, trialLayout: "numbered", plan });
  return { plan, taskIds };
}
