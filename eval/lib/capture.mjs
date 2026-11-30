import { lstat, mkdir, opendir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readRegular } from "./evidence.mjs";
import { consecutiveConnectionFailures } from "./service.mjs";
import { checked, git } from "./system.mjs";

const sqlite = "/usr/bin/sqlite3";
const immutable = file => `${pathToFileURL(file).href}?immutable=1`;

async function query(file, sql, env, maxBytes) {
  const output = await checked(sqlite, ["-readonly", "-json", "-cmd", ".timeout 1000", file, sql], { env, maxBytes, timeoutMs: 4000 });
  return output.length ? JSON.parse(output) : [];
}

export async function liveModelState(data, env) {
  const [{ attempts, ...state }] = await query(path.join(data, "state.sqlite"), `SELECT count(*) AS total,
    max(CASE WHEN status='failed' AND (http_status=402 OR json_extract(protocol_diagnostics_json, '$.code')='insufficient_quota') THEN 1 ELSE 0 END) AS quota,
    max(CASE WHEN status='failed' AND (http_status=429 OR error_code='rate_limited') THEN 1 ELSE 0 END) AS limited,
    (SELECT json_group_array(json_object('status', status, 'error_code', error_code, 'http_status', http_status,
      'transport_diagnostic', json_extract(protocol_diagnostics_json, '$.code')))
      FROM (SELECT status, error_code, http_status, protocol_diagnostics_json FROM model_attempts
        WHERE status <> 'running' ORDER BY creation_seq)) AS attempts
    FROM model_attempts`, env);
  return { ...state, connectionFailures: consecutiveConnectionFailures(JSON.parse(attempts)) };
}

export async function liveToolCalls(data, env, after) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error("工具调用游标无效");
  return query(path.join(data, "state.sqlite"), `SELECT creation_seq, id, tool_name, arguments_json
    FROM tool_calls WHERE creation_seq > ${after} ORDER BY creation_seq LIMIT 64`, env);
}

export async function probeToolResults(data, env) {
  return query(immutable(path.join(data, "state.sqlite")),
    "SELECT tool_name, status, arguments_json, result_json FROM tool_calls ORDER BY creation_seq", env);
}

const tokenFields = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"];

export function tokenTotals(usages) {
  return Object.fromEntries(tokenFields.map(field => {
    const values = usages.map(usage => usage?.[field]);
    const known = values.filter(Number.isSafeInteger);
    return [field, { tokens: known.length ? known.reduce((sum, count) => sum + count, 0) : null, missing: values.length - known.length }];
  }));
}

async function trajectory(state, env) {
  const attempts = await query(state, `SELECT id, step_id, model_id, configured_provider_id, resolved_model_name, wire_api,
    phase, provider_response_id, status, finish_reason, error_code, http_status, started_at, completed_at, duration_ms, ttft_ms,
    retry_index, retry_decision_json, usage_json, tool_call_count,
    json_extract(protocol_diagnostics_json, '$.code') AS transport_diagnostic FROM model_attempts ORDER BY creation_seq`, env);
  const approvals = await query(state, `SELECT id, run_id, item_id, tool_call_id, status, decision, created_at, decided_at,
    request_json, review_json FROM approvals ORDER BY creation_seq`, env);
  const tools = await query(state, `SELECT tool_calls.id, items.run_id, tool_name, tool_calls.status, arguments_json,
    tool_calls.started_at, duration_ms FROM tool_calls JOIN items ON items.id=tool_calls.item_id ORDER BY tool_calls.creation_seq`, env);
  const hooks = await query(state, `SELECT event, status, json_extract(result_json, '$.status') AS result,
    json_extract(result_json, '$.errorCode') AS error, count(*) AS count FROM hook_invocations GROUP BY event, status, result, error`, env);
  const main = attempts.map(row => ({ ...row, usage_json: row.usage_json ? JSON.parse(row.usage_json) : null }));
  const review = approvals.map(row => ({ ...row, review_json: row.review_json ? JSON.parse(row.review_json) : null }));
  return {
    modelAttempts: main,
    approvals: review,
    toolCalls: tools,
    hooks,
    metrics: {
      modelCalls: main.length,
      toolCalls: tools.length,
      modelTokens: tokenTotals(main.map(row => row.usage_json)),
      reviewTokens: tokenTotals(review.filter(row => row.review_json?.model_id).map(row => row.review_json)),
      reviewRecordsWithModel: review.filter(row => row.review_json?.model_id).length,
      missingCategories: ["auxiliary_calls", "context_compaction_tokens", "approval_review_retry_usage"],
    },
  };
}

