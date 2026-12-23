import React, { useEffect, useRef } from "react";

import { Button } from "../Button.js";
import { ToastContainer } from "../ToastContainer.js";
import { useDialogFocusLifecycle } from "../useDialogFocusLifecycle.js";
import { t } from "../../../../shared/i18n/index.js";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** If true, renders confirm button with danger variant and focuses cancel by default. */
  isDestructive?: boolean;
  initialFocus?: "cancel" | "confirm";
  className?: string;
  busy?: boolean;
  error?: string | undefined;
  getFallbackFocus?: (() => HTMLElement | null) | undefined;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Accessible confirm dialog.
 *
 * Keyboard behaviour:
 * - Opens focused on Cancel (if destructive) or Confirm otherwise.
 * - Tab/Shift+Tab cycle only within the dialog (focus trap).
 * - Escape calls onCancel.
 * - Backdrop click calls onCancel (but not for destructive dialogs — they
 *   require explicit button interaction to prevent accidental dismiss).
 * - Closes focus back to the element that triggered the dialog.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = t("确认"),
  cancelLabel = t("取消"),
  isDestructive = false,
  initialFocus = isDestructive ? "cancel" : "confirm",
  className,
  busy = false,
  error,
  getFallbackFocus,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const initialFocusRef = initialFocus === "cancel" ? cancelBtnRef : confirmBtnRef;
  useDialogFocusLifecycle({ open, initialFocusRef, getFallbackFocus });

  // Escape key closes the dialog when not busy
  useEffect(() => {
    if (!open) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busy) {
          onCancel();
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, busy, onCancel]);

  // Focus trap: keep Tab cycles inside the dialog
  useEffect(() => {
    if (!open) return;
    function handleFocusTrap(event: KeyboardEvent) {
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;

      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          "button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      );
      if (focusable.length === 0) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first) {
          event.preventDefault();
          last?.focus();
        }
      } else {
        if (active === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    }
    window.addEventListener("keydown", handleFocusTrap);
    return () => window.removeEventListener("keydown", handleFocusTrap);
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      // Destructive or busy dialogs don't close on backdrop click to prevent accidents
      onClick={isDestructive || busy ? undefined : onCancel}
      aria-hidden={!open}
    >
      {error && (
        <ToastContainer
          toasts={[{ id: `confirm-dialog-error-${error}`, message: error, type: "error", duration: 5000 }]}
        />
      )}
      <div
        ref={dialogRef}
        className={className ? `modal-dialog ${className}` : "modal-dialog"}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-desc"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 id="confirm-dialog-title">{title}</h3>
        </div>
        <div id="confirm-dialog-desc" className="modal-body">
          {typeof description === "string" ? <p>{description}</p> : description}
        </div>
        <div className="modal-footer">
          <Button
            ref={cancelBtnRef}
            variant="ghost"
            size="medium"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            ref={confirmBtnRef}
            variant={isDestructive ? "danger" : "primary"}
            size="medium"
            disabled={busy}
            loading={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
