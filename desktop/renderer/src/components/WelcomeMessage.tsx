import { useEffect, useRef, useState } from "react";
import { EidosMark } from "./EidosMark.js";
import { pickWelcomeGreeting, type WelcomeGreetingParts } from "./welcome-greetings.js";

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
  const previousContext = useRef<{ projectName: string | null; sessionId: string | undefined }>({
    projectName: normalizedProject,
    sessionId,
  });

  useEffect(() => {
    const prev = previousContext.current;
    if (prev.projectName === normalizedProject && prev.sessionId === sessionId) {
      return;
    }
    previousContext.current = { projectName: normalizedProject, sessionId };
    setGreeting((current) =>
      pickWelcomeGreeting({
        projectName: normalizedProject,
        excludeText: current.text,
      }),
    );
    setSwapKey((value) => value + 1);
  }, [normalizedProject, sessionId]);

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
        aria-label="换一句欢迎语"
        title="点击换一句"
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
