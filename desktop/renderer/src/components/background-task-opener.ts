import { createContext, useContext } from "react";

/** Opens the background task panel, at one command when its ToolCall id is given. */
export const BackgroundTaskOpener = createContext<((toolCallId?: string) => void) | undefined>(undefined);

export function useBackgroundTaskOpener(): ((toolCallId?: string) => void) | undefined {
  return useContext(BackgroundTaskOpener);
}
