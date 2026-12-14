import { useEffect, useState } from "react";
import type { PersonalActivities, PersonalActivityDetail, PersonalWork } from "../../../../shared/personal.js";
import { userFacingError } from "../../session-state.js";

// List and detail have different, stable cursors. Never substitute the current Run of
// the same work if an older row is deleted or a previous request finishes late.
export function usePersonalActivities(enabled: boolean, works: PersonalWork[], activityId?: string) {
  const [list, setList] = useState<PersonalActivities>({ items: [] });
  const [detail, setDetail] = useState<PersonalActivityDetail>();
  const [pages, setPages] = useState(1);
  const [stepPages, setStepPages] = useState(1);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setStepPages(1);
    setDetail(undefined);
  }, [activityId]);

  useEffect(() => {
    if (!enabled) {
      setPages(1);
      setList({ items: [] });
      return;
    }
    let current = true;
    setError("");
    setLoading(true);
    async function read() {
      if (activityId) {
        const result = await window.eidosRuntime.personal("personal/readActivity", { activityId });
        for (let i = 1; current && i < stepPages && result.after; i++) {
          const page = await window.eidosRuntime.personal("personal/readActivity", { activityId, after: result.after });
          result.steps.push(...page.steps);
          result.after = page.after ?? null;
        }
        if (current) setDetail(result);
      } else {
        const result = await window.eidosRuntime.personal("personal/listActivities", {});
        for (let i = 1; current && i < pages && result.before; i++) {
          const page = await window.eidosRuntime.personal("personal/listActivities", { before: result.before });
          result.items.push(...page.items);
          result.before = page.before ?? null;
        }
        if (current) setList(result);
      }
    }
    void read().catch((cause) => {
      if (current) setError(userFacingError(cause));
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [enabled, works, activityId, pages, stepPages]);

  return {
    list, detail: detail?.activity.id === activityId ? detail : undefined, error, loading,
    more: () => activityId ? setStepPages((n) => n + 1) : setPages((n) => n + 1),
  };
}
