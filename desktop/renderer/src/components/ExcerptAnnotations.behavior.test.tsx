import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import type { EidosRuntimeAPI } from "../contracts.js";
import type { InputPrepareRequest, InputReference } from "../../../shared/input-context.js";
import { AssistantAnnotationOverlay } from "./ExcerptAnnotations.js";
import { normalizeClientRects } from "../excerpt-dom.js";
import { InputContextProvider, InputReferenceCards } from "./InputContext.js";

const runtimeDescriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");
const rangeGetClientRectsDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");

function makeDigest(seed: string): string {
  return seed.repeat(64).slice(0, 64);
}

describe("ExcerptAnnotations behavior", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.getSelection()?.removeAllRanges();
    Range.prototype.getClientRects = function mockedClientRects() {
      const text = this.toString();
      if (!text) return ([] as unknown as DOMRectList);
      return ([
        {
          left: 40,
          top: 80,
          right: 40 + Math.max(24, text.length * 10),
          bottom: 102,
          width: Math.max(24, text.length * 10),
          height: 22,
          x: 40,
          y: 80,
          toJSON: () => ({}),
        } as DOMRect,
      ] as unknown as DOMRectList);
    };
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    if (rangeGetClientRectsDescriptor) {
      Object.defineProperty(Range.prototype, "getClientRects", rangeGetClientRectsDescriptor);
    } else {
      delete (Range.prototype as Partial<Range>).getClientRects;
    }
    if (runtimeDescriptor) Object.defineProperty(window, "eidosRuntime", runtimeDescriptor);
    else delete (window as Partial<Window>).eidosRuntime;
  });

  function setupHarness({ enabled = true }: { enabled?: boolean } = {}) {
    let seq = 1;
    const stored = new Map<string, { reference: InputReference; text: string; comment?: string }>();
    const prepareInput = vi.fn().mockImplementation(async (request: InputPrepareRequest) => {
      const id = makeDigest(String(seq++));
      const reference: InputReference = {
        id,
        kind: "excerpt",
        label: request.label || "选中内容",
        source: request.source,
        sha256: makeDigest("f"),
        status: "content",
        size: (request.text ?? "").length,
      };
      stored.set(id, {
        reference,
        text: request.text ?? "",
        ...(request.comment ? { comment: request.comment } : {}),
      });
      return reference;
    });
    const readInput = vi.fn().mockImplementation(async (id: string) => {
      const entry = stored.get(id);
      if (!entry) throw new Error("not found");
      return entry;
    });

    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      writable: true,
      value: {
        prepareInput,
        readInput,
        onInputQuote: vi.fn().mockReturnValue(vi.fn()),
        showItemInFolder: vi.fn(),
      } as unknown as EidosRuntimeAPI,
    });

    function Harness() {
      const [refs, setRefs] = useState<InputReference[]>([]);

      return (
        <InputContextProvider
          sessionId="session-1"
          workspaceRoot="/workspace"
          ready
          currentReferences={refs}
          onAdd={(_sid, reference) => {
            setRefs((prev) => [...prev, reference]);
          }}
          onReplace={(_sid, oldId, nextReference) => {
            setRefs((prev) => prev.map((item) => (item.id === oldId ? nextReference : item)));
          }}
          onSettings={vi.fn()}
        >
          <div className="workspace">
            <AssistantAnnotationOverlay itemId="item-1" enabled={enabled}>
              <p>沿着 Claw 和多智能体的实际调用链找出可复用的模块。</p>
            </AssistantAnnotationOverlay>
            <InputReferenceCards
              references={refs}
              variant="composer"
              placement="shelf"
              onRemove={(id) => setRefs((prev) => prev.filter((item) => item.id !== id))}
              onReplace={(oldId, nextReference) => {
                setRefs((prev) => prev.map((item) => (item.id === oldId ? nextReference : item)));
              }}
            />
          </div>
        </InputContextProvider>
      );
    }

    const rendered = render(<Harness />);
    return { ...rendered, prepareInput, readInput };
  }

  function selectTextInParagraph(targetText: string) {
    const p = document.querySelector(".assistant-prose-host p")!;
    const textNode = p.firstChild as Text;
    const start = textNode.nodeValue!.indexOf(targetText);
    expect(start).toBeGreaterThanOrEqual(0);
    const range = document.createRange();
    range.setStart(textNode, start);
    range.setEnd(textNode, start + targetText.length);
    range.getClientRects = () => ([
      { left: 40, top: 80, right: 180, bottom: 102, width: 140, height: 22, x: 40, y: 80, toJSON: () => ({}) } as DOMRect,
    ] as unknown as DOMRectList);
    range.getBoundingClientRect = () => (
      { left: 40, top: 80, right: 180, bottom: 102, width: 140, height: 22, x: 40, y: 80, toJSON: () => ({}) } as DOMRect
    );
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return p;
  }

  it("shows pure-text 添加到对话 trigger, opens Fig 1 comment pill, saves comment, and supports Fig 2 inspect/edit/delete", async () => {
    const { container, prepareInput } = setupHarness({ enabled: true });

    const p = selectTextInParagraph("智能体的实际调用");
    fireEvent.mouseUp(p, { button: 0 });

    const triggerBtn = await screen.findByRole("button", { name: "添加到对话" });
    // Pure text trigger: no SVG icon inside
    expect(triggerBtn.querySelector("svg")).toBeNull();

    fireEvent.click(triggerBtn);

    await waitFor(() => {
      expect(prepareInput).toHaveBeenCalledWith(expect.objectContaining({
        kind: "excerpt",
        text: "智能体的实际调用",
      }));
    });

    // Fig 1 pill comment popover appears immediately (no voice icon, Eidos Checkmark confirm)
    const commentDialog = await screen.findByRole("dialog", { name: "添加批注评论" });
    await waitFor(() => {
      expect(container.querySelectorAll(".annot-rect")).toHaveLength(1);
      expect(container.querySelector(".annot-bubble-badge")?.textContent).toBe("1");
    });
    const commentInput = screen.getByPlaceholderText("添加可选评论...");
    const confirmBtn = screen.getByRole("button", { name: "确认批注" });
    expect(confirmBtn).toHaveClass("is-optional");
    expect(commentDialog.querySelectorAll("button")).toHaveLength(1);

    fireEvent.change(commentInput, { target: { value: "重点核对这一段" } });
    expect(confirmBtn).toHaveClass("is-ready");

    fireEvent.keyDown(commentInput, { key: "Enter" });

    await waitFor(() => {
      expect(prepareInput).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "excerpt",
        text: "智能体的实际调用",
        comment: "重点核对这一段",
      }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "添加批注评论" })).not.toBeInTheDocument();
    });
    // Idle state: keep badge, hide prose highlight background
    await waitFor(() => {
      expect(container.querySelectorAll(".annot-rect")).toHaveLength(0);
      expect(container.querySelector(".annot-bubble-badge")?.textContent).toBe("1");
    });

    // Clicking the floating badge opens Fig 1 again and lights up highlight
    fireEvent.click(container.querySelector(".annot-bubble-badge")!);
    const reopenedFig1 = await screen.findByRole("dialog", { name: "添加批注评论" });
    await waitFor(() => {
      expect(container.querySelectorAll(".annot-rect")).toHaveLength(1);
    });
    fireEvent.keyDown(reopenedFig1.querySelector("textarea")!, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "添加批注评论" })).not.toBeInTheDocument();
      expect(container.querySelectorAll(".annot-rect")).toHaveLength(0);
    });

    // Composer strip displays uniform chip with soft green badge "1" and comment dot
    const chipNum = container.querySelector(".excerpt-chip .excerpt-soft-num");
    expect(chipNum?.textContent).toBe("1");
    expect(container.querySelector(".excerpt-chip__comment-dot")).not.toBeNull();

    // Clicking the composer chip opens Fig 2 inspector popover and shows highlight
    const chipMain = container.querySelector<HTMLButtonElement>(".excerpt-chip__main");
    expect(chipMain).not.toBeNull();
    fireEvent.click(chipMain!);
    const inspector = await screen.findByRole("dialog", { name: "智能体的实际调用" });
    expect(inspector).toHaveTextContent("所选文本：");
    expect(inspector).toHaveTextContent("用户评论：");
    expect(inspector).toHaveTextContent("重点核对这一段");
    await waitFor(() => {
      expect(container.querySelectorAll(".annot-rect")).toHaveLength(1);
    });

    // Inline edit via MenuIcons.tsx EditIcon button
    fireEvent.click(screen.getByRole("button", { name: "编辑评论" }));
    const editBox = screen.getByPlaceholderText("输入对这段内容的批注说明...");
    fireEvent.change(editBox, { target: { value: "更新后的批注" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "智能体的实际调用" })).toHaveTextContent("更新后的批注");
    });

    // Delete via MenuIcons.tsx TrashIcon button
    fireEvent.click(screen.getByRole("button", { name: "删除引用" }));
    await waitFor(() => {
      expect(container.querySelector(".excerpt-chip")).toBeNull();
    });
  });

  it("keeps the excerpt quote when Fig 1 comment is left empty and confirmed", async () => {
    const { container } = setupHarness({ enabled: true });

    const p = selectTextInParagraph("Claw");
    fireEvent.mouseUp(p, { button: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "添加到对话" }));

    await screen.findByRole("dialog", { name: "添加批注评论" });
    fireEvent.click(screen.getByRole("button", { name: "确认批注" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "添加批注评论" })).not.toBeInTheDocument();
    });
    expect(container.querySelector(".excerpt-chip__label")?.textContent).toBe("Claw");
    expect(container.querySelector(".excerpt-chip__comment-dot")).toBeNull();
  });

  it("does not show selection trigger when assistant message is still streaming", () => {
    setupHarness({ enabled: false });

    const p = selectTextInParagraph("智能体的实际调用");
    fireEvent.mouseUp(p, { button: 0 });

    expect(screen.queryByRole("button", { name: "添加到对话" })).not.toBeInTheDocument();
  });

  it("collects text-slice rects across multi-block selections without outer block wrappers", () => {
    const host = document.createElement("div");
    host.innerHTML = "<h3>浏览器 (17 个)</h3><ul><li>打开与导航：<code>browser_navigate</code>、</li></ul>";
    document.body.appendChild(host);
    const h3Text = host.querySelector("h3")!.firstChild as Text;
    const liText = host.querySelector("li")!.firstChild as Text;
    const codeText = host.querySelector("code")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(h3Text, 0);
    range.setEnd(codeText, codeText.length);

    Range.prototype.getClientRects = function mockedPerSlice() {
      const s = this.toString();
      if (this.startContainer === h3Text && this.endContainer === h3Text) {
        return [{ left: 20, top: 10, right: 110, bottom: 32, width: 90, height: 22, x: 20, y: 10, toJSON: () => ({}) } as DOMRect] as unknown as DOMRectList;
      }
      if (this.startContainer === liText) {
        return [{ left: 36, top: 44, right: 108, bottom: 64, width: 72, height: 20, x: 36, y: 44, toJSON: () => ({}) } as DOMRect] as unknown as DOMRectList;
      }
      if (this.startContainer === codeText) {
        return [{ left: 108, top: 44, right: 228, bottom: 64, width: 120, height: 20, x: 108, y: 44, toJSON: () => ({}) } as DOMRect] as unknown as DOMRectList;
      }
      // Outer wrapper rects that Chromium would emit if not sliced by text node:
      return [
        { left: 20, top: 10, right: 640, bottom: 32, width: 620, height: 22, x: 20, y: 10, toJSON: () => ({}) } as DOMRect,
        { left: 36, top: 44, right: 640, bottom: 68, width: 604, height: 24, x: 36, y: 44, toJSON: () => ({}) } as DOMRect,
      ].filter(() => s.length > 0) as unknown as DOMRectList;
    };

    const stageRect = {
      left: 0,
      top: 0,
      right: 700,
      bottom: 300,
      width: 700,
      height: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
    const rects = normalizeClientRects(range, stageRect);
    host.remove();

    expect(rects).toHaveLength(2);
    expect(rects[0]?.right).toBe(110);
    expect(rects[1]?.left).toBe(36);
    expect(rects[1]?.right).toBe(228);
  });
});
