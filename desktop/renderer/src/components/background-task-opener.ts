import { createContext, useContext } from "react";

/** Opens the background task panel, at one command when its ToolCall id is given. */
export const BackgroundTaskOpener = createContext<((toolCallId?: string) => void) | undefined>(undefined);

export function useBackgroundTaskOpener(): ((toolCallId?: string) => void) | undefined {
  return useContext(BackgroundTaskOpener);
}

/** Ends the foreground wait of a running Shell command, like Ctrl+B in a terminal. */
export const ShellBackgroundMover = createContext<((runId: string, toolCallId: string) => Promise<void>) | undefined>(undefined);

export function useShellBackgroundMover(): ((runId: string, toolCallId: string) => Promise<void>) | undefined {
  return useContext(ShellBackgroundMover);
}
