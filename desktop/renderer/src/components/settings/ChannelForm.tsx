import { useEffect, useRef, useState } from "react";
import type { Channel, ChannelConfig, ChannelPublicConnection, ChannelSaveRequest, State } from "../../../../shared/channels.js";
import type { ModelOption, Project } from "../../contracts.js";
import { ModelSelector } from "../ModelSelector.js";
import { Tooltip } from "../Tooltip.js";
import { StatusBadge, type StatusTone } from "../StatusBadge.js";
import { Toggle } from "../Toggle.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { Select } from "../Select.js";
import { currentOsUserLabel } from "../../platform.js";
import { BackArrowIcon, DingTalkLogo, FeishuLogo, WeChatWorkLogo, EyeIcon, EyeOffIcon, RefreshIcon } from "./ChannelIcons.js";
import { t } from "../../../../shared/i18n/index.js";

export const channelStateLabels: Record<State, string> = {
  get disabled() { return t("未连接"); },
  get connecting() { return t("正在连接"); },
  get connected() { return t("已连接"); },
  get error() { return t("连接异常"); },
};

export const channelStateTones: Record<State, StatusTone> = {
  disabled: "neutral",
  connecting: "info",
  connected: "success",
  error: "danger",
};

interface Props {
  channel?: Channel;
  connection: ChannelPublicConnection | null;
  models: ModelOption[];
  projects: Project[];
  busy: boolean;
  onSave: (request: ChannelSaveRequest) => Promise<boolean>;
  onBack?: (() => void) | undefined;
  state?: State | undefined;
  reason?: string | null | undefined;
  refreshing?: boolean | undefined;
  onRefresh?: (() => void) | undefined;
}

