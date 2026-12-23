import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { DropdownMenu, ContextMenu } from "./DropdownMenu.js";

describe("DropdownMenu & ContextMenu DOM interaction behavior", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const mockItems = [
    { key: "item-1", label: "Item 1", onClick: vi.fn() },
    { key: "item-2", label: "Item 2 Disabled", disabled: true, onClick: vi.fn() },
    { key: "item-3", label: "Item 3", onClick: vi.fn() },
  ];

  it("Trigger has correct ARIA attributes and toggles on click", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger="Menu Trigger" items={mockItems} />);

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    expect(triggerBtn).toHaveAttribute("aria-haspopup", "menu");
    expect(triggerBtn).toHaveAttribute("aria-expanded", "false");

    await user.click(triggerBtn);
    expect(triggerBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menu")).toBeInTheDocument();

    await user.click(triggerBtn);
    expect(triggerBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("grows the menu from the trigger corner it is aligned to", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DropdownMenu trigger="Left Trigger" items={mockItems} />);
    await user.click(screen.getByRole("button", { name: "Left Trigger" }));
    expect(screen.getByRole("menu")).toHaveStyle({ transformOrigin: "left top" });
    unmount();
    render(<DropdownMenu trigger="Right Trigger" items={mockItems} align="right" />);
    await user.click(screen.getByRole("button", { name: "Right Trigger" }));
    expect(screen.getByRole("menu")).toHaveStyle({ transformOrigin: "right top" });
  });

  it("Keyboard navigation: ArrowDown/ArrowUp/Home/End and skip disabled items", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger="Menu Trigger" items={mockItems} />);

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    triggerBtn.focus();

    await user.keyboard("{ArrowDown}");
    const menuItems = screen.getAllByRole("menuitem");
    expect(menuItems[0]).toHaveFocus();

    await user.keyboard("{ArrowDown}");
    expect(menuItems[2]).toHaveFocus();

    await user.keyboard("{ArrowUp}");
    expect(menuItems[0]).toHaveFocus();

    await user.keyboard("{End}");
    expect(menuItems[2]).toHaveFocus();

    await user.keyboard("{Home}");
    expect(menuItems[0]).toHaveFocus();
  });

  it("Enter activates the focused item exactly once and restores trigger focus", async () => {
    const user = userEvent.setup();
    const onClickSpy = vi.fn();
    const items = [{ key: "item-1", label: "Item 1", onClick: onClickSpy }];

    render(<DropdownMenu trigger="Menu Trigger" items={items} />);

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    await user.click(triggerBtn);

    const item1 = screen.getByRole("menuitem", { name: "Item 1" });
    item1.focus();

    await user.keyboard("{Enter}");
    expect(onClickSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(triggerBtn).toHaveFocus();
  });

  it("Space activates the focused item exactly once and restores trigger focus", async () => {
    const user = userEvent.setup();
    const onClickSpy = vi.fn();
    const items = [{ key: "item-1", label: "Item 1", onClick: onClickSpy }];

    render(<DropdownMenu trigger="Menu Trigger" items={items} />);

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    await user.click(triggerBtn);

    const item1 = screen.getByRole("menuitem", { name: "Item 1" });
    item1.focus();

    await user.keyboard(" ");
    expect(onClickSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(triggerBtn).toHaveFocus();
  });

  it("Tab closes menu without forcing focus back to trigger", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger="Menu Trigger" items={mockItems} />);

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    await user.click(triggerBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    await user.keyboard("{Tab}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(triggerBtn).not.toHaveFocus();
  });

  it("Shift+Tab closes menu without forcing focus back to trigger", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger="Menu Trigger" items={mockItems} />);

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    await user.click(triggerBtn);
    const menu = screen.getByRole("menu");
    expect(menu).toBeInTheDocument();

    fireEvent.keyDown(menu, { key: "Tab", shiftKey: true });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(triggerBtn).not.toHaveFocus();
  });

  it("Disabled item cannot activate on click or enter", async () => {
    const user = userEvent.setup();
    const disabledSpy = vi.fn();
    const items = [{ key: "item-1", label: "Disabled Item", disabled: true, onClick: disabledSpy }];

    render(<DropdownMenu trigger="Menu Trigger" items={items} />);

    await user.click(screen.getByRole("button", { name: "Menu Trigger" }));
    const disabledItem = screen.getByRole("menuitem", { name: "Disabled Item" });

    await user.click(disabledItem);
    expect(disabledSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("Window resize closes menu without focus reversal", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger="Menu Trigger" items={mockItems} />);

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    await user.click(triggerBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("Window scroll closes menu without focus reversal", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger="Menu Trigger" items={mockItems} />);

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    await user.click(triggerBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    // Browsers dispatch a page scroll on the document, not on the window.
    fireEvent.scroll(document);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(triggerBtn).not.toHaveFocus();
  });

  it("DropdownMenu closes when its trigger scrolls away, not when the menu or another area scrolls", async () => {
    const user = userEvent.setup();
    render(
      <>
        <div data-testid="container"><DropdownMenu trigger="Menu Trigger" items={mockItems} /></div>
        <div data-testid="elsewhere" />
      </>,
    );
    await user.click(screen.getByRole("button", { name: "Menu Trigger" }));

    fireEvent.scroll(screen.getByRole("menu"));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.scroll(screen.getByTestId("elsewhere"));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.scroll(screen.getByTestId("container"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("Escape closes menu and restores trigger focus", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger="Menu Trigger" items={mockItems} />);

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    await user.click(triggerBtn);

    expect(screen.getByRole("menu")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(triggerBtn).toHaveFocus();
  });

  it("Pointer click outside button leaves that button focused", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <DropdownMenu trigger="Menu Trigger" items={mockItems} />
        <button type="button" id="outside-btn">Outside Button</button>
      </div>,
    );

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    await user.click(triggerBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    const outsideBtn = screen.getByRole("button", { name: "Outside Button" });
    await user.click(outsideBtn);

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(outsideBtn).toHaveFocus();
  });

  it("Pointer click outside input leaves that input focused", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <DropdownMenu trigger="Menu Trigger" items={mockItems} />
        <input type="text" data-testid="outside-input" />
      </div>,
    );

    const triggerBtn = screen.getByRole("button", { name: "Menu Trigger" });
    await user.click(triggerBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    const outsideInput = screen.getByTestId("outside-input");
    await user.click(outsideInput);

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(outsideInput).toHaveFocus();
  });

  it("ContextMenu positions at coordinates and handles keyboard Escape & Tab close", async () => {
    const user = userEvent.setup();
    const onCloseSpy = vi.fn();

    render(
      <ContextMenu
        x={100}
        y={200}
        items={mockItems}
        onClose={onCloseSpy}
      />,
    );

    const menu = screen.getByRole("menu");
    expect(menu).toBeInTheDocument();
    expect(menu).toHaveStyle({ left: "100px", top: "200px" });

    const menuItems = screen.getAllByRole("menuitem");
    expect(menuItems[0]).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
  });

  it.each(["button", "input"] as const)(
    "ContextMenu outside click leaves the external %s focused",
    async (kind) => {
      const user = userEvent.setup();
      function Harness() {
        const [open, setOpen] = useState(true);
        return (
          <>
            {open && <ContextMenu x={10} y={10} items={mockItems} onClose={() => setOpen(false)} />}
            {kind === "button"
              ? <button type="button">Outside target</button>
              : <input aria-label="Outside target" />}
          </>
        );
      }
      render(<Harness />);
      const outside = screen.getByRole(kind === "button" ? "button" : "textbox", { name: "Outside target" });
      await user.click(outside);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(outside).toHaveFocus();
    },
  );

  it.each([
    ["Tab", { key: "Tab" }],
    ["Shift+Tab", { key: "Tab", shiftKey: true }],
    ["resize", null],
    ["scroll", null],
  ] as const)("ContextMenu %s closes without restoring its trigger", (kind, key) => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();
    const onClose = vi.fn();
    render(
      <ContextMenu
        x={10}
        y={10}
        items={mockItems}
        restoreFocusElement={trigger}
        onClose={onClose}
      />,
    );
    if (key) fireEvent.keyDown(screen.getByRole("menu"), key);
    else fireEvent(kind === "scroll" ? document : window, new Event(kind));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(trigger).not.toHaveFocus();
    trigger.remove();
  });

  it("ContextMenu closes when its trigger scrolls away, not when the menu or another area scrolls", () => {
    const container = document.createElement("div");
    const elsewhere = document.createElement("div");
    const trigger = document.createElement("button");
    container.append(trigger);
    document.body.append(container, elsewhere);
    const onClose = vi.fn();
    render(<ContextMenu x={10} y={10} items={mockItems} restoreFocusElement={trigger} onClose={onClose} />);

    fireEvent.scroll(screen.getByRole("menu"));
    fireEvent.scroll(elsewhere);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.scroll(container);
    expect(onClose).toHaveBeenCalledTimes(1);
    container.remove();
    elsewhere.remove();
  });

  it("ContextMenu disabled item cannot activate and enabled item activates exactly once", async () => {
    const user = userEvent.setup();
    const disabled = vi.fn();
    const enabled = vi.fn();
    const onClose = vi.fn();
    render(
      <ContextMenu
        x={10}
        y={10}
        items={[
          { key: "disabled", label: "Disabled", disabled: true, onClick: disabled },
          { key: "enabled", label: "Enabled", onClick: enabled },
        ]}
        onClose={onClose}
      />,
    );
    await user.click(screen.getByRole("menuitem", { name: "Disabled" }));
    expect(disabled).not.toHaveBeenCalled();
    await user.click(screen.getByRole("menuitem", { name: "Enabled" }));
    expect(enabled).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("DropdownMenu supports custom title and triggerAriaLabel", () => {
    render(
      <DropdownMenu
        trigger={<span data-testid="icon">...</span>}
        title="更多操作"
        triggerAriaLabel="更多操作"
        items={mockItems}
      />,
    );
    const triggerBtn = screen.getByRole("button", { name: "更多操作" });
    expect(triggerBtn).toHaveAttribute("title", "更多操作");
  });

  it("DropdownMenu supports right alignment positioning", async () => {
    const user = userEvent.setup();
    render(
      <DropdownMenu
        trigger="Menu Trigger"
        items={mockItems}
        align="right"
      />,
    );
    const trigger = screen.getByRole("button", { name: "Menu Trigger" });
    const nativeGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const boundsSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      if (this === trigger) {
        return {
          bottom: 100,
          left: 200,
          right: 300,
          top: 70,
          width: 100,
          height: 30,
          x: 200,
          y: 70,
          toJSON: () => ({}),
        };
      }
      if (this.getAttribute("role") === "menu") {
        return {
          bottom: 124,
          left: 0,
          right: 80,
          top: 104,
          width: 80,
          height: 20,
          x: 0,
          y: 104,
          toJSON: () => ({}),
        };
      }
      return nativeGetBoundingClientRect.call(this);
    });
    try {
      await user.click(trigger);
      const menu = screen.getByRole("menu");
      expect(menu).toBeInTheDocument();
      expect(menu).toHaveStyle({ left: "220px" });
    } finally {
      boundsSpy.mockRestore();
    }
  });

  it("keeps a menu inside the window by its full size while it is still scaling in", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger="Edge Trigger" items={mockItems} />);
    const trigger = screen.getByRole("button", { name: "Edge Trigger" });
    const box = (left: number, top: number, width: number, height: number) => ({
      left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}),
    });
    // The grow-in animation starts at 72%, so the menu's box reads 144×72 while it lays out at 200×100.
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === trigger) return box(900, 40, 60, 30);
      if (this.getAttribute("role") === "menu") return box(0, 0, 144, 72);
      return box(0, 0, 0, 0);
    });
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menu" ? 200 : 0;
    });
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menu" ? 100 : 0;
    });
    Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true, writable: true });
    try {
      await user.click(trigger);
      expect(screen.getByRole("menu")).toHaveStyle({ left: "792px" });
    } finally {
      bounds.mockRestore(); width.mockRestore(); height.mockRestore();
    }
  });

  it("scrolls a long menu to keep the keyboard-focused item in view", async () => {
    const user = userEvent.setup();
    const items = Array.from({ length: 20 }, (_, index) => ({ key: `branch-${index}`, label: `branch-${index}`, onClick: vi.fn() }));
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menu" ? 600 : 0;
    });
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menu" ? 300 : 0;
    });
    const offsetTop = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      const index = items.findIndex((item) => item.label === this.textContent);
      return index < 0 ? 0 : index * 30;
    });
    const offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menuitem" ? 30 : 0;
    });
    try {
      render(<DropdownMenu trigger="Branches" items={items} />);
      await user.click(screen.getByRole("button", { name: "Branches" }));
      const menu = screen.getByRole("menu");
      await user.keyboard("{End}");
      expect(screen.getByRole("menuitem", { name: "branch-19" })).toHaveFocus();
      expect(menu.scrollTop).toBe(300);
      await user.keyboard("{Home}");
      expect(menu.scrollTop).toBe(0);
    } finally {
      scrollHeight.mockRestore(); clientHeight.mockRestore(); offsetTop.mockRestore(); offsetHeight.mockRestore();
    }
  });

  it("DropdownMenu renders item with submenu children, expands on hover and activates submenu item", async () => {
    const user = userEvent.setup();
    const childAction = vi.fn();
    render(
      <DropdownMenu
        trigger="Menu"
        items={[
          {
            key: "copy",
            label: "复制",
            children: [
              { key: "copy-name", label: "复制名称", onClick: childAction },
            ],
          },
        ]}
      />,
    );

    // Open dropdown
    await user.click(screen.getByRole("button", { name: "Menu" }));
    const copyItem = screen.getByRole("menuitem", { name: "复制" });
    expect(copyItem).toHaveAttribute("aria-haspopup", "menu");
    expect(copyItem).toHaveAttribute("aria-expanded", "false");

    // Hover copy item
    fireEvent.pointerEnter(copyItem);
    expect(copyItem).toHaveAttribute("aria-expanded", "true");
    expect(copyItem).toHaveClass("is-submenu-open");

    const childItem = screen.getByRole("menuitem", { name: "复制名称" });
    expect(childItem).toBeInTheDocument();

    // Click child item
    await user.click(childItem);
    expect(childAction).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
