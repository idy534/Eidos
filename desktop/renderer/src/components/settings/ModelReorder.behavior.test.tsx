import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { EidosRuntimeAPI, ModelListResult, ModelOption, ModelPresetsResult } from "../../contracts.js";
import { ModelSettings } from "./ModelSettings.js";
import { reorderModelIds } from "./useModelListReorder.js";

const presets: ModelPresetsResult = {
  providers: [{
    id: "deepseek",
    name: "深度求索 / DeepSeek",
    models: [{
      id: "deepseek-flash",
      name: "DeepSeek-V4.1 Flash",
      url: "https://api.deepseek.com/chat/completions",
      supportsToolCall: true,
      supportsImages: false,
      supportsReasoning: true,
    }],
  }],
};

const threeModels: ModelOption[] = [
  {
    id: "deepseek-flash",
    name: "DeepSeek-V4.1 Flash",
    vendor: "DeepSeek",
    provider: "deepseek",
    url: "https://api.deepseek.com/chat/completions",
    supportsToolCall: true,
    supportsImages: false,
    supportsReasoning: true,
  },
  {
    id: "kimi-k3",
    name: "Kimi K3",
    vendor: "Kimi",
    provider: "kimi",
    url: "https://api.moonshot.cn/v1/chat/completions",
    supportsToolCall: true,
    supportsImages: true,
    supportsReasoning: true,
  },
  {
    id: "glm-5.4",
    name: "GLM 5.4",
    vendor: "Zhipu",
    provider: "zhipu",
    url: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    supportsToolCall: true,
    supportsImages: true,
    supportsReasoning: true,
  },
];

const originalRuntime = Object.getOwnPropertyDescriptor(window, "eidosRuntime");

function setup(
  models: ModelOption[] = threeModels,
  reorderModels = vi.fn().mockResolvedValue({ models, defaultModelId: models[0]?.id ?? null }),
  { modelLoading = false }: { modelLoading?: boolean } = {},
) {
  const onModelsChanged = vi.fn().mockResolvedValue(undefined);
  const onShowToast = vi.fn();
  window.eidosRuntime = {
    listModelPresets: vi.fn().mockResolvedValue(presets),
    reorderModels,
  } as unknown as EidosRuntimeAPI;

  const modelList: ModelListResult = {
    models,
    defaultModelId: models[0]?.id ?? null,
  };
  const view = render(
    <ModelSettings
      storageHealthReady
      modelList={modelList}
      modelLoading={modelLoading}
      onModelsChanged={onModelsChanged}
      onShowToast={onShowToast}
    />,
  );
  return { view, reorderModels, onModelsChanged, onShowToast };
}

function mockRowGeometry(list: HTMLElement) {
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue({
    top: 100,
    bottom: 256,
    left: 20,
    right: 620,
    width: 600,
    height: 156,
    x: 20,
    y: 100,
    toJSON: () => ({}),
  } as DOMRect);

  const rows = Array.from(list.querySelectorAll<HTMLLIElement>(".saved-model-row"));
  rows.forEach((row, index) => {
    const top = 100 + index * 52;
    Object.defineProperty(row, "offsetTop", { configurable: true, value: index * 52 });
    Object.defineProperty(row, "offsetHeight", { configurable: true, value: 52 });
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
      top,
      bottom: top + 52,
      left: 20,
      right: 620,
      width: 600,
      height: 52,
      x: 20,
      y: top,
      toJSON: () => ({}),
    } as DOMRect);
  });
  return rows;
}

