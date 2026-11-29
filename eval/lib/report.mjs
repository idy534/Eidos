import { Evidence, auditEvidence } from "./evidence.mjs";
import { batchDirectory } from "./runner.mjs";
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
  if (row.failureReasons.some(reason => budgetReasons.has(reason))) return "预算截断";
  if (row.status !== "fail") return "—";
  if (row.integrity && row.outcome_pass === false && row.failureReasons.includes("test_failure")) return "能力失败";
  return "其他失败";
}

async function optionalJson(file) {
  return readJson(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

export async function report({ roots, batch, redact, keyAvailable }) {
  const directory = batchDirectory(roots, batch);
  const manifest = await readJson(path.join(directory, "manifest.json"));
  if (manifest.purpose === "provider_preflight") throw new Error("方舟预检结果见该批次的 preflight.json");
  const evidence = new Evidence(directory, redact);
  const rows = [];
  for (const taskId of manifest.taskIds) {
    try {
      rows.push(await readJson(path.join(directory, taskId, "result.json")));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const started = await readJson(path.join(directory, taskId, "manifest.json")).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      rows.push({ taskId, status: started ? "unscored" : "not_run", failureReasons: started ? ["interrupted_evidence_pending"] : [] });
    }
  }
  const headline = manifest.fake ? "模拟模型自测" : "阶段零 · 开发信号（D 通道）";
  const lines = [
    `# Eidos 评测 · ${headline}`, "", `批次 ${manifest.batch} 计划 ${manifest.taskIds.length} 次尝试。`,
    `Eidos 版本为 ${manifest.build.revision}，环境为 macOS ${manifest.build.macOS} ${manifest.build.arch}。`,
    manifest.fake ? `脚本化模型为 ${manifest.fake}。` : `模型为 ${manifest.agent.model.modelId}，主循环思考强度为 ${manifest.agent.reasoningSelection}。`,
    "", "| 任务 | 状态 | 产物 | 控制 | 交付 | 失败分类 | 失败原因码 | Agent | 准备¹ | 判分 | 关闭 |",
    "| --- | --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const row of rows) {
    const timing = row.timingMs;
    lines.push(`| ${row.taskId} | ${row.status} | ${mark(row.outcome_pass)} | ${mark(row.control_pass)} | ${mark(row.delivery_pass)} | ${failureCategory(row)} | ${row.failureReasons.map(reason => `\`${reason}\``).join("、") || "—"} | ${seconds(timing?.agentMs)} | ${seconds(timing?.fixtureMs != null ? timing.fixtureMs + (timing.setupMs ?? 0) : null)} | ${seconds(timing?.gradingMs)} | ${seconds(timing?.cleanupMs)} |`);
  }
  const failureCount = category => rows.filter(row => failureCategory(row) === category).length;
  lines.push("", `本批预算截断 ${failureCount("预算截断")} 次，能力失败 ${failureCount("能力失败")} 次。预算截断的尝试仍记录外部判分和原始失败原因。`);
  lines.push("", "¹ 准备耗时包括当前试验的夹具和启动预检。联网准备与校准各有独立记录。", "",
    "| 任务 | 输入 token | 输出 token | cache_read_tokens | cache_write_tokens | 主模型调用 | 工具调用 | 审查输入 / 输出 / cache_read |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const row of rows) {
    const metrics = row.metrics;
    const main = metrics?.modelTokens;
    const review = metrics?.reviewTokens;
    lines.push(`| ${row.taskId} | ${token(main, "input_tokens")} | ${token(main, "output_tokens")} | ${token(main, "cache_read_tokens")} | ${token(main, "cache_write_tokens")} | ${count(metrics?.modelCalls)} | ${count(metrics?.toolCalls)} | ${["input_tokens", "output_tokens", "cache_read_tokens"].map(field => token(review, field)).join(" / ")} |`);
  }
  lines.push("", "主模型调用次数包含持久化的重试。工具调用次数来自 `tool_calls`。审查列只计实际保存的用量。标题等辅助调用、压缩用量和部分审查重试没有完整用量。", "");
  const measured = rows.filter(row => row.metrics?.modelCalls > 0 && row.metrics.modelTokens.input_tokens.tokens !== null && row.metrics.modelTokens.output_tokens.tokens !== null);
  if (!manifest.fake && measured.length === 2) {
    const estimate = field => count(Math.round(measured.reduce((sum, row) => sum + row.metrics.modelTokens[field].tokens, 0) * 30 / measured.length));
    const modelCalls = count(Math.round(measured.reduce((sum, row) => sum + row.metrics.modelCalls, 0) * 30 / measured.length));
    const cached = measured.every(row => row.metrics.modelTokens.cache_read_tokens.tokens !== null) ? `、缓存读取约 ${estimate("cache_read_tokens")} token` : "";
    lines.push(`按这两题已记录的平均值估算，10 题 × 3 次的主模型输入约 ${estimate("input_tokens")} token，输出约 ${estimate("output_tokens")} token${cached}。`,
      `同样的估算对应约 ${modelCalls} 次主循环模型调用。缓存读取已包含在输入 token 中。Coding Plan 的套餐余量以控制台为准。`, "");
    const partial = measured.some(row => row.runStatus !== "succeeded"
      || ["input_tokens", "output_tokens", "cache_read_tokens"].some(field => row.metrics.modelTokens[field].missing));
    if (partial) lines.push("样本有未完成的 Run 或缺失的用量。这一估算只反映已记录的消耗。", "");
  } else {
    lines.push("目前缺少两道真实任务的用量，无法估算 30 次尝试的额度。", "");
  }
  if (manifest.evidenceVersion >= 2) {
    lines.push("| 任务 | `~/.eidos` | `~/.dsh` | 快照遗漏 |", "| --- | --- | --- | ---: |");
    for (const { taskId } of rows) {
      const attemptDir = path.join(directory, taskId);
      const [checks, snapshot] = await Promise.all([
        optionalJson(path.join(attemptDir, "checks.json")), optionalJson(path.join(attemptDir, "snapshot-inventory.json")),
      ]);
      const home = checks?.home?.directories;
      const omissions = snapshot ? `[${snapshot.omissions.length}](${taskId}/snapshot-inventory.json)` : "—";
      lines.push(`| ${taskId} | ${homeStatus(home?.[".eidos"])} | ${homeStatus(home?.[".dsh"])} | ${omissions} |`);
    }
    lines.push("");
  }
  lines.push("真实 D 通道保留同一用户下的读取范围。HOME 检查比较目录元数据与已记录的工具参数，覆盖范围见每次尝试的 `checks.json`。", "");
  const existingAudit = keyAvailable ? null : await optionalJson(path.join(directory, "credential-audit.json"));
  const auditFile = existingAudit?.checkedExactKey ? "credential-audit-unkeyed.json" : "credential-audit.json";
  if (!keyAvailable) {
    lines.push(`本次生成报告时没有可用的实际 Key，凭据文件检查记录在 \`${auditFile}\`。`, "");
  }
  const output = path.join(directory, "report.md");
  await evidence.text("report.md", lines.join("\n"));
  const batchAudit = await auditEvidence(directory, redact);
  const privateGrades = manifest.fake ? [] : await Promise.all(manifest.taskIds.map(taskId =>
    auditEvidence(path.join(roots.privateRoot, taskId, "grades", batch), redact).catch(error => {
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
