import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import type { RemoteConnectionTarget } from "../../../../shared/remote-connections.js";
import { userFacingError } from "../../session-state.js";
import { Button } from "../Button.js";
import { FieldError } from "../FieldError.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { SettingSection } from "./SettingSection.js";

const EMPTY_CONNECTION = {
  name: "", host: "", username: "", port: "22", directory: "", hostPublicKey: "",
};
const FIELDS = [
  { key: "name", label: "名称", maxLength: 100 },
  { key: "host", label: "主机", placeholder: "dev.example.com", maxLength: 253 },
  { key: "username", label: "SSH 用户名", maxLength: 64 },
  { key: "port", label: "端口" },
  { key: "directory", label: "远端起始目录", placeholder: "/home/dev/project", maxLength: 1024 },
] as const;

export function RemoteConnectionSettings({ ready }: { ready: boolean }) {
  const addButton = useRef<HTMLButtonElement>(null);
  const getFallbackFocus = useCallback(() => addButton.current, []);
  const [connections, setConnections] = useState<RemoteConnectionTarget[]>();
  const [draft, setDraft] = useState<typeof EMPTY_CONNECTION>();
  const [removing, setRemoving] = useState<RemoteConnectionTarget>();
  const [busy, setBusy] = useState<string>();
  const [loadRevision, setLoadRevision] = useState(0);
  const [loadError, setLoadError] = useState<string>();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();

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
    setStatus(undefined);
    setBusy("save");
    try {
      const result = await window.eidosRuntime.addRemoteConnection({
        connection: {
          name: draft.name.trim(), host: draft.host.trim(), username: draft.username.trim(),
          port: Number(draft.port), directory: draft.directory,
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
    setStatus(undefined);
    setBusy(target.id);
    try {
      await window.eidosRuntime.testRemoteConnection({ id: target.id });
      setStatus(`已连接「${target.name}」并进入起始目录。`);
    } catch (cause) {
      setError(`${target.name} · ${userFacingError(cause)}`);
    } finally {
      setBusy(undefined);
    }
  }

  async function remove(target: RemoteConnectionTarget) {
    setError(undefined);
    setStatus(undefined);
    setBusy("remove");
    try {
      const result = await window.eidosRuntime.removeRemoteConnection({ id: target.id });
      setConnections(result.connections);
      setRemoving(undefined);
    } catch (cause) {
      setError(userFacingError(cause));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <SettingSection title="SSH 连接" headerAction={
      <Button ref={addButton} size="small" disabled={!ready || !connections || Boolean(draft) || Boolean(busy)}
        onClick={() => { setError(undefined); setDraft(EMPTY_CONNECTION); }}>新增连接</Button>
    }>
      <div className="remote-connection-settings">
        {!ready && <p role="status">Runtime 就绪后可管理连接。</p>}
        {ready && !connections && !loadError && <p role="status">正在读取连接…</p>}
        <FieldError error={loadError} />
        {loadError && <Button size="small" onClick={() => setLoadRevision((value) => value + 1)}>重试</Button>}
        {connections?.length === 0 && !draft && <p>暂无 SSH 连接。</p>}
        {connections && connections.length > 0 && (
          <ul className="remote-connection-list">
            {connections.map((target) => (
              <li key={target.id}>
                <div className="remote-connection-identity">
                  <strong>{target.name}</strong>
                  <span>{target.username}@{target.host} · {target.port} · {target.directory}</span>
                </div>
                <div className="remote-connection-actions">
                  <Button size="small" aria-label={`测试 ${target.name}`} loading={busy === target.id}
                    disabled={!ready || Boolean(busy) || Boolean(draft)} onClick={() => void test(target)}>测试</Button>
                  <Button size="small" variant="ghost" aria-label={`移除 ${target.name}`}
                    disabled={!ready || Boolean(busy) || Boolean(draft)}
                    onClick={() => { setError(undefined); setRemoving(target); }}>移除</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {status && <p role="status">{status}</p>}
        {draft && (
          <form className="remote-connection-form" onSubmit={(event) => void save(event)}>
            <div className="remote-connection-fields">
              {FIELDS.map((field) => (
                <label key={field.key}>
                  <span>{field.label}</span>
                  <input className="settings-input" required disabled={!ready || busy === "save"}
                    {...(field.key === "port" ? { type: "number", min: 1, max: 65535 } : {
                      type: "text", maxLength: field.maxLength, placeholder: "placeholder" in field ? field.placeholder : undefined,
                    })}
                    autoComplete="off" spellCheck={false}
                    value={draft[field.key]} onChange={(event) => setDraft({ ...draft, [field.key]: event.target.value })} />
                </label>
              ))}
            </div>
            <label>
              <span>主机公钥</span>
              <textarea className="settings-input" rows={2} required maxLength={8192} disabled={!ready || busy === "save"}
                spellCheck={false} value={draft.hostPublicKey} placeholder="ssh-ed25519 …"
                onChange={(event) => setDraft({ ...draft, hostPublicKey: event.target.value })} />
            </label>
            <p>请从管理员或可信终端取得主机公钥，并在本机 SSH Agent 中加载登录密钥。</p>
            <div className="remote-connection-actions">
              <Button variant="primary" size="small" type="submit" disabled={!ready} loading={busy === "save"}>保存</Button>
              <Button variant="ghost" size="small" disabled={busy === "save"} onClick={() => { setDraft(undefined); setError(undefined); }}>取消</Button>
            </div>
          </form>
        )}
        {!removing && <FieldError error={error} />}
      </div>
      <ConfirmDialog open={Boolean(removing)} title="移除 SSH 连接"
        description={`移除「${removing?.name ?? ""}」后，已关联的会话将保留历史，并停止使用这个连接发起新命令。`}
        isDestructive confirmLabel="移除" busy={busy === "remove"} error={error} getFallbackFocus={getFallbackFocus}
        onConfirm={() => { if (removing) void remove(removing); }}
        onCancel={() => { setRemoving(undefined); setError(undefined); }} />
    </SettingSection>
  );
}
