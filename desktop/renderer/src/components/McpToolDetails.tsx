import { createContext, useCallback, useEffect, useState, type ReactNode } from "react";
import type { Item, ToolAttachment, ToolCall } from "../../../shared/index.js";
import { ImageLightbox } from "./ImageLightbox.js";
import { ToolTextView } from "./ToolTextView.js";
import { t } from "../../../shared/i18n/index.js";

/** pluginId → plugin display name, provided where the plugin list is loaded. */
export const McpPluginNamesContext = createContext<ReadonlyMap<string, string>>(new Map());

const BUNDLED_BROWSER_PLUGIN = "eidos-browser";
const TEXT_PREVIEW_LINES = 12;
const ERROR_PREVIEW_LINES = 6;
const ARGUMENT_PREVIEW_COUNT = 4;
const SHOW_DURATION_FROM_MS = 2_000;
const SECRET_FIELD = /密码|口令|password|passcode|passwd|pin\b|secret|token/i;

const ERROR_MESSAGES: Record<string, string> = {
  get mcp_connection_lost() { return t("MCP 服务器连接中断"); },
  get mcp_unavailable() { return t("MCP 服务器暂不可用"); },
  get mcp_startup_timeout() { return t("MCP 服务器启动超时"); },
  get mcp_login_required() { return t("MCP 服务器需要登录，请在设置中完成授权"); },
  get mcp_sandbox_unavailable() { return t("无法为 MCP 服务器创建沙盒"); },
  get mcp_image_invalid() { return t("返回的图像无效"); },
  get mcp_protocol_error() { return t("MCP 服务器返回了无法识别的响应"); },
  get mcp_tool_error() { return t("MCP 服务器报告了错误"); },
  get mcp_tool_canceled() { return t("已取消"); },
  get mcp_tool_timeout() { return t("MCP 工具执行超时"); },
  get mcp_result_too_large() { return t("返回内容超过 10 MB 上限"); },
  get mcp_content_unsupported() { return t("返回了 Eidos 暂不支持的内容类型"); },
  get TOOL_RESULT_CONTRACT_VIOLATION() { return t("返回的结构化结果不符合工具声明的格式"); },
  get browser_unavailable() { return t("未找到 Google Chrome，请先安装"); },
  get browser_profile_in_use() { return t("浏览器配置正被其他程序占用"); },
  get browser_runtime_not_ready() { return t("浏览器组件尚未下载"); },
  get browser_runtime_unavailable() { return t("浏览器组件不可用"); },
  get browser_start_failed() { return t("Eidos 浏览器启动失败"); },
  get browser_start_canceled() { return t("已取消启动浏览器"); },
  get browser_upload_not_a_file() { return t("只能上传普通文件"); },
  get browser_attach_unavailable() { return t("无法连接你的 Chrome，请确认已开启远程调试"); },
  get browser_upload_outside_workspace() { return t("只能上传工作目录中的文件"); },
};

/** A readable message for an Eidos MCP error code; unknown codes fall back to the code. */
export function mcpErrorText(code: string): string {
  return ERROR_MESSAGES[code] ?? code;
}

