// Sends xterm input (keystrokes and xterm's own automatic replies) to the Host's terminal
// (specs/agent-launchers.md, Launch: "Input after the program exits"). When the program has ended the
// Host no longer knows the terminal and refuses the write; that input has nowhere to go, so it is
// dropped instead of surfacing as an unhandled rejection in the renderer. Other failures are logged.
import { logger } from "@/logger.js";

type TerminalWrite = (request: { id: string; data: string }) => unknown;

export function isEndedTerminalWriteError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.startsWith("Terminal not found: ");
}

export function sendTerminalInput(write: TerminalWrite, id: string, data: string): void {
  let pending: unknown;
  try {
    pending = write({ id, data });
  } catch (error) {
    if (!isEndedTerminalWriteError(error)) logger.warn("[terminal] input write failed", { error });
    return;
  }
  if (pending && typeof (pending as Promise<unknown>).catch === "function") {
    (pending as Promise<unknown>).catch((error: unknown) => {
      if (!isEndedTerminalWriteError(error)) logger.warn("[terminal] input write failed", { error });
    });
  }
}
