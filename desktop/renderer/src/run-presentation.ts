import type { Run } from "./contracts.js";
import type { RunTermination } from "../../shared/run-termination.generated.js";
import { t } from "../../shared/i18n/index.js";

export interface RunStatusPresentation {
  label: string;
  tone: "success" | "error" | "warning" | "neutral";
}

interface RunOutcome {
  status: Run["status"];
  errorCode?: string | null;
  stopReason?: string | null;
  termination?: RunTermination | null;
  reconciliationRequired?: boolean;
}

const messages: Record<string, string> = {
  get MODEL_PROTOCOL_ERROR() { return t("Eidos 无法处理模型响应"); },
  get protocol_error() { return t("Eidos 无法处理模型响应"); },
  get invalid_response() { return t("模型返回的内容不符合响应格式"); },
  get provider_control_syntax() { return t("模型将工具调用标记混入了回复正文"); },
  get too_many_tool_calls() { return t("模型单次返回的工具调用超过数量上限"); },
  get invalid_tool_arguments() { return t("模型返回的工具参数不是有效的 JSON 对象"); },
  get invalid_tool_call() { return t("模型返回的工具调用不符合要求"); },
  get invalid_tool_results() { return t("Eidos 无法将工具结果发送给模型"); },
  get invalid_turn_signal() { return t("模型返回的结束标记无效"); },
  get empty_response() { return t("模型未返回文字或工具调用"); },
  get length() { return t("模型输出达到 Token 上限，回复未完成"); },
  get content_filter() { return t("模型服务因内容限制终止了回复"); },
  get incomplete() { return t("模型回复不完整"); },
  get incomplete_response() { return t("模型回复不完整"); },
  get error() { return t("模型服务报告回复失败"); },
  get MODEL_STREAM_INTERRUPTED() { return t("模型回复在接收过程中中断"); },
  get model_stream_interrupted() { return t("模型回复在接收过程中中断"); },
  get stream_interrupted() { return t("模型回复在接收过程中中断"); },
  get MODEL_REQUEST_FAILED() { return t("Eidos 未能取得模型回复"); },
  get model_request_failed() { return t("Eidos 未能取得模型回复"); },
  get provider_unavailable() { return t("模型服务连接失败或暂时不可用"); },
  get provider_timeout() { return t("模型服务响应超时"); },
  get MODEL_RATE_LIMITED() { return t("模型服务限制了请求频率或用量"); },
  get rate_limited() { return t("模型服务限制了请求频率或用量"); },
  get MODEL_AUTHENTICATION_FAILED() { return t("模型服务拒绝认证，请检查 API Key 或账号权限"); },
  get authentication_failed() { return t("模型服务拒绝认证，请检查 API Key 或账号权限"); },
  get MODEL_INVALID_REQUEST() { return t("模型服务拒绝了请求参数"); },
  get invalid_request() { return t("模型服务拒绝了请求参数"); },
  get CONTEXT_INPUT_TOO_LARGE() { return t("请求内容超过模型上下文上限"); },
  get context_exceeded() { return t("请求内容超过模型上下文上限"); },
  get CONTEXT_LIMIT_EXCEEDED() { return t("Eidos 无法将请求缩减至模型上下文上限内"); },
  get CONTEXT_PROJECTION_OVERFLOW() { return t("Eidos 整理的请求内容超过处理上限"); },
  get context_still_over_budget() { return t("请求内容仍超过模型上下文上限"); },
  get repeated_tool_call() { return t("模型重复相同操作且无新进展，任务已停止"); },
  get no_progress() { return t("模型重试后仍无新进展，任务已停止"); },
  get repeated_empty_response() { return t("模型连续未返回文字或工具调用，任务已停止"); },
  get repeated_sensitive_tool_input() { return t("模型连续提交被安全规则拒绝的工具参数，任务已停止"); },
  get SENSITIVE_SCAN_FAILED() { return t("Eidos 无法完成内容安全检查"); },
  get SENSITIVE_CONTENT_REJECTED() { return t("内容未通过 Eidos 安全检查"); },
  get TOOL_INFRASTRUCTURE_FAILURE() { return t("Eidos 执行或清理工具失败"); },
  get RUNTIME_STATE_CONFLICT() { return t("任务执行状态冲突"); },
  get SKILL_REFERENCE_AMBIGUOUS() { return t("技能名称对应多个技能，Eidos 无法确定目标"); },
  get SKILL_SNAPSHOT_INVALID() { return t("任务使用的技能已变化或无法读取"); },
  get INTERNAL_ERROR() { return t("Eidos 内部错误导致任务失败"); },
  get RUNTIME_INTERRUPTED() { return t("任务执行已中断"); },
  get HOOK_REQUESTED_STOP() { return t("已信任的 Hook 已停止本次任务"); },
};

const toolNames: Record<string, string> = {
  get read_file() { return t("读取文件"); }, get read_file_range() { return t("读取文件"); }, get list_files() { return t("列出文件"); },
  get search_text() { return t("搜索文件内容"); }, get run_shell() { return t("执行命令"); }, get write_stdin() { return t("跟进命令"); }, get control_shell() { return t("控制命令"); },
  get apply_patch() { return t("修改文件"); }, get declare_outputs() { return t("登记交付文件"); },
};
const parameterNames: Record<string, string> = {
  get path() { return t("文件路径"); }, get cwd() { return t("工作目录"); }, get command() { return t("命令"); }, get patch() { return t("文件修改内容"); },
};

function failureMessage(run: RunOutcome): string {
  const fact = run.termination;
  if (fact?.reason === "TOOL_ARGUMENT_CONTRACT_VIOLATION") {
    const target = fact.toolName ? t("传给“{{toolNames}}”", { toolNames: toolNames[fact.toolName] ?? fact.toolName }) : t("提供");
    const field = fact.validationPath ? t("“{{parameterNames}}”参数", { parameterNames: parameterNames[fact.validationPath] ?? fact.validationPath }) : t("工具参数");
    return t("模型{{target}}的{{field}}不符合要求", { target, field });
  }
  if (fact?.reason === "authentication_failed" && fact.httpStatus === 403) {
    return t("模型服务拒绝访问，请检查账号权限");
  }
  if (fact?.reason === "provider_unavailable" && [408, 504].includes(fact.httpStatus ?? 0)) {
    return messages.provider_timeout!;
  }
  return (fact && messages[fact.reason])
    || (run.errorCode && messages[run.errorCode])
    || t("任务执行失败，暂无详细说明");
}

export function terminalRunPresentation(run: RunOutcome): RunStatusPresentation | undefined {
  switch (run.status) {
    case "succeeded":
      return { label: t("已完成"), tone: "success" };
    case "failed":
      return { label: failureMessage(run), tone: "error" };
    case "stopped":
      return { label: messages[run.termination?.reason ?? run.stopReason ?? ""] ?? t("任务已停止"), tone: "warning" };
    case "interrupted":
      return { label: messages[run.termination?.reason ?? run.stopReason ?? ""] ?? t("任务执行已中断"), tone: "warning" };
    case "canceled":
      return { label: t("任务已取消"), tone: "neutral" };
    default:
      return undefined;
  }
}
