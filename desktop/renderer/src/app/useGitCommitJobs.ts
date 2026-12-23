import { createContext, useCallback, useMemo, useRef, useState } from "react";

import type {
  GitPushResult,
  SessionGitCommitResult,
  SessionGitSuggestCommitMessageResult,
} from "../contracts.js";
import type { ToastType } from "../components/ToastContainer.js";
import { runtimeBusinessCode, userFacingError } from "../session-state.js";
import { t } from "../../../shared/i18n/index.js";

/**
 * Commit and push run as background jobs so the commit dialog can close at once.
 *
 * One owner (AppShell) keeps every job, so a job outlives the dialog and the
 * Review panel that started it, both entry points see the same progress, and
 * retries reuse the operationId of a step whose outcome is unknown. Each Session
 * runs at most one job at a time.
 */

export type GitCommitJobKind = "commit" | "commit-push" | "push";
export type GitCommitJobPhase = "staging" | "generating" | "committing" | "pushing";

export interface GitCommitJobApi {
  stage(sessionId: string, paths: string[], operationId: string): Promise<unknown>;
  suggestCommitMessage(
    sessionId: string, includeUnstaged?: boolean, modelId?: string,
  ): Promise<SessionGitSuggestCommitMessageResult>;
  commit(sessionId: string, message: string, operationId: string): Promise<SessionGitCommitResult>;
  push(sessionId: string, operationId: string): Promise<GitPushResult>;
}

export interface GitCommitJobRequest {
  sessionId: string;
  kind: GitCommitJobKind;
  branch: string;
  head: string;
  /** What the user typed; blank asks the current model. Push jobs ignore it. */
  message: string;
  includeUnstaged: boolean;
  /** Unstaged and untracked paths to stage before the commit. */
  stagePaths: readonly string[];
  upstream: { remote: string; branch: string } | null;
  modelId?: string | undefined;
  api: GitCommitJobApi;
  onSettled?: (() => void) | undefined;
}

export interface GitCommitJob {
  kind: GitCommitJobKind;
  phase: GitCommitJobPhase;
}

export interface GitCommitJobFailure {
  kind: GitCommitJobKind;
  error: string;
  /** The draft to restore in the dialog; undefined keeps the current draft. */
  message?: string | undefined;
  includeUnstaged: boolean;
}

export interface GitCommitJobs {
  active(sessionId: string): GitCommitJob | undefined;
  failure(sessionId: string): GitCommitJobFailure | undefined;
  /** Starts a job; false when the Session already runs one. */
  start(request: GitCommitJobRequest): boolean;
  clearFailure(sessionId: string): void;
}

export type GitCommitJobNotify = (message: string, type: ToastType) => void;

export const GitCommitJobsContext = createContext<GitCommitJobs | null>(null);

const SUBJECT_PREVIEW_LENGTH = 72;

class EmptyCommitMessageError extends Error {}

function keepsOperationId(cause: unknown): boolean {
  const code = runtimeBusinessCode(cause);
  return code === undefined || code === "OPERATION_IN_PROGRESS" || code === "INTERNAL_ERROR";
}

function outcomeUnknown(cause: unknown): boolean {
  const code = runtimeBusinessCode(cause);
  return code === undefined
    || code === "OPERATION_IN_PROGRESS"
    || code === "GIT_REMOTE_OUTCOME_UNCERTAIN";
}

function subjectOf(message: string): string {
  const subject = message.split("\n", 1)[0]?.trim() ?? "";
  return subject.length > SUBJECT_PREVIEW_LENGTH
    ? `${subject.slice(0, SUBJECT_PREVIEW_LENGTH - 1)}…`
    : subject;
}

function pushTarget(request: GitCommitJobRequest, pushed: GitPushResult): string {
  const upstream = pushed.upstream ?? request.upstream;
  return upstream ? `${upstream.remote}/${upstream.branch}` : `${pushed.remote}/${request.branch}`;
}

function successMessage(
  request: GitCommitJobRequest,
  message: string,
  generated: boolean,
  pushed: GitPushResult | undefined,
): string {
  const subject = generated ? t("：{{subjectOf}}", { subjectOf: subjectOf(message) }) : "";
  if (request.kind === "push" && pushed) return t("已推送到 {{pushTarget}}", { pushTarget: pushTarget(request, pushed) });
  if (pushed) return t("已提交并推送到 {{pushTarget}}{{subject}}", { pushTarget: pushTarget(request, pushed), subject });
  return t("已提交到 {{branch}}{{subject}}", { branch: request.branch, subject });
}

