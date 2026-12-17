import { useCallback, useSyncExternalStore } from "react";
import type { PersonalizationResponse } from "../../../../shared/personalization.js";

/** Older builds kept the name only in this renderer. It is moved to Runtime once, then removed. */
export const PERSONAL_NAME_KEY = "eidos.personalAssistantName";
export const DEFAULT_PERSONAL_NAME = "个人助理";
const MAX_NAME_LENGTH = 24;

type NameState = { name: string | undefined; loaded: boolean };

let state: NameState = { name: undefined, loaded: false };
const listeners = new Set<() => void>();
let unsubscribeRuntime: (() => void) | undefined;
let loading: Promise<void> | undefined;
let reloadRequested = false;

function clean(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim().slice(0, MAX_NAME_LENGTH);
  return trimmed || undefined;
}

function legacyName(): string | undefined {
  try {
    return clean(window.localStorage.getItem(PERSONAL_NAME_KEY));
  } catch {
    return undefined;
  }
}

function clearLegacyName() {
  try {
    window.localStorage.removeItem(PERSONAL_NAME_KEY);
  } catch {
    // localStorage failure is non-critical
  }
}

function publish(next: NameState) {
  state = next;
  for (const listener of listeners) listener();
}

function runtime() {
  const api = typeof window === "undefined" ? undefined : window.eidosRuntime;
  return api && typeof api.readPersonalization === "function" && typeof api.savePersonalization === "function"
    ? api
    : undefined;
}

function nameOf(value: PersonalizationResponse): string | undefined {
  return clean(value.preferences.assistantName);
}

async function readOnce() {
  const api = runtime();
  if (!api) return;
  const value = await api.readPersonalization();
  let name = nameOf(value);
  const legacy = legacyName();
  if (!name && legacy) {
    const saved = await api.savePersonalization({
      expectedRevision: value.revision,
      preferences: { ...value.preferences, assistantName: legacy },
    });
    name = nameOf(saved);
  }
  if (legacy) clearLegacyName();
  publish({ name, loaded: true });
}

/** Re-read the saved name. A failure keeps the last known name; the next Runtime signal retries. */
export function reloadPersonalAssistantName(): Promise<void> {
  if (loading) {
    reloadRequested = true;
    return loading;
  }
  loading = (async () => {
    do {
      reloadRequested = false;
      try {
        await readOnce();
      } catch {
        // Runtime not ready or the read failed. A status or change notification retries.
      }
    } while (reloadRequested);
  })().finally(() => {
    loading = undefined;
  });
  return loading;
}

async function saveName(next: string): Promise<void> {
  const api = runtime();
  const name = clean(next);
  publish({ name, loaded: true });
  if (!api) return;
  // A chat rename or the settings page may save first; retry once against the newest revision.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const current = await api.readPersonalization();
      const saved = await api.savePersonalization({
        expectedRevision: current.revision,
        preferences: { ...current.preferences, assistantName: name ?? "" },
      });
      clearLegacyName();
      publish({ name: nameOf(saved), loaded: true });
      return;
    } catch {
      if (attempt === 1) {
        await reloadPersonalAssistantName();
        return;
      }
    }
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    state = { name: legacyName(), loaded: false };
    const api = typeof window === "undefined" ? undefined : window.eidosRuntime;
    const offNotification = api?.onNotification?.((notification) => {
      if (notification.method === "personalization/changed") void reloadPersonalAssistantName();
    });
    const offStatus = api?.onStatus?.((status) => {
      if (status.state === "ready") void reloadPersonalAssistantName();
    });
    unsubscribeRuntime = () => {
      offNotification?.();
      offStatus?.();
    };
    void reloadPersonalAssistantName();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribeRuntime?.();
      unsubscribeRuntime = undefined;
    }
  };
}

const snapshot = () => state;

export function usePersonalAssistantName() {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  const setName = useCallback((next: string) => {
    void saveName(next);
  }, []);

  return {
    customName: current.name,
    displayName: current.name ?? DEFAULT_PERSONAL_NAME,
    loaded: current.loaded,
    setName,
    reload: reloadPersonalAssistantName,
  };
}
