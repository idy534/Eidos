import { useId, useState, type ReactNode } from "react";
import type { GoalView } from "../../../../shared/goals.js";
import type { Run } from "../../contracts.js";
import { ChevronDownIcon } from "../MenuIcons.js";
import { Tooltip } from "../Tooltip.js";
import { GoalBlockedIcon, GoalCheckIcon, GoalClearIcon, GoalClockIcon, GoalLoopIcon, GoalMarkIcon, GoalPauseIcon,
  GoalPausedIcon, GoalPlayIcon, GoalTokenIcon } from "./GoalIcons.js";
import { t, uiLocale } from "../../../../shared/i18n/index.js";

interface Props {
  view: GoalView;
  ready: boolean;
  busy: boolean;
  error: string | undefined;
  activeRun: Run | undefined;
  onAction: (action: "pause" | "resume" | "clear") => void;
  onRefresh: () => void;
}

type Tone = "running" | "waiting" | "paused" | "blocked" | "complete";
const labels: Record<Tone, string> = { get running() { return t("进行中"); }, get waiting() { return t("等待审批"); }, get paused() { return t("已暂停续跑"); }, get blocked() { return t("已受阻"); }, get complete() { return t("已完成 · 模型声明"); } };
const icons: Record<Tone, ReactNode> = {
  running: <GoalMarkIcon />, waiting: <GoalMarkIcon />, paused: <GoalPausedIcon />, blocked: <GoalBlockedIcon />, complete: <GoalCheckIcon />,
};
const reasons: Record<string, string> = { get idle_runs() { return t("连续无进展轮次达到上限，目标已暂停。恢复后将重新计数。"); },
  get guardrail_tokens_exceeded() { return t("本轮 Token 已达到护栏上限，目标已暂停。恢复后将从 0 重新计算。"); },
  get guardrail_cost_exceeded() { return t("本轮 Credits 已达到护栏上限，目标已暂停。恢复后将从 0 重新计算。"); },
  get runtime_restarted() { return t("应用重启后，目标等待你继续。"); },
  get run_failed() { return t("上一轮执行失败，请查看执行记录。"); }, get run_stopped() { return t("上一轮执行已停止。"); }, get run_canceled() { return t("你停止了执行，目标已暂停续跑。"); },
  get preparation_failed() { return t("续跑准备失败，请检查模型和工作区。"); },
  get plan_selected() { return t("切换到 Plan 模式后，目标已暂停续跑。"); }, get user_paused() { return t("你暂停了续跑，当前执行会继续完成。"); },
  get legacy_budget_removed() { return t("旧版预算功能已移除，目标等待你手动继续。"); } };

function compact(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return t("<1 分钟");
  return minutes < 60 ? t("{{minutes}} 分钟", { minutes }) : t("{{minutes}} 小时 {{minutes2}} 分", { minutes: Math.floor(minutes / 60), minutes2: minutes % 60 });
}

