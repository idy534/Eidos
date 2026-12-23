import { useEffect, useRef, useState } from "react";
import type { BackgroundGuardrailPolicy, GuardrailsResponse } from "../../../../shared/guardrails.js";
import { Button } from "../Button.js";
import { SettingRow } from "../SettingRow.js";
import { SettingSection } from "../SettingSection.js";
import { ToastContainer } from "../ToastContainer.js";
import { t, uiLocale } from "../../../../shared/i18n/index.js";

function parseOptionalInt(
  raw: string,
  { min, max, label }: { min: number; max: number; label: string },
): { value: number | null; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null };
  if (!/^\d+$/.test(trimmed)) return { value: null, error: t("{{label}}需要填写整数，留空表示不限制。", { label }) };
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { value: null, error: t("{{label}}范围为 {{min}} 到 {{max}}。", { label, min: min.toLocaleString(uiLocale()), max: max.toLocaleString(uiLocale()) }) };
  }
  return { value: parsed };
}

function parseOptionalFloat(
  raw: string,
  { max, label }: { max: number; label: string },
): { value: number | null; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > max) {
    return { value: null, error: t("{{label}}需要大于 0 且不超过 {{max}}。", { label, max: max.toLocaleString(uiLocale()) }) };
  }
  return { value: parsed };
}

export function BackgroundGuardrailSettings({ onShowToast }: {
  onShowToast?: ((message: string, type: "success" | "info" | "error") => void) | undefined;
}) {
  const supported = typeof window.eidosRuntime?.readGuardrails === "function";
  const [settings, setSettings] = useState<GuardrailsResponse>();
  const [maxTokens, setMaxTokens] = useState("");
  const [maxCost, setMaxCost] = useState("");
  const [maxIdleRounds, setMaxIdleRounds] = useState("3");
  const [loading, setLoading] = useState(supported);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    if (!supported) return () => { mounted.current = false; };
    let active = true;
    void window.eidosRuntime.readGuardrails().then((value) => {
      if (!active) return;
      setSettings(value);
      setMaxTokens(value.policy.maxTokensPerCycle != null ? String(value.policy.maxTokensPerCycle) : "");
      setMaxCost(value.policy.maxCostCreditsPerCycle != null ? String(value.policy.maxCostCreditsPerCycle) : "");
      setMaxIdleRounds(value.policy.maxIdleRounds != null ? String(value.policy.maxIdleRounds) : "");
    }).catch(() => {
      if (!active) return;
      const message = t("后台护栏设置无法读取，请稍后重试。");
      setError(message);
      onShowToast?.(message, "error");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; mounted.current = false; };
  }, [supported]);

  if (!supported) return null;

  async function save() {
    if (!settings || saving) return;
    const tokens = parseOptionalInt(maxTokens, { min: 1_000, max: 100_000_000, label: t("单轮 Token 上限") });
    if (tokens.error) { setError(tokens.error); onShowToast?.(tokens.error, "error"); return; }
    const cost = parseOptionalFloat(maxCost, { max: 1_000_000, label: t("单轮 Credits 上限") });
    if (cost.error) { setError(cost.error); onShowToast?.(cost.error, "error"); return; }
    const idle = parseOptionalInt(maxIdleRounds, { min: 1, max: 100, label: t("连续无进展轮次上限") });
    if (idle.error) { setError(idle.error); onShowToast?.(idle.error, "error"); return; }

    const policy: BackgroundGuardrailPolicy = {
      maxTokensPerCycle: tokens.value,
      maxCostCreditsPerCycle: cost.value,
      maxIdleRounds: idle.value,
    };
    setSaving(true);
    setError("");
    try {
      const saved = await window.eidosRuntime.saveGuardrails({
        expectedRevision: settings.revision,
        policy,
      });
      if (!mounted.current) return;
      setSettings(saved);
      setMaxTokens(saved.policy.maxTokensPerCycle != null ? String(saved.policy.maxTokensPerCycle) : "");
      setMaxCost(saved.policy.maxCostCreditsPerCycle != null ? String(saved.policy.maxCostCreditsPerCycle) : "");
      setMaxIdleRounds(saved.policy.maxIdleRounds != null ? String(saved.policy.maxIdleRounds) : "");
      onShowToast?.(t("后台执行护栏已保存"), "success");
    } catch {
      if (!mounted.current) return;
      const message = t("后台执行护栏保存失败，请刷新后重试。");
      setError(message);
      onShowToast?.(message, "error");
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <SettingSection title={t("后台执行护栏")}>
      {error && !onShowToast && (
        <ToastContainer
          toasts={[{ id: `guardrail-error-${error}`, message: error, type: "error", duration: 4000 }]}
          onDismiss={() => setError("")}
        />
      )}
      <SettingRow
        title={t("单轮 Token 上限")}
        description={t("仅作用于 Goal 目标与定时任务；超限后暂停执行，恢复后从 0 重新计算")}
        action={
          <input
            aria-label={t("单轮 Token 上限")}
            type="text"
            inputMode="numeric"
            placeholder={t("不限制")}
            value={maxTokens}
            disabled={loading || !settings || saving}
            onChange={(event) => setMaxTokens(event.target.value)}
          />
        }
      />
      <SettingRow
        title={t("单轮 Credits 上限")}
        description={t("只统计模型服务返回的 Credits，目前仅 Qoder 提供；超限暂停，恢复后重新计数")}
        action={
          <input
            aria-label={t("单轮 Credits 上限")}
            type="text"
            inputMode="decimal"
            placeholder={t("不限制")}
            value={maxCost}
            disabled={loading || !settings || saving}
            onChange={(event) => setMaxCost(event.target.value)}
          />
        }
      />
      <SettingRow
        title={t("连续无进展轮次上限")}
        description={t("目标连续多轮没有新的有效工具结果、定时任务连续多次执行未成功时暂停（默认 3 轮，留空不限制）")}
        action={
          <input
            aria-label={t("连续无进展轮次上限")}
            type="text"
            inputMode="numeric"
            placeholder={t("不限制")}
            value={maxIdleRounds}
            disabled={loading || !settings || saving}
            onChange={(event) => setMaxIdleRounds(event.target.value)}
          />
        }
      />
      <SettingRow
        title={t("保存护栏配置")}
        description={t("暂停支持手动恢复，新一轮再次超限时继续暂停")}
        action={
          <Button
            size="small"
            variant="secondary"
            disabled={loading || !settings || saving}
            loading={saving}
            onClick={() => void save()}
          >
            {t("保存护栏")}
          </Button>
        }
      />
    </SettingSection>
  );
}
