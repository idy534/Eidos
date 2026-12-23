import { useEffect, useState } from "react";
import type { ToolTextPage } from "../../../shared/domain-contracts.js";
import { userFacingError } from "../session-state.js";
import { DiffViewer } from "./DiffViewer.js";
import { t, uiLocale } from "../../../shared/i18n/index.js";

export function ToolTextView({ sessionId, toolCallId, field, sha256, totalBytes, onOpenFile }: {
  sessionId: string; toolCallId: string; field: "diff" | "result" | "content"; sha256: string; totalBytes: number;
  onOpenFile?: ((path: string) => void) | undefined;
}) {
  const [offsets, setOffsets] = useState<number[]>([]);
  const [page, setPage] = useState<ToolTextPage>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const offset = offsets.at(-1);
  useEffect(() => {
    if (offset === undefined) return;
    let active = true;
    setLoading(true); setError(""); setPage(undefined);
    void window.eidosRuntime.readToolText(sessionId, toolCallId, field, sha256, offset)
      .then((value) => { if (active) setPage(value); })
      .catch((cause: unknown) => { if (active) setError(userFacingError(cause)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [sessionId, toolCallId, field, sha256, offset]);
  return <section aria-label={field === "diff" ? t("完整补丁") : field === "content" ? t("完整回答") : t("完整工具结果")}>
    <p>{t("完整{{value}}共 {{totalBytes}} 字节。", { value: field === "diff" ? t("补丁", { context: "inline" }) : field === "content" ? t("回答", { context: "inline" }) : t("结果", { context: "inline" }), totalBytes: totalBytes.toLocaleString(uiLocale()) })}</p>
    {offset === undefined
      ? <button type="button" onClick={() => setOffsets([0])}>{t("查看完整{{value}}", { value: field === "diff" ? t("补丁", { context: "inline" }) : field === "content" ? t("回答", { context: "inline" }) : t("结果", { context: "inline" }) })}</button>
      : <>
        <button type="button" disabled={loading || offsets.length < 2} onClick={() => setOffsets((values) => values.slice(0, -1))}>{t("上一页")}</button>
        <button type="button" disabled={loading || !page || page.nextOffset >= page.totalCharacters} onClick={() => { if (page) setOffsets((values) => [...values, page.nextOffset]); }}>{t("下一页")}</button>
        {page && <><p>{t("字符 {{offset}}–{{nextOffset}} / {{totalCharacters}}", { offset: offset + 1, nextOffset: page.nextOffset, totalCharacters: page.totalCharacters })}</p>{field === "diff" ? <DiffViewer diff={page.content} title={t("完整补丁")} onOpenFile={onOpenFile} /> : <pre className="diff-view">{page.content}</pre>}</>}
      </>}
    {loading && <p role="status">{t("正在读取…")}</p>}
    {error && <p role="alert">{error} <button type="button" onClick={() => setOffsets([])}>{t("重新读取")}</button></p>}
  </section>;
}
