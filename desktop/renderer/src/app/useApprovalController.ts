import { useReducer, useCallback, useRef } from "react";
import type { ApprovalRequest } from "../contracts.js";
import { userFacingError } from "../session-state.js";
import { t } from "../../../shared/i18n/index.js";

export interface ApprovalState {
  approvals: ApprovalRequest[];
  respondingApprovalIds: ReadonlySet<string>;
  respondingKindByApprovalId: Readonly<Record<string, "approve" | "reject">>;
  errorsByApprovalId: Readonly<Record<string, string>>;
  expiredApprovalIds: ReadonlySet<string>;
  loadingPendingApprovals: boolean;
  pendingApprovalsLoadError: string | undefined;
}

export type ApprovalAction =
  | { type: "merge"; approvals: ApprovalRequest[] }
  | { type: "pending_load_started" }
  | { type: "pending_load_succeeded"; approvals: ApprovalRequest[] }
  | { type: "pending_load_failed"; error: string }
  | { type: "added"; approval: ApprovalRequest }
  | { type: "approval_removed"; approvalId: string }
  | { type: "response_started"; approvalId: string; kind: "approve" | "reject" }
  | { type: "response_succeeded"; approvalId: string }
  | { type: "response_failed"; approvalId: string; error: string }
  | { type: "response_expired"; approvalId: string; error: string }
  | { type: "run_completed"; runId: string };

export const initialApprovalState: ApprovalState = {
  approvals: [],
  respondingApprovalIds: new Set<string>(),
  respondingKindByApprovalId: {},
  errorsByApprovalId: {},
  expiredApprovalIds: new Set<string>(),
  loadingPendingApprovals: false,
  pendingApprovalsLoadError: undefined,
};

