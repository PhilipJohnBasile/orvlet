/**
 * The window's open terminals (specs/terminal-workbench.md, "Services and ownership"): one entry per
 * xterm instance with a running PTY, for the overview, dispatch, workflows, clips and the split
 * grid. The renderer owns this; the Local Host still owns the PTYs.
 */
import { useSyncExternalStore } from "react";
import type { Terminal as XTerm } from "@xterm/xterm";
import type { IServiceAccessor } from "@orvlet/services";
import type { TerminalShellIntegrationInfo } from "@orvlet/shared/terminal-shell-integration";
import { bracketTerminalPaste, prepareTerminalInsertion } from "@orvlet/shared/terminal-insertion";
import type { TerminalBlockTracker } from "@/terminal/terminalBlockTracker.js";

export type TerminalWorkbenchRequest =
  | { kind: "blocks" }
  | { kind: "editor" }
  | { kind: "commandMode" }
  /** Row 2498: the multi-line input for the coding agent running in this terminal. */
  | { kind: "agentInput" }
  | { kind: "askBlock"; blockId: string }
  | { kind: "bookmarkBlock"; blockId: string }
  /** "Add to chat" for the text the user selected in this terminal. */
  | { kind: "addSelection"; text: string };

export interface TerminalInstanceEntry {
  /** The terminal tab or side-pane session id (unique in this window). */
  sessionId: string;
  terminalId: string;
  term: XTerm;
  services: IServiceAccessor;
  /** `workspaceIdentity?.trim() || workspacePath`. */
  workspaceKey: string;
  /** The folder the terminal started in. */
  cwd: string;
  label: string;
  shell: string | null;
  shellIntegration: TerminalShellIntegrationInfo | null;
  tracker: TerminalBlockTracker;
  surface: "panel" | "side-pane";
  createdAt: number;
  focus(): void;
  /** Asks the session's workbench UI to open something. */
  request(request: TerminalWorkbenchRequest): void;
  /** Row 2386: opens this terminal's find bar with a query from the unified search. */
  openSearch?(query: string): void;
  /** The session's workbench UI listens here for `request`. */
  requestListeners: Set<(request: TerminalWorkbenchRequest) => void>;
  /** Output taps (recording); called with every chunk written to the terminal. */
  dataTaps: Set<(data: string) => void>;
}

const entries = new Map<string, TerminalInstanceEntry>();
const listeners = new Set<() => void>();
let snapshot: TerminalInstanceEntry[] = [];

function emit(): void {
  snapshot = [...entries.values()].sort((a, b) => a.createdAt - b.createdAt);
  for (const listener of Array.from(listeners)) listener();
}

export const terminalInstanceRegistry = {
  register(entry: TerminalInstanceEntry): () => void {
    entries.set(entry.sessionId, entry);
    emit();
    return () => {
      if (entries.get(entry.sessionId) === entry) {
        entries.delete(entry.sessionId);
        emit();
      }
    };
  },
  /** Label or state changed (for example the shell label); listeners re-read the entries. */
  touch(): void {
    emit();
  },
  get(sessionId: string): TerminalInstanceEntry | undefined {
    return entries.get(sessionId);
  },
  getByTerm(term: XTerm): TerminalInstanceEntry | undefined {
    for (const entry of entries.values()) if (entry.term === term) return entry;
    return undefined;
  },
  list(): TerminalInstanceEntry[] {
    return snapshot;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export function useTerminalInstances(): TerminalInstanceEntry[] {
  return useSyncExternalStore(terminalInstanceRegistry.subscribe, terminalInstanceRegistry.list, terminalInstanceRegistry.list);
}

export function createTerminalInstanceEntry(
  params: Omit<TerminalInstanceEntry, "createdAt" | "focus" | "request" | "requestListeners" | "dataTaps">,
): TerminalInstanceEntry {
  const requestListeners = new Set<(request: TerminalWorkbenchRequest) => void>();
  return {
    ...params,
    createdAt: Date.now(),
    focus: () => params.term.focus(),
    requestListeners,
    request: (request) => {
      for (const listener of Array.from(requestListeners)) listener(request);
    },
    dataTaps: new Set(),
  };
}

export type TerminalWriteOutcome = { ok: true } | { ok: false; message: string };

/** How long a Return waits after a pasted multi-line block (row 2499). */
export const MULTILINE_SUBMIT_DELAY_MS = 150;

/**
 * Puts text at the terminal's prompt (never runs it) or, with `run`, also presses Return.
 * Control characters are removed; multi-line text needs bracketed paste.
 */
export function sendTextToTerminal(
  entry: TerminalInstanceEntry,
  text: string,
  options: { run?: boolean; submitDelayMs?: number } = {},
): TerminalWriteOutcome {
  const prepared = prepareTerminalInsertion(text, { bracketedPaste: entry.term.modes.bracketedPasteMode });
  if (!prepared.ok) return { ok: false, message: prepared.message };
  // Same as a paste (newlines become CR inside bracketed paste), through xterm's input path.
  entry.term.input(bracketTerminalPaste(prepared.text, entry.term.modes.bracketedPasteMode), true);
  // Return goes through the same input path as typing. Neither is the user's own input, so
  // broadcast input never copies it to other terminals.
  if (options.run) {
    // Row 2499: a TUI agent can swallow a Return that arrives with a pasted block, so a multi-line paste is submitted
    // after a short delay (the caller may set another delay, or 0 for none).
    const delay = options.submitDelayMs ?? (/[\r\n]/u.test(prepared.text) ? MULTILINE_SUBMIT_DELAY_MS : 0);
    if (delay > 0) setTimeout(() => entry.term.input("\r", true), delay);
    else entry.term.input("\r", true);
  }
  entry.focus();
  return { ok: true };
}

/** Plain text of the last `count` non-empty screen lines. */
export function readScreenTail(entry: TerminalInstanceEntry, count: number): string[] {
  const buffer = entry.term.buffer.active;
  const lines: string[] = [];
  const last = buffer.baseY + buffer.cursorY;
  for (let index = last; index >= 0 && lines.length < count; index -= 1) {
    const text = buffer.getLine(index)?.translateToString(true) ?? "";
    if (text.trim() || lines.length > 0) lines.unshift(text);
  }
  while (lines.length > 0 && !lines[0]!.trim()) lines.shift();
  return lines.slice(-count);
}
