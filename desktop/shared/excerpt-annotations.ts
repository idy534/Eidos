import { t } from "./i18n/index.js";
export interface ExcerptAnchor {
  sessionId: string;
  itemId: string;
  startOffset: number;
  endOffset: number;
}

const ANCHOR_PATTERN = /^session:([^:\s]*):item:([^:\s]+):(\d+)-(\d+)$/;

/** Encode an assistant-message text-offset anchor into an excerpt `source` string. */
export function formatAnchoredExcerptSource(
  sessionId: string,
  itemId: string,
  startOffset: number,
  endOffset: number,
): string {
  return `session:${sessionId}:item:${itemId}:${startOffset}-${endOffset}`;
}

/** Parse an anchored excerpt `source` back into item ID and character offsets. */
export function parseAnchoredExcerptSource(source: string): ExcerptAnchor | undefined {
  const match = ANCHOR_PATTERN.exec(source);
  if (!match) return undefined;
  const startOffset = Number(match[3]);
  const endOffset = Number(match[4]);
  if (!Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset)) return undefined;
  if (startOffset < 0 || endOffset <= startOffset) return undefined;
  return {
    sessionId: match[1]!,
    itemId: match[2]!,
    startOffset,
    endOffset,
  };
}

/** Collapse whitespace into a concise single-line label for an excerpt reference. */
export function buildExcerptLabel(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return t("选中内容");
  return normalized.length > 120 ? normalized.slice(0, 120) : normalized;
}

/** Return true if two half-open character ranges overlap. */
export function rangesOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return Math.max(aStart, bStart) < Math.min(aEnd, bEnd);
}
