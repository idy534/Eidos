import { t } from "../../../../shared/i18n/index.js";
export function compatibilityIssue(issue: string): string {
  if (issue.startsWith("mcp_transport_unsupported:")) return t("MCP 服务 {{issue}} 需要远程连接。当前版本支持本地 stdio 服务。", { issue: issue.slice("mcp_transport_unsupported:".length) });
  if (issue.startsWith("mcp_environment_unsupported:")) return t("MCP 服务 {{issue}} 包含内嵌环境变量值。请使用 ${环境变量名} 引用宿主环境中的配置。", { issue: issue.slice("mcp_environment_unsupported:".length) });
  if (issue.startsWith("mcp_settings_unsupported:")) return t("MCP 服务 {{issue}} 使用了尚未支持的启动设置。", { issue: issue.slice("mcp_settings_unsupported:".length) });
  if (issue.startsWith("hook_not_supported:")) return t("当前版本不会执行此 Hook：{{issue}}", { issue: issue.slice("hook_not_supported:".length) });
  if (issue === "bundled_mcp_requires_separate_configuration") return t("当前版本不会自动接入此插件的 MCP 声明。");
  if (issue === "codex_apps_not_supported") return t("当前版本尚未接入此插件的 Codex App。");
  if (issue === "plugin_content_unavailable") return t("插件文件已变化或无法读取。您可以停用、撤销信任或移除此插件。");
  return issue;
}