function parseObject(value: string | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function firstLines(value: string, count: number): { shown: string; more: boolean } {
  const lines = value.split("\n");
  return { shown: lines.slice(0, count).join("\n"), more: lines.length > count };
}

export function toolAttachments(result: Record<string, unknown>): ToolAttachment[] {
  const values = Array.isArray(result.attachments) ? result.attachments : [];
  return values.flatMap((value) => {
    const entry = record(value);
    if (entry.kind !== "image" || !Number.isSafeInteger(entry.index) || (entry.index as number) < 0) return [];
    return [{
      index: entry.index as number, kind: "image" as const,
      ...(typeof entry.mime === "string" ? { mime: entry.mime } : {}),
      ...(typeof entry.bytes === "number" ? { bytes: entry.bytes } : {}),
    }];
  }).slice(0, 32);
}

/** "浏览器" for the bundled plugin, its installed name otherwise, then the raw server id. */
export function mcpSourceName(toolCall: ToolCall, names: ReadonlyMap<string, string>): string {
  const provenance = toolCall.provenance;
  if (provenance?.pluginId === BUNDLED_BROWSER_PLUGIN) return t("浏览器");
  return (provenance?.pluginId && names.get(provenance.pluginId))
    || provenance?.serverId
    || /^mcp__([^_]+(?:_[^_]+)*?)__/.exec(toolCall.toolName)?.[1]
    || "MCP";
}

/** The MCP tool's own name without the "mcp__server__" prefix. */
export function mcpToolName(toolCall: ToolCall): string {
  const serverId = toolCall.provenance?.serverId;
  if (serverId && toolCall.toolName.startsWith(`mcp__${serverId}__`)) return toolCall.toolName.slice(`mcp__${serverId}__`.length);
  return toolCall.toolName.replace(/^mcp__.+?__/, "");
}

/** "GitHub · Create issue · Fix login" for a third-party MCP tool. */
export function mcpToolTitle(toolCall: ToolCall, names: ReadonlyMap<string, string>, status: Item["status"]): string {
  const args = parseObject(toolCall.argumentsJson);
  const subject = Object.values(args).find((value): value is string => typeof value === "string" && value.trim().length > 0);
  const label = [
    mcpSourceName(toolCall, names),
    toolCall.provenance?.displayTitle || mcpToolName(toolCall),
    subject ? subject.replace(/\s+/g, " ").slice(0, 40) : "",
  ].filter(Boolean).join(" · ");
  if (status === "in_progress") return t("正在调用 {{label}}", { label });
  return label;
}

function formatSeconds(durationMs: number): string {
  const seconds = durationMs / 1_000;
  return seconds < 10 ? t("{{seconds}} 秒", { seconds: seconds.toFixed(1) }) : t("{{seconds}} 秒", { seconds: Math.round(seconds) });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Preview URL for one saved tool image, read through Runtime. `index` undefined
 * holds no preview, which lets off-screen images give their grant back.
 */
export function useToolContentPreview(sessionId: string, toolCallId: string, index: number | undefined) {
  const [state, setState] = useState<{ url?: string; error?: boolean }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let created: string | undefined;
    setState({});
    if (index === undefined) return;
    if (typeof window.eidosRuntime?.prepareToolContentPreview !== "function") {
      setState({ error: true });
      return;
    }
    void window.eidosRuntime.prepareToolContentPreview(sessionId, toolCallId, index)
      .then((url) => {
        created = url;
        if (active) setState({ url });
        else void window.eidosRuntime?.releaseInputPreview?.(url);
      })
      .catch(() => { if (active) setState({ error: true }); });
    return () => {
      active = false;
      if (created) void window.eidosRuntime?.releaseInputPreview?.(created);
    };
  }, [sessionId, toolCallId, index, attempt]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const fail = useCallback(() => setState({ error: true }), []);
  return { url: state.url, error: state.error === true, retry, fail };
}

/** One saved tool image, read through Runtime with a lightbox on click. */
export function ToolImage({ sessionId, toolCallId, attachment, name }: {
  sessionId: string;
  toolCallId: string;
  attachment: ToolAttachment;
  name: string;
}) {
  const preview = useToolContentPreview(sessionId, toolCallId, attachment.index);
  const [open, setOpen] = useState(false);
  const details = [attachment.mime === "image/jpeg" ? "JPEG" : attachment.mime === "image/png" ? "PNG" : "", attachment.bytes ? formatBytes(attachment.bytes) : ""]
    .filter(Boolean).join(" · ");
  return (
    <div className="tool-image-preview-card">
      {preview.url ? (
        <button type="button" className="tool-image-thumbnail-btn" onClick={() => setOpen(true)}
          title={details ? `${name} · ${details}` : name} aria-label={t("放大查看{{name}}", { name })}>
          <img src={preview.url} alt={name} loading="lazy" onError={preview.fail} />
        </button>
      ) : preview.error ? (
        <p className="tool-image-empty" role="status">
          {t("{{name}}无法加载。", { name })}<button type="button" className="mcp-inline-action" onClick={preview.retry}>{t("重试")}</button>
        </p>
      ) : (
        <div className="tool-image-loading"><span>{t("正在加载{{name}}…", { name })}</span></div>
      )}
      {open && preview.url && (
        <ImageLightbox images={[{ name, dialogLabel: t("{{name}}预览", { name }), url: preview.url }]} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}

export function ToolImages({ item, toolCall, attachments, name }: {
  item: Item; toolCall: ToolCall; attachments: readonly ToolAttachment[]; name: string;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="mcp-images">
      {attachments.map((attachment, position) => (
        <ToolImage key={attachment.index} sessionId={item.sessionId} toolCallId={toolCall.id} attachment={attachment}
          name={attachments.length > 1 ? `${name} ${position + 1}` : name} />
      ))}
    </div>
  );
}

function ExpandableText({ value, lines, className }: { value: string; lines: number; className?: string }) {
  const [expanded, setExpanded] = useState(false);
  const { shown, more } = firstLines(value, lines);
  return (
    <div className={className}>
      <pre className="mcp-text">{expanded ? value : shown}</pre>
      {more && (
        <button type="button" className="mcp-inline-action" onClick={() => setExpanded((current) => !current)}>
          {expanded ? t("收起") : t("展开全部")}
        </button>
      )}
    </div>
  );
}

function argumentValue(value: unknown): string {
  const shown = typeof value === "string" ? value : JSON.stringify(value);
  return shown.length > 200 ? `${shown.slice(0, 200)}…` : shown;
}

function McpArguments({ toolCall }: { toolCall: ToolCall }) {
  const [expanded, setExpanded] = useState(false);
  const args = parseObject(toolCall.argumentsJson);
  const entries = Object.entries(args);
  if (entries.length === 0) return null;
  return (
    <section className="mcp-section" aria-label={t("参数")}>
      <p className="mcp-section-label">{t("参数")}</p>
      {expanded ? (
        <pre className="mcp-text">{JSON.stringify(args, null, 2)}</pre>
      ) : (
        <dl className="mcp-arguments">
          {entries.slice(0, ARGUMENT_PREVIEW_COUNT).map(([key, value]) => (
            <div key={key}><dt>{key}</dt><dd>{argumentValue(value)}</dd></div>
          ))}
        </dl>
      )}
      {(entries.length > ARGUMENT_PREVIEW_COUNT || entries.some(([, value]) => argumentValue(value).endsWith("…"))) && (
        <button type="button" className="mcp-inline-action" onClick={() => setExpanded((current) => !current)}>
          {expanded ? t("收起参数") : t("显示全部参数")}
        </button>
      )}
    </section>
  );
}

export function McpErrorNotice({ code, detail }: { code: string; detail?: string | undefined }) {
  return (
    <div className="mcp-error" role="alert">
      <p className="tool-summary--error">{mcpErrorText(code)}</p>
      {detail && <ExpandableText value={detail} lines={ERROR_PREVIEW_LINES} className="mcp-error-detail" />}
    </div>
  );
}

interface MetaPanel {
  label: string;
  content: ReactNode;
}

/**
 * One quiet line under a row, shown only when it has something to say:
 * console errors, a duration of 2 s or more, and toggles for raw output.
 * The source is already in the row title, so it is not repeated here.
 */
export function McpMeta({ toolCall, result, warnings = [], panels = [] }: {
  toolCall: ToolCall;
  result: Record<string, unknown>;
  warnings?: readonly string[];
  panels?: readonly MetaPanel[];
}) {
  const [open, setOpen] = useState<string>();
  const duration = toolCall.completedAt === undefined ? undefined : Math.max(0, toolCall.completedAt - toolCall.startedAt);
  const uncertain = result.reconciliationRequired === true || result.outcome === "interrupted";
  const facts = [...warnings, duration !== undefined && duration >= SHOW_DURATION_FROM_MS ? t("耗时 {{seconds}}", { seconds: formatSeconds(duration) }) : ""].filter(Boolean);
  const active = panels.find((panel) => panel.label === open);
  return (
    <>
      {uncertain && <p className="mcp-warning" role="status">{t("结果未知：操作可能已执行")}</p>}
      {(facts.length > 0 || panels.length > 0) && (
        <div className="mcp-meta">
          {facts.map((fact) => <span key={fact} className={warnings.includes(fact) ? "mcp-meta__warning" : undefined}>{fact}</span>)}
          {panels.map((panel) => (
            <button key={panel.label} type="button" className="mcp-meta__toggle" aria-expanded={open === panel.label}
              onClick={() => setOpen((current) => current === panel.label ? undefined : panel.label)}>
              {open === panel.label ? t("收起{{label}}", { label: panel.label }) : panel.label}
            </button>
          ))}
        </div>
      )}
      {active && <div className="mcp-meta__panel">{active.content}</div>}
    </>
  );
}

/** Generic MCP body: result first, then arguments, then an optional quiet meta line. */
export function McpToolBody({ item, toolCall, isError }: { item: Item; toolCall: ToolCall; isError: boolean }) {
  const result = parseObject(toolCall.resultJson);
  const data = record(result.data);
  const code = text(result.code);
  const serverText = text(data.text);
  const structured = data.structuredContent;
  const attachments = toolAttachments(result);
  const serverError = data.isError === true;
  return (
    <div className="mcp-body">
      {isError && code && code !== "ok" && <McpErrorNotice code={serverError ? "mcp_tool_error" : code} detail={serverText || undefined} />}
      {!isError && <ToolImages item={item} toolCall={toolCall} attachments={attachments} name={t("图像")} />}
      {!isError && serverText && <ExpandableText value={serverText} lines={TEXT_PREVIEW_LINES} />}
      {toolCall.resultHash && toolCall.resultBytes !== undefined && (
        <ToolTextView key={toolCall.resultHash} sessionId={item.sessionId} toolCallId={toolCall.id} field="result"
          sha256={toolCall.resultHash} totalBytes={toolCall.resultBytes} />
      )}
      <McpArguments toolCall={toolCall} />
      <McpMeta toolCall={toolCall} result={result} panels={structured === undefined ? [] : [{
        label: t("结构化结果"), content: <pre className="mcp-text">{JSON.stringify(structured, null, 2)}</pre>,
      }]} />
    </div>
  );
}

interface BrowserView {
  page?: { url?: string | undefined; title?: string | undefined };
  tabs?: Array<{ index: number; current: boolean; title: string; url: string }>;
  result?: string;
  snapshotLines?: number;
  console?: { errors: number; warnings: number };
  error?: string;
}

export function browserView(result: Record<string, unknown>): BrowserView {
  const view = record(record(result.data).browser);
  const page = record(view.page);
  const consoleCounts = record(view.console);
  return {
    ...(view.page !== undefined ? { page: { url: text(page.url) || undefined, title: text(page.title) || undefined } } : {}),
    ...(Array.isArray(view.tabs) ? {
      tabs: view.tabs.map(record).map((tab) => ({
        index: typeof tab.index === "number" ? tab.index : 0, current: tab.current === true, title: text(tab.title), url: text(tab.url),
      })),
    } : {}),
    ...(text(view.result) ? { result: text(view.result) } : {}),
    ...(typeof view.snapshotLines === "number" ? { snapshotLines: view.snapshotLines } : {}),
    ...(typeof consoleCounts.errors === "number" ? { console: { errors: consoleCounts.errors, warnings: Number(consoleCounts.warnings) || 0 } } : {}),
    ...(text(view.error) ? { error: text(view.error) } : {}),
  };
}

/** Host of the page a browser tool ended on, from the Runtime projection or the raw text. */
export function browserPageHost(result: Record<string, unknown>): string {
  const url = browserView(result).page?.url || /Page URL: (\S+)/.exec(text(record(result.data).text))?.[1];
  if (!url) return "";
  try { return new URL(url).host || ""; } catch { return ""; }
}

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return url;
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}${parsed.search ? "?…" : ""}`;
  } catch {
    return url;
  }
}

/** The page the action ended on: title, then a muted short address. */
function PageLine({ page }: { page: NonNullable<BrowserView["page"]> }) {
  if (!page.url && !page.title) return null;
  return (
    <p className="browser-page" title={page.url}>
      <span className="browser-page__title">{page.title || shortUrl(page.url ?? "")}</span>
      {page.url && page.title && <span className="browser-page__url">{shortUrl(page.url)}</span>}
    </p>
  );
}

function masked(field: string, value: string): string {
  return SECRET_FIELD.test(field) ? "••••" : value;
}

/** Details the row title cannot hold; clicks, hovers, keys and waits are already fully named there. */
function browserAction(tool: string, args: Record<string, unknown>): string {
  const element = text(args.element);
  switch (tool) {
    case "browser_select_option": {
      const values = Array.isArray(args.values) ? args.values.filter((value): value is string => typeof value === "string") : [];
      return element ? t("在「{{element}}」选择 {{values}}", { element, values: values.join(t("、")) }) : "";
    }
    case "browser_type": {
      const typed = masked(element, text(args.text));
      return element ? t("在「{{element}}」输入「{{typed}}」{{value}}", { element, typed, value: args.submit === true ? t("并提交") : "" }) : "";
    }
    case "browser_drag": return t("从「{{text}}」拖到「{{text2}}」", { text: text(args.startElement), text2: text(args.endElement) });
    case "browser_handle_dialog": return args.accept === true ? t("接受对话框") : t("关闭对话框");
    case "browser_resize": return typeof args.width === "number" ? t("调整窗口为 {{width}}×{{height}}", { width: args.width, height: String(args.height) }) : "";
    default: return "";
  }
}

function FormFields({ args }: { args: Record<string, unknown> }) {
  const fields = Array.isArray(args.fields) ? args.fields.map(record) : [];
  if (fields.length === 0) return null;
  return (
    <dl className="mcp-arguments">
      {fields.slice(0, 12).map((field, index) => {
        const name = text(field.name) || t("字段 {{index}}", { index: index + 1 });
        return <div key={`${name}-${index}`}><dt>{name}</dt><dd>{masked(name, argumentValue(field.value))}</dd></div>;
      })}
    </dl>
  );
}

/** Browser tools: what happened and on which page; Playwright's raw output is one click away. */
export function BrowserToolBody({ item, toolCall, tool, isError }: {
  item: Item; toolCall: ToolCall; tool: string; isError: boolean;
}) {
  const result = parseObject(toolCall.resultJson);
  const args = parseObject(toolCall.argumentsJson);
  const data = record(result.data);
  const view = browserView(result);
  const attachments = toolAttachments(result);
  const action = browserAction(tool, args);
  const code = text(result.code);
  const showResult = ["browser_find", "browser_console_messages", "browser_network_requests", "browser_network_request", "browser_tabs"].includes(tool);
  const rawText = text(data.text);
  return (
    <div className="mcp-body">
      {isError && <McpErrorNotice code={data.isError === true ? "mcp_tool_error" : code || "mcp_tool_error"} detail={view.error || rawText || undefined} />}
      {action && <p className="browser-action">{action}</p>}
      {tool === "browser_fill_form" && <FormFields args={args} />}
      {!isError && <ToolImages item={item} toolCall={toolCall} attachments={attachments} name={t("截图")} />}
      {!isError && view.snapshotLines !== undefined && <p>{t("页面结构 {{snapshotLines}} 行", { snapshotLines: view.snapshotLines })}</p>}
      {!isError && showResult && tool !== "browser_tabs" && view.result && <ExpandableText value={view.result} lines={10} />}
      {!isError && tool === "browser_tabs" && view.tabs && (
        <ul className="browser-tabs">
          {view.tabs.map((tab) => (
            <li key={tab.index} className={tab.current ? "browser-tabs__current" : undefined} title={tab.url}>
              {tab.title || tab.url || t("空白页")}{tab.current ? t("（当前）") : ""}
            </li>
          ))}
        </ul>
      )}
      {view.page && <PageLine page={view.page} />}
      <McpMeta
        toolCall={toolCall}
        result={result}
        warnings={view.console && view.console.errors > 0 ? [t("控制台 {{count}} 个错误", { count: view.console.errors })] : []}
        panels={(rawText || toolCall.resultHash) && tool !== "browser_take_screenshot" ? [{
          label: t("原始输出"),
          content: toolCall.resultHash && toolCall.resultBytes !== undefined
            ? <ToolTextView key={toolCall.resultHash} sessionId={item.sessionId} toolCallId={toolCall.id} field="result"
              sha256={toolCall.resultHash} totalBytes={toolCall.resultBytes} />
            : <pre className="mcp-text">{rawText}</pre>,
        }] : []}
      />
    </div>
  );
}