export function GoalPanel({ view, ready, busy, error, activeRun, onAction, onRefresh }: Props) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const goal = view.goal;
  if (!goal || goal.status === "cleared") return error ? <p className="goal-card__error goal-card__error--alone" role="alert">{error}</p> : null;
  const waiting = goal.status === "active" && (activeRun?.status === "waiting_approval" || activeRun?.status === "waiting_input");
  const tone: Tone = goal.status === "active" ? waiting ? "waiting" : "running" : goal.status;
  const label = activeRun?.status === "waiting_input" && tone === "waiting" ? t("等待回答") : labels[tone];
  const tokens = view.tokensUsed ?? 0;
  const tokenTitle = `${view.usageIncomplete ? t("已知 ") : ""}${t("{{tokens}} Token", { count: tokens, tokens: tokens.toLocaleString(uiLocale()) })}${view.usageIncomplete ? t("，部分请求未返回完整用量") : ""}`;
  const reason = goal.statusReason ? reasons[goal.statusReason] : undefined;
  const disabled = !ready || busy;
  return <section className="goal-card" aria-label={t("目标执行状态")} data-tone={tone} data-expanded={expanded || undefined}>
    <div className="goal-card__bar">
      <button type="button" className="goal-card__summary" aria-expanded={expanded} aria-controls={bodyId}
        aria-label={t("目标 · {{label}}", { label })} onClick={() => setExpanded((value) => !value)}>
        <span className="goal-card__state" aria-hidden="true">{icons[tone]}</span>
        <span className="goal-card__objective">{goal.objective}</span>
        {tone !== "running" && <span className="goal-card__chip">{label}</span>}
      </button>
      <span className="goal-card__metrics">
        <Tooltip content={t("已执行 {{count}} 轮", { count: view.runCount ?? 0 })}><span className="goal-card__metric" tabIndex={0}><GoalLoopIcon />{view.runCount ?? 0}</span></Tooltip>
        <Tooltip content={tokenTitle}><span className="goal-card__metric goal-card__metric--wide" tabIndex={0}><GoalTokenIcon />{view.usageIncomplete ? "≥" : ""}{compact(tokens)}</span></Tooltip>
        <Tooltip content={t("有效执行 {{duration}}", { duration: duration(view.effectiveMs ?? 0) })}><span className="goal-card__metric goal-card__metric--wide" tabIndex={0}><GoalClockIcon />{duration(view.effectiveMs ?? 0)}</span></Tooltip>
      </span>
      <span className="goal-card__actions">
        {goal.status === "active" && <Tooltip content={t("暂停续跑：当前执行会继续完成")}>
          <button type="button" className="goal-card__icon-button" aria-label={t("暂停续跑")} disabled={disabled} onClick={() => onAction("pause")}><GoalPauseIcon /></button>
        </Tooltip>}
        {(goal.status === "paused" || goal.status === "blocked") && <Tooltip content={t("继续目标")}>
          <button type="button" className="goal-card__icon-button goal-card__icon-button--primary" aria-label={t("继续目标")} disabled={disabled} onClick={() => onAction("resume")}><GoalPlayIcon /></button>
        </Tooltip>}
        <Tooltip content={expanded ? t("收起") : t("展开详情")}>
          <button type="button" className="goal-card__icon-button goal-card__chevron" aria-label={expanded ? t("收起目标详情") : t("展开目标详情")}
            aria-expanded={expanded} aria-controls={bodyId} onClick={() => setExpanded((value) => !value)}><ChevronDownIcon /></button>
        </Tooltip>
      </span>
    </div>
    {busy && <span className="goal-card__sr" role="status">{t("正在保存目标…")}</span>}
    {expanded && <div className="goal-card__body" id={bodyId}>
      {(reason || goal.statusDetail) && <div className="goal-card__note" data-tone={tone}>
        <span aria-hidden="true">{icons[tone]}</span>
        <div>{reason && <p>{reason}</p>}{goal.statusDetail && <p className="goal-card__detail">{goal.statusDetail}</p>}</div>
      </div>}
      {goal.evidence?.length ? <ul className="goal-card__evidence" aria-label={t("完成证据")}>
        {goal.evidence.map((entry, index) => <li key={index}><GoalCheckIcon /><div><strong>{entry.requirement}</strong><p>{entry.proof}</p></div></li>)}
      </ul> : null}
      <div className="goal-card__footer">
        <span>{view.usageIncomplete ? t("部分请求未返回完整用量") : null}</span>
        <button type="button" className="goal-card__clear" disabled={disabled} onClick={() => onAction("clear")}><GoalClearIcon />{t("清除目标")}</button>
      </div>
    </div>}
    {error && <div className="goal-card__error" role="alert"><span>{error}</span>
      <button type="button" className="goal-card__clear" disabled={!ready} onClick={onRefresh}>{t("重新读取")}</button></div>}
  </section>;
}
