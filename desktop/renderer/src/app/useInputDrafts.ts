import { useCallback, useEffect, useRef, useState } from "react";
import type { InputDraft, InputReference } from "../../../shared/input-context.js";
import {
  canonicalizeInlineText,
  insertInlineReferenceAtSelection,
  isInlineReference,
  replaceInlineReferenceTokenId,
} from "../../../shared/inline-references.js";
import {
  isSameReferenceTarget,
  mergePastedQueryIntoDraft,
} from "../../../shared/query-clipboard.js";
import { t } from "../../../shared/i18n/index.js";

const EMPTY: InputDraft = { text: "", references: [] };
const storageKey = (id: string): string => id.startsWith("draft-") ? "new-conversation" : id;

/** Serializes writes per draft. A late hydration cannot replace local edits. */
export function useInputDrafts(sessionId: string | undefined, storageReady: boolean) {
  const [drafts, setDrafts] = useState<Record<string, InputDraft>>({});
  const values = useRef(drafts);
  const touched = useRef(new Set<string>());
  const loading = useRef(new Set<string>());
  const pending = useRef(new Map<string, Promise<unknown>>());
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const draftOwner = useRef<string | undefined>(undefined);
  if (sessionId?.startsWith("draft-")) draftOwner.current = sessionId;
  const setError = useCallback((id: string, message: string | undefined) => setErrors((previous) => ({ ...previous, [id]: message })), []);
  const [loaded, setLoaded] = useState<Record<string, boolean>>({});

  const write = useCallback((id: string, draft: InputDraft) => {
    const key = storageKey(id);
    const next = (pending.current.get(key) ?? Promise.resolve()).catch(() => {}).then(() => {
      if (id.startsWith("draft-") && draftOwner.current !== id) return draft;
      return window.eidosRuntime?.writeInputDraft ? window.eidosRuntime.writeInputDraft(key, draft) : draft;
    });
    pending.current.set(key, next);
    void next.catch(() => { if (pending.current.get(key) === next) setError(id, t("草稿保存失败，请保留当前窗口并重试。")); });
    return next;
  }, []);

  const update = useCallback((id: string, transform: (draft: InputDraft) => InputDraft) => {
    const next = transform(values.current[id] ?? EMPTY);
    if (next.references.length > 20) {
      setError(id, t("每轮最多添加 20 个引用。"));
      return;
    }
    setError(id, undefined);
    touched.current.add(id);
    values.current = { ...values.current, [id]: next };
    setDrafts(values.current);
    void write(id, next);
  }, [write]);

  useEffect(() => {
    if (!storageReady || !sessionId || loading.current.has(sessionId)) return;
    if (!window.eidosRuntime?.readInputDraft) {
      setLoaded((previous) => ({ ...previous, [sessionId]: true }));
      return;
    }
    loading.current.add(sessionId);
    void window.eidosRuntime.readInputDraft(storageKey(sessionId)).then((draft) => {
      if (!touched.current.has(sessionId)) {
        values.current = { ...values.current, [sessionId]: draft };
        setDrafts(values.current);
      }
      setLoaded((previous) => ({ ...previous, [sessionId]: true }));
    }, () => {
      loading.current.delete(sessionId);
      setError(sessionId, t("草稿读取失败，请重新打开当前对话后重试。"));
    });
  }, [sessionId, storageReady]);

  const add = useCallback((id: string, reference: InputReference) => update(id, (draft) => ({
    ...draft,
    references: [...draft.references.filter((value) => !isSameReferenceTarget(value, reference)), reference],
  })), [update]);

  const replace = useCallback((id: string, oldReferenceId: string, nextReference: InputReference) => update(id, (draft) => {
    const oldIndex = draft.references.findIndex((value) => value.id === oldReferenceId);
    if (oldIndex === -1) {
      return {
        ...draft,
        references: [...draft.references.filter((value) => value.id !== nextReference.id), nextReference],
      };
    }
    const nextReferences: InputReference[] = [];
    for (let index = 0; index < draft.references.length; index++) {
      const entry = draft.references[index]!;
      if (index === oldIndex) {
        nextReferences.push(nextReference);
      } else if (entry.id !== nextReference.id) {
        nextReferences.push(entry);
      }
    }
    return {
      ...draft,
      references: nextReferences,
    };
  }), [update]);

  const insert = useCallback((
    id: string,
    reference: InputReference,
    range?: { start: number; end: number },
  ): number | undefined => {
    if (!isInlineReference(reference)) {
      add(id, reference);
      return undefined;
    }
    let caretOffset: number | undefined;
    update(id, (draft) => {
      const duplicate = draft.references.find((value) => isSameReferenceTarget(value, reference));
      const nextReferences = [
        ...draft.references.filter((value) => value !== duplicate && value.id !== reference.id),
        reference,
      ];
      if (nextReferences.length > 20) {
        return { ...draft, references: nextReferences };
      }
      let baseText = canonicalizeInlineText(draft.text, draft.references);
      if (duplicate && duplicate.id !== reference.id) {
        baseText = replaceInlineReferenceTokenId(baseText, duplicate.id, reference);
      }
      const inserted = insertInlineReferenceAtSelection(baseText, reference, range);
      caretOffset = inserted.caretOffset;
      return {
        text: inserted.text,
        references: nextReferences,
      };
    });
    return caretOffset;
  }, [add, update]);

  const paste = useCallback((
    id: string,
    pasted: { text: string; references: readonly InputReference[] },
    range?: { start: number; end: number },
  ): { caretOffset: number; overflowDegradedCount: number } | undefined => {
    let outcome: { caretOffset: number; overflowDegradedCount: number } | undefined;
    update(id, (draft) => {
      const merged = mergePastedQueryIntoDraft(draft, pasted, range);
      outcome = {
        caretOffset: merged.caretOffset,
        overflowDegradedCount: merged.overflowDegradedCount,
      };
      return merged.draft;
    });
    return outcome;
  }, [update]);

  const flush = useCallback(async (id: string) => {
    await write(id, values.current[id] ?? EMPTY);
  }, [write]);

  const clearError = useCallback((id?: string) => {
    if (id) {
      setErrors((previous) => {
        if (!previous[id]) return previous;
        const next = { ...previous };
        delete next[id];
        return next;
      });
    } else {
      setErrors({});
    }
  }, []);

  return { drafts, values, update, add, replace, insert, paste, flush, clearError, error: sessionId ? errors[sessionId] : undefined, ready: !sessionId || loaded[sessionId] === true };
}
