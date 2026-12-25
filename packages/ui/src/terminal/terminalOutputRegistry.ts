// Readers of live terminal output by terminal tab id (row 2686): lets a terminal tab dragged into the agent
// pane give the agent its output while the user keeps using the same terminal session.
import type { IDisposable, Terminal as XTerm } from "@xterm/xterm";
import { readBufferLines } from "./terminalBlockTracker.js";

/** Most recent lines handed to the agent from one terminal. */
export const TERMINAL_CONTEXT_MAX_LINES = 400;

const readers = new Map<string, () => string>();

export function registerTerminalOutputReader(sessionId: string, term: XTerm): IDisposable {
  const read = () => {
    const last = term.buffer.active.length - 1;
    return readBufferLines(term, Math.max(0, last - TERMINAL_CONTEXT_MAX_LINES + 1), last);
  };
  readers.set(sessionId, read);
  return { dispose: () => { if (readers.get(sessionId) === read) readers.delete(sessionId); } };
}

/** The terminal's recent output, or null when no live terminal has this id. */
export function readTerminalOutput(sessionId: string): string | null {
  return readers.get(sessionId)?.() ?? null;
}
