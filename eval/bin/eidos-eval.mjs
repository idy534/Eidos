#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { prepare } from "../importers/materials.mjs";
import { repeatCount } from "../lib/batch.mjs";
import { compare } from "../lib/compare.mjs";
import { redactor } from "../lib/evidence.mjs";
import { readSuite, readTask, selectTasks } from "../lib/fixtures.mjs";
import { collectFormalBatch, formalRunnerRoots, loadFormalBuild, publishFormalCalibrations, stageFormalBuild, withFormalTrial } from "../lib/formal.mjs";
import { formalBatch } from "../lib/formal-batch.mjs";
import { calibrate, grade } from "../lib/grading.mjs";
import { approvedJudgePlan, createJudgePlan } from "../lib/judge.mjs";
import { approvedPlan, createPlan } from "../lib/plan.mjs";
import { providerPreflight } from "../lib/preflight.mjs";
import { probeFormalIsolation, requireFormalProbe } from "../lib/probe.mjs";
import { report } from "../lib/report.mjs";
import { batchDirectory, runBatch } from "../lib/runner.mjs";
import { servicePauseExitCode } from "../lib/service.mjs";
import { id, readJson, roots } from "../lib/system.mjs";

const [action, ...args] = process.argv.slice(2);
const credential = process.env.ARK_API_KEY;
const fakeCredential = "eval-fake-credential-9e2c61-do-not-use";
const selection = { task: { type: "string" }, suite: { type: "string" } };
const runOptions = { batch: { type: "string" }, "allow-runtime-key-file": { type: "boolean" } };
const syntaxes = {
  prepare: { ...selection, online: { type: "boolean" }, instance: { type: "string" } },
  validate: { ...selection, build: { type: "string" }, "confirm-judge-plan": { type: "string" }, "only-qa": { type: "boolean" } },
  preflight: runOptions,
  "build-f": { ...selection, name: { type: "string" }, revision: { type: "string" }, "session-binding": { type: "string" } },
  "publish-f": { build: { type: "string" }, plan: { type: "string" }, "active-task": { type: "string" } },
  "probe-f": { build: { type: "string" } },
  "collect-f": { batch: { type: "string" } },
  "judge-plan": { ...selection, name: { type: "string" } },
  plan: { ...selection, batch: { type: "string" }, lane: { type: "string" }, repeat: { type: "string" },
    "samples-batch": { type: "string" }, build: { type: "string" } },
  run: { ...runOptions, task: { type: "string" }, repeat: { type: "string" }, plan: { type: "string" }, "confirm-batch": { type: "string" }, trial: { type: "string" }, "rehearsal-step": { type: "string" } },
  "batch-f": { ...runOptions, plan: { type: "string" }, "confirm-batch": { type: "string" }, rehearse: { type: "boolean" }, build: { type: "string" } },
  grade: { batch: { type: "string" }, "confirm-judge-batch": { type: "string" } },
  report: { batch: { type: "string" } },
  compare: { baseline: { type: "string" }, candidate: { type: "string" } },
};

function usage() {
  console.log(`eidos-eval prepare [--online] [--task TASK | --suite SUITE] [--instance SWE_ID]
eidos-eval validate [--task TASK | --suite SUITE] [--build PATH]
eidos-eval preflight --batch BATCH --allow-runtime-key-file
eidos-eval build-f --name NAME --suite SUITE [--revision COMMIT]
eidos-eval publish-f --build PATH [--plan FILE] [--active-task TASK]
eidos-eval probe-f --build PATH
eidos-eval collect-f --batch BATCH
eidos-eval judge-plan --suite SUITE --name PLAN
eidos-eval validate --suite SUITE --only-qa --confirm-judge-plan PLAN
eidos-eval plan --batch BATCH --suite SUITE --repeat COUNT --lane F --build PATH [--samples-batch BATCH]
eidos-eval run --plan FILE --confirm-batch BATCH --allow-runtime-key-file [--trial TASK/trial-NN]
eidos-eval batch-f --plan FILE --confirm-batch BATCH --allow-runtime-key-file
eidos-eval batch-f --rehearse --build PATH --batch BATCH
EIDOS_FAKE_MODEL=1 eidos-eval run --batch BATCH [--task TASK] [--repeat COUNT]
eidos-eval grade --batch BATCH
eidos-eval report --batch BATCH
eidos-eval compare --baseline BATCH --candidate BATCH`);
}

