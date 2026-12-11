import { useLayoutEffect, type RefObject } from "react";

/** Distance from a grown panel's outer edge to the copy of its chip inside it: 0.5px border plus 5px padding. */
export const CAPSULE_GROW_INSET = 5.5;

/**
 * Composer chips open their menus by growing: the panel starts as the chip's own outline and expands to its
 * full size, while the rest of its content fades in. The panel carries a copy of the chip at the edge where
 * the chip sits, so chip and menu read as one piece of glass. Runs once per opening, after the panel is placed.
 */
export function useCapsuleGrow(
  active: boolean,
  panelRef: RefObject<HTMLElement | null>,
  triggerRef: RefObject<HTMLElement | null>,
  edge: "top" | "bottom",
): void {
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const trigger = triggerRef.current;
    if (!active || !panel || !trigger || typeof panel.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const from = trigger.getBoundingClientRect();
    const to = panel.getBoundingClientRect();
    const start = `inset(${from.top - to.top}px ${to.right - from.right}px ${to.bottom - from.bottom}px ${from.left - to.left}px round ${from.height / 2}px)`;
    // Ends a little outside the panel so its shadow is not cut while the clip lets go.
    panel.animate([{ clipPath: start }, { clipPath: "inset(-32px round 46px)" }], {
      duration: 360,
      easing: "cubic-bezier(0.3, 1.2, 0.5, 1)",
    });
    panel.querySelectorAll<HTMLElement>(":scope > :not([data-capsule-echo])").forEach((element) => {
      element.animate(
        [{ opacity: 0, transform: `translateY(${edge === "bottom" ? 6 : -6}px)` }, { opacity: 1, transform: "none" }],
        { duration: 220, delay: 70, easing: "ease-out", fill: "backwards" },
      );
    });
  // Only the opening matters; the chip and panel refs are stable.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
}