export function ChannelForm({
  channel = "dingtalk",
  connection,
  models,
  projects,
  busy,
  onSave,
  onBack,
  state,
  reason,
  refreshing = false,
  onRefresh,
}: Props) {
  const name = channel === "feishu" ? t("飞书") : channel === "wecom" ? t("企业微信") : t("钉钉");
  const idLabel = channel === "feishu" ? "App ID" : channel === "wecom" ? "Bot ID" : "Client ID";
  const secretLabel = channel === "feishu" ? "App Secret" : channel === "wecom" ? "Secret" : "Client Secret";

  const [config, setConfig] = useState<ChannelConfig>(connection?.config ?? {
    enabled: false,
    clientId: "",
    modelId: models[0]?.id ?? "",
    projectId: null,
    approvalMode: "manual",
  });
  const [secret, setSecret] = useState(connection?.clientSecret ?? "");
  const [showSecret, setShowSecret] = useState(false);
  const [error, setError] = useState("");
  const [showFullAccessDialog, setShowFullAccessDialog] = useState(false);
  const [fullAccessConfirmed, setFullAccessConfirmed] = useState(false);

  const revisionRef = useRef(connection?.revision ?? 0);
  const lastSavedRef = useRef<{
    config: ChannelConfig;
    secret: string;
  }>({
    config: connection?.config ?? {
      enabled: false,
      clientId: "",
      modelId: models[0]?.id ?? "",
      projectId: null,
      approvalMode: "manual",
    },
    secret: connection?.clientSecret ?? "",
  });

  const busyRef = useRef(false);
  const pendingSaveRef = useRef<{
    config: ChannelConfig;
    secret: string;
    fullAccessConfirmed: boolean;
  } | null>(null);

  const clientIdDebounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const secretDebounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (clientIdDebounceTimer.current) clearTimeout(clientIdDebounceTimer.current);
      if (secretDebounceTimer.current) clearTimeout(secretDebounceTimer.current);
    };
  }, []);

  useEffect(() => {
    if (connection) {
      revisionRef.current = connection.revision;
      lastSavedRef.current = {
        config: connection.config,
        secret: connection.clientSecret ?? "",
      };
      if (connection.clientSecret !== undefined) {
        setSecret(connection.clientSecret);
      }
    }
  }, [connection]);

  const executeSave = async (
    targetConfig: ChannelConfig,
    targetSecret: string,
    isFullAccessConfirmed: boolean,
  ): Promise<boolean> => {
    if (busyRef.current) {
      pendingSaveRef.current = {
        config: targetConfig,
        secret: targetSecret,
        fullAccessConfirmed: isFullAccessConfirmed,
      };
      return false;
    }

    busyRef.current = true;
    setError("");

    try {
      const trimmedSecret = targetSecret.trim();
      const needConfirmation = targetConfig.approvalMode === "full_access" && isFullAccessConfirmed;
      const success = await onSave({
        channel,
        expectedRevision: revisionRef.current,
        config: targetConfig,
        ...(needConfirmation ? { fullAccessConfirmation: "full-access-v1" as const } : {}),
        clientSecret: trimmedSecret,
      });

      if (success) {
        revisionRef.current += 1;
        lastSavedRef.current = {
          config: targetConfig,
          secret: targetSecret,
        };
      }
      return success;
    } catch {
      return false;
    } finally {
      busyRef.current = false;
      if (pendingSaveRef.current) {
        const next = pendingSaveRef.current;
        pendingSaveRef.current = null;
        void executeSave(next.config, next.secret, next.fullAccessConfirmed);
      }
    }
  };

  const isSameAsSaved = (
    targetConfig: ChannelConfig,
    targetSecret: string,
    isFullAccessConfirmed: boolean,
  ) => {
    const last = lastSavedRef.current;
    if (targetSecret !== last.secret) return false;
    if (targetConfig.enabled !== last.config.enabled) return false;
    if (targetConfig.clientId !== last.config.clientId) return false;
    if (targetConfig.modelId !== last.config.modelId) return false;
    if (targetConfig.reasoningSelection !== last.config.reasoningSelection) return false;
    if (targetConfig.projectId !== last.config.projectId) return false;
    if (targetConfig.approvalMode !== last.config.approvalMode) return false;
    if (targetConfig.approvalMode === "full_access" && isFullAccessConfirmed) return false;
    return true;
  };

  const triggerSave = async (
    targetConfig: ChannelConfig,
    targetSecret: string,
    isFullAccessConfirmed: boolean,
  ): Promise<boolean> => {
    if (clientIdDebounceTimer.current) {
      clearTimeout(clientIdDebounceTimer.current);
      clientIdDebounceTimer.current = null;
    }
    if (secretDebounceTimer.current) {
      clearTimeout(secretDebounceTimer.current);
      secretDebounceTimer.current = null;
    }

    const trimmedId = targetConfig.clientId.trim();
    const trimmedSecret = targetSecret.trim();

    if (!targetConfig.modelId) {
      setError(t("请选择模型。"));
      return false;
    }

    if (!trimmedId) {
      return false;
    }

    if (!trimmedSecret) {
      return false;
    }

    if (isSameAsSaved(targetConfig, targetSecret, isFullAccessConfirmed)) {
      return false;
    }

    return executeSave(targetConfig, targetSecret, isFullAccessConfirmed);
  };

  const handleToggleEnabled = (checked: boolean) => {
    const nextConfig = { ...config, enabled: checked };
    setConfig(nextConfig);

    const trimmedId = nextConfig.clientId.trim();
    const trimmedSecret = secret.trim();

    if (checked) {
      if (!trimmedId) {
        setError(t("请填写 {{idLabel}}。", { idLabel }));
        return;
      }
      if (!trimmedSecret) {
        setError(t("请填写 {{secretLabel}}。", { secretLabel }));
        return;
      }
    }
    void triggerSave(nextConfig, secret, fullAccessConfirmed);
  };

  const handleClientIdChange = (value: string) => {
    const nextConfig = { ...config, clientId: value };
    setConfig(nextConfig);
    if (clientIdDebounceTimer.current) {
      clearTimeout(clientIdDebounceTimer.current);
    }
    clientIdDebounceTimer.current = setTimeout(() => {
      void triggerSave(nextConfig, secretRef.current, fullAccessConfirmedRef.current);
    }, 400);
  };

  const handleClientIdBlur = () => {
    if (!config.clientId.trim()) {
      setError(t("请填写 {{idLabel}}。", { idLabel }));
    }
  };

  const configRef = useRef(config);
  configRef.current = config;

  const secretRef = useRef(secret);
  secretRef.current = secret;

  const fullAccessConfirmedRef = useRef(fullAccessConfirmed);
  fullAccessConfirmedRef.current = fullAccessConfirmed;

  const handleSecretChange = (value: string) => {
    setSecret(value);
    if (secretDebounceTimer.current) {
      clearTimeout(secretDebounceTimer.current);
    }
    secretDebounceTimer.current = setTimeout(() => {
      void triggerSave(configRef.current, value, fullAccessConfirmedRef.current);
    }, 400);
  };

  const handleSecretBlur = () => {
    const trimmedSecret = secret.trim();
    if (!trimmedSecret) {
      setError(t("请填写 {{secretLabel}}。", { secretLabel }));
    }
  };

  const handleModelChange = (id: string) => {
    const nextConfig: ChannelConfig = { ...config, modelId: id, reasoningSelection: null };
    setConfig(nextConfig);
    void triggerSave(nextConfig, secret, fullAccessConfirmed);
  };

  const handleReasoningChange = (selection: ChannelConfig["reasoningSelection"]) => {
    const nextConfig: ChannelConfig = { ...config, reasoningSelection: selection ?? null };
    setConfig(nextConfig);
    void triggerSave(nextConfig, secret, fullAccessConfirmed);
  };

  const handleProjectChange = (projectId: string | null) => {
    const nextConfig: ChannelConfig = { ...config, projectId };
    setConfig(nextConfig);
    void triggerSave(nextConfig, secret, fullAccessConfirmed);
  };

  const handleApprovalModeChange = (nextMode: ChannelConfig["approvalMode"]) => {
    if (nextMode === config.approvalMode) return;
    if (nextMode === "full_access") {
      setShowFullAccessDialog(true);
    } else {
      const approvalMode = nextMode === "auto_review" ? "auto_review" : "manual";
      const nextConfig: ChannelConfig = { ...config, approvalMode };
      setConfig(nextConfig);
      setFullAccessConfirmed(false);
      void triggerSave(nextConfig, secret, false);
    }
  };

  const handleConfirmFullAccess = () => {
    setShowFullAccessDialog(false);
    setFullAccessConfirmed(true);
    const nextConfig: ChannelConfig = { ...config, approvalMode: "full_access" };
    setConfig(nextConfig);
    void triggerSave(nextConfig, secret, true);
  };

  const missingProject = config.projectId && !projects.some((project) => project.id === config.projectId);

  return (
    <form
      className="channel-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (showFullAccessDialog) return;
        setError("");
        if (!config.modelId) {
          setError(t("请选择模型。"));
          return;
        }
        if (!config.clientId.trim()) {
          setError(t("请填写 {{idLabel}}。", { idLabel }));
          return;
        }
        const trimmedSecret = secret.trim();
        if (!trimmedSecret) {
          setError(t("请填写 {{secretLabel}}。", { secretLabel }));
          return;
        }
        void triggerSave(config, secret, fullAccessConfirmed);
      }}
    >
      {/* 顶部单行栏：返回按钮 + 钉钉标识与连接状态 + 启用开关 + 刷新按钮 */}
      <div className="channel-detail-topbar">
        <div className="channel-topbar-left">
          {onBack && (
            <>
              <button
                type="button"
                className="channel-back-link-btn"
                onClick={onBack}
                aria-label={t("消息渠道")}
              >
                <BackArrowIcon />
                <span>{t("消息渠道")}</span>
              </button>
              <div className="channel-topbar-divider" />
            </>
          )}
          <div className="channel-topbar-identity">
            <div className="channel-topbar-logo">
              {channel === "feishu" ? <FeishuLogo size={24} /> : channel === "wecom" ? <WeChatWorkLogo size={24} /> : <DingTalkLogo size={24} />}
            </div>
            <h2 className="channel-topbar-title">{name}</h2>
            {state && (
              <StatusBadge tone={channelStateTones[state]} dot>
                {channelStateLabels[state]}
              </StatusBadge>
            )}
          </div>
        </div>

        <div className="channel-topbar-right">
          <div
            className="channel-topbar-toggle-wrapper"
            title={config.enabled ? t("点击停用{{name}}助理", { name }) : t("点击启用{{name}}助理", { name })}
          >
            <Toggle
              id="field-channel-enabled"
              label={t("启用{{name}}助理", { name })}
              checked={config.enabled ?? false}
              disabled={busy}
              onChange={handleToggleEnabled}
            />
          </div>
          {onRefresh && (
            <Tooltip content={t("刷新状态")}>
              <button
                type="button"
                className="channel-topbar-refresh-btn"
                disabled={busy || refreshing}
                onClick={onRefresh}
                title={t("刷新状态")}
                aria-label={t("刷新状态")}
              >
                <RefreshIcon spinning={refreshing} size={15} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {reason && (
        <div className="channel-alert-banner channel-alert-banner--info" role="status">
          <span className="channel-alert-icon">ℹ</span>
          <span className="channel-alert-message">{reason}</span>
        </div>
      )}

      <fieldset className="channel-fieldset">
        <legend className="sr-only">{t("{{name}}连接配置", { name })}</legend>

        {/* 应用凭证卡片 */}
        <div className="channel-form-card">
          <div className="channel-form-card-header">
            <h3 className="channel-card-heading">{t("应用凭证")}</h3>
            <p className="channel-card-subheading">
              {channel === "feishu"
                ? t("在飞书开放平台创建的自建应用凭证（需启用长连接）")
                : channel === "wecom"
                  ? t("在企业微信创建智能机器人，选择 API 模式和长连接，获取 Bot ID 与 Secret")
                  : t("在钉钉开放平台创建的企业内部应用凭证（需启用 Stream 模式）")}
            </p>
          </div>
          <div className="channel-form-card-body">
            <div className="channel-grid-fields">
              <div className="channel-field">
                <label htmlFor="field-client-id">{idLabel}</label>
                <input
                  id="field-client-id"
                  required
                  maxLength={256}
                  value={config.clientId}
                  autoComplete="off"
                  placeholder={t("请输入 {{idLabel}}", { idLabel })}
                  onChange={(event) => handleClientIdChange(event.target.value)}
                  onBlur={handleClientIdBlur}
                />
              </div>

              <div className="channel-field">
                <label htmlFor="field-client-secret">{secretLabel}</label>
                <div className="channel-input-with-action">
                  <input
                    id="field-client-secret"
                    type={showSecret ? "text" : "password"}
                    maxLength={1024}
                    value={secret}
                    autoComplete="new-password"
                    placeholder={t("请输入 {{secretLabel}}", { secretLabel })}
                    onChange={(event) => handleSecretChange(event.target.value)}
                    onBlur={handleSecretBlur}
                  />
                  <Tooltip content={showSecret ? t("隐藏密码") : t("显示密码")}>
                    <button
                      type="button"
                      className="channel-action-icon-btn"
                      title={showSecret ? t("隐藏密码") : t("显示密码")}
                      aria-label={showSecret ? t("隐藏密码") : t("显示密码")}
                      onClick={() => setShowSecret(!showSecret)}
                      tabIndex={-1}
                    >
                      {showSecret ? <EyeOffIcon /> : <EyeIcon />}
                    </button>
                  </Tooltip>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 运行策略卡片 */}
        <div className="channel-form-card">
          <div className="channel-form-card-header">
            <h3 className="channel-card-heading">{t("运行与权限")}</h3>
            <p className="channel-card-subheading">{t("配置{{name}}消息的默认执行模型、项目工作区和审批规则", { name })}</p>
          </div>
          <div className="channel-form-card-body">
            <div className="channel-grid-fields channel-grid-fields--three">
              <div className="channel-field model-selector-field">
                <label>{t("模型与思考强度")}</label>
                <ModelSelector
                  models={models}
                  selectedModelId={config.modelId}
                  selection={config.reasoningSelection ?? undefined}
                  disabled={busy}
                  onModelChange={handleModelChange}
                  onChange={handleReasoningChange}
                />
              </div>

              <div className="channel-field">
                <label htmlFor="field-project-id">{t("所属项目")}</label>
                <div className="channel-select-wrapper">
                  <Select
                    id="field-project-id"
                    value={config.projectId ?? ""}
                    onChange={(event) => handleProjectChange(event.target.value || null)}
                  >
                    <option value="">{t("无项目")}</option>
                    {missingProject && <option value={config.projectId ?? ""}>{t("已保存的项目不可用")}</option>}
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>

              <div className="channel-field">
                <label htmlFor="field-approval-mode">{t("审批模式")}</label>
                <div className="channel-select-wrapper">
                  <Select
                    id="field-approval-mode"
                    value={config.approvalMode ?? "manual"}
                    onChange={(event) => handleApprovalModeChange(event.target.value as ChannelConfig["approvalMode"])}
                  >
                    <option value="manual">{t("请求审批")}</option>
                    <option value="auto_review">{t("替我审批")}</option>
                    <option value="full_access">{t("完全访问")}</option>
                  </Select>
                </div>
              </div>
            </div>
          </div>
        </div>

        {error && (
          <div className="channel-alert-banner channel-alert-banner--error" role="alert">
            <span className="channel-alert-icon">!</span>
            <span className="channel-alert-message">{error}</span>
          </div>
        )}
      </fieldset>

      <ConfirmDialog
        open={showFullAccessDialog}
        title={t("开启完全访问？")}
        isDestructive
        busy={busy}
        confirmLabel={t("开启完全访问")}
        cancelLabel={t("取消")}
        description={
          <div className="channel-full-access-warning">
            <p>{t("Eidos 将不再逐项请求批准")}</p>
            <p>
              {t("此助理今后收到的消息都将以{{currentOsUserLabel}}的权限读写文件、运行命令和访问网络。操作可能造成数据丢失、凭据泄露或系统设置变化，也可能修改 Eidos 自身的数据。请仅在信任此助理及可向机器人发送消息的用户时开启。", { currentOsUserLabel: currentOsUserLabel() })}
            </p>
          </div>
        }
        onConfirm={handleConfirmFullAccess}
        onCancel={() => setShowFullAccessDialog(false)}
      />
    </form>
  );
}
