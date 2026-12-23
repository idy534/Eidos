import { useSyncExternalStore } from "react";
import { t } from "../../shared/i18n/index.js";

export const EIDOS_SESSION_DRAG_MIME = "application/x-eidos-session";

// Matches CHAT_HISTORY_ICON_PATHS in components/InputPicker.tsx without pulling CSS into pure tests.
const SESSION_HISTORY_ICON_PATHS = [
  "M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719",
  "M8 12h.01",
  "M12 12h.01",
  "M16 12h.01",
] as const;

export interface SessionDragPayload {
  sessionId: string;
  title: string;
}

const MAX_SESSION_ID_LENGTH = 128;
const MAX_GHOST_TITLE_CHARS = 36;
const SVG_NS = "http://www.w3.org/2000/svg";

let activeDrag: SessionDragPayload | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function isDraggableSessionId(sessionId: string | undefined): boolean {
  return typeof sessionId === "string" && sessionId.length > 0 && sessionId.length <= MAX_SESSION_ID_LENGTH && !sessionId.startsWith("draft-");
}

export function canDropSessionInto(
  draggedSessionId: string | undefined,
  targetSessionId: string | undefined,
): boolean {
  return isDraggableSessionId(draggedSessionId)
    && typeof targetSessionId === "string"
    && targetSessionId.length > 0
    && draggedSessionId !== targetSessionId;
}

export function normalizeSessionDragTitle(title: string | undefined): string {
  const trimmed = typeof title === "string" ? title.replace(/[\r\n]+/g, " ").trim() : "";
  return trimmed || t("新任务");
}

export function serializeSessionDragPayload(payload: SessionDragPayload): string {
  return JSON.stringify({
    sessionId: payload.sessionId,
    title: normalizeSessionDragTitle(payload.title),
  });
}

export function parseSessionDragPayload(raw: string): SessionDragPayload | null {
  if (!raw || raw.length > 4096) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const sessionId = record.sessionId;
    if (typeof sessionId !== "string" || !isDraggableSessionId(sessionId)) return null;
    const title = typeof record.title === "string" ? record.title : undefined;
    return {
      sessionId,
      title: normalizeSessionDragTitle(title),
    };
  } catch {
    return null;
  }
}

export function hasSessionDragType(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes(EIDOS_SESSION_DRAG_MIME);
}

export function getActiveSessionDrag(): SessionDragPayload | null {
  return activeDrag;
}

export function setActiveSessionDrag(payload: SessionDragPayload | null): void {
  const next = payload && isDraggableSessionId(payload.sessionId)
    ? { sessionId: payload.sessionId, title: normalizeSessionDragTitle(payload.title) }
    : null;
  if (
    activeDrag?.sessionId === next?.sessionId
    && activeDrag?.title === next?.title
  ) {
    return;
  }
  activeDrag = next;
  notifyListeners();
}

export function clearActiveSessionDrag(): void {
  setActiveSessionDrag(null);
}

export function subscribeActiveSessionDrag(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useActiveSessionDrag(): SessionDragPayload | null {
  return useSyncExternalStore(
    subscribeActiveSessionDrag,
    getActiveSessionDrag,
    () => null,
  );
}

export function createSessionDragGhost(title: string): { element: HTMLElement; cleanup: () => void } {
  const host = typeof document !== "undefined" ? document.body : null;
  if (typeof document === "undefined" || !host) {
    const fallback = {} as HTMLElement;
    return { element: fallback, cleanup: () => {} };
  }

  const normalized = normalizeSessionDragTitle(title);
  const displayTitle = normalized.length > MAX_GHOST_TITLE_CHARS
    ? `${normalized.slice(0, MAX_GHOST_TITLE_CHARS - 1)}…`
    : normalized;

  const ghost = document.createElement("div");
  ghost.className = "session-drag-ghost";
  ghost.setAttribute("aria-hidden", "true");

  const iconWrap = document.createElement("span");
  iconWrap.className = "session-drag-ghost__icon";

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of SESSION_HISTORY_ICON_PATHS) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  iconWrap.appendChild(svg);

  const label = document.createElement("span");
  label.className = "session-drag-ghost__label";
  label.textContent = displayTitle;

  ghost.append(iconWrap, label);
  host.appendChild(ghost);

  let cleaned = false;
  return {
    element: ghost,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      ghost.remove();
    },
  };
}
