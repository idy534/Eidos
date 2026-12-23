import { useEffect, useRef, useState } from "react";
import { EidosMark } from "./EidosMark.js";
import { pickWelcomeGreeting, type WelcomeGreetingParts } from "./welcome-greetings.js";
import { t } from "../../../shared/i18n/index.js";
import { useLanguage } from "../i18n.js";

interface WelcomeMessageProps {
  projectName?: string | null | undefined;
  sessionId?: string | undefined;
}

export function WelcomeMessage({ projectName, sessionId }: WelcomeMessageProps) {
  const normalizedProject = projectName?.trim() || null;
  const [greeting, setGreeting] = useState<WelcomeGreetingParts>(() =>
    pickWelcomeGreeting({ projectName: normalizedProject }),
  );
  const [swapKey, setSwapKey] = useState(0);
  const language = useLanguage();
  const previousContext = useRef({ projectName: normalizedProject, sessionId, language });

  useEffect(() => {
    const prev = previousContext.current;
    if (prev.projectName === normalizedProject && prev.sessionId === sessionId && prev.language === language) {
      return;
    }
    previousContext.current = { projectName: normalizedProject, sessionId, language };
    setGreeting((current) =>
      pickWelcomeGreeting({
        projectName: normalizedProject,
        excludeText: current.text,
      }),
    );
    setSwapKey((value) => value + 1);
  }, [normalizedProject, sessionId, language]);

  const handleShuffle = () => {
    setGreeting((current) =>
      pickWelcomeGreeting({
        projectName: normalizedProject,
        excludeText: current.text,
      }),
    );
    setSwapKey((value) => value + 1);
  };

  return (
    <div className="empty-state">
      <button
        type="button"
        className="empty-hero"
        onClick={handleShuffle}
        aria-label={t("换一句欢迎语")}
        title={t("点击换一句")}
      >
        <EidosMark className="empty-logo" variant="hero" />
      </button>
      <h2 key={swapKey} className="welcome-greeting">
        {greeting.before}
        {greeting.project ? <span className="welcome-project-token">{greeting.project}</span> : null}
        {greeting.after}
      </h2>
    </div>
  );
}