describe("ModelSettings reordering", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.classList.remove("is-model-reordering");
    if (originalRuntime) Object.defineProperty(window, "eidosRuntime", originalRuntime);
    else delete (window as Partial<Window>).eidosRuntime;
  });

  it("computes reordered ID arrays accurately for forward, backward, and no-op drops", () => {
    const ids = ["a", "b", "c", "d"];
    expect(reorderModelIds(ids, 0, 2)).toEqual(["b", "a", "c", "d"]);
    expect(reorderModelIds(ids, 0, 4)).toEqual(["b", "c", "d", "a"]);
    expect(reorderModelIds(ids, 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(reorderModelIds(ids, 3, 2)).toEqual(["a", "b", "d", "c"]);
    expect(reorderModelIds(ids, 1, 1)).toEqual(["a", "b", "c", "d"]);
    expect(reorderModelIds(ids, 1, 2)).toEqual(["a", "b", "c", "d"]);
  });

  it("reorders models via direct whole-row pointer drag and ignores action buttons", async () => {
    const { reorderModels, onModelsChanged, onShowToast } = setup();
    const list = await screen.findByRole("list", { name: "已保存模型" });
    const rows = mockRowGeometry(list);

    // Clicking an action button must not initiate a drag
    const editBtn = screen.getByRole("button", { name: "编辑 DeepSeek-V4.1 Flash" });
    fireEvent.pointerDown(editBtn, { pointerId: 1, pointerType: "mouse", button: 0, clientY: 120 });
    fireEvent.pointerMove(document, { pointerId: 1, clientY: 240 });
    fireEvent.pointerUp(document, { pointerId: 1, clientY: 240 });
    expect(reorderModels).not.toHaveBeenCalled();

    // Drag first row down past the third row midpoint
    fireEvent.pointerDown(rows[0]!, { pointerId: 2, pointerType: "mouse", button: 0, clientY: 120 });
    fireEvent.pointerMove(document, { pointerId: 2, clientY: 250 });
    expect(rows[0]!.dataset.dragging).toBe("true");
    expect(list.dataset.drop).toBe("true");
    fireEvent.pointerUp(document, { pointerId: 2, clientY: 250 });

    await waitFor(() => {
      expect(reorderModels).toHaveBeenCalledWith(["kimi-k3", "glm-5.4", "deepseek-flash"]);
    });
    expect(onModelsChanged).toHaveBeenCalledTimes(1);
    expect(onShowToast).toHaveBeenCalledWith("模型顺序已保存", "success");
    expect(list.dataset.drop).toBeUndefined();
  });

  it("cancels pointer drag on Escape without saving", async () => {
    const { reorderModels } = setup();
    const list = await screen.findByRole("list", { name: "已保存模型" });
    const rows = mockRowGeometry(list);

    fireEvent.pointerDown(rows[0]!, { pointerId: 3, pointerType: "mouse", button: 0, clientY: 120 });
    fireEvent.pointerMove(document, { pointerId: 3, clientY: 240 });
    expect(rows[0]!.dataset.dragging).toBe("true");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(rows[0]!.dataset.dragging).toBeUndefined();
    expect(list.dataset.drop).toBeUndefined();
    expect(reorderModels).not.toHaveBeenCalled();
  });

  it("supports keyboard grab-move-drop and Escape cancel", async () => {
    const { reorderModels, onModelsChanged } = setup();
    const list = await screen.findByRole("list", { name: "已保存模型" });
    const firstRow = list.querySelectorAll<HTMLLIElement>(".saved-model-row")[0]!;

    // Cancel flow: Space -> ArrowDown -> Escape
    firstRow.focus();
    fireEvent.keyDown(firstRow, { key: " " });
    expect(firstRow.dataset.grabbed).toBe("true");
    fireEvent.keyDown(firstRow, { key: "ArrowDown" });
    fireEvent.keyDown(firstRow, { key: "Escape" });
    expect(firstRow.dataset.grabbed).toBeUndefined();
    expect(reorderModels).not.toHaveBeenCalled();

    // Commit flow: Space -> ArrowDown -> ArrowDown -> Space
    fireEvent.keyDown(firstRow, { key: " " });
    fireEvent.keyDown(firstRow, { key: "ArrowDown" });
    fireEvent.keyDown(firstRow, { key: "ArrowDown" });
    fireEvent.keyDown(firstRow, { key: " " });

    await waitFor(() => {
      expect(reorderModels).toHaveBeenCalledWith(["kimi-k3", "glm-5.4", "deepseek-flash"]);
    });
    expect(onModelsChanged).toHaveBeenCalledTimes(1);
  });

  it("rolls back optimistic order and shows an error toast when saving fails", async () => {
    const failingReorder = vi.fn().mockRejectedValue(new Error("read-only"));
    const { onShowToast } = setup(threeModels, failingReorder);
    const list = await screen.findByRole("list", { name: "已保存模型" });
    const firstRow = list.querySelectorAll<HTMLLIElement>(".saved-model-row")[0]!;

    firstRow.focus();
    fireEvent.keyDown(firstRow, { key: " " });
    fireEvent.keyDown(firstRow, { key: "ArrowDown" });
    fireEvent.keyDown(firstRow, { key: " " });

    await waitFor(() => {
      expect(onShowToast).toHaveBeenCalledWith("模型顺序保存失败，请稍后重试。", "error");
    });

    const renderedNames = Array.from(list.querySelectorAll(".saved-model-copy strong")).map((el) => el.textContent);
    expect(renderedNames).toEqual(["DeepSeek-V4.1 Flash", "Kimi K3", "GLM 5.4"]);
  });

  it("keeps Escape that cancels a pointer drag away from page-level handlers", async () => {
    setup();
    const list = await screen.findByRole("list", { name: "已保存模型" });
    const rows = mockRowGeometry(list);
    const pageEscape = vi.fn();
    window.addEventListener("keydown", pageEscape);
    try {
      fireEvent.pointerDown(rows[0]!, { pointerId: 7, pointerType: "mouse", button: 0, clientY: 120 });
      fireEvent.pointerMove(document, { pointerId: 7, clientY: 240 });
      fireEvent.keyDown(document, { key: "Escape" });
      expect(rows[0]!.dataset.dragging).toBeUndefined();
      expect(pageEscape).not.toHaveBeenCalled();

      // Without a drag in progress Escape still reaches the page.
      fireEvent.keyDown(document, { key: "Escape" });
      expect(pageEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", pageEscape);
    }
  });

  it("recomputes the drop target when the list scrolls under a stationary pointer", async () => {
    const { reorderModels } = setup();
    const list = await screen.findByRole("list", { name: "已保存模型" });
    const rows = mockRowGeometry(list);

    fireEvent.pointerDown(rows[0]!, { pointerId: 8, pointerType: "mouse", button: 0, clientY: 120 });
    fireEvent.pointerMove(document, { pointerId: 8, clientY: 140 });
    expect(list.dataset.drop).toBeUndefined();

    // The settings column scrolls 100px; the pointer is now over the last row.
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({
      top: 0, bottom: 156, left: 20, right: 620, width: 600, height: 156, x: 20, y: 0, toJSON: () => ({}),
    } as DOMRect);
    fireEvent.scroll(list);
    expect(list.dataset.drop).toBe("true");
    fireEvent.pointerUp(document, { pointerId: 8, clientY: 140 });

    await waitFor(() => {
      expect(reorderModels).toHaveBeenCalledWith(["kimi-k3", "glm-5.4", "deepseek-flash"]);
    });
  });

  it("keeps the dropped row focusable while the new order is saving", async () => {
    const pendingReorder = vi.fn().mockReturnValue(new Promise(() => {}));
    setup(threeModels, pendingReorder);
    const list = await screen.findByRole("list", { name: "已保存模型" });
    const firstRow = list.querySelectorAll<HTMLLIElement>(".saved-model-row")[0]!;

    firstRow.focus();
    fireEvent.keyDown(firstRow, { key: " " });
    fireEvent.keyDown(firstRow, { key: "ArrowDown" });
    fireEvent.keyDown(firstRow, { key: " " });

    await waitFor(() => expect(pendingReorder).toHaveBeenCalled());
    expect(firstRow.dataset.reorderable).toBeUndefined();
    expect(firstRow.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(firstRow);
  });

  it("keeps saved models on screen while the list reloads", async () => {
    setup(threeModels, undefined, { modelLoading: true });
    const list = await screen.findByRole("list", { name: "已保存模型" });
    expect(list.querySelectorAll(".saved-model-row")).toHaveLength(3);
    expect(screen.queryByText("正在加载模型…")).toBeNull();
  });

  it("does not mark a single-model list as reorderable", async () => {
    setup([threeModels[0]!]);
    const list = await screen.findByRole("list", { name: "已保存模型" });
    const row = list.querySelector<HTMLLIElement>(".saved-model-row")!;
    expect(row.dataset.reorderable).toBeUndefined();
    expect(row.hasAttribute("tabindex")).toBe(false);
  });
});
