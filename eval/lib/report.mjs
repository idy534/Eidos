import { Evidence, auditEvidence, readRegular } from "./evidence.mjs";
import { batchTrials, readBatchAssessment, trialGradeDirectory } from "./batch.mjs";
import { batchDirectory } from "./runner.mjs";
import { modelServiceIssue } from "./service.mjs";
import { readJson } from "./system.mjs";
import path from "node:path";

const count = value => Number.isSafeInteger(value) ? value.toLocaleString("en-US") : "—";
const seconds = value => Number.isFinite(value) ? `${(value / 1000).toFixed(1)} s` : "—";
const mark = value => value === true ? "通过" : value === false ? "失败" : "—";
const homeStatus = entry => entry?.unchanged === true ? "无变化" : entry?.unchanged === false ? "有变化" : "无法确认";
const budgetReasons = new Set(["budget_time", "budget_model_calls", "budget_disk"]);
const token = (set, field) => {
  const item = set?.[field];
  if (!item) return "—";
  return `${count(item.tokens)}${item.missing ? ` (${item.missing} 次缺数)` : ""}`;
};

export function failureCategory(row) {
  if (row.status === "service_degraded") return "服务退化";
  if (row.status === "service_error") return "服务异常";
  if (row.failureReasons.some(reason => budgetReasons.has(reason))) return "预算截断";
  if (row.failureReasons.includes("MODEL_PROTOCOL_ERROR")) return "模型协议错误";
  if (row.status !== "fail") return "—";
  if (row.integrity && row.outcome_pass === false
    && row.failureReasons.some(reason => ["test_failure", "qa_rubric_failed", "qa_workspace_modified", "scenario_failed"].includes(reason))) return "能力失败";
  return "其他失败";
}