const controller = new AbortController();
const stop = () => controller.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
try {
  if (!action || ["help", "--help", "-h"].includes(action)) {
    usage();
  } else {
    if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("评测要求 Apple Silicon macOS");
    if (!Object.hasOwn(syntaxes, action)) throw new Error("未知命令，请运行 eidos-eval --help");
    const { values } = parseArgs({ args, options: syntaxes[action], strict: true });
    if (action === "preflight" && process.env.EIDOS_FAKE_MODEL) throw new Error("请先取消 EIDOS_FAKE_MODEL 再运行方舟预检");
    const fakeModel = action === "run" ? process.env.EIDOS_FAKE_MODEL : undefined;
    if (fakeModel && !["1", "write", "network-shell"].includes(fakeModel)) throw new Error("评测自测只接受 1、write 或 network-shell");
    if (values.task && values.suite) throw new Error("请从任务和任务集中选一个");
    if (action === "run" && !fakeModel && !values.plan) throw new Error("真实批次需要先生成计划并确认预计消耗");
    if (action === "run" && values.plan && (fakeModel || values.batch || values.repeat || values.task)) throw new Error("运行计划时请使用计划中的批次、题目和重复次数");
    const approved = action === "run" && values.plan ? await approvedPlan(values.plan, values["confirm-batch"]) : null;
    const rehearsalStep = values["rehearsal-step"];
    if (Boolean(rehearsalStep) !== (approved?.plan.rehearsal === true) || (rehearsalStep && !["normal", "interrupt", "rate-limit"].includes(rehearsalStep))) {
      throw new Error("F 演练只能使用已发布的演练计划和本机脚本模型");
    }
    const fake = rehearsalStep ? "formal-rehearsal" : fakeModel;
    const formalBuild = action === "probe-f" ? values.build : approved?.plan.build?.directory;
    const locations = action === "probe-f" || approved?.plan.lane === "F" ? await formalRunnerRoots(formalBuild) : await roots();
    if (approved?.plan.lane === "F") {
      if (locations.formal.identity.id !== approved.plan.build.id || locations.formal.identity.revision !== approved.plan.build.revision
        || (approved.plan.build.taskDependencies ?? null) !== locations.formal.taskDependencies) {
        throw new Error("受测构建与计划不一致");
      }
      if (await realpath(values.plan) !== path.join(locations.formal.directory, "plans", `${approved.plan.batch}.json`)) {
        throw new Error("F 通道需要使用维护者发布的批次计划");
      }
      await requireFormalProbe(locations);
    }
    if (action === "run" && values.trial && !locations.formal) throw new Error("--trial 用于 F 通道的证据交接");
    const apiKey = fake ? fakeCredential : credential;
    const redact = await redactor(apiKey);
    const taskIds = approved?.taskIds ?? (values.suite ? await readSuite(values.suite) : selectTasks(values.task));
    const batch = approved?.plan.batch ?? values.batch;
    const options = { roots: locations, batch, taskIds, redact, apiKey, fake, signal: controller.signal,
      repeat: approved?.plan.repeat ?? repeatCount(values.repeat), plan: approved?.plan, trialSelection: values.trial, rehearsalStep };
    if (["preflight", "run", "grade", "report", "plan", "collect-f"].includes(action)) id(batch);
    if (action === "prepare") await prepare(locations, taskIds, { online: values.online, instance: values.instance });
    if (action === "validate") {
      const selected = values["only-qa"] ? (await Promise.all(taskIds.map(readTask)))
        .filter(task => task.config.kind === "qa").map(task => task.config.taskId) : taskIds;
      if (!selected.length) throw new Error("没有选中问答题");
      await calibrate({ ...options, taskIds: selected, build: values.build ? await loadFormalBuild(values.build) : undefined,
        judgePlan: values["confirm-judge-plan"] ? await approvedJudgePlan(locations, values["confirm-judge-plan"]) : undefined });
    }
    if (action === "build-f") await stageFormalBuild({ ...options, name: values.name, revision: values.revision, sessionBinding: values["session-binding"] });
    if (action === "publish-f") {
      const document = values.plan ? await readJson(values.plan) : null;
      const publication = document ? await approvedPlan(values.plan, document.batch) : null;
      await publishFormalCalibrations({ ...options, build: values.build, activeTask: values["active-task"], plan: publication?.plan });
    }
    if (action === "probe-f") await probeFormalIsolation(options);
    if (action === "collect-f") await collectFormalBatch(options);
    if (action === "batch-f") {
      if (values.rehearse ? !values.build || !values.batch || values.plan || values["confirm-batch"] || values["allow-runtime-key-file"]
        : !values.plan || !values["confirm-batch"] || values.build || values.batch || process.env.EIDOS_FAKE_MODEL) {
        throw new Error("请提供已确认的正式计划，或使用 --rehearse --build PATH --batch BATCH 演练");
      }
      const state = await formalBatch({ ...options, planFile: values.plan, confirmation: values["confirm-batch"],
        allowRuntimeKeyFile: values["allow-runtime-key-file"], rehearsalBuild: values.rehearse ? values.build : undefined });
      if (state.state === "paused") process.exitCode = servicePauseExitCode;
      else if (state.state === "interrupted") process.exitCode = 130;
    }
    if (action === "compare") await compare({ ...options, baseline: values.baseline, candidate: values.candidate });
    if (action === "judge-plan") await createJudgePlan({ ...options, tasks: await Promise.all(taskIds.map(readTask)), name: values.name });
    if (action === "plan") await createPlan({ ...options, lane: values.lane ?? "F", build: values.build, samplesBatch: values["samples-batch"] });
    if (action === "preflight" || action === "run") {
      if (!fake && !values["allow-runtime-key-file"]) throw new Error("model/create 会在试验数据目录内写入凭据。真实运行需要明确允许临时 models.json");
      if (!apiKey || apiKey.trim() !== apiKey || apiKey.length > 512) throw new Error("请在终端环境里设置 ARK_API_KEY");
      if (action === "preflight") await providerPreflight(options);
      else {
        const result = locations.formal ? await withFormalTrial(locations, approved.plan, values.trial, () => runBatch(options)) : await runBatch(options);
        if (result.state === "paused") {
          console.log(`批次已暂停（${result.reason}）`);
          process.exitCode = servicePauseExitCode;
        } else if (result.state === "stopped") throw new Error(`批次已停止（${result.reason}）`);
      }
    }
    if (action === "grade") await grade({ ...options, judgeConfirmed: values["confirm-judge-batch"] });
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