function snapshotExclusion(file, name) {
  if (/^models\.json$|^\.models-.*\.tmp$/.test(name)) return "model_credentials";
  if (/\.sqlite-(?:wal|shm)$/.test(name)) return "sqlite_sidecar";
  if (file === "repository.sqlite") return "derived_repository_index";
  return null;
}

export async function freezeData(trial, evidence) {
  const snapshot = path.join(evidence.directory, "data-snapshot");
  await mkdir(snapshot, { mode: 0o700 });
  const limits = { entries: 1500, fileBytes: evidence.fileBytes, totalBytes: 128 * 1024 * 1024 };
  const inventory = { limits, copiedFiles: 0, copiedBytes: 0, exclusions: [], omissions: [] };
  const omit = (file, reason, detail) => {
    inventory.omissions.push({ path: file, reason, ...detail });
    evidence.incomplete.add("data-snapshot");
    if (reason === "credential_detected") evidence.incomplete.add(reason);
  };

  async function save(file, source) {
    try {
      const stat = await lstat(source);
      if (!stat.isFile()) return omit(file, "unsupported_entry");
      if (stat.size > limits.fileBytes) return omit(file, "file_size_limit", { bytes: stat.size });
      let data = await readRegular(source, limits.fileBytes);
      if (file.endsWith(".jsonl") || file.endsWith(".log")) data = Buffer.from(evidence.redact.text(data.toString("utf8")));
      if (data.length > limits.fileBytes) return omit(file, "file_size_limit", { bytes: data.length });
      if (inventory.copiedBytes + data.length > limits.totalBytes) return omit(file, "total_size_limit", { bytes: data.length });
      if (!await evidence.bytes(path.join("data-snapshot", file), data)) return omit(file, "credential_detected");
      inventory.copiedFiles += 1;
      inventory.copiedBytes += data.length;
    } catch (error) {
      omit(file, "read_or_copy_failed", { code: error.code ?? null, message: error.message });
    }
  }

  let entries = 0;
  async function visit(relative) {
    try {
      for await (const entry of await opendir(path.join(trial.data, relative))) {
        const file = path.join(relative, entry.name);
        if (++entries > limits.entries) {
          omit(evidence.redact.text(file), "entry_limit");
          return false;
        }
        if (evidence.redact.contains(Buffer.from(file))) {
          omit("[REDACTED]", "credential_detected");
          continue;
        }
        if (file === "state.sqlite") continue;
        const exclusion = snapshotExclusion(file, entry.name);
        if (exclusion) {
          inventory.exclusions.push({ path: file, reason: exclusion });
        } else if (entry.isDirectory()) {
          await mkdir(path.join(snapshot, file), { mode: 0o700 });
          if (!await visit(file)) return false;
        } else if (entry.isFile()) {
          await save(file, path.join(trial.data, file));
        } else {
          omit(file, "unsupported_entry");
        }
      }
    } catch (error) {
      omit(relative || ".", "directory_read_or_copy_failed", { code: error.code ?? null, message: error.message });
    }
    return true;
  }

  let stats;
  let phase = "sqlite_backup_failed";
  try {
    const state = path.join(trial.data, "state.sqlite");
    const backup = path.join(trial.temp, "state-backup.sqlite");
    const wal = await lstat(`${state}-wal`).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
    // A closed WAL database may lack sidecars. In that case the Runtime has
    // exited and the read-only connection can use immutable mode.
    await checked(sqlite, ["-readonly", wal ? state : immutable(state), `.backup ${JSON.stringify(backup)}`], { env: trial.env });
    await save("state.sqlite", backup);
    phase = "trajectory_export_failed";
    const exported = await trajectory(immutable(backup), trial.env);
    await evidence.json("trajectory.json", exported);
    stats = exported;
  } catch (error) {
    omit("state.sqlite", phase, { code: error.code ?? null, message: error.message });
  }
  await visit("");
  await evidence.json("snapshot-inventory.json", inventory);
  return stats;
}

export async function freezeWorkspace(trial, evidence) {
  const options = { cwd: trial.workspace, env: trial.env };
  const config = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
  // Ask Git for the full working tree relative to the fixture, including new files.
  await checked(git, [...config, "add", "-A", "--", "."], options);
  const patch = await checked(git, [...config, "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", trial.base, "--"],
    { ...options, maxBytes: evidence.fileBytes });
  if (!await evidence.bytes("workspace.patch", patch)) return false;
  const paths = (await checked(git, [...config, "diff", "--cached", "--name-only", "-z", "--no-renames", trial.base, "--"], options)).toString().split("\0").filter(Boolean);
  await evidence.json("artifacts/workspace-files.json", paths);
  return true;
}
