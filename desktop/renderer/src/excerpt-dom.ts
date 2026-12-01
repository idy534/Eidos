export interface RelativeRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

function getTextNodes(rootEl: HTMLElement): Text[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    nodes.push(node as Text);
  }
  return nodes;
}

/** Convert a live DOM Range inside `rootEl` into character offsets without mutating DOM. */
export function domRangeToTextOffsets(
  rootEl: HTMLElement,
  range: Range,
): { startOffset: number; endOffset: number } {
  const nodes = getTextNodes(rootEl);
  let acc = 0;
  let start = -1;
  let end = -1;

  for (const node of nodes) {
    const len = node.nodeValue?.length ?? 0;
    if (node === range.startContainer) {
      start = acc + range.startOffset;
    }
    if (node === range.endContainer) {
      end = acc + range.endOffset;
      break;
    }
    acc += len;
  }

  if (start === -1 || end === -1) {
    const preStart = document.createRange();
    preStart.selectNodeContents(rootEl);
    preStart.setEnd(range.startContainer, range.startOffset);
    start = preStart.toString().length;

    const preEnd = document.createRange();
    preEnd.selectNodeContents(rootEl);
    preEnd.setEnd(range.endContainer, range.endOffset);
    end = preEnd.toString().length;
  }

  return start <= end
    ? { startOffset: start, endOffset: end }
    : { startOffset: end, endOffset: start };
}

/** Resolve character offsets inside `rootEl` back into a live DOM Range. */
export function textOffsetsToDomRange(
  rootEl: HTMLElement,
  startOffset: number,
  endOffset: number,
): Range | null {
  if (endOffset <= startOffset || startOffset < 0) return null;
  const nodes = getTextNodes(rootEl);
  const range = document.createRange();
  let acc = 0;
  let startSet = false;
  let endSet = false;

  for (const node of nodes) {
    const len = node.nodeValue?.length ?? 0;
    if (!startSet && startOffset <= acc + len) {
      range.setStart(node, Math.max(0, startOffset - acc));
      startSet = true;
    }
    if (!endSet && endOffset <= acc + len) {
      range.setEnd(node, Math.max(0, endOffset - acc));
      endSet = true;
      break;
    }
    acc += len;
  }

  return startSet && endSet ? range : null;
}

function collectTextSliceRects(range: Range): DOMRect[] {
  if (range.startContainer === range.endContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
    return Array.from(range.getClientRects());
  }

  const root = range.commonAncestorContainer;
  const doc = root.ownerDocument ?? document;
  if (root.nodeType === Node.TEXT_NODE) {
    return Array.from(range.getClientRects());
  }

  const rects: DOMRect[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const value = textNode.nodeValue ?? "";
    const intersects = typeof range.intersectsNode === "function" ? range.intersectsNode(textNode) : true;
    if (intersects && value.length > 0) {
      const startOffset = textNode === range.startContainer ? range.startOffset : 0;
      const endOffset = textNode === range.endContainer ? range.endOffset : value.length;
      if (startOffset < endOffset && /\S/.test(value.slice(startOffset, endOffset))) {
        const subRange = doc.createRange();
        subRange.setStart(textNode, startOffset);
        subRange.setEnd(textNode, endOffset);
        rects.push(...Array.from(subRange.getClientRects()));
      }
    }
    current = walker.nextNode();
  }

  return rects.length > 0 ? rects : Array.from(range.getClientRects());
}

/** Compute normalized highlight rectangles relative to `stageRect`, merging adjacent inline fragments without block wrappers. */
export function normalizeClientRects(range: Range, stageRect: DOMRect): RelativeRect[] {
  if (typeof range.getClientRects !== "function") return [];
  const raw = collectTextSliceRects(range).filter((rect) => rect.width > 1 && rect.height > 2);
  const merged: RelativeRect[] = [];

  for (const rect of raw) {
    const rel: RelativeRect = {
      left: rect.left - stageRect.left,
      top: rect.top - stageRect.top,
      width: rect.width,
      height: rect.height,
      right: rect.right - stageRect.left,
      bottom: rect.bottom - stageRect.top,
    };
    const prev = merged[merged.length - 1];
    if (
      prev
      && Math.abs(prev.top - rel.top) < 6
      && rel.left <= prev.right + 6
      && prev.left <= rel.right + 6
    ) {
      prev.left = Math.min(prev.left, rel.left);
      prev.right = Math.max(prev.right, rel.right);
      prev.top = Math.min(prev.top, rel.top);
      prev.bottom = Math.max(prev.bottom, rel.bottom);
      prev.width = prev.right - prev.left;
      prev.height = prev.bottom - prev.top;
    } else {
      merged.push(rel);
    }
  }

  return merged;
}

/** Read an active non-collapsed DOM Range's anchor metadata if it lies inside an annotatable assistant message. */
export function readSelectionAnchorFromDocument():
  | { itemId: string; startOffset: number; endOffset: number; text: string }
  | undefined {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
  const text = selection.toString();
  if (!text.trim()) return undefined;
  const range = selection.getRangeAt(0);
  const common =
    range.commonAncestorContainer.nodeType === Node.TEXT_NODE
      ? range.commonAncestorContainer.parentElement
      : (range.commonAncestorContainer as Element | null);
  const stage = common?.closest?.<HTMLElement>("[data-annotatable-item-id]");
  const itemId = stage?.dataset.annotatableItemId;
  const proseHost = stage?.querySelector<HTMLElement>(".assistant-prose-host");
  if (!stage || !itemId || !proseHost || !proseHost.contains(range.commonAncestorContainer)) {
    return undefined;
  }
  const { startOffset, endOffset } = domRangeToTextOffsets(proseHost, range);
  if (endOffset <= startOffset) return undefined;
  return { itemId, startOffset, endOffset, text };
}
