import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isInputDraft,
  isInputPrepareRequest,
  isInputPreview,
  isInputReference,
  isLongPastedText,
  LONG_PASTE_MIN_CHARS,
  LONG_PASTE_MIN_LINES,
  MAX_PASTED_TEXT_BYTES,
  pastedTextFitsReference,
} from "../../shared/input-context.js";
import {
  buildExcerptLabel,
  formatAnchoredExcerptSource,
  parseAnchoredExcerptSource,
  rangesOverlap,
} from "../../shared/excerpt-annotations.js";

const reference = {
  id: "a".repeat(64),
  kind: "file" as const,
  label: "notes.txt",
  source: "/workspace/notes.txt",
  sha256: "b".repeat(64),
  status: "content" as const,
  size: 12,
};

void test("input contracts accept bounded references, previews, and drafts", () => {
  assert.equal(isInputReference(reference), true);
  assert.equal(isInputPreview({ reference, text: "notes" }), true);
  assert.equal(isInputDraft({ text: "draft", references: [reference] }), true);
  assert.equal(isInputPrepareRequest({
    kind: "file",
    source: reference.source,
    sessionId: "session-1",
    startLine: 2,
    endLine: 3,
  }), true);
});

void test("input contracts reject unknown fields and invalid bounds", () => {
  assert.equal(isInputReference({ ...reference, extra: true }), false);
  assert.equal(isInputReference({ ...reference, id: "not-a-digest" }), false);
  assert.equal(isInputPreview({ reference, text: "text", thumbnail: "data:image/png;base64,AA==" }), false);
  assert.equal(isInputDraft({ text: "draft", references: [{ ...reference, size: 10 * 1024 * 1024 + 1 }] }), false);
  assert.equal(isInputPrepareRequest({ kind: "file", source: reference.source, startLine: 3, endLine: 2 }), false);
  assert.equal(isInputPrepareRequest({ kind: "file", source: reference.source, text: "not an excerpt" }), false);
  assert.equal(isInputPrepareRequest({ kind: "file", source: reference.source, comment: "not an excerpt" }), false);
  assert.equal(isInputPrepareRequest({
    kind: "excerpt",
    source: formatAnchoredExcerptSource("s1", "item-1", 4, 18),
    text: "selected text",
    comment: "note",
  }), true);
  assert.equal(isInputPreview({
    reference: { ...reference, kind: "excerpt", source: "session:s1:item:item-1:4-18", status: "selection" },
    text: "selected text",
    comment: "note",
  }), true);
});

void test("long pasted text thresholds and size bounds", () => {
  assert.equal(isLongPastedText("x".repeat(LONG_PASTE_MIN_CHARS)), false);
  assert.equal(isLongPastedText("x".repeat(LONG_PASTE_MIN_CHARS + 1)), true);
  assert.equal(isLongPastedText("a\n".repeat(LONG_PASTE_MIN_LINES - 1) + "a"), false);
  assert.equal(isLongPastedText("a\n".repeat(LONG_PASTE_MIN_LINES) + "a"), true);
  assert.equal(pastedTextFitsReference("界".repeat(MAX_PASTED_TEXT_BYTES / 4)), true);
  assert.equal(pastedTextFitsReference("界".repeat(MAX_PASTED_TEXT_BYTES / 3 + 1)), false);
  // Newlines double in JSON; the request must still fit the 1 MiB protocol line.
  const escapedText = "x" + "\n".repeat(MAX_PASTED_TEXT_BYTES - 1);
  assert.equal(pastedTextFitsReference(escapedText), false);
  assert.equal(isInputPrepareRequest({ kind: "text", source: "clipboard:text", text: escapedText }), false);
  assert.equal(isInputPrepareRequest({ kind: "text", source: "clipboard:text", text: "界".repeat(MAX_PASTED_TEXT_BYTES / 3 + 1) }), false);
  assert.equal(isInputPrepareRequest({ kind: "excerpt", source: "s", text: "x".repeat(65537) }), false);
});

void test("input contracts agree with the shared Runtime fixture", () => {
  const fixture = JSON.parse(readFileSync("protocol/fixtures/input-context-v1.json", "utf8")) as {
    validRequests: unknown[]; invalidRequests: unknown[]; pastedPreview: { reference: unknown; text: string };
    overRangePreview: { reference: Record<string, unknown>; text: string; overRange: boolean };
  };
  for (const request of fixture.validRequests) assert.equal(isInputPrepareRequest(request), true);
  for (const request of fixture.invalidRequests) assert.equal(isInputPrepareRequest(request), false);
  assert.equal(isInputPreview(fixture.pastedPreview), true);
  const unicode = "🙂".repeat(65_536);
  assert.equal(isInputPreview({ ...fixture.pastedPreview, text: unicode }), true);
  assert.equal(isInputPreview({ ...fixture.pastedPreview, text: `${unicode}x` }), false);
  assert.equal(isInputPreview(fixture.overRangePreview), true);
  assert.equal(isInputPreview({ ...fixture.overRangePreview, overRange: false }), false);
  assert.equal(isInputPreview({ ...fixture.overRangePreview, reference: { ...fixture.overRangePreview.reference, status: "content" } }), false);
});

void test("excerpt anchor helpers encode, parse, normalize labels, and detect overlaps", () => {
  const source = formatAnchoredExcerptSource("sess-1", "item_42", 12, 34);
  assert.equal(source, "session:sess-1:item:item_42:12-34");
  assert.deepEqual(parseAnchoredExcerptSource(source), {
    sessionId: "sess-1",
    itemId: "item_42",
    startOffset: 12,
    endOffset: 34,
  });
  assert.equal(parseAnchoredExcerptSource("session:sess-1:selection"), undefined);
  assert.equal(parseAnchoredExcerptSource("session:sess-1:item:item_42:20-10"), undefined);
  assert.equal(buildExcerptLabel("  多行\n\t文本   选中  "), "多行 文本 选中");
  assert.equal(buildExcerptLabel("   "), "选中内容");
  assert.equal(rangesOverlap(0, 5, 5, 10), false);
  assert.equal(rangesOverlap(0, 6, 5, 10), true);
});
