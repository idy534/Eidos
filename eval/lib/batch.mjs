import path from "node:path";
import { id, readJson } from "./system.mjs";

export async function readBatchAssessment(directory) {
  return readJson(path.join(directory, "batch-assessment.json")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

export function repeatCount(value = 1) {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("重复次数必须是正整数");
  return number;
}

export function seededRandom(seed) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error("随机种子无效");
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function batchTrials(manifest) {
  const repeat = repeatCount(manifest.repeat);
  const numbered = manifest.trialLayout === "numbered" || repeat > 1;
  const trials = manifest.taskIds.flatMap(taskId => {
    id(taskId);
    return Array.from({ length: repeat }, (_, index) => {
      const number = index + 1;
      const slot = numbered ? `trial-${String(number).padStart(2, "0")}` : null;
      const parts = slot ? [taskId, slot] : [taskId];
      return { taskId, number, slot, parts, label: parts.join("/") };
    });
  });
  const schedule = manifest.plan?.schedule;
  if (!schedule) return trials;
  if (schedule.order !== "rounds-v1") throw new Error("尝试顺序版本无效");
  const random = seededRandom(schedule.seed);
  return Array.from({ length: repeat }, (_, index) => {
    const round = trials.filter(trial => trial.number === index + 1);
    for (let i = round.length - 1; i > 0; i -= 1) {
      const other = Math.floor(random() * (i + 1));
      [round[i], round[other]] = [round[other], round[i]];
    }
    return round;
  }).flat();
}

export function trialGradeDirectory(roots, batch, trial, ...children) {
  return path.join(roots.privateRoot, id(trial.taskId), "grades", id(batch), ...[trial.slot].filter(Boolean), ...children);
}
