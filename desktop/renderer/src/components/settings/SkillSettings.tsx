import { useRef, useState } from "react";
import type { SkillMetadata, SkillRemoval } from "../../contracts.js";
import { userFacingError } from "../../session-state.js";
import type { SettingsPendingAction } from "./settings-types.js";
import { EmptyState } from "../EmptyState.js";
import { SearchInput } from "../SearchInput.js";
import { SegmentedControl } from "../SegmentedControl.js";
import { SkillDetailDialog, SkillIcon } from "./SkillDetailDialog.js";
import { SkillsSettingsIcon } from "./SettingsIcons.js";
import { Toggle } from "../Toggle.js";
import { t } from "../../../../shared/i18n/index.js";

interface SkillSettingsProps {
  skills: SkillMetadata[];
  pendingSkillIds?: ReadonlySet<string> | undefined;
  pendingAction: SettingsPendingAction;
  storageReady: boolean;
  onToggleSkill: (qualifiedId: string, enabled: boolean) => Promise<void>;
  onRemoveSkill: (qualifiedId: string) => Promise<SkillRemoval>;
  onShowToast: (message: string, type?: "success" | "info" | "error") => void;
}

export function SkillSettings({ skills, ...actions }: SkillSettingsProps) {
  const {
    onToggleSkill,
    pendingAction,
    pendingSkillIds = EMPTY_PENDING_SKILL_IDS,
    storageReady,
    onShowToast,
  } = actions;
  const [category, setCategory] = useState<"personal" | "system">("personal");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set());
  const searchRef = useRef<HTMLInputElement>(null);

  const standalone = skills.filter((skill) => skill.sourceKind !== "plugin");
  const selected = standalone.find((skill) => skill.qualifiedId === selectedId);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visible = standalone.filter((skill) => (
    (category === "system" ? skill.sourceKind === "system" : skill.sourceKind !== "system")
    && `${skill.name} ${skill.description}`.toLocaleLowerCase().includes(normalizedQuery)
  )).sort((a, b) => a.name.localeCompare(b.name));

  const isItemBusy = (qualifiedId: string) =>
    togglingIds.has(qualifiedId) ||
    pendingSkillIds.has(qualifiedId) ||
    (pendingAction?.type === "toggle_skill" && pendingAction.qualifiedId === qualifiedId) ||
    (pendingAction?.type === "remove_skill" && pendingAction.qualifiedId === qualifiedId);

  async function handleToggle(qualifiedId: string, enabled: boolean) {
    if (!onToggleSkill || isItemBusy(qualifiedId)) return;
    setTogglingIds((current) => new Set(current).add(qualifiedId));
    try {
      await onToggleSkill(qualifiedId, enabled);
      onShowToast(
        enabled ? t("技能已启用，将从下一次任务生效") : t("技能已禁用，将从下一次任务生效"),
        "success",
      );
    } catch (cause) {
      onShowToast(userFacingError(cause), "error");
    } finally {
      setTogglingIds((current) => {
        const next = new Set(current);
        next.delete(qualifiedId);
        return next;
      });
    }
  }

  return (
    <div className="settings-panel skill-settings">
      <div inert={Boolean(selected)}>
        <div className="settings-panel-header">
          <h1>{t("技能")}</h1>
          <p className="settings-panel-subtitle">{t("管理个人和系统技能。")}</p>
        </div>
        <div className="skill-toolbar">
          <SegmentedControl
            size="md"
            ariaLabel={t("技能分类")}
            value={category}
            options={CATEGORY_OPTIONS}
            onChange={setCategory}
          />
          <SearchInput
            className="skill-search"
            ariaLabel={t("搜索技能")}
            placeholder={t("搜索技能")}
            value={query}
            onChange={setQuery}
          />
        </div>
        <div className="skill-list">
          {visible.map((skill) => {
            const itemBusy = isItemBusy(skill.qualifiedId);
            return (
              <div
                key={skill.qualifiedId}
                className={`skill-row${skill.enabled ? "" : " skill-row--disabled"}`}
              >
                <button
                  type="button"
                  className="skill-row-main"
                  aria-label={t("{{name}}，{{value}}，查看详情", { name: skill.name, value: skill.enabled ? t("已启用") : t("已禁用") })}
                  onClick={() => setSelectedId(skill.qualifiedId)}
                >
                  <SkillIcon name={skill.name} icon={skill.icon} />
                  <span className="skill-row-copy">
                    <span className="skill-row-name">{skill.name}</span>
                    <span className="skill-row-description">{skill.description || t("未提供技能说明")}</span>
                  </span>
                </button>
                <div className="skill-row-action">
                  <Toggle
                    checked={Boolean(skill.enabled)}
                    disabled={itemBusy || !storageReady}
                    label={t("启用或停用 {{name}}", { name: skill.name })}
                    onChange={(enabled) => void handleToggle(skill.qualifiedId, enabled)}
                  />
                </div>
              </div>
            );
          })}
          {visible.length === 0 && (
            <EmptyState
              className="skill-empty"
              icon={<SkillsSettingsIcon />}
              title={query.trim() ? t("没有匹配的技能") : category === "system" ? t("没有系统技能") : t("还没有个人技能")}
              description={query.trim() ? t("请尝试其他名称或关键词。") : t("安装后的技能会显示在这里。")}
            />
          )}
        </div>
      </div>
      <SkillDetailDialog
        skill={selected}
        {...actions}
        onClose={() => setSelectedId(undefined)}
        getFallbackFocus={() => searchRef.current}
      />
    </div>
  );
}

const EMPTY_PENDING_SKILL_IDS: ReadonlySet<string> = new Set();
const CATEGORY_OPTIONS = [
  { value: "personal", get label() { return t("个人"); } },
  { value: "system", get label() { return t("系统"); } },
] as const;
