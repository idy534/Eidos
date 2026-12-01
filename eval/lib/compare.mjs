import { mkdir } from "node:fs/promises";
import path from "node:path";
import { batchTrials, readBatchAssessment, seededRandom } from "./batch.mjs";
import { Evidence } from "./evidence.mjs";
import { batchDirectory } from "./runner.mjs";
import { id, readJson } from "./system.mjs";

const bootstrapDraws = 10_000;
const bootstrapSeed = 29;
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

export function pairedInterval(deltas, { draws = bootstrapDraws, seed = bootstrapSeed } = {}) {
  if (!deltas.length) return null;
  const random = seededRandom(seed);
  const sampled = Array.from({ length: draws }, () => {
    let sum = 0;
    for (let i = 0; i < deltas.length; i += 1) sum += deltas[Math.floor(random() * deltas.length)];
    return sum / deltas.length;
  }).sort((left, right) => left - right);
  return { difference: mean(deltas), lower: sampled[Math.floor(draws * 0.025)], upper: sampled[Math.ceil(draws * 0.975) - 1], draws, seed };
}

export function pairResults(baseline, candidate) {
  const pairs = [];
  const excluded = [];
  for (const taskId of new Set([...baseline.keys(), ...candidate.keys()])) {
    const old = baseline.get(taskId);
    const next = candidate.get(taskId);
    if (!old || !next || !old.version || !next.version || old.version !== next.version || old.base !== next.base || old.grader !== next.grader) {
      excluded.push({ taskId, reason: "缺少可配对的同版本记录" });
    } else if (!old.scored || !next.scored || old.pending || next.pending) {
      excluded.push({ taskId, reason: "有效判分不足或有待评分尝试" });
    } else {
      const before = old.passed / old.scored;
      const after = next.passed / next.scored;
      const unstable = [before, after].some(rate => rate > 0 && rate < 1);
      const group = unstable ? "不稳定" : before === after ? (after ? "两边都通过" : "两边都失败")
        : after ? "旧失败新通过" : "旧通过新失败";
      pairs.push({ taskId, before, after, difference: after - before, group, old, next });
    }
  }
  return { pairs, excluded, interval: pairedInterval(pairs.map(pair => pair.difference)) };
}

const optional = async file => readJson(file).catch(error => {
  if (error.code === "ENOENT") return null;
  throw error;
});

async function outcomes(roots, batch) {
  const directory = batchDirectory(roots, batch);
  if ((await readBatchAssessment(directory))?.usableAsBaseline === false) throw new Error(`服务异常批次不能用作对照（${batch}）`);
  const manifest = await readJson(path.join(directory, "manifest.json"));
  if (manifest.fake || manifest.purpose === "provider_preflight") throw new Error("对照需要已经执行的真实任务批次");
  const result = new Map();
  for (const trial of batchTrials(manifest)) {
    const dir = path.join(directory, ...trial.parts);
    const planned = manifest.plan?.tasks.find(task => task.config.taskId === trial.taskId)?.config;
    const [attempt, grade] = await Promise.all([optional(path.join(dir, "manifest.json")), optional(path.join(dir, "result.json"))]);
    const config = attempt?.task ?? planned;
    let summary = result.get(trial.taskId);
    if (!summary) {
      summary = { version: config?.taskVersion, base: config?.fixture?.baseCommit, grader: grade?.gradedTaskVersion ?? config?.graderId,
        planned: 0, passed: 0, scored: 0, service: 0, pending: 0 };
      result.set(trial.taskId, summary);
    }
    summary.planned += 1;
    if (["service_error", "service_degraded"].includes(grade?.status)) summary.service += 1;
    else if (["pass", "fail"].includes(grade?.status) && typeof grade.delivery_pass === "boolean") {
      summary.scored += 1;
      if (grade.delivery_pass) summary.passed += 1;
    } else summary.pending += 1;
  }
  return result;
}

export async function compare({ roots, baseline, candidate, redact }) {
  if (id(baseline) === id(candidate)) throw new Error("请提供两个不同批次");
  const [before, after] = await Promise.all([outcomes(roots, baseline), outcomes(roots, candidate)]);
  const { pairs, excluded, interval } = pairResults(before, after);
  const count = x => `${x.passed}/${x.scored}（共 ${x.planned} 次，服务异常 ${x.service} 次）`;
  const points = x => `${(100 * x).toFixed(1)} 个百分点`;
  const lines = [`# Eidos 对照 · ${baseline} → ${candidate}`, "", `报告按任务比较独立交付率。有 ${pairs.length} 题可配对。`];
  if (interval) {
    lines.push(`平均变化 ${points(interval.difference)}，95% 任务级 bootstrap 区间为 ${points(interval.lower)} 至 ${points(interval.upper)}。抽样 ${interval.draws} 次，种子 ${interval.seed}。`);
    if (interval.lower <= 0 && interval.upper >= 0) lines.push("未观察到可确认的变化。");
  } else lines.push("两批没有足够的同版本判分来估计变化区间。");
  lines.push(`两边都通过的题有 ${pairs.filter(pair => pair.group === "两边都通过").length} 道。`);
  for (const group of ["旧失败新通过", "旧通过新失败", "两边都失败", "不稳定"]) {
    const rows = pairs.filter(pair => pair.group === group);
    lines.push("", `## ${group}（${rows.length}）`, "");
    if (rows.length) lines.push("| 任务 | 旧批次 | 新批次 |", "| --- | --- | --- |",
      ...rows.map(row => `| ${row.taskId} | ${count(row.old)} | ${count(row.next)} |`));
    else lines.push("无。");
  }
  if (excluded.length) lines.push("", "## 未纳入配对", "", ...excluded.map(row => `- ${row.taskId} — ${row.reason}`));
  const directory = path.join(roots.runs, "comparisons");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = `${baseline}-vs-${candidate}.md`;
  await new Evidence(directory, redact).text(file, lines.join("\n") + "\n");
  const output = path.join(directory, file);
  console.log(output);
  return { output, pairs, excluded, interval };
}
