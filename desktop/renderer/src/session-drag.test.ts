import assert from "node:assert/strict";
import test from "node:test";
import {
  EIDOS_SESSION_DRAG_MIME,
  canDropSessionInto,
  clearActiveSessionDrag,
  getActiveSessionDrag,
  hasSessionDragType,
  isDraggableSessionId,
  parseSessionDragPayload,
  serializeSessionDragPayload,
  setActiveSessionDrag,
} from "./session-drag.js";

void test("session drag payload validates ids, normalizes titles, and blocks self/draft drops", () => {
  assert.equal(isDraggableSessionId("sess-1"), true);
  assert.equal(isDraggableSessionId("draft-1"), false);
  assert.equal(isDraggableSessionId(""), false);
  assert.equal(isDraggableSessionId(undefined), false);

  assert.equal(canDropSessionInto("sess-1", "sess-2"), true);
  assert.equal(canDropSessionInto("sess-1", "draft-1"), true);
  assert.equal(canDropSessionInto("sess-1", "sess-1"), false);
  assert.equal(canDropSessionInto("draft-1", "sess-2"), false);
  assert.equal(canDropSessionInto("sess-1", undefined), false);

  const raw = serializeSessionDragPayload({ sessionId: "sess-1", title: "  第一行\n第二行  " });
  assert.deepEqual(parseSessionDragPayload(raw), {
    sessionId: "sess-1",
    title: "第一行 第二行",
  });
  assert.equal(parseSessionDragPayload(JSON.stringify({ sessionId: "draft-1", title: "x" })), null);
  assert.equal(parseSessionDragPayload("not-json"), null);

  assert.equal(hasSessionDragType({ types: [EIDOS_SESSION_DRAG_MIME] } as unknown as DataTransfer), true);
  assert.equal(hasSessionDragType({ types: ["Files", "text/plain"] } as unknown as DataTransfer), false);
});

void test("active session drag store updates and clears cleanly", () => {
  clearActiveSessionDrag();
  assert.equal(getActiveSessionDrag(), null);

  setActiveSessionDrag({ sessionId: "sess-9", title: "" });
  assert.deepEqual(getActiveSessionDrag(), { sessionId: "sess-9", title: "新任务" });

  setActiveSessionDrag({ sessionId: "draft-2", title: "草稿" });
  assert.equal(getActiveSessionDrag(), null);
});