export function approvalReducer(state: ApprovalState, action: ApprovalAction): ApprovalState {
  switch (action.type) {
    case "pending_load_started": {
      return {
        ...state,
        loadingPendingApprovals: true,
      };
    }
    case "pending_load_succeeded": {
      const merged = approvalReducer(state, { type: "merge", approvals: action.approvals });
      return {
        ...merged,
        loadingPendingApprovals: false,
        pendingApprovalsLoadError: undefined,
      };
    }
    case "pending_load_failed": {
      return {
        ...state,
        loadingPendingApprovals: false,
        pendingApprovalsLoadError: action.error,
      };
    }
    case "added": {
      const filtered = state.approvals.filter((a) => a.id !== action.approval.id);
      return {
        ...state,
        approvals: [...filtered, action.approval],
      };
    }
    case "approval_removed": {
      const nextResponding = new Set(state.respondingApprovalIds);
      nextResponding.delete(action.approvalId);
      const nextRespondingKind = { ...state.respondingKindByApprovalId };
      delete nextRespondingKind[action.approvalId];
      const nextExpired = new Set(state.expiredApprovalIds);
      nextExpired.delete(action.approvalId);
      const nextErrors = { ...state.errorsByApprovalId };
      delete nextErrors[action.approvalId];

      return {
        ...state,
        approvals: state.approvals.filter((a) => a.id !== action.approvalId),
        respondingApprovalIds: nextResponding,
        respondingKindByApprovalId: nextRespondingKind,
        expiredApprovalIds: nextExpired,
        errorsByApprovalId: nextErrors,
      };
    }
    case "merge": {
      const incomingIds = new Set(action.approvals.map((a) => a.id));
      const nextResponding = new Set(Array.from(state.respondingApprovalIds).filter((id) => incomingIds.has(id)));
      const nextRespondingKind: Record<string, "approve" | "reject"> = {};
      for (const [id, kind] of Object.entries(state.respondingKindByApprovalId)) {
        if (incomingIds.has(id)) {
          nextRespondingKind[id] = kind;
        }
      }
      const nextExpired = new Set(Array.from(state.expiredApprovalIds).filter((id) => incomingIds.has(id)));
      const nextErrors: Record<string, string> = {};
      for (const [id, err] of Object.entries(state.errorsByApprovalId)) {
        if (incomingIds.has(id)) {
          nextErrors[id] = err;
        }
      }
      return {
        ...state,
        approvals: action.approvals,
        respondingApprovalIds: nextResponding,
        respondingKindByApprovalId: nextRespondingKind,
        expiredApprovalIds: nextExpired,
        errorsByApprovalId: nextErrors,
      };
    }
    case "response_started": {
      const nextResponding = new Set(state.respondingApprovalIds);
      nextResponding.add(action.approvalId);
      return {
        ...state,
        respondingApprovalIds: nextResponding,
        respondingKindByApprovalId: {
          ...state.respondingKindByApprovalId,
          [action.approvalId]: action.kind,
        },
      };
    }
    case "response_succeeded": {
      const nextResponding = new Set(state.respondingApprovalIds);
      nextResponding.delete(action.approvalId);
      const nextRespondingKind = { ...state.respondingKindByApprovalId };
      delete nextRespondingKind[action.approvalId];
      const nextErrors = { ...state.errorsByApprovalId };
      delete nextErrors[action.approvalId];

      return {
        ...state,
        approvals: state.approvals.filter((a) => a.id !== action.approvalId),
        respondingApprovalIds: nextResponding,
        respondingKindByApprovalId: nextRespondingKind,
        errorsByApprovalId: nextErrors,
      };
    }
    case "response_failed": {
      const nextResponding = new Set(state.respondingApprovalIds);
      nextResponding.delete(action.approvalId);
      const nextRespondingKind = { ...state.respondingKindByApprovalId };
      delete nextRespondingKind[action.approvalId];

      return {
        ...state,
        respondingApprovalIds: nextResponding,
        respondingKindByApprovalId: nextRespondingKind,
        errorsByApprovalId: {
          ...state.errorsByApprovalId,
          [action.approvalId]: action.error,
        },
      };
    }
    case "response_expired": {
      const nextResponding = new Set(state.respondingApprovalIds);
      nextResponding.delete(action.approvalId);
      const nextRespondingKind = { ...state.respondingKindByApprovalId };
      delete nextRespondingKind[action.approvalId];
      const nextExpired = new Set(state.expiredApprovalIds);
      nextExpired.add(action.approvalId);

      return {
        ...state,
        respondingApprovalIds: nextResponding,
        respondingKindByApprovalId: nextRespondingKind,
        expiredApprovalIds: nextExpired,
        errorsByApprovalId: {
          ...state.errorsByApprovalId,
          [action.approvalId]: action.error,
        },
      };
    }
    case "run_completed": {
      const removedIds = new Set(
        state.approvals.filter((a) => a.runId === action.runId).map((a) => a.id),
      );
      if (removedIds.size === 0) return state;

      const nextResponding = new Set(state.respondingApprovalIds);
      const nextExpired = new Set(state.expiredApprovalIds);
      const nextRespondingKind = { ...state.respondingKindByApprovalId };
      const nextErrors = { ...state.errorsByApprovalId };

      for (const id of removedIds) {
        nextResponding.delete(id);
        nextExpired.delete(id);
        delete nextRespondingKind[id];
        delete nextErrors[id];
      }

      return {
        ...state,
        approvals: state.approvals.filter((a) => a.runId !== action.runId),
        respondingApprovalIds: nextResponding,
        respondingKindByApprovalId: nextRespondingKind,
        expiredApprovalIds: nextExpired,
        errorsByApprovalId: nextErrors,
      };
    }
    default:
      return state;
  }
}

export interface ApprovalControllerState {
  approvals: ApprovalRequest[];
  respondingApprovalIds: ReadonlySet<string>;
  respondingKindByApprovalId: Readonly<Record<string, "approve" | "reject">>;
  expiredApprovalIds: ReadonlySet<string>;
  errorsByApprovalId: Readonly<Record<string, string>>;
  loadingPendingApprovals: boolean;
  pendingApprovalsLoadError: string | undefined;
}

export interface ApprovalControllerActions {
  addApproval: (request: ApprovalRequest) => void;
  removeApproval: (approvalId: string) => void;
  mergeApprovals: (incoming: ApprovalRequest[]) => void;
  loadPending: () => Promise<boolean>;
  clearApprovalsForRun: (runId: string) => void;
  approve: (request: ApprovalRequest) => Promise<void>;
  reject: (request: ApprovalRequest, feedback?: string) => Promise<void>;
}

