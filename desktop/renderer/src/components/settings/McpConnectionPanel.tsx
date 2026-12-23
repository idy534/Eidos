import { useEffect, useRef, useState } from "react";
import type { McpConnectionRequest, McpConnectionState } from "../../../../shared/mcp-connections.js";
import type { McpServerRecord } from "../../contracts.js";
import { Button } from "../Button.js";
import { Tooltip } from "../Tooltip.js";
import { ToastContainer } from "../ToastContainer.js";
import { githubIcon } from "./SettingsIcons.js";
import { EyeIcon, EyeOffIcon } from "./ChannelIcons.js";
import { t } from "../../../../shared/i18n/index.js";

const states: Record<string, string> = {
  get disconnected() { return t("尚未连接账号"); },
  get connecting() { return t("等待授权"); },
  get connected() { return t("账号已连接"); },
  get expired() { return t("授权已失效"); },
  get error() { return t("连接失败"); },
};

const errors: Record<string, string> = {
  get mcp_login_denied() { return t("你取消了服务端授权，可以重新连接。"); },
  get mcp_login_timeout() { return t("登录已超时，请重新连接。"); },
  get mcp_login_canceled() { return t("登录已取消。"); },
  get mcp_login_interrupted() { return t("上次登录已中断，请重新连接。"); },
  get mcp_login_required() { return t("凭据已失效，请重新连接账号。"); },
  get mcp_access_denied() { return t("当前账号没有访问权限，请检查仓库和组织授权。"); },
  get mcp_connection_failed() { return t("Eidos 无法连接服务，请检查网络、令牌和账号权限。"); },
};

const GITHUB_CLIENT_ID_STORAGE_KEY = "eidos.mcp.github_client_id";

