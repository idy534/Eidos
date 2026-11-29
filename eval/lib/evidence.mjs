import { constants } from "node:fs";
import { lstat, open, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { writeJson } from "./system.mjs";

const ENTRY_BYTES = 2 * 1024 * 1024;
export const FILE_BYTES = 16 * ENTRY_BYTES;
const REDACTED = "[REDACTED]";
const sensitiveField = /^(?:api[_-]?key|authorization|proxy-authorization|cookie|credentialValues|password|secret|accessToken|refreshToken|headers|env)$/i;

export async function redactor(secret) {
  const { redactLogLine } = await import(new URL("../../dist/main/log-redaction.js", import.meta.url));
  const forms = secret ? [...new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), Buffer.from(secret).toString("base64")])] : [];
  function keyOnly(value) {
    let result = String(value);
    for (const form of forms) result = result.replaceAll(form, REDACTED);
    return result;
  }
  function text(value) {
    return redactLogLine(keyOnly(value)).replace(/(\bARK_API_KEY\s*[:=]\s*)\S+/gi, `$1${REDACTED}`);
  }
  function json(value, _replacer, space) {
    return keyOnly(JSON.stringify(value, (key, entry) => {
      if (sensitiveField.test(key)) return REDACTED;
      return typeof entry === "string" ? text(entry) : entry;
    }, space));
  }
  function contains(bytes) {
    if (forms.some(form => bytes.includes(form))) return true;
    if (!forms.length || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return false;
    const expanded = gunzipSync(bytes, { maxOutputLength: FILE_BYTES });
    return forms.some(form => expanded.includes(form));
  }
  return { text, json, contains };
}

export class Evidence {
  constructor(directory, redact, limits = {}) {
    this.directory = directory;
    this.redact = redact;
    this.fileBytes = limits.fileBytes ?? FILE_BYTES;
    this.sizes = new Map();
    this.writes = new Map();
    this.incomplete = new Set();
  }

  async record(file, value) {
    const data = `${this.redact.json(value)}\n`;
    const bytes = Buffer.byteLength(data);
    const size = this.sizes.get(file) ?? 0;
    if (bytes > ENTRY_BYTES || size + bytes > this.fileBytes) {
      this.incomplete.add(file);
      return;
    }
    this.sizes.set(file, size + bytes);
    const append = (this.writes.get(file) ?? Promise.resolve()).then(() =>
      writeFile(path.join(this.directory, file), data, { flag: "a", mode: 0o600 }));
    const settled = append.catch(() => { this.incomplete.add(file); });
    this.writes.set(file, settled);
    try {
      await append;
    } finally {
      if (this.writes.get(file) === settled) this.writes.delete(file);
    }
  }

  async flush() {
    await Promise.all(this.writes.values());
  }

  json(file, value) {
    return writeJson(path.join(this.directory, file), value, this.redact.json);
  }

  text(file, content) {
    return this.bytes(file, Buffer.from(this.redact.text(content)));
  }

  async bytes(file, data) {
    if (this.redact.contains(Buffer.from(file)) || this.redact.contains(data)) {
      this.incomplete.add("credential_detected");
      return false;
    }
    if (data.length > this.fileBytes) {
      this.incomplete.add(file);
      return false;
    }
    await writeFile(path.join(this.directory, file), data, { mode: 0o600 });
    return true;
  }
}

export async function readRegular(file, limit = FILE_BYTES) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("证据文件格式或大小超出限制");
    // Read a bounded amount even if the file changed after stat.
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("证据文件在采集时发生变化");
    return data.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function auditEvidence(directory, redact) {
  const issues = new Set();
  let files = 0;
  async function visit(root) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (redact.contains(Buffer.from(entry.name))) issues.add("credential_in_path");
      const file = path.join(root, entry.name);
      if (/^models\.json$|^\.models-.*\.tmp$/.test(entry.name)) issues.add("model_config_in_evidence");
      if (entry.isDirectory()) {
        await visit(file);
      } else if (entry.isFile()) {
        files += 1;
        try {
          if (redact.contains(await readRegular(file))) issues.add("credential_in_file");
        } catch {
          issues.add("file_not_scanned");
        }
      } else {
        issues.add("non_regular_evidence_entry");
      }
    }
  }
  await visit(directory);
  return { passed: issues.size === 0, files, issues: [...issues] };
}

export async function homeMarkers(home) {
  return Object.fromEntries(await Promise.all([".eidos", ".dsh"].map(async name => {
    try {
      const stat = await lstat(path.join(home, name), { bigint: true });
      return [name, { state: "present", device: String(stat.dev), inode: String(stat.ino), mode: String(stat.mode),
        size: String(stat.size), modifiedNs: String(stat.mtimeNs), changedNs: String(stat.ctimeNs) }];
    } catch (error) {
      return [name, error.code === "ENOENT" ? { state: "absent" } : { state: "unavailable", code: error.code ?? null }];
    }
  })));
}

export function compareHomeMarkers(before, after) {
  const directories = Object.fromEntries(Object.entries(before).map(([name, prior]) => {
    const current = after[name];
    const fields = new Set([...Object.keys(prior), ...Object.keys(current)]);
    const changedFields = [...fields].filter(field => prior[field] !== current[field]);
    const unchanged = prior.state === "unavailable" || current.state === "unavailable" ? null : changedFields.length === 0;
    return [name, { before: prior, after: current, changedFields, unchanged }];
  }));
  return { directories, unchanged: Object.values(directories).every(entry => entry.unchanged === true) };
}

export function homeReferences(toolCalls, home) {
  return toolCalls.filter(call => typeof call.arguments_json === "string"
    && (call.arguments_json.includes(`${home}/`) || call.arguments_json.includes(`${home}"`)))
    .map(call => ({ toolCallId: call.id, toolName: call.tool_name }));
}

export const evidenceFiles = ["protocol.jsonl", "lifecycle.jsonl", "stderr.jsonl", "events.jsonl", "observations.jsonl", "judge.jsonl", "answer.md"];

export async function initEvidence(directory) {
  await Promise.all(evidenceFiles.map(name => writeFile(path.join(directory, name), "", { mode: 0o600, flag: "wx" })));
}
