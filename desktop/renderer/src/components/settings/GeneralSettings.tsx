import { useCallback, useEffect, useRef, useState } from "react";
import type { WebAccessSettings } from "../../../../shared/web-search.js";
import { AlertBanner } from "../AlertBanner.js";
import { Button } from "../Button.js";
import { SettingRow } from "../SettingRow.js";
import { SettingSection } from "../SettingSection.js";
import { Spinner } from "../Spinner.js";
import { Toggle } from "../Toggle.js";
import { t } from "../../../../shared/i18n/index.js";

export function GeneralSettings() {
  const [access, setAccess] = useState<WebAccessSettings>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const requestId = useRef(0);
  const busy = useRef(false);

  const load = useCallback(async () => {
    if (busy.current) return;
    const id = ++requestId.current;
    try {
      const latest = await window.eidosRuntime.readWebAccess();
      if (id === requestId.current) {
        setAccess(latest);
        setError("");
      }
    } catch {
      if (id === requestId.current) setError(t("无法读取联网权限，请重试。"));
    }
  }, []);

  useEffect(() => {
    void load();
    window.addEventListener("focus", load);
    return () => {
      requestId.current++;
      window.removeEventListener("focus", load);
    };
  }, [load]);

  async function save(automatic: boolean) {
    if (!access || busy.current) return;
    const id = ++requestId.current;
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      const saved = await window.eidosRuntime.saveWebAccess({ expectedRevision: access.revision, automatic });
      if (id === requestId.current) setAccess(saved);
    } catch {
      if (id === requestId.current) setError(t("联网权限未能保存，请重新读取后再试。"));
    } finally {
      busy.current = false;
      if (id === requestId.current) setSaving(false);
    }
  }

  return (
    <div className="settings-panel">
      <div className="settings-panel-header"><h1>{t("通用")}</h1></div>
      {error && (
        <AlertBanner tone="error" action={<Button size="small" variant="secondary" onClick={() => void load()}>{t("重新读取")}</Button>}>
          {error}
        </AlertBanner>
      )}
      <SettingSection title={t("联网权限")}>
        {access ? (
          <SettingRow
            title={t("自动允许联网")}
            description={t("个人助理和普通会话可以直接搜索，并打开你给出的或搜到的公开网页，其他网址仍按审批方式处理。关闭后，每轮首次访问网站或搜索服务时会询问你。命令、脚本、定时任务和完全访问模式沿用原有权限。")}
            action={<Toggle checked={access.automatic} disabled={saving || Boolean(error)}
              label={t("自动允许联网")} onChange={(value) => void save(value)} />}
          />
        ) : !error && <Spinner size="md" tone="muted" ariaLabel={t("正在读取联网权限")} />}
      </SettingSection>
    </div>
  );
}