function failureOf(
  request: GitCommitJobRequest,
  phase: GitCommitJobPhase,
  cause: unknown,
  commitMessage: string,
): GitCommitJobFailure {
  const reason = cause instanceof EmptyCommitMessageError ? cause.message : userFacingError(cause);
  const base = { kind: request.kind, includeUnstaged: request.includeUnstaged };
  if (phase === "pushing") {
    const lead = outcomeUnknown(cause) ? t("推送结果未知") : t("推送失败");
    return request.kind === "push"
      ? { ...base, error: t("{{lead}}：{{reason}}", { lead, reason }) }
      : { ...base, error: t("已提交，{{lead}}：{{reason}}", { lead, reason }), message: "" };
  }
  if (phase === "committing") {
    const lead = outcomeUnknown(cause) ? t("提交结果未知") : t("提交失败");
    // Keep the exact message so a retry replays the same commit operation.
    return { ...base, error: t("{{lead}}：{{reason}}", { lead, reason }), message: commitMessage };
  }
  if (cause instanceof EmptyCommitMessageError) {
    return { ...base, error: reason, message: request.message };
  }
  return { ...base, error: t("提交失败：{{reason}}", { reason }), message: request.message };
}

export function useGitCommitJobs(notify: GitCommitJobNotify): GitCommitJobs {
  const [jobs, setJobs] = useState<ReadonlyMap<string, GitCommitJob>>(() => new Map());
  const [failures, setFailures] = useState<ReadonlyMap<string, GitCommitJobFailure>>(() => new Map());
  const running = useRef(new Set<string>());
  const operationIds = useRef(new Map<string, string>());
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  const setJob = useCallback((sessionId: string, job: GitCommitJob | undefined) => {
    setJobs((current) => {
      const next = new Map(current);
      if (job) next.set(sessionId, job);
      else next.delete(sessionId);
      return next;
    });
  }, []);

  const setFailure = useCallback((sessionId: string, failure: GitCommitJobFailure | undefined) => {
    setFailures((current) => {
      if (!failure && !current.has(sessionId)) return current;
      const next = new Map(current);
      if (failure) next.set(sessionId, failure);
      else next.delete(sessionId);
      return next;
    });
  }, []);

  const step = useCallback(async <Result,>(
    sessionId: string,
    requestKey: string,
    action: (operationId: string) => Promise<Result>,
  ): Promise<Result> => {
    const key = `${sessionId}\u0000${requestKey}`;
    const operationId = operationIds.current.get(key) ?? crypto.randomUUID();
    operationIds.current.set(key, operationId);
    try {
      const result = await action(operationId);
      operationIds.current.delete(key);
      return result;
    } catch (cause: unknown) {
      if (!keepsOperationId(cause)) operationIds.current.delete(key);
      throw cause;
    }
  }, []);

  const execute = useCallback(async (request: GitCommitJobRequest): Promise<void> => {
    const { sessionId, api } = request;
    let phase: GitCommitJobPhase = request.kind === "push" ? "pushing" : "staging";
    let message = request.message.trim();
    let generated = false;
    const enter = (next: GitCommitJobPhase) => {
      phase = next;
      setJob(sessionId, { kind: request.kind, phase });
    };
    try {
      let head = request.head;
      if (request.kind !== "push") {
        // Staging first freezes the change at the moment of the click, so later
        // edits (for example by a new Run) stay out of this commit.
        if (request.stagePaths.length > 0) {
          enter("staging");
          await step(
            sessionId,
            `stage:${request.stagePaths.join("\u0000")}:${request.head}`,
            (operationId) => api.stage(sessionId, [...request.stagePaths], operationId),
          );
        }
        if (!message) {
          enter("generating");
          const suggested = await api.suggestCommitMessage(sessionId, false, request.modelId);
          message = suggested.message.trim();
          if (!message) throw new EmptyCommitMessageError(t("未能自动生成提交信息，请手动输入。"));
          generated = true;
        }
        enter("committing");
        const committed = await step(
          sessionId,
          `commit:${message}:${request.head}`,
          (operationId) => api.commit(sessionId, message, operationId),
        );
        head = committed.head;
      }
      let pushed: GitPushResult | undefined;
      if (request.kind !== "commit") {
        enter("pushing");
        pushed = await step(
          sessionId,
          `push:${request.branch}:${request.upstream?.remote ?? ""}:${request.upstream?.branch ?? ""}:${head}`,
          (operationId) => api.push(sessionId, operationId),
        );
      }
      notifyRef.current(successMessage(request, message, generated, pushed), "success");
    } catch (cause: unknown) {
      const failure = failureOf(request, phase, cause, message);
      setFailure(sessionId, failure);
      notifyRef.current(failure.error, "error");
    } finally {
      running.current.delete(sessionId);
      setJob(sessionId, undefined);
      request.onSettled?.();
    }
  }, [setFailure, setJob, step]);

  const start = useCallback((request: GitCommitJobRequest): boolean => {
    if (running.current.has(request.sessionId)) return false;
    running.current.add(request.sessionId);
    setFailure(request.sessionId, undefined);
    setJob(request.sessionId, {
      kind: request.kind,
      phase: request.kind === "push" ? "pushing" : "staging",
    });
    void execute(request);
    return true;
  }, [execute, setFailure, setJob]);

  const clearFailure = useCallback((sessionId: string) => setFailure(sessionId, undefined), [setFailure]);

  return useMemo(() => ({
    active: (sessionId: string) => jobs.get(sessionId),
    failure: (sessionId: string) => failures.get(sessionId),
    start,
    clearFailure,
  }), [clearFailure, failures, jobs, start]);
}
