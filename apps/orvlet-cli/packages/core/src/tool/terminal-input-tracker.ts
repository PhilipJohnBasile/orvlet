// What has been typed into each interactive terminal, so the shell policy can review a TerminalWrite
// with the context of the running session (specs/approval-reviewer.md, "Tracking terminal input"):
// the start command, every line submitted before (bounded), and the text typed since the last
// submitted line. The terminal tool handlers record writes after they reached the terminal; anything
// the tracker cannot follow makes the current line unknown or the history incomplete.

const MAX_TRACKED_TERMINALS = 256;
/** Unsubmitted text beyond this is not followed; the line becomes unknown. */
export const TERMINAL_TRACKED_LINE_MAX_CHARS = 8_000;
/** History bound: beyond it, every further submitted line asks the user. */
export const TERMINAL_HISTORY_MAX_LINES = 64;
export const TERMINAL_HISTORY_MAX_CHARS = 16_000;

export interface TrackedTerminalInput {
  /** The command the terminal was started with. */
  readonly command: string;
  /** Text typed since the last submitted line; undefined when it cannot be known. */
  readonly pendingLine: string | undefined;
  /** Lines submitted before, oldest first (complete while `historyComplete`). */
  readonly history: readonly string[];
  /** False once a submitted line was unknown or the history went over its bound. */
  readonly historyComplete: boolean;
  /** The terminal was started outside the command sandbox (elevated); its input needs approval. */
  readonly elevated?: boolean;
}

/** Keys that only interrupt: they submit nothing. */
const INTERRUPT_KEYS = new Set(["ctrl-c", "ctrl-z", "escape"]);

export function isInterruptTerminalKey(key: string): boolean {
  return INTERRUPT_KEYS.has(key);
}

/** Carriage return, line feed or both: each ends a submitted line. */
export const TERMINAL_LINE_BREAK = /\r\n|\r|\n/u;

/**
 * Control characters other than line breaks (tab completion, escape sequences, ctrl-u and so on),
 * C1 controls, line and paragraph separators and other non-printing characters (format, private
 * use, unassigned) change the line in ways the agent cannot see.
 */
export function hasTerminalControlCharacters(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\p{Cf}\p{Co}\p{Cn}]/u.test(text);
}

/** TerminalWrite keys whose effect the reviewers can judge from the tracked line. */
const REVIEWABLE_TERMINAL_KEYS = new Set(["enter", "ctrl-c", "ctrl-d"]);

/** True for a key (tab, arrows, escape and the like) whose effect cannot be seen from the text. */
export function isUnreviewableTerminalKey(key: unknown): boolean {
  return typeof key === "string" && !REVIEWABLE_TERMINAL_KEYS.has(key);
}

interface Write {
  input?: string;
  key?: string;
  submit?: boolean;
}

export class TerminalInputTracker {
  private readonly entries = new Map<string, TrackedTerminalInput>();

  private static keyOf(sessionId: string, terminalId: string): string {
    return `${sessionId}\n${terminalId}`;
  }

  /** A new terminal starts with an empty line and no history. */
  recordStart(sessionId: string, terminalId: string, command: string, elevated = false): void {
    this.set(sessionId, terminalId, {
      command,
      pendingLine: "",
      history: [],
      historyComplete: true,
      ...(elevated ? { elevated: true } : {}),
    });
  }

  /** The state for a terminal, or undefined when the tracker has not seen it. */
  get(sessionId: string, terminalId: string): TrackedTerminalInput | undefined {
    return this.entries.get(TerminalInputTracker.keyOf(sessionId, terminalId));
  }

  /** Records a write that reached the terminal. */
  recordWrite(sessionId: string, terminalId: string, write: Write): void {
    const current = this.get(sessionId, terminalId);
    if (!current) return;
    this.set(sessionId, terminalId, nextState(current, write));
  }

  /** A write whose effect is uncertain (it failed part way): the line and history are unknown. */
  markUnknown(sessionId: string, terminalId: string): void {
    const current = this.get(sessionId, terminalId);
    if (current) this.set(sessionId, terminalId, { ...current, pendingLine: undefined, historyComplete: false });
  }

  forget(sessionId: string, terminalId: string): void {
    this.entries.delete(TerminalInputTracker.keyOf(sessionId, terminalId));
  }

  private set(sessionId: string, terminalId: string, value: TrackedTerminalInput): void {
    const key = TerminalInputTracker.keyOf(sessionId, terminalId);
    this.entries.delete(key);
    this.entries.set(key, value);
    // Dropping the oldest entry is safe: an untracked terminal counts as unknown.
    while (this.entries.size > MAX_TRACKED_TERMINALS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/** Appends submitted lines; an unknown line or one over the bound makes the history incomplete. */
export function appendHistory(
  state: Pick<TrackedTerminalInput, "history" | "historyComplete">,
  submitted: ReadonlyArray<string | undefined>,
): Pick<TrackedTerminalInput, "history" | "historyComplete"> {
  if (submitted.length === 0) return state;
  if (!state.historyComplete || submitted.some((line) => line === undefined)) {
    return { history: state.history, historyComplete: false };
  }
  const history = [...state.history, ...(submitted as string[])];
  const chars = history.reduce((total, line) => total + line.length + 1, 0);
  if (history.length > TERMINAL_HISTORY_MAX_LINES || chars > TERMINAL_HISTORY_MAX_CHARS) {
    return { history: state.history, historyComplete: false };
  }
  return { history, historyComplete: true };
}

function nextState(current: TrackedTerminalInput, write: Write): TrackedTerminalInput {
  const pending = current.pendingLine;
  if (write.key) {
    if (write.key === "enter") return { ...current, ...appendHistory(current, [pending]), pendingLine: "" };
    if (write.key === "ctrl-c") return { ...current, pendingLine: "" };
    if (write.key === "ctrl-d") {
      // On an empty line it ends input. On a non-empty one a program may run the line or only edit
      // it, and Orvlet cannot tell which: the line is unknown afterwards, whatever the program.
      if (pending === "") return current;
      return { ...current, pendingLine: undefined };
    }
    // Editing keys and the other interrupts change the line in ways the agent cannot see.
    return { ...current, pendingLine: undefined };
  }
  const text = write.input ?? "";
  if (hasTerminalControlCharacters(text)) return { ...current, pendingLine: undefined, historyComplete: false };
  const lines = text.split(TERMINAL_LINE_BREAK);
  const submitted = write.submit !== false ? lines : lines.slice(0, -1);
  const withPending = submitted.map((line, index) => (index === 0 ? (pending === undefined ? undefined : pending + line) : line));
  const history = appendHistory(current, withPending);
  if (write.submit !== false) return { ...current, ...history, pendingLine: "" };
  const tail = lines.at(-1) ?? "";
  const next = lines.length > 1 ? tail : pending === undefined ? undefined : pending + tail;
  return {
    ...current,
    ...history,
    pendingLine: next === undefined || next.length > TERMINAL_TRACKED_LINE_MAX_CHARS ? undefined : next,
  };
}

/** The agent process's tracker, shared by the terminal handlers and the shell policy gate. */
export const terminalInputTracker = new TerminalInputTracker();
