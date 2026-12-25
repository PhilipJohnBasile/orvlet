// Per-action takeover and the replayable audit (specs/takeover-audit.md): at an approval point the
// user can take control of the agent's browser or computer-use step and hand it back, and every
// action decision is recorded so the run can be replayed. Pure: no file system, process, model or
// tool access. The Host owns the journal; the runtime owns the agent's actions.
export const TAKEOVER_AUDIT_LIMITS = {
  /** At most this many entries are kept per task; the oldest fall off. */
  entries: 500,
  /** Tool ids, subjects and notes are stored at most this long. */
  textChars: 500,
} as const;

export type TakeoverAuditKind = "approve" | "deny" | "takeover" | "handback" | "replay";

export interface TakeoverAuditEntry {
  /** 1-based, strictly increasing within a task; the replay order. */
  seq: number;
  /** Recorded time in ms since epoch. */
  at: number;
  kind: TakeoverAuditKind;
  /** The tool the decision was about (approve, deny, replay). */
  tool?: string;
  /** 1-based step number in the task's recorded action order, when known. */
  step?: number;
  /** Who held control when the decision was made. */
  heldBy: "agent" | "user";
  /** A short note (a denial reason, the subject of the replayed step). */
  note?: string;
}

export type TakeoverOwner = "agent" | "user";

export interface TakeoverState {
  owner: TakeoverOwner;
  /** The approval that is open while the user has control, when one was pending at takeover. */
  pendingStep?: { tool: string; step: number };
  audit: TakeoverAuditEntry[];
}

export type TakeoverEvent =
  | { type: "approve"; tool: string; step?: number; note?: string }
  | { type: "deny"; tool: string; step?: number; note?: string }
  | { type: "takeover"; step?: number; tool?: string; note?: string }
  | { type: "handback"; note?: string }
  | { type: "replay"; tool: string; step?: number; note?: string };

export function createTakeoverState(): TakeoverState {
  return { owner: "agent", audit: [] };
}

function shorten(text: string | undefined): string | undefined {
  if (!text) return undefined;
  return text.slice(0, TAKEOVER_AUDIT_LIMITS.textChars);
}

function withEntry(state: TakeoverState, entry: Omit<TakeoverAuditEntry, "seq">): TakeoverState {
  const seq = (state.audit.at(-1)?.seq ?? 0) + 1;
  const audit = [...state.audit, { ...entry, seq }].slice(-TAKEOVER_AUDIT_LIMITS.entries);
  return { ...state, audit };
}

/**
 * Applies one action decision. Control rules (specs/takeover-audit.md, "Control"): the user takes
 * control only at an approval point (while an approval is pending or before the next step), the
 * agent does not act while the user holds control, and handing back resumes the agent at the step
 * it stopped on. Every decision is recorded, in order.
 */
export function applyTakeoverEvent(state: TakeoverState, event: TakeoverEvent, at: number): TakeoverState {
  switch (event.type) {
    case "takeover": {
      if (state.owner === "user") return state;
      const pending = event.tool !== undefined ? { tool: event.tool, step: event.step ?? state.audit.length + 1 } : undefined;
      return withEntry(
        { ...state, owner: "user", ...(pending ? { pendingStep: pending } : {}) },
        { at, kind: "takeover", heldBy: "user", ...(event.step !== undefined ? { step: event.step } : {}), ...(event.tool ? { tool: event.tool } : {}), ...(shorten(event.note) ? { note: shorten(event.note) } : {}) },
      );
    }
    case "handback": {
      if (state.owner !== "user") return state;
      return withEntry(
        { ...state, owner: "agent", pendingStep: undefined },
        { at, kind: "handback", heldBy: "agent", ...(shorten(event.note) ? { note: shorten(event.note) } : {}) },
      );
    }
    case "approve":
    case "deny": {
      // The agent may approve or deny only while it holds control; the user's own decisions are
      // recorded either way, with who made them.
      return withEntry(state, {
        at,
        kind: event.type,
        heldBy: state.owner,
        tool: event.tool.slice(0, TAKEOVER_AUDIT_LIMITS.textChars),
        ...(event.step !== undefined ? { step: event.step } : {}),
        ...(shorten(event.note) ? { note: shorten(event.note) } : {}),
      });
    }
    case "replay": {
      return withEntry(state, {
        at,
        kind: "replay",
        heldBy: state.owner,
        tool: event.tool.slice(0, TAKEOVER_AUDIT_LIMITS.textChars),
        ...(event.step !== undefined ? { step: event.step } : {}),
        ...(shorten(event.note) ? { note: shorten(event.note) } : {}),
      });
    }
  }
}