export function useApprovalController(): [ApprovalControllerState, ApprovalControllerActions] {
  const [state, dispatch] = useReducer(approvalReducer, initialApprovalState);
  const activeLockRef = useRef<Set<string>>(new Set());
  const pendingLoadRef = useRef<Promise<boolean> | undefined>(undefined);

  const addApproval = useCallback((request: ApprovalRequest): void => {
    dispatch({ type: "added", approval: request });
  }, []);

  const removeApproval = useCallback((approvalId: string): void => {
    dispatch({ type: "approval_removed", approvalId });
  }, []);

  const mergeApprovals = useCallback((incoming: ApprovalRequest[]): void => {
    dispatch({ type: "merge", approvals: incoming });
  }, []);

  const loadPending = useCallback(async (): Promise<boolean> => {
    if (pendingLoadRef.current) {
      return pendingLoadRef.current;
    }
    dispatch({ type: "pending_load_started" });

    const promise = (async () => {
      try {
        const pending = await window.eidosRuntime.listPendingApprovals();
        dispatch({ type: "pending_load_succeeded", approvals: pending });
        return true;
      } catch (cause) {
        dispatch({
          type: "pending_load_failed",
          error: t("审批状态加载失败，当前任务可能仍在等待你的处理。"),
        });
        return false;
      } finally {
        pendingLoadRef.current = undefined;
      }
    })();

    pendingLoadRef.current = promise;
    return promise;
  }, []);

  const clearApprovalsForRun = useCallback((runId: string): void => {
    dispatch({ type: "run_completed", runId });
  }, []);

  const approve = useCallback(async (request: ApprovalRequest): Promise<void> => {
    if (activeLockRef.current.has(request.id) || state.expiredApprovalIds.has(request.id)) {
      return;
    }
    activeLockRef.current.add(request.id);
    dispatch({ type: "response_started", approvalId: request.id, kind: "approve" });

    try {
      const accepted = await window.eidosRuntime.respondApproval(request.id, "approve");
      if (!accepted) {
        dispatch({
          type: "response_expired",
          approvalId: request.id,
          error: t("该审批已过期或已被处理。"),
        });
      } else {
        dispatch({ type: "response_succeeded", approvalId: request.id });
      }
    } catch (cause) {
      dispatch({
        type: "response_failed",
        approvalId: request.id,
        error: userFacingError(cause),
      });
    } finally {
      activeLockRef.current.delete(request.id);
    }
  }, [state.expiredApprovalIds]);

  const reject = useCallback(async (request: ApprovalRequest, feedback?: string): Promise<void> => {
    if (activeLockRef.current.has(request.id) || state.expiredApprovalIds.has(request.id)) {
      return;
    }

    activeLockRef.current.add(request.id);
    dispatch({ type: "response_started", approvalId: request.id, kind: "reject" });

    try {
      const trimmed = feedback?.trim();
      const accepted = trimmed
        ? await window.eidosRuntime.respondApproval(request.id, "reject", trimmed)
        : await window.eidosRuntime.respondApproval(request.id, "reject");
      if (!accepted) {
        dispatch({
          type: "response_expired",
          approvalId: request.id,
          error: t("该审批已过期或已被处理。"),
        });
      } else {
        dispatch({ type: "response_succeeded", approvalId: request.id });
      }
    } catch (cause) {
      dispatch({
        type: "response_failed",
        approvalId: request.id,
        error: userFacingError(cause),
      });
    } finally {
      activeLockRef.current.delete(request.id);
    }
  }, [state.expiredApprovalIds]);

  const controllerState: ApprovalControllerState = {
    approvals: state.approvals,
    respondingApprovalIds: state.respondingApprovalIds,
    respondingKindByApprovalId: state.respondingKindByApprovalId,
    expiredApprovalIds: state.expiredApprovalIds,
    errorsByApprovalId: state.errorsByApprovalId,
    loadingPendingApprovals: state.loadingPendingApprovals,
    pendingApprovalsLoadError: state.pendingApprovalsLoadError,
  };

  const actions: ApprovalControllerActions = {
    addApproval,
    removeApproval,
    mergeApprovals,
    loadPending,
    clearApprovalsForRun,
    approve,
    reject,
  };

  return [controllerState, actions];
}
