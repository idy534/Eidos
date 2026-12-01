import { useEffect, useState } from "react";
import { AlertBanner } from "../AlertBanner.js";
import { SettingRow } from "../SettingRow.js";
import { SettingSection } from "../SettingSection.js";
import { Toggle } from "../Toggle.js";

const LABEL = "任务执行时防止休眠";
const SAVE_ERROR = "电源设置保存失败";

export function KeepAwakeSettings({ onShowToast }: {
  onShowToast?: ((message: string, type: "error") => void) | undefined;
}) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  useEffect(() => {
    let active = true;
    async function load(): Promise<void> {
      try {
        const settings = await window.eidosRuntime.readKeepAwake();
        if (active) setEnabled(settings.enabled);
      } catch {
        if (active) setReadFailed(true);
      }
    }
    void load();
    return () => { active = false; };
  }, []);

  async function save(next: boolean): Promise<void> {
    const previous = enabled;
    setEnabled(next);
    setSaving(true);
    setSaveFailed(false);
    try {
      const settings = await window.eidosRuntime.saveKeepAwake({ enabled: next });
      setEnabled(settings.enabled);
    } catch {
      setEnabled(previous);
      if (onShowToast) onShowToast(SAVE_ERROR, "error");
      else setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingSection title="电源">
      {readFailed ? <AlertBanner tone="error">无法读取电源设置。</AlertBanner> : (
        <SettingRow
          title={LABEL}
          description="合上笔记本仍会休眠。"
          action={<Toggle checked={enabled ?? false} disabled={enabled === null || saving} label={LABEL} onChange={(next) => void save(next)} />}
        />
      )}
      {saveFailed && <AlertBanner tone="error">{SAVE_ERROR}</AlertBanner>}
    </SettingSection>
  );
}
