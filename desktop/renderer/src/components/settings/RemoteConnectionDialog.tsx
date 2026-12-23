import { useEffect, useId, useRef, type FormEvent } from "react";

import { Button } from "../Button.js";
import { ToastContainer } from "../ToastContainer.js";
import { useDialogFocusLifecycle } from "../useDialogFocusLifecycle.js";
import { t } from "../../../../shared/i18n/index.js";

export interface RemoteConnectionDraft {
  name: string;
  host: string;
  username: string;
  port: string;
  directory: string;
  hostPublicKey: string;
}

export interface RemoteConnectionDialogProps {
  open: boolean;
  draft: RemoteConnectionDraft;
  ready: boolean;
  busy: boolean;
  error?: string | undefined;
  getFallbackFocus?: (() => HTMLElement | null) | undefined;
  onChange: (next: RemoteConnectionDraft) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
}

export function RemoteConnectionDialog({
  open,
  draft,
  ready,
  busy,
  error,
  getFallbackFocus,
  onChange,
  onSubmit,
  onClose,
}: RemoteConnectionDialogProps) {
  const titleId = useId();
  const nameInputId = useId();
  const hostInputId = useId();
  const portInputId = useId();
  const usernameInputId = useId();
  const directoryInputId = useId();
  const publicKeyInputId = useId();

  const dialogRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useDialogFocusLifecycle({ open, initialFocusRef: nameInputRef, getFallbackFocus });

  useEffect(() => {
    if (!open) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busy) {
          onClose();
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, busy, onClose]);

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
      } else if (active === last) {
        event.preventDefault();
        first?.focus();
      }
    }
    window.addEventListener("keydown", handleFocusTrap);
    return () => window.removeEventListener("keydown", handleFocusTrap);
  }, [open]);

  if (!open) return null;

  const disabled = !ready || busy;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
    >
      {error && (
        <ToastContainer
          toasts={[{ id: `remote-connection-dialog-error-${error}`, message: error, type: "error", duration: 4000 }]}
        />
      )}
      <div
        ref={dialogRef}
        className="modal-dialog remote-connection-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="modal-header remote-connection-dialog-header">
          <h3 id={titleId}>{t("新增 SSH 连接")}</h3>
          <button
            type="button"
            className="remote-connection-dialog-close"
            onClick={onClose}
            disabled={busy}
            aria-label={t("关闭")}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <form className="remote-connection-form" onSubmit={onSubmit}>
          <div className="modal-body">
            <div className="remote-connection-form-grid">
              <div className="remote-connection-field">
                <label htmlFor={nameInputId}>{t("名称")}</label>
                <input
                  ref={nameInputRef}
                  id={nameInputId}
                  className="settings-input"
                  type="text"
                  required
                  maxLength={100}
                  disabled={disabled}
                  placeholder={t("例如：GPU 开发机")}
                  autoComplete="off"
                  spellCheck={false}
                  value={draft.name}
                  onChange={(event) => onChange({ ...draft, name: event.target.value })}
                />
              </div>

              <div className="remote-connection-form-row remote-connection-form-row--host-port">
                <div className="remote-connection-field">
                  <label htmlFor={hostInputId}>{t("主机")}</label>
                  <input
                    id={hostInputId}
                    className="settings-input remote-connection-input--mono"
                    type="text"
                    required
                    maxLength={253}
                    disabled={disabled}
                    placeholder="dev.example.com"
                    autoComplete="off"
                    spellCheck={false}
                    value={draft.host}
                    onChange={(event) => onChange({ ...draft, host: event.target.value })}
                  />
                </div>
                <div className="remote-connection-field">
                  <label htmlFor={portInputId}>{t("端口")}</label>
                  <input
                    id={portInputId}
                    className="settings-input remote-connection-input--mono"
                    type="number"
                    required
                    min={1}
                    max={65535}
                    disabled={disabled}
                    autoComplete="off"
                    value={draft.port}
                    onChange={(event) => onChange({ ...draft, port: event.target.value })}
                  />
                </div>
              </div>

              <div className="remote-connection-form-row remote-connection-form-row--user-dir">
                <div className="remote-connection-field">
                  <label htmlFor={usernameInputId}>{t("SSH 用户名")}</label>
                  <input
                    id={usernameInputId}
                    className="settings-input remote-connection-input--mono"
                    type="text"
                    required
                    maxLength={64}
                    disabled={disabled}
                    placeholder="dev"
                    autoComplete="off"
                    spellCheck={false}
                    value={draft.username}
                    onChange={(event) => onChange({ ...draft, username: event.target.value })}
                  />
                </div>
                <div className="remote-connection-field">
                  <label htmlFor={directoryInputId}>{t("远端起始目录")}</label>
                  <input
                    id={directoryInputId}
                    className="settings-input remote-connection-input--mono"
                    type="text"
                    required
                    maxLength={1024}
                    disabled={disabled}
                    placeholder="/home/dev/project"
                    autoComplete="off"
                    spellCheck={false}
                    value={draft.directory}
                    onChange={(event) => onChange({ ...draft, directory: event.target.value })}
                  />
                </div>
              </div>

              <div className="remote-connection-field">
                <label htmlFor={publicKeyInputId}>{t("主机公钥")}</label>
                <textarea
                  id={publicKeyInputId}
                  className="settings-input remote-connection-input--mono"
                  rows={3}
                  required
                  maxLength={8192}
                  disabled={disabled}
                  spellCheck={false}
                  placeholder="ssh-ed25519 …"
                  value={draft.hostPublicKey}
                  onChange={(event) => onChange({ ...draft, hostPublicKey: event.target.value })}
                />
              </div>

              <p className="remote-connection-footnote">
                {t("请从管理员或可信终端取得主机公钥，并在本机 SSH Agent 中加载登录密钥。")}
              </p>
            </div>
          </div>

          <div className="modal-footer">
            <Button variant="ghost" size="small" disabled={busy} onClick={onClose}>
              {t("取消")}
            </Button>
            <Button variant="primary" size="small" type="submit" disabled={!ready} loading={busy}>
              {t("保存")}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
