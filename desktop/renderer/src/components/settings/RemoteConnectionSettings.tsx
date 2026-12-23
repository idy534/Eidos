import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import type { RemoteConnectionTarget } from "../../../../shared/remote-connections.js";
import { userFacingError } from "../../session-state.js";
import { Button } from "../Button.js";
import { FieldError } from "../FieldError.js";
import { ToastContainer, type ToastItem, type ToastType } from "../ToastContainer.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { RemoteConnectionDialog, type RemoteConnectionDraft } from "./RemoteConnectionDialog.js";
import { RemoteConnectionsSettingsIcon } from "./SettingsIcons.js";
import { t } from "../../../../shared/i18n/index.js";

const EMPTY_CONNECTION: RemoteConnectionDraft = {
  name: "",
  host: "",
  username: "",
  port: "22",
  directory: "",
  hostPublicKey: "",
};

type ConnectionTab = "ssh";
type TestOutcome = "ok" | "error";

export function RemoteConnectionSettings({
  ready,
  onShowToast,
}: {
  ready: boolean;
  onShowToast?: ((message: string, type?: ToastType) => void) | undefined;
}) {
  const addButton = useRef<HTMLButtonElement>(null);
  const getFallbackFocus = useCallback(() => addButton.current, []);
  const [activeTab, setActiveTab] = useState<ConnectionTab>("ssh");
  const [connections, setConnections] = useState<RemoteConnectionTarget[]>();
  const [draft, setDraft] = useState<RemoteConnectionDraft>();
  const [removing, setRemoving] = useState<RemoteConnectionTarget>();
  const [busy, setBusy] = useState<string>();
  const [loadRevision, setLoadRevision] = useState(0);
  const [loadError, setLoadError] = useState<string>();
  const [error, setError] = useState<string>();
  const [localToasts, setLocalToasts] = useState<ToastItem[]>([]);
  const [testResults, setTestResults] = useState<Record<string, TestOutcome>>({});

  const dismissToast = useCallback((id: string) => {
    setLocalToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback((message: string, type: ToastType = "info") => {
    if (onShowToast) {
      onShowToast(message, type);
      return;
    }
    const id = `remote-connection-${type}-${Date.now()}-${Math.random()}`;
    setLocalToasts((prev) => [
      ...prev.slice(-2),
      { id, message, type, duration: type === "error" ? 4000 : 3500 },
    ]);
  }, [onShowToast]);

  useEffect(() => {
    if (!ready) return;
    let ignore = false;
    setLoadError(undefined);
    void window.eidosRuntime.listRemoteConnections().then(
      (result) => { if (!ignore) setConnections(result.connections); },
      (cause: unknown) => { if (!ignore) setLoadError(userFacingError(cause)); },
    );
    return () => { ignore = true; };
  }, [ready, loadRevision]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || busy || !ready) return;
    setError(undefined);
    setBusy("save");
    try {
      const result = await window.eidosRuntime.addRemoteConnection({
        connection: {
          name: draft.name.trim(),
          host: draft.host.trim(),
          username: draft.username.trim(),
          port: Number(draft.port),
          directory: draft.directory,
          hostPublicKey: draft.hostPublicKey.trim(),
        },
      });
      setConnections(result.connections);
      setDraft(undefined);
    } catch (cause) {
      setError(userFacingError(cause));
    } finally {
      setBusy(undefined);
    }
  }

  async function test(target: RemoteConnectionTarget) {
    setError(undefined);
    setBusy(target.id);
    try {
      await window.eidosRuntime.testRemoteConnection({ id: target.id });
      setTestResults((prev) => ({ ...prev, [target.id]: "ok" }));
      notify(t("已连接「{{name}}」并进入起始目录。", { name: target.name }), "success");
    } catch (cause) {
      setTestResults((prev) => ({ ...prev, [target.id]: "error" }));
      notify(`${target.name} · ${userFacingError(cause)}`, "error");
    } finally {
      setBusy(undefined);
    }
  }

  async function remove(target: RemoteConnectionTarget) {
    setError(undefined);
    setBusy("remove");
    try {
      const result = await window.eidosRuntime.removeRemoteConnection({ id: target.id });
      setConnections(result.connections);
      setTestResults((prev) => {
        if (!(target.id in prev)) return prev;
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      setRemoving(undefined);
    } catch (cause) {
      setError(userFacingError(cause));
    } finally {
      setBusy(undefined);
    }
  }

  const closeAddDialog = useCallback(() => {
    setDraft(undefined);
    setError(undefined);
  }, []);

  return (
    <section className="remote-connection-page" aria-label={t("连接")}>
      <div className="remote-connection-toolbar">
        <div className="remote-connection-tabs" role="tablist" aria-label={t("连接类型")}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "ssh"}
            className={`remote-connection-tab${activeTab === "ssh" ? " remote-connection-tab--active" : ""}`}
            onClick={() => setActiveTab("ssh")}
          >
            <span>{t("SSH 连接")}</span>
            {connections && (
              <span className="remote-connection-tab-count">{connections.length}</span>
            )}
          </button>
        </div>

        <Button
          ref={addButton}
          size="small"
          disabled={!ready || !connections || Boolean(draft) || Boolean(busy)}
          onClick={() => {
            setError(undefined);
            setDraft({ ...EMPTY_CONNECTION });
          }}
        >
          {t("新增连接")}
        </Button>
      </div>

      <div className="remote-connection-card" role="tabpanel" aria-label={t("SSH 连接")}>
        {!ready && (
          <div className="remote-connection-state">
            <p role="status">{t("Runtime 就绪后可管理连接。")}</p>
          </div>
        )}

        {ready && !connections && !loadError && (
          <div className="remote-connection-state">
            <p role="status">{t("正在读取连接…")}</p>
          </div>
        )}

        {loadError && (
          <div className="remote-connection-state">
            <FieldError error={loadError} />
            <Button size="small" onClick={() => setLoadRevision((value) => value + 1)}>
              {t("重试")}
            </Button>
          </div>
        )}

        {connections?.length === 0 && (
          <div className="remote-connection-empty">
            <div className="remote-connection-empty-icon" aria-hidden="true">
              <RemoteConnectionsSettingsIcon />
            </div>
            <p>{t("暂无 SSH 连接。")}</p>
          </div>
        )}

        {connections && connections.length > 0 && (
          <ul className="remote-connection-list">
            {connections.map((target) => {
              const endpoint =
                target.port === 22
                  ? `${target.username}@${target.host}`
                  : `${target.username}@${target.host}:${target.port}`;
              const outcome = testResults[target.id];
              return (
                <li key={target.id} className="remote-connection-row">
                  <div className="remote-connection-main">
                    <div className="remote-connection-avatar" aria-hidden="true">
                      <RemoteConnectionsSettingsIcon />
                    </div>
                    <div className="remote-connection-identity">
                      <div className="remote-connection-title-line">
                        <strong>{target.name}</strong>
                        {outcome === "ok" && (
                          <span className="remote-connection-badge remote-connection-badge--ok">
                            <span className="remote-connection-badge-dot" aria-hidden="true" />
                            {t("已连通")}
                          </span>
                        )}
                        {outcome === "error" && (
                          <span className="remote-connection-badge remote-connection-badge--error">
                            <span className="remote-connection-badge-dot" aria-hidden="true" />
                            {t("连接失败")}
                          </span>
                        )}
                      </div>
                      <div className="remote-connection-meta">
                        <span className="remote-connection-endpoint">{endpoint}</span>
                        <span className="remote-connection-meta-sep" aria-hidden="true">·</span>
                        <span className="remote-connection-dir" title={target.directory}>
                          {target.directory}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="remote-connection-actions">
                    <Button
                      size="small"
                      aria-label={t("测试 {{name}}", { name: target.name })}
                      loading={busy === target.id}
                      disabled={!ready || Boolean(busy) || Boolean(draft)}
                      onClick={() => void test(target)}
                    >
                      {t("测试")}
                    </Button>
                    <Button
                      size="small"
                      variant="ghost"
                      className="remote-connection-remove-btn"
                      aria-label={t("移除 {{name}}", { name: target.name })}
                      disabled={!ready || Boolean(busy) || Boolean(draft)}
                      onClick={() => {
                        setError(undefined);
                        setRemoving(target);
                      }}
                    >
                      {t("移除")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {!onShowToast && <ToastContainer toasts={localToasts} onDismiss={dismissToast} />}

      <RemoteConnectionDialog
        open={Boolean(draft)}
        draft={draft ?? EMPTY_CONNECTION}
        ready={ready}
        busy={busy === "save"}
        error={error}
        getFallbackFocus={getFallbackFocus}
        onChange={setDraft}
        onSubmit={(event) => void save(event)}
        onClose={closeAddDialog}
      />

      <ConfirmDialog
        open={Boolean(removing)}
        title={t("移除 SSH 连接")}
        description={t("移除「{{name}}」后，已关联的会话将保留历史，并停止使用这个连接发起新命令。", { name: removing?.name ?? "" })}
        isDestructive
        confirmLabel={t("移除")}
        busy={busy === "remove"}
        error={error}
        getFallbackFocus={getFallbackFocus}
        onConfirm={() => {
          if (removing) void remove(removing);
        }}
        onCancel={() => {
          setRemoving(undefined);
          setError(undefined);
        }}
      />
    </section>
  );
}
