#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { prepare } from "../importers/materials.mjs";
import { redactor } from "../lib/evidence.mjs";
import { selectTasks } from "../lib/fixtures.mjs";
import { calibrate, grade } from "../lib/grading.mjs";
import { providerPreflight } from "../lib/preflight.mjs";
import { report } from "../lib/report.mjs";
import { batchDirectory, runBatch } from "../lib/runner.mjs";
import { id, readJson, roots } from "../lib/system.mjs";

const [action, ...args] = process.argv.slice(2);
const credential = process.env.ARK_API_KEY;
const fakeCredential = "eval-fake-credential-9e2c61-do-not-use";
const runOptions = { batch: { type: "string" }, "allow-runtime-key-file": { type: "boolean" } };
const syntaxes = {
  prepare: { online: { type: "boolean" }, task: { type: "string" }, instance: { type: "string" } },
  validate: { task: { type: "string" } },
  preflight: runOptions,
  run: { ...runOptions, task: { type: "string" } },
  grade: { batch: { type: "string" } },
  report: { batch: { type: "string" } },
};

function usage() {
  console.log(`eidos-eval prepare [--online] [--task TASK] [--instance SWE_ID]
eidos-eval validate [--task TASK]
eidos-eval preflight --batch BATCH --allow-runtime-key-file
eidos-eval run --batch BATCH [--task TASK] [--allow-runtime-key-file]
eidos-eval grade --batch BATCH
eidos-eval report --batch BATCH`);
}

const controller = new AbortController();
const stop = () => controller.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
try {
  if (!action || ["help", "--help", "-h"].includes(action)) {
    usage();
  } else {
    if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("阶段零要求 Apple Silicon macOS");
    if (!Object.hasOwn(syntaxes, action)) throw new Error("未知命令，请运行 eidos-eval --help");
    const { values } = parseArgs({ args, options: syntaxes[action], strict: true });
    if (action === "preflight" && process.env.EIDOS_FAKE_MODEL) throw new Error("请先取消 EIDOS_FAKE_MODEL 再运行方舟预检");
    const locations = await roots();
    const fake = action === "run" ? process.env.EIDOS_FAKE_MODEL : undefined;
    if (fake && !["1", "write", "network-shell"].includes(fake)) throw new Error("评测自测只接受 1、write 或 network-shell");
    const apiKey = fake ? fakeCredential : credential;
    const redact = await redactor(apiKey);
    const taskIds = selectTasks(values.task);
    const options = { roots: locations, batch: values.batch, taskIds, redact, apiKey, fake, signal: controller.signal };
    if (["preflight", "run", "grade", "report"].includes(action)) id(values.batch);
    if (action === "prepare") await prepare(locations, taskIds, { online: values.online, instance: values.instance });
    if (action === "validate") await calibrate(options);
    if (action === "preflight" || action === "run") {
      if (!fake && !values["allow-runtime-key-file"]) throw new Error("model/create 会在试验数据目录内写入凭据。真实运行需要明确允许临时 models.json");
      if (!apiKey || apiKey.trim() !== apiKey || apiKey.length > 512) throw new Error("请在终端环境里设置 ARK_API_KEY");
      if (action === "preflight") await providerPreflight(options);
      else await runBatch(options);
    }
    if (action === "grade") await grade(options);
    if (action === "report") {
      const manifest = await readJson(path.join(batchDirectory(locations, values.batch), "manifest.json"));
      const key = manifest.fake ? fakeCredential : credential;
      await report({ ...options, redact: await redactor(key), keyAvailable: Boolean(key) });
    }
  }
} catch (error) {
  const message = credential ? error.message.replaceAll(credential, "[REDACTED]") : error.message;
  console.error(message);
  process.exitCode = 1;
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (controller.signal.aborted) process.exitCode = 130;
}
