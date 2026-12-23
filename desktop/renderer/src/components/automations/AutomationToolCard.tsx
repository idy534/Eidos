import { isAutomationResponse } from "../../../../shared/automation.js";
import { AutomationsIcon } from "../MenuIcons.js";
import { formatAutomationTime } from "./automation-time.js";
import { t } from "../../../../shared/i18n/index.js";

export function AutomationToolCard({ response, mode, schedule }: { response: unknown; mode: unknown; schedule?: unknown }) {
  if (!isAutomationResponse(response)) {
    return (
      <div className="tool-item tool-item--read-done">
        <span className="tool-icon" aria-hidden="true">
          <AutomationsIcon />
        </span>
        <span>{t("定时任务操作已记录，请在定时任务页面查看结果。")}</span>
      </div>
    );
  }
  const task = response.automation;
  const timezone = task?.schedule.timezone ?? (schedule && typeof schedule === "object" && "timezone" in schedule
    && typeof schedule.timezone === "string" ? schedule.timezone : "UTC");
  const modeKey = typeof mode === "string" ? mode : "";
  const effectiveMode = modeKey || (
    response.kind === "preview"
      ? "preview"
      : response.kind === "list"
      ? "view"
      : response.kind === "mutation"
      ? (response.changed ? "create" : "update")
      : ""
  );
  const label = ({
    create: t("已创建定时任务"),
    update: t("已更新定时任务"),
    delete: t("已删除定时任务"),
    view: t("已查看定时任务"),
    preview: t("执行时间预览"),
  } as Record<string, string>)[effectiveMode] ?? t("定时任务");

  return (
    <details className="tool-item">
      <summary>
        <span className="tool-icon" aria-hidden="true">
          <AutomationsIcon />
        </span>
        <span className="tool-summary-text">
          {label}{task ? ` · ${task.name}` : ""}
        </span>
      </summary>
      <div className="tool-body">
        {task && (
          <>
            <p>
              {task.status === "ACTIVE" ? t("已启用") : t("已暂停")} · {task.approvalMode === "full_access" ? t("完全访问") : task.approvalMode === "auto_review" ? t("替我审批") : t("请求审批")} · {task.target.kind === "existing_session" ? t("已有会话") : t("每次新建会话")}
            </p>
            <p>
              {task.schedule.runAt ? formatAutomationTime(task.schedule.runAt, timezone) : `${task.schedule.expression} · ${timezone}`}
            </p>
          </>
        )}
        {response.nextRunAt && <p>{t("下次执行：{{automationTime}}", { automationTime: formatAutomationTime(response.nextRunAt, timezone) })}</p>}
        {response.kind === "list" && (
          <ul>
            {response.items?.map((item) => (
              <li key={item.id}>
                {item.name} · {item.status === "ACTIVE" ? t("已启用") : t("已暂停")}
              </li>
            ))}
          </ul>
        )}
        {response.kind === "preview" && (
          <ul>
            {response.nextRuns?.map((time) => (
              <li key={time}>{formatAutomationTime(time, timezone)}</li>
            ))}
          </ul>
        )}
        {response.replayed && <p>{t("这是先前已保存操作的回执。")}</p>}
      </div>
    </details>
  );
}
