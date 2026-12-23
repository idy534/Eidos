import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CUSTOM_MODEL_ICON_OPTIONS, ProviderLogo, type CustomModelIcon } from "../ProviderLogo.js";
import { t } from "../../../../shared/i18n/index.js";

interface Props {
  value: CustomModelIcon | null;
  disabled: boolean;
  onChange: (value: CustomModelIcon | null) => void;
}

const POPOVER_WIDTH = 318;
const POPOVER_HEIGHT = 262;
const VIEWPORT_MARGIN = 8;

export function CustomModelIconPicker({ value, disabled, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const measuredWidth = popoverRef.current?.offsetWidth || POPOVER_WIDTH;
    const measuredHeight = popoverRef.current?.offsetHeight || POPOVER_HEIGHT;
    const spaceBelow = window.innerHeight - rect.bottom;
    const top = spaceBelow >= measuredHeight + 12 || rect.top < measuredHeight + 12
      ? Math.min(rect.bottom + 6, Math.max(VIEWPORT_MARGIN, window.innerHeight - measuredHeight - VIEWPORT_MARGIN))
      : Math.max(VIEWPORT_MARGIN, rect.top - measuredHeight - 6);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, rect.left), Math.max(VIEWPORT_MARGIN, window.innerWidth - measuredWidth - VIEWPORT_MARGIN));
    setPosition({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const activeTile = popoverRef.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    activeTile?.focus({ preventScroll: true });

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (event.key === "Tab") {
        if (popoverRef.current?.contains(document.activeElement)) {
          triggerRef.current?.focus();
        }
        setOpen(false);
      }
    };

    const handleReposition = () => updatePosition();

    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  const handleGridKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const current = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>(".custom-model-icon-tile");
    if (!current) return;
    const index = Number(current.dataset.index);
    const count = CUSTOM_MODEL_ICON_OPTIONS.length;
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % count;
    else if (event.key === "ArrowLeft") next = (index - 1 + count) % count;
    else if (event.key === "ArrowDown") next = (index + 4) % count;
    else if (event.key === "ArrowUp") next = (index - 4 + count) % count;
    if (next >= 0) {
      event.preventDefault();
      popoverRef.current?.querySelector<HTMLButtonElement>(`[data-index="${next}"]`)?.focus();
    }
  };

  return (
    <div className="custom-model-icon-field">
      <span>{t("图标")}</span>
      <button
        ref={triggerRef}
        type="button"
        className="custom-model-icon-trigger"
        aria-label={t("选择模型图标")}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ProviderLogo provider="custom" icon={value} className="custom-model-icon-trigger__logo" />
        <svg className="custom-model-icon-trigger__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m7 9 5-5 5 5M7 15l5 5 5-5" />
        </svg>
      </button>
      {open && createPortal(
        <div
          ref={popoverRef}
          className="custom-model-icon-popover"
          role="group"
          aria-label={t("选择模型厂商图标")}
          style={{ top: `${position.top}px`, left: `${position.left}px` }}
        >
          <div className="custom-model-icon-grid" onKeyDown={handleGridKeyDown}>
            {CUSTOM_MODEL_ICON_OPTIONS.map((option, index) => (
              <button
                key={option.id ?? "default"}
                type="button"
                className="custom-model-icon-tile"
                aria-pressed={(value ?? null) === option.id}
                data-index={index}
                disabled={disabled}
                onClick={() => {
                  onChange(option.id);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                <span className="custom-model-icon-tile__glyph" aria-hidden="true">
                  <ProviderLogo provider="custom" icon={option.id} className="custom-model-icon-tile__logo" />
                </span>
                <span className="custom-model-icon-tile__label">{option.label}</span>
              </button>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