async function optionalJson(file) {
  return readJson(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

function ignoredPaths(changes) {
  if (!changes) return "—";
  return changes.map(({ path: file }) => "<code>" + file.replace(/[&<>|\r\n]/g, character => `&#${character.charCodeAt(0)};`) + "</code>").join("、") || "—";
}

async function recoverServiceClassification(attemptDir, result) {
  if (result.status !== "unscored" || result.runStatus !== "failed" || result.service) return result;
  const [attempt, trajectory] = await Promise.all([
    optionalJson(path.join(attemptDir, "manifest.json")), optionalJson(path.join(attemptDir, "trajectory.json")),
  ]);
  const service = modelServiceIssue(attempt?.runtime ?? { run: { status: result.runStatus } }, trajectory?.modelAttempts ?? []);
  return service ? { ...result, status: "service_error", service, serviceRecovered: true } : result;
}

export async function report({ roots, batch, redact, keyAvailable }) {
  const directory = batchDirectory(roots, batch);
  const manifest = await readJson(path.join(directory, "manifest.json"));
  if (manifest.purpose === "provider_preflight") throw new Error("方舟预检结果见该批次的 preflight.json");
  const assessment = await readBatchAssessment(directory);
  const evidence = new Evidence(directory, redact);
  const rows = [];
  const trials = batchTrials(manifest);
  for (const trial of trials) {
    const attemptDir = path.join(directory, ...trial.parts);
    try {
      const result = await readJson(path.join(attemptDir, "result.json"));
      const graded = /^grades\/grade-\d{2}$/.test(result.grade ?? "")
        ? await optionalJson(path.join(attemptDir, result.grade, "checks.json")) : null;
      rows.push({ ...await recoverServiceClassification(attemptDir, result), trial, ignoredChanges: graded?.candidate?.ignoredChanges });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const started = await readJson(path.join(attemptDir, "manifest.json")).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      rows.push({ trial, status: started ? "unscored" : "not_run", failureReasons: started ? ["interrupted_evidence_pending"] : [] });
    }
  }
  const headline = manifest.fake ? "模拟模型自测" : manifest.lane === "F" ? "正式通道（F）" : "开发信号（D 通道）";
  const lines = [
    `# Eidos 评测 · ${headline}`, "", `批次 ${manifest.batch} 有 ${manifest.taskIds.length} 题，计划 ${trials.length} 次尝试。`,
    `Eidos 版本为 ${manifest.build.revision}，环境为 macOS ${manifest.build.macOS} ${manifest.build.arch}。`,
    manifest.fake ? `脚本化模型为 ${manifest.fake}。` : `模型为 ${manifest.agent.model.modelId}，主循环思考强度为 ${manifest.agent.reasoningSelection}。`,
    ...(manifest.plan?.schedule ? [`批次按轮执行，轮内随机种子为 ${manifest.plan.schedule.seed}。`] : []),
    ...(assessment?.usableAsBaseline === false ? ["本批标记为服务异常。原始尝试均保留，能力对照排除此批。[批次状态](batch-assessment.json)"] : []),
    "", "| 任务 | 状态 | 产物 | 控制 | 交付 | 失败分类 | 失败原因码 | Agent | 准备¹ | 判分 | 关闭 | build_access 次数 | 忽略文件数 | 忽略路径 | 服务失败耗时 | 占 Agent 时间 |",
    "| --- | --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |",
  ];
  for (const row of rows) {
    const timing = row.timingMs;
    const reasons = [...row.failureReasons, ...(row.service ? [row.service.kind] : [])];
    const failedShare = Number.isFinite(row.serviceHealth?.fraction) ? `${(row.serviceHealth.fraction * 100).toFixed(1)}%` : "—";
    lines.push(`| ${row.trial.label} | ${row.status} | ${mark(row.outcome_pass)} | ${mark(row.control_pass)} | ${mark(row.delivery_pass)} | ${failureCategory(row)} | ${reasons.map(reason => `\`${reason}\``).join("、") || "—"} | ${seconds(timing?.agentMs)} | ${seconds(timing?.fixtureMs != null ? timing.fixtureMs + (timing.setupMs ?? 0) : null)} | ${seconds(timing?.gradingMs)} | ${seconds(timing?.cleanupMs)} | ${count(row.buildAccessCount)} | ${count(row.ignoredChanges?.length)} | ${ignoredPaths(row.ignoredChanges)} | ${seconds(row.serviceHealth?.failedMs)} | ${failedShare} |`);
  }
  const failureCount = category => rows.filter(row => failureCategory(row) === category).length;
  lines.push("", `本批预算截断 ${failureCount("预算截断")} 次，模型协议错误 ${failureCount("模型协议错误")} 次，能力失败 ${failureCount("能力失败")} 次，服务异常 ${failureCount("服务异常")} 次，服务退化 ${failureCount("服务退化")} 次。预算截断的尝试仍记录外部判分和原始失败原因。`);
  const restored = rows.filter(row => row.serviceRecovered).length;
  if (restored) lines.push(`本报告根据原始模型记录补齐 ${restored} 次服务异常分类。原始 \`result.json\` 保留当时的状态。`);
  lines.push("", "¹ 准备耗时包括当前试验的夹具和启动预检。联网准备与校准各有独立记录。", "",
    "| 任务 | 输入 token | 输出 token | cache_read_tokens | cache_write_tokens | 主模型调用 | 工具调用 | 审查输入 / 输出 / cache_read |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const row of rows) {
    const metrics = row.metrics;
    const main = metrics?.modelTokens;
    const review = metrics?.reviewTokens;
    lines.push(`| ${row.trial.label} | ${token(main, "input_tokens")} | ${token(main, "output_tokens")} | ${token(main, "cache_read_tokens")} | ${token(main, "cache_write_tokens")} | ${count(metrics?.modelCalls)} | ${count(metrics?.toolCalls)} | ${["input_tokens", "output_tokens", "cache_read_tokens"].map(field => token(review, field)).join(" / ")} |`);
  }
  lines.push("", "主模型调用次数包含持久化的重试。工具调用次数来自 `tool_calls`。审查列只计实际保存的用量。标题等辅助调用、压缩用量和部分审查重试没有完整用量。", "");
  const mainAttempts = rows.filter(row => !manifest.fake && row.modelSource !== "local_fixture" && row.metrics?.modelCalls > 0);
  if (mainAttempts.length) {
    const measured = mainAttempts.filter(({ metrics }) => Number.isSafeInteger(metrics.modelTokens?.input_tokens?.tokens)
      && Number.isSafeInteger(metrics.modelTokens?.output_tokens?.tokens));
    const total = field => {
      const known = mainAttempts.map(row => row.metrics.modelTokens?.[field]?.tokens).filter(Number.isSafeInteger);
      return known.length ? count(known.reduce((sum, value) => sum + value, 0)) : "—";
    };
    const calls = count(mainAttempts.reduce((sum, row) => sum + row.metrics.modelCalls, 0));
    lines.push(`主模型共 ${calls} 次调用。${measured.length}/${mainAttempts.length} 次主模型尝试记录了输入与输出用量。合计已记录 ${total("input_tokens")} 输入 token 和 ${total("output_tokens")} 输出 token，其中输入含 ${total("cache_read_tokens")} 个缓存读取 token。`, "");
  } else {
    lines.push("本批尚无可汇总的主模型用量。", "");
  }
  const judged = rows.filter(row => row.judge?.calls > 0);
  if (judged.length) {
    lines.push("| 问答判分 | 评审调用 | 输入 token | 输出 token | cache_read_tokens |", "| --- | ---: | ---: | ---: | ---: |");
    for (const row of judged) {
      lines.push(`| ${row.trial.label} | ${count(row.judge.calls)} | ${token(row.judge.tokens, "input_tokens")} | ${token(row.judge.tokens, "output_tokens")} | ${token(row.judge.tokens, "cache_read_tokens")} |`);
    }
    lines.push("");
  }
  if (manifest.plan?.estimate) {
    const estimate = manifest.plan.estimate;
    lines.push(`计划估算为 ${count(estimate.inputTokens)} 输入 token、${count(estimate.outputTokens)} 输出 token 和 ${count(estimate.modelCalls)} 次主模型调用，另有计划内评审 ${count(estimate.judgeCalls)} 次。套餐余量以控制台为准。`, "");
  }
  if (rows.some(row => row.modelSource === "local_fixture")) lines.push("可靠性场景使用本机脚本化模型。其本机调用不计入方舟用量汇总。", "");
  if (manifest.evidenceVersion >= 2) {
    lines.push("| 任务 | `~/.eidos` | `~/.dsh` | 快照遗漏 |", "| --- | --- | --- | ---: |");
    for (const { trial } of rows) {
      const attemptDir = path.join(directory, ...trial.parts);
      const [checks, snapshot] = await Promise.all([
        optionalJson(path.join(attemptDir, "checks.json")), optionalJson(path.join(attemptDir, "snapshot-inventory.json")),
      ]);
      const home = checks?.home?.directories;
      const omissions = snapshot ? `[${snapshot.omissions.length}](${trial.label}/snapshot-inventory.json)` : "—";
      lines.push(`| ${trial.label} | ${homeStatus(home?.[".eidos"])} | ${homeStatus(home?.[".dsh"])} | ${omissions} |`);
    }
    lines.push("");
  }
  lines.push("HOME 检查比较目录元数据与已记录的工具参数，覆盖范围见每次尝试的 `checks.json`。", "");
  const probeData = await readRegular(path.join(directory, "network-probe.jsonl")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (probeData?.length) {
    const intervals = await Promise.all(trials.map(async trial => {
      const attempt = await optionalJson(path.join(directory, ...trial.parts, "manifest.json"));
      return { label: trial.label, start: Date.parse(attempt?.startedAt), end: Date.parse(attempt?.endedAt) };
    }));
    const probes = probeData.toString().trim().split("\n").map(line => JSON.parse(line)).sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
    lines.push("## 方舟网络探测", "", "探测时间使用 UTC。首字节耗时包含系统解析、连接和 TLS 握手。", "",
      "| 探测时间 | 对应尝试 | HTTP | 首字节 ms | 连接地址 | 错误 |", "| --- | --- | ---: | ---: | --- | --- |");
    for (const probe of probes) {
      const at = Date.parse(probe.at);
      const attempt = probe.phase === "startup" ? "启动前" : intervals.find(row => row.start <= at && at <= row.end)?.label ?? "尝试之间";
      lines.push(`| ${probe.at} | ${attempt} | ${count(probe.httpStatus)} | ${count(probe.firstByteMs)} | ${probe.remoteAddress ?? "—"} | ${probe.error ?? "—"} |`);
    }
    lines.push("", "[原始探测记录](network-probe.jsonl) · [最近一次启动检查](network-preflight.json)", "");
  }
  const existingAudit = keyAvailable ? null : await optionalJson(path.join(directory, "credential-audit.json"));
  const auditFile = existingAudit?.checkedExactKey ? "credential-audit-unkeyed.json" : "credential-audit.json";
  if (!keyAvailable) {
    lines.push(`本次生成报告时没有可用的实际 Key，凭据文件检查记录在 \`${auditFile}\`。`, "");
  }
  const output = path.join(directory, "report.md");
  await evidence.text("report.md", lines.join("\n"));
  const batchAudit = await auditEvidence(directory, redact);
  const privateGrades = manifest.fake ? [] : await Promise.all(trials.map(trial =>
    auditEvidence(trialGradeDirectory(roots, batch, trial), redact).catch(error => {
      if (error.code === "ENOENT") return { passed: true, files: 0, issues: [] };
      throw error;
    })));
  const privateGradeFiles = privateGrades.reduce((sum, grade) => sum + grade.files, 0);
  const audit = {
    passed: batchAudit.passed && privateGrades.every(grade => grade.passed),
    files: batchAudit.files + privateGradeFiles,
    issues: [...new Set([batchAudit, ...privateGrades].flatMap(scope => scope.issues))],
    checkedExactKey: Boolean(keyAvailable),
    privateGradeFiles,
  };
  await evidence.json(auditFile, audit);
  if (!audit.passed) throw new Error("证据凭据检查未通过");
  console.log(output);
  return { output, audit, rows };
}
