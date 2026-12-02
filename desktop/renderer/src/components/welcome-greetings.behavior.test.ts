import { describe, expect, it } from "vitest";
import {
  GENERAL_NO_PROJECT_GREETINGS,
  GENERAL_WITH_PROJECT_GREETINGS,
  TIME_PERIOD_GREETINGS,
  getTimePeriod,
  pickWelcomeGreeting,
} from "./welcome-greetings.js";

describe("welcome-greetings", () => {
  it("classifies all six time periods accurately", () => {
    expect(getTimePeriod(new Date(2026, 0, 1, 5, 0))).toBe("dawn");
    expect(getTimePeriod(new Date(2026, 0, 1, 8, 59))).toBe("dawn");
    expect(getTimePeriod(new Date(2026, 0, 1, 9, 0))).toBe("morning");
    expect(getTimePeriod(new Date(2026, 0, 1, 11, 29))).toBe("morning");
    expect(getTimePeriod(new Date(2026, 0, 1, 11, 30))).toBe("noon");
    expect(getTimePeriod(new Date(2026, 0, 1, 13, 59))).toBe("noon");
    expect(getTimePeriod(new Date(2026, 0, 1, 14, 0))).toBe("afternoon");
    expect(getTimePeriod(new Date(2026, 0, 1, 17, 59))).toBe("afternoon");
    expect(getTimePeriod(new Date(2026, 0, 1, 18, 0))).toBe("evening");
    expect(getTimePeriod(new Date(2026, 0, 1, 20, 59))).toBe("evening");
    expect(getTimePeriod(new Date(2026, 0, 1, 21, 0))).toBe("lateNight");
    expect(getTimePeriod(new Date(2026, 0, 1, 4, 59))).toBe("lateNight");
  });

  it("keeps template placeholders consistent across all pools", () => {
    for (const template of GENERAL_NO_PROJECT_GREETINGS) {
      expect(template).not.toContain("{project}");
    }
    for (const template of GENERAL_WITH_PROJECT_GREETINGS) {
      expect(template).toContain("{project}");
    }
    for (const pool of Object.values(TIME_PERIOD_GREETINGS)) {
      expect(pool.prefixes.length).toBeGreaterThan(0);
      for (const template of pool.noProject) {
        expect(template).not.toContain("{project}");
      }
      for (const template of pool.withProject) {
        expect(template).toContain("{project}");
      }
    }
  });

  it("picks direct and timed greetings with or without a project", () => {
    const morning = new Date(2026, 0, 1, 10, 0);

    const timedWithProject = pickWelcomeGreeting({
      projectName: "Eidos",
      now: morning,
      random: () => 0,
    });
    expect(timedWithProject.project).toBe("Eidos");
    expect(timedWithProject.text).toContain("上午好");
    expect(timedWithProject.text).toContain("Eidos");

    const directNoProject = pickWelcomeGreeting({
      projectName: null,
      now: morning,
      random: () => 0.8,
    });
    expect(directNoProject.project).toBeUndefined();
    expect(GENERAL_NO_PROJECT_GREETINGS).toContain(directNoProject.text);
  });

  it("avoids repeating the excluded greeting when alternatives exist", () => {
    const seq = [0.8, 0, 0.8, 0.5];
    let index = 0;
    const nextRandom = () => seq[index++] ?? 0.5;

    const first = pickWelcomeGreeting({ random: () => 0.8 });
    const second = pickWelcomeGreeting({
      excludeText: first.text,
      random: nextRandom,
    });
    expect(second.text).not.toBe(first.text);
  });
});
