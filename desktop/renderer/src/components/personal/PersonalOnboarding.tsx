import { useState } from "react";
import { Button } from "../Button.js";
import { PersonalBubbleSlips } from "./PersonalDecisionBubble.js";
import { SparkIcon } from "./PersonalIcons.js";
import { t } from "../../../../shared/i18n/index.js";

const NAME_PRESETS = [
  { get id() { return t("小耀"); }, get title() { return t("叫你「小耀」"); }, get description() { return t("明亮利落，像随时在线的搭档"); } },
  { get id() { return t("小逗"); }, get title() { return t("叫你「小逗」"); }, get description() { return t("像逗号一样，话题没讲完还能接着聊"); } },
  { id: "Eido", get title() { return t("叫你「Eido」"); }, get description() { return t("Eidos 专属伙伴艾多，记住上下文并陪你推进"); } },
] as const;

const STARTER_PROMPTS = [
  { id: "plan-day", get title() { return t("帮我理清今天最重要的三件事"); }, get description() { return t("先聊清楚优先级，再决定要不要展开执行"); } },
  { id: "research", get title() { return t("帮我调研一个主题并整理成文档"); }, get description() { return t("在后台推进，做好直接把成果发回聊天里"); } },
  { id: "draft", get title() { return t("帮我起草一段发给团队的进展同步"); }, get description() { return t("多轮微调语气，确认后再使用"); } },
] as const;

export function PersonalOnboarding({
  customName,
  displayName,
  onSaveName,
  onQuickPrompt,
}: {
  customName: string | undefined;
  displayName: string;
  onSaveName: (name: string) => void;
  onQuickPrompt: (text: string) => void;
}) {
  const [justNamed, setJustNamed] = useState(false);
  const [editingCustom, setEditingCustom] = useState(false);
  const [customDraft, setCustomDraft] = useState("");
  const [pickedPreset, setPickedPreset] = useState<string | undefined>(undefined);

  const commitName = (next: string) => {
    const trimmed = next.trim();
    if (!trimmed) return;
    setPickedPreset(trimmed);
    onSaveName(trimmed);
    setJustNamed(true);
    setEditingCustom(false);
    setCustomDraft("");
  };

  if (!customName) {
    return (
      <div className="personal-onboarding">
        <div className="personal-turn-group personal-turn-group--agent">
          <div className="personal-bubble-row">
            <div className="personal-bubble personal-bubble--agent">
              <p>
                {t("嗨！我是你的 Eidos 个人助理。平时有想查的事、想推进的活动，或者随口想聊的想法，都可以直接发给我，我会记住上下文并在后台帮你处理。")}
              </p>
            </div>
          </div>
          <div className="personal-bubble-row">
            <div className="personal-bubble personal-bubble--agent personal-bubble--wide">
              <p>{t("先给我取个名字吧？选一个顺口的，或者自定义你喜欢的名字。")}</p>
              <PersonalBubbleSlips
                options={[
                  ...NAME_PRESETS.map((preset) => ({
                    id: preset.id,
                    title: preset.title,
                    description: preset.description,
                    selected: pickedPreset === preset.id,
                    onClick: () => commitName(preset.id),
                  })),
                  {
                    id: "custom",
                    title: t("自己取一个名字…"),
                    description: t("随时都可以在右上角资料面板修改"),
                    selected: editingCustom,
                    onClick: () => setEditingCustom((v) => !v),
                  },
                ]}
              />
              {editingCustom && (
                <form
                  className="personal-onboarding-rename"
                  onSubmit={(event) => {
                    event.preventDefault();
                    commitName(customDraft);
                  }}
                >
                  <input
                    type="text"
                    className="personal-inline-input"
                    aria-label={t("自定义助理名称")}
                    placeholder={t("输入名字，例如：小耀、YaoYao…")}
                    maxLength={24}
                    autoFocus
                    value={customDraft}
                    onChange={(event) => setCustomDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setEditingCustom(false);
                      }
                    }}
                  />
                  <Button type="submit" variant="primary" size="small" disabled={!customDraft.trim()}>
                    {t("确定")}
                  </Button>
                </form>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="personal-onboarding">
      {justNamed && (
        <div className="personal-turn-group personal-turn-group--user">
          <div className="personal-bubble-row">
            <div className="personal-bubble personal-bubble--user">{t("叫你 {{displayName}}", { displayName })}</div>
          </div>
        </div>
      )}
      <div className="personal-turn-group personal-turn-group--agent">
        {justNamed && (
          <div className="personal-bubble-row">
            <div className="personal-bubble personal-bubble--agent">
              <p>{t("「{{displayName}}」好听，我把名字存好了，以后就叫我 {{displayName2}}。", { displayName, displayName2: displayName })}</p>
            </div>
          </div>
        )}
        <div className="personal-bubble-row">
          <div className="personal-bubble personal-bubble--agent personal-bubble--wide">
            <p>
              {justNamed
                ? t("现在有想让我先帮你推进的事吗？直接发消息就行，或者点下面试试看：")
                : t("嗨，我是 {{displayName}}。今天有什么想聊的，或者交给我推进的活动？", { displayName })}
            </p>
            <PersonalBubbleSlips
              options={STARTER_PROMPTS.map((item) => ({
                id: item.id,
                title: item.title,
                description: item.description,
                icon: <SparkIcon width={14} height={14} />,
                onClick: () => onQuickPrompt(item.title),
              }))}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
