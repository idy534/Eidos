import { t } from "../../../shared/i18n/index.js";
export type SlashCommandId =
  | "plan"
  | "goal"
  | "team"
  | "compact"
  | "fork"
  | "review"
  | "status"
  | "model"
  | "mcp"
  | "plugins";

export interface SlashCommandDefinition {
  id: SlashCommandId;
  label: string;
  detail: string;
  keywords?: readonly string[];
}

export const SLASH_COMMANDS: readonly SlashCommandDefinition[] = [
  { id: "plan", label: "/plan", get detail() { return t("开始 Plan 模式"); }, keywords: ["plan", "计划"] },
  { id: "goal", label: "/goal", get detail() { return t("设定持续推进的目标"); }, keywords: ["goal", "目标"] },
  { id: "team", label: "/team", get detail() { return t("组建 Agent 团队"); }, keywords: ["team", "团队"] },
  { id: "compact", label: "/compact", get detail() { return t("压缩当前上下文"); }, keywords: ["compact", "压缩", "上下文"] },
  { id: "fork", label: "/fork", get detail() { return t("从最近回答分叉新对话"); }, keywords: ["fork", "分叉"] },
  { id: "review", label: "/review", get detail() { return t("打开当前变更审阅"); }, keywords: ["review", "diff", "审阅"] },
  { id: "status", label: "/status", get detail() { return t("查看当前上下文用量"); }, keywords: ["status", "状态", "上下文", "用量", "context"] },
  { id: "model", label: "/model", get detail() { return t("切换当前模型或思考强度"); }, keywords: ["model", "模型"] },
  { id: "mcp", label: "/mcp", get detail() { return t("查看与管理 MCP"); }, keywords: ["mcp"] },
  { id: "plugins", label: "/plugins", get detail() { return t("管理 Plugin"); }, keywords: ["plugins", "插件"] },
];

const COMMAND_IDS = new Set<string>(SLASH_COMMANDS.map((cmd) => cmd.id));

export function matchExactSlashCommand(input: string): SlashCommandId | undefined {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/") || trimmed.length < 2) return undefined;
  const candidate = trimmed.slice(1).toLowerCase();
  return COMMAND_IDS.has(candidate) ? (candidate as SlashCommandId) : undefined;
}