function readStoredClientId(): string {
  try {
    return localStorage.getItem(GITHUB_CLIENT_ID_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function McpConnectionPanel({
  server,
  enabled,
  onChanged,
}: {
  server: McpServerRecord;
  enabled: boolean;
  onChanged?: (() => Promise<void>) | undefined;
}) {
  const [state, setState] = useState<McpConnectionState>();
  const [token, setToken] = useState("");
  const [customClientId, setCustomClientId] = useState(readStoredClientId);
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const autoOpen = useRef(false);
  const openedUrl = useRef<string | undefined>(undefined);
  const mounted = useRef(true);
  const resourceKey = `${server.pluginId}:${server.serverId}:${server.pluginHash}`;
  const currentResource = useRef(resourceKey);
  currentResource.current = resourceKey;
  const readRequest: McpConnectionRequest = {
    pluginId: server.pluginId,
    serverId: server.serverId,
    action: "read",
  };

  useEffect(() => {
    mounted.current = true;
    let active = true;
    setState(undefined);
    setToken("");
    setError(undefined);
    setBusy(false);
    autoOpen.current = false;
    openedUrl.current = undefined;
    void window.eidosRuntime
      .mcpConnection(readRequest)
      .then((value) => {
        if (active) setState(value);
      })
      .catch(() => {
        if (active) setError(t("账号状态暂时无法加载。"));
      });
    return () => {
      active = false;
      mounted.current = false;
    };
  }, [resourceKey]);

  useEffect(() => {
    if (state?.status !== "connecting") return;
    let active = true;
    const timer = window.setTimeout(() => {
      void window.eidosRuntime
        .mcpConnection(readRequest)
        .then(async (next) => {
          if (!active) return;
          setState(next);
          if (next.status !== "connecting") await onChanged?.();
        })
        .catch(() => {
          if (active) setError(t("Eidos 暂时无法读取登录结果，请重试。"));
        });
    }, 1000);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [state, resourceKey]);

  useEffect(() => {
    const url = state?.authorizationUrl;
    if (!url || !autoOpen.current || openedUrl.current === url) return;
    openedUrl.current = url;
    void window.eidosRuntime.openMcpLogin(readRequest).catch(() => setError(t("浏览器未能打开，请点击“打开授权页面”。")));
  }, [state?.authorizationUrl]);

  async function act(
    action: "connect" | "cancel" | "disconnect",
    method: "browser" | "token" = "browser",
    clientId?: string,
  ) {
    const identity = resourceKey;
    setBusy(true);
    setError(undefined);
    autoOpen.current = action === "connect" && method === "browser";
    openedUrl.current = undefined;
    try {
      const trimmedClientId = clientId?.trim();
      if (trimmedClientId) {
        try {
          localStorage.setItem(GITHUB_CLIENT_ID_STORAGE_KEY, trimmedClientId);
        } catch {}
      }
      const next = await window.eidosRuntime.mcpConnection({
        ...readRequest,
        action,
        method,
        ...(action === "connect" ? { operationId: crypto.randomUUID() } : {}),
        ...(method === "token" ? { token } : {}),
        ...(method === "browser" && trimmedClientId ? { clientId: trimmedClientId } : {}),
      });
      if (!mounted.current || currentResource.current !== identity) return;
      setToken("");
      setState(next);
      await onChanged?.();
    } catch (cause) {
      if (mounted.current && currentResource.current === identity)
        setError(
          cause instanceof Error && cause.message.includes("GITHUB_CLIENT_ID_REQUIRED")
            ? t("当前版本尚未配置 GitHub 浏览器登录，请使用个人访问令牌连接。")
            : t("连接操作失败，请稍后重试。")
        );
    } finally {
      if (mounted.current && currentResource.current === identity) setBusy(false);
    }
  }

  const connecting = state?.status === "connecting";
  const connected = state?.status === "connected";

  const tokenForm = (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void act("connect", "token");
      }}
    >
      <label htmlFor={`mcp-token-${server.serverId}`}>{t("个人访问令牌")}</label>
      <div className="custom-model-secret-input" style={{ width: "100%", position: "relative" }}>
        <input
          id={`mcp-token-${server.serverId}`}
          type={showToken ? "text" : "password"}
          value={token}
          autoComplete="off"
          spellCheck={false}
          disabled={busy || !enabled || connecting}
          maxLength={8192}
          onChange={(event) => setToken(event.target.value)}
        />
        <Tooltip content={showToken ? t("隐藏令牌") : t("显示令牌")}>
          <Button
            type="button"
            variant="ghost"
            size="small"
            className="custom-model-secret-toggle"
            aria-label={showToken ? t("隐藏令牌") : t("显示令牌")}
            title={showToken ? t("隐藏令牌") : t("显示令牌")}
            aria-pressed={showToken}
            disabled={busy || !enabled || connecting}
            onClick={() => setShowToken(!showToken)}
          >
            {showToken ? <EyeOffIcon /> : <EyeIcon />}
          </Button>
        </Tooltip>
      </div>
      <div className="mcp-token-actions">
        <Button
          type="submit"
          variant="secondary"
          size="small"
          disabled={busy || !enabled || connecting || !token.trim()}
        >
          {t("使用令牌连接")}
        </Button>
        {server.remote?.authType === "github-device" && (
          <Button
            type="button"
            variant="secondary"
            size="small"
            onClick={() =>
              void window.eidosRuntime
                .openMcpLogin({ ...readRequest, method: "token" })
                .catch(() => setError(t("GitHub 令牌设置未能打开。")))
            }
          >
            {t("创建 GitHub 令牌")}
          </Button>
        )}
      </div>
    </form>
  );

  const isGitHub =
    server.serverId === "github" ||
    server.pluginId === "eidos-github" ||
    server.remote?.authType === "github-device";

  return (
    <section className="mcp-connection-panel" aria-label={t("{{serverId}} 账号连接", { serverId: server.serverId })}>
      <div className="mcp-connection-bar">
        <div className="mcp-connection-identity">
          {isGitHub && (
            <img className="mcp-connection-icon" src={githubIcon} alt="GitHub" aria-hidden="true" />
          )}
          <strong className="mcp-connection-title">{t("账号连接")}</strong>
          {server.remote?.url && <span className="mcp-remote-url">{server.remote.url}</span>}
        </div>
        <div className="mcp-connection-status-action">
          <span
            role="status"
            className={`mcp-status-pill ${
              connected ? "mcp-status--connected" : connecting ? "mcp-status--connecting" : "mcp-status--idle"
            }`}
          >
            {state ? states[state.status ?? "disconnected"] : t("正在读取账号状态…")}
            {state?.accountLabel ? ` · ${state.accountLabel}` : ""}
          </span>
          {connected && (
            <Button variant="secondary" size="small" disabled={busy} onClick={() => void act("disconnect")}>
              {t("断开账号连接")}
            </Button>
          )}
          {connecting && (
            <Button variant="secondary" size="small" disabled={busy} onClick={() => void act("cancel")}>
              {t("取消登录")}
            </Button>
          )}
          {!connected && !connecting && state?.browserAvailable && (
            <Button variant="primary" size="small" disabled={busy || !enabled} onClick={() => void act("connect")}>
              {t("在浏览器中登录")}
            </Button>
          )}
          {!connected && !connecting && state && server.remote?.authType === "none" && (
            <Button variant="secondary" size="small" disabled={busy || !enabled} onClick={() => void act("connect")}>
              {t("连接服务")}
            </Button>
          )}
        </div>
      </div>

      {error && (
        <ToastContainer
          toasts={[{ id: `mcp-conn-error-${error}`, message: error, type: "error", duration: 4000 }]}
          onDismiss={() => setError(undefined)}
        />
      )}
      {state?.errorCode && (
        <ToastContainer
          toasts={[{ id: `mcp-code-error-${state.errorCode}`, message: errors[state.errorCode] || t("连接未完成，请重新连接。"), type: "error", duration: 4000 }]}
        />
      )}
      {!enabled && <p className="mcp-connection-notice">{t("请先启用插件，再连接账号。")}</p>}

      {connecting && (
        <div className="mcp-connecting-details">
          <p>
            {state.userCode
              ? t("请在 GitHub 授权页面输入以下代码。")
              : state.authorizationUrl
              ? t("请在浏览器中完成授权。")
              : t("Eidos 正在准备连接…")}
          </p>
          {state.userCode && (
            <code className="mcp-device-code" aria-label={t("GitHub 设备授权码")}>
              {state.userCode}
            </code>
          )}
          {state.authorizationUrl && (
            <Button
              variant="secondary"
              size="small"
              onClick={() =>
                void window.eidosRuntime
                  .openMcpLogin(readRequest)
                  .catch(() => setError(t("授权页面未能打开，请重试。")))
              }
            >
              {t("打开授权页面")}
            </Button>
          )}
        </div>
      )}

      {!connected && !connecting && state && server.remote?.authType !== "oauth" && server.remote?.authType !== "none" && (
        <div className="mcp-token-details">
          {state.browserAvailable ? (
            <details>
              <summary>{t("使用个人访问令牌")}</summary>
              {tokenForm}
            </details>
          ) : (
            <>
              {tokenForm}
              {server.remote?.authType === "github-device" && (
                <details>
                  <summary>{t("使用 GitHub OAuth Client ID 浏览器登录")}</summary>
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      void act("connect", "browser", customClientId);
                    }}
                  >
                    <label htmlFor={`mcp-client-id-${server.serverId}`}>GitHub OAuth Client ID</label>
                    <input
                      id={`mcp-client-id-${server.serverId}`}
                      type="text"
                      value={customClientId}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busy || !enabled || connecting}
                      maxLength={256}
                      onChange={(event) => setCustomClientId(event.target.value)}
                    />
                    <div className="mcp-token-actions">
                      <Button
                        type="submit"
                        variant="secondary"
                        size="small"
                        disabled={busy || !enabled || connecting || !customClientId.trim()}
                      >
                        {t("使用 Client ID 浏览器登录")}
                      </Button>
                    </div>
                  </form>
                </details>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