/** One line of the audit, for a list or an exported replay file, in recorded order. */
export function describeAuditEntry(entry: TakeoverAuditEntry): string {
  const step = entry.step !== undefined ? ` (step ${entry.step})` : "";
  const note = entry.note ? ` — ${entry.note}` : "";
  switch (entry.kind) {
    case "approve":
      return `${entry.seq}. ${entry.heldBy === "user" ? "You" : "The agent"} approved ${entry.tool}${step}${note}`;
    case "deny":
      return `${entry.seq}. ${entry.heldBy === "user" ? "You" : "The agent"} denied ${entry.tool}${step}${note}`;
    case "takeover":
      return `${entry.seq}. You took control${step}${note}`;
    case "handback":
      return `${entry.seq}. You handed control back${note}`;
    case "replay":
      return `${entry.seq}. Replayed ${entry.tool}${step}${note}`;
  }
}

/** The exported audit file (specs/takeover-audit.md, "Replay"): ordered decisions, nothing else. */
export interface TakeoverAuditFile {
  format: "orvlet-takeover-audit";
  version: 1;
  entries: TakeoverAuditEntry[];
}

export function buildTakeoverAuditFile(state: TakeoverState): TakeoverAuditFile {
  return { format: "orvlet-takeover-audit", version: 1, entries: state.audit.map((entry) => ({ ...entry })) };
}

/** Validates an exported audit file that is opened for replay; a string is the reason it is refused. */
export function parseTakeoverAuditFile(text: string): TakeoverAuditFile | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "The audit file is not valid JSON.";
  }
  const record = (value ?? null) as Partial<TakeoverAuditFile> | null;
  if (!record || record.format !== "orvlet-takeover-audit" || record.version !== 1 || !Array.isArray(record.entries)) {
    return "The audit file is not a version 1 takeover audit.";
  }
  const entries: TakeoverAuditEntry[] = [];
  let last = 0;
  for (const entry of record.entries) {
    const candidate = (entry ?? null) as Partial<TakeoverAuditEntry> | null;
    const kind = candidate?.kind;
    if (
      !candidate ||
      typeof candidate.seq !== "number" ||
      !Number.isInteger(candidate.seq) ||
      candidate.seq <= last ||
      typeof candidate.at !== "number" ||
      (kind !== "approve" && kind !== "deny" && kind !== "takeover" && kind !== "handback" && kind !== "replay") ||
      (candidate.heldBy !== "agent" && candidate.heldBy !== "user")
    ) {
      return "The audit file has an entry that is not an ordered action decision.";
    }
    last = candidate.seq;
    entries.push({
      seq: candidate.seq,
      at: candidate.at,
      kind,
      heldBy: candidate.heldBy,
      ...(typeof candidate.tool === "string" ? { tool: candidate.tool } : {}),
      ...(typeof candidate.step === "number" ? { step: candidate.step } : {}),
      ...(typeof candidate.note === "string" ? { note: candidate.note } : {}),
    });
  }
  return { format: "orvlet-takeover-audit", version: 1, entries };
}

/**
 * The agent tools whose steps the takeover gate and audit cover (browser and computer use). The
 * runtime asks the Host to hold a gated ask before it becomes a visible interaction; the Host uses
 * the same predicate for the recorded approval and the execute gate.
 */
export function isTakeoverGatedTool(toolName: string): boolean {
  return (
    toolName === "mcp__node_repl__js" ||
    toolName.startsWith("computer_use") ||
    toolName.startsWith("browser_") ||
    toolName.startsWith("mcp__browser")
  );
}
