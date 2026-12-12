import { useLayoutEffect, type RefObject } from "react";

/** How far a grown panel reaches past the chip it covers on each side: 0.5px border plus 5px padding. */
export const CAPSULE_GROW_INSET = 5.5;

/** The grow animation's length; the panel ignores the pointer until it has finished. */
const GROW_MS = 360;

/**
 * Composer chips open their menus by growing: the panel starts as the chip's own outline and expands to its
 * full size over the chip, while its content fades in. The chosen item is marked in the menu, so the panel
 * carries no copy of the chip. Runs once per opening, after the panel is placed.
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
    // The panel now covers the chip. A quick second click on the chip (a double click) would otherwise land
    // on whichever item sits there; while the panel grows it lets that click through to the chip, which
    // folds the menu again.
    panel.style.pointerEvents = "none";
    const release = window.setTimeout(() => { panel.style.pointerEvents = ""; }, GROW_MS);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return () => window.clearTimeout(release);
    const from = trigger.getBoundingClientRect();
    const to = panel.getBoundingClientRect();
    const start = `inset(${from.top - to.top}px ${to.right - from.right}px ${to.bottom - from.bottom}px ${from.left - to.left}px round ${from.height / 2}px)`;
    // Ends a little outside the panel so its shadow is not cut while the clip lets go.
    panel.animate([{ clipPath: start }, { clipPath: "inset(-32px round 46px)" }], {
      duration: GROW_MS,
      easing: "cubic-bezier(0.3, 1.2, 0.5, 1)",
    });
    panel.querySelectorAll<HTMLElement>(":scope > *").forEach((element) => {
      element.animate(
        [{ opacity: 0, transform: `translateY(${edge === "bottom" ? 6 : -6}px)` }, { opacity: 1, transform: "none" }],
        { duration: 220, delay: 70, easing: "ease-out", fill: "backwards" },
      );
    });
    return () => window.clearTimeout(release);
  // Only the opening matters; the chip and panel refs are stable.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
}
