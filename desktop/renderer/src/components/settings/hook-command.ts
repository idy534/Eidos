import type { HookDefinition } from "../../../../shared/hooks.js";
import { t } from "../../../../shared/i18n/index.js";

type ReviewedHook = Pick<HookDefinition, "handlerType" | "command" | "commandWindows" | "mcpServer" | "mcpTool" | "mcpInput">;

/**
 * The text a user reviews before trusting a Hook. Windows runs
 * `commandWindows` when it is set, so trust must show it alongside `command`.
 */
export function hookCommandText(hook: ReviewedHook, missingSuffix = ""): string {
  if (hook.handlerType === "mcp_tool") {
    return JSON.stringify({ server: hook.mcpServer, tool: hook.mcpTool, input: hook.mcpInput }, null, 2);
  }
  const command = hook.command || "";
  const windows = hook.commandWindows || "";
  if (windows && windows !== command) {
    return command ? t("macOS：{{command}}\nWindows：{{windows}}", { command, windows }) : t("Windows：{{windows}}", { windows });
  }
  return command || t("处理器：{{handlerType}}{{missingSuffix}}", { handlerType: hook.handlerType, missingSuffix });
}
