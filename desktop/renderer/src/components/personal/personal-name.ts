import { useCallback, useEffect, useState } from "react";

export const PERSONAL_NAME_KEY = "eidos.personalAssistantName";
export const DEFAULT_PERSONAL_NAME = "个人助理";
const PERSONAL_NAME_EVENT = "eidos:personal-assistant-name-changed";

export function loadPersonalAssistantName(): string | undefined {
  try {
    const raw = window.localStorage.getItem(PERSONAL_NAME_KEY);
    const trimmed = raw?.trim();
    return trimmed ? trimmed.slice(0, 24) : undefined;
  } catch {
    return undefined;
  }
}

export function savePersonalAssistantName(name: string): string | undefined {
  const trimmed = name.trim().slice(0, 24);
  try {
    if (trimmed) {
      window.localStorage.setItem(PERSONAL_NAME_KEY, trimmed);
    } else {
      window.localStorage.removeItem(PERSONAL_NAME_KEY);
    }
  } catch {
    // localStorage failure is non-critical
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<string | undefined>(PERSONAL_NAME_EVENT, { detail: trimmed || undefined }));
  }
  return trimmed || undefined;
}

export function usePersonalAssistantName() {
  const [customName, setCustomName] = useState<string | undefined>(() => loadPersonalAssistantName());

  useEffect(() => {
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<string | undefined>).detail;
      setCustomName(detail);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === PERSONAL_NAME_KEY) {
        setCustomName(loadPersonalAssistantName());
      }
    };
    window.addEventListener(PERSONAL_NAME_EVENT, onCustom);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(PERSONAL_NAME_EVENT, onCustom);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setName = useCallback((next: string) => {
    const saved = savePersonalAssistantName(next);
    setCustomName(saved);
  }, []);

  return {
    customName,
    displayName: customName ?? DEFAULT_PERSONAL_NAME,
    setName,
  };
}
