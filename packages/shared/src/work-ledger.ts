// Acceptance-tracked work queue for agent teams (specs/work-ledger.md, ledger row 2901). Pure
// domain: requirements are rows in one append-only ledger; an agent claims the easiest unclaimed
// row, works it, and files a verdict with evidence. The fold is the coordinator: it refuses a
// stale claim, a claim on a held row and a Have without a named real run, and it applies an
// accepted verdict immediately. Every change carries the row's expected revision, so two agents
// that race for one row cannot both win.
//
// This is the workflow that built Orvlet itself (docs/parity-data), made a product feature: the
// same Missing/Partial/Have statuses, sizes, evidence and realRun receipt, with holds and stale
// claims surfaced instead of silently blocking the queue.

export const WORK_LEDGER_EVENT_VERSION = 1 as const;

export const WORK_LEDGER_SIZES = ["S", "M", "L"] as const;
export type WorkLedgerSize = (typeof WORK_LEDGER_SIZES)[number];

export const WORK_LEDGER_STATUSES = ["Missing", "Partial", "Have"] as const;
export type WorkLedgerStatus = (typeof WORK_LEDGER_STATUSES)[number];

export const WORK_LEDGER_VERDICTS = ["HAVE", "PARTIAL"] as const;
export type WorkLedgerVerdictKind = (typeof WORK_LEDGER_VERDICTS)[number];

/** "Have needs a named real run": the receipt a Have verdict must name. */
export const WORK_LEDGER_REAL_RUN_KINDS = ["app", "model", "engine", "github", "cli"] as const;
export type WorkLedgerRealRunKind = (typeof WORK_LEDGER_REAL_RUN_KINDS)[number];

export const WORK_LEDGER_STALE_CLAIM_MS = 2 * 60 * 60_000;

export const WORK_LEDGER_LIMITS = {
  requirement: 2_000,
  evidence: 8_000,
  notes: 8_000,
  receipt: 1_024,
  name: 64,
  holdReason: 1_000,
  /** A ledger larger than this refuses new events instead of growing without bound. */
  logBytes: 8 * 1024 * 1024,
} as const;

export interface WorkLedgerActor {
  /** An agent name or `coordinator`; `user` is the person in the desktop. */
  readonly name: string;
  readonly sessionId?: string;
}

export interface WorkLedgerRealRun {
  readonly kind: WorkLedgerRealRunKind;
  /** Path to the receipt or log of the run, relative to the project or absolute. */
  readonly receipt: string;
}

export interface WorkLedgerVerdict {
  readonly verdict: WorkLedgerVerdictKind;
  readonly evidence: string;
  readonly notes?: string;
  readonly realRun?: WorkLedgerRealRun;
  /** The agent (or coordinator) that filed it. */
  readonly by: string;
  readonly at: number;
}

export interface WorkLedgerClaim {
  readonly by: string;
  /** The filing token the claimant received; a verdict must present it. */
  readonly token: string;
  readonly at: number;
}

export interface WorkLedgerHold {
  readonly reason: string;
  readonly by: string;
  readonly at: number;
}

export interface WorkLedgerRow {
  readonly i: number;
  readonly requirement: string;
  readonly size: WorkLedgerSize;
  readonly status: WorkLedgerStatus;
  readonly notes: string;
  readonly claim?: WorkLedgerClaim;
  readonly hold?: WorkLedgerHold;
  readonly verdict?: WorkLedgerVerdict;
  readonly filedAt?: number;
  readonly revision: number;
  readonly addedBy: string;
  readonly addedAt: number;
  readonly updatedAt: number;
}

export type WorkLedgerRejection =
  | "stale_revision"
  | "unknown_row"
  | "duplicate_id"
  | "held"
  | "claimed_by_other"
  | "not_claimed"
  | "stale_claim"
  | "already_have"
  | "invalid_verdict"
  | "invalid";

export type WorkLedgerOutcome =
  | { readonly applied: true }
  | { readonly applied: false; readonly reason: WorkLedgerRejection; readonly message?: string };

interface EventBase {
  readonly v: typeof WORK_LEDGER_EVENT_VERSION;
  readonly id: string;
  readonly at: number;
  readonly actor: WorkLedgerActor;
}

export type WorkLedgerEvent =
  | (EventBase & { readonly type: "row.added"; readonly row: { readonly i: number; readonly requirement: string; readonly size: WorkLedgerSize; readonly notes?: string } })
  | (EventBase & { readonly type: "row.claimed"; readonly i: number; readonly expectedRevision: number; readonly by: string; readonly token: string })
  | (EventBase & { readonly type: "row.released"; readonly i: number; readonly expectedRevision: number; readonly by: string; readonly token?: string })
  | (EventBase & { readonly type: "row.held"; readonly i: number; readonly expectedRevision: number; readonly reason: string })
  | (EventBase & { readonly type: "row.unheld"; readonly i: number; readonly expectedRevision: number })
  | (EventBase & { readonly type: "row.verdict"; readonly i: number; readonly expectedRevision: number; readonly token?: string; readonly verdict: WorkLedgerVerdict })
  | (EventBase & { readonly type: "row.reopened"; readonly i: number; readonly expectedRevision: number; readonly reason: string });

export interface WorkLedgerState {
  readonly rows: readonly WorkLedgerRow[];
  readonly outcomes: ReadonlyMap<string, WorkLedgerOutcome>;
}

export interface WorkLedgerSnapshot {
  readonly rows: readonly WorkLedgerRow[];
  readonly summary: Readonly<Record<WorkLedgerStatus, number>>;
  /** The easiest row an agent may claim now. */
  readonly next?: Pick<WorkLedgerRow, "i" | "requirement" | "size" | "status">;
  readonly staleClaims: readonly { readonly i: number; readonly by: string; readonly at: number; readonly ageMs: number }[];
  readonly holds: readonly { readonly i: number; readonly reason: string; readonly by: string; readonly at: number }[];
}

const SIZE_ORDER: Record<WorkLedgerSize, number> = { S: 0, M: 1, L: 2 };
const STATUS_ORDER: Record<WorkLedgerStatus, number> = { Missing: 0, Partial: 1, Have: 2 };

export function isWorkLedgerSize(value: unknown): value is WorkLedgerSize {
  return typeof value === "string" && (WORK_LEDGER_SIZES as readonly string[]).includes(value);
}

export function isWorkLedgerStatus(value: unknown): value is WorkLedgerStatus {
  return typeof value === "string" && (WORK_LEDGER_STATUSES as readonly string[]).includes(value);
}

export function isWorkLedgerVerdictKind(value: unknown): value is WorkLedgerVerdictKind {
  return typeof value === "string" && (WORK_LEDGER_VERDICTS as readonly string[]).includes(value);
}

export function isWorkLedgerRealRunKind(value: unknown): value is WorkLedgerRealRunKind {
  return typeof value === "string" && (WORK_LEDGER_REAL_RUN_KINDS as readonly string[]).includes(value);
}

/** Why a verdict cannot be filed, or undefined when it can. The same words the CLI and UI show. */
export function workLedgerVerdictProblem(verdict: WorkLedgerVerdict): string | undefined {
  if (verdict.evidence.trim().length === 0) return "A verdict needs its evidence.";
  if (!isWorkLedgerVerdictKind(verdict.verdict)) return "The verdict must be HAVE or PARTIAL.";
  if (verdict.verdict === "HAVE") {
    if (!verdict.realRun) return "Have needs a named real run: pass the run's kind and its receipt.";
    if (!isWorkLedgerRealRunKind(verdict.realRun.kind)) return "The real run's kind must be app, model, engine, github or cli.";
    if (verdict.realRun.receipt.trim().length === 0) return "Have needs the receipt path of the real run.";
  }
  if (verdict.verdict === "PARTIAL" && (verdict.notes ?? "").trim().length === 0) return "Partial needs a note saying what remains.";
  return undefined;
}

function validVerdict(value: unknown): value is WorkLedgerVerdict {
  if (typeof value !== "object" || value === null) return false;
  const verdict = value as Partial<WorkLedgerVerdict>;
  return (
    isWorkLedgerVerdictKind(verdict.verdict) &&
    typeof verdict.evidence === "string" &&
    verdict.evidence.length <= WORK_LEDGER_LIMITS.evidence &&
    typeof verdict.by === "string" &&
    typeof verdict.at === "number" &&
    (verdict.notes === undefined || (typeof verdict.notes === "string" && verdict.notes.length <= WORK_LEDGER_LIMITS.notes)) &&
    (verdict.realRun === undefined ||
      (typeof verdict.realRun === "object" &&
        verdict.realRun !== null &&
        isWorkLedgerRealRunKind((verdict.realRun as WorkLedgerRealRun).kind) &&
        typeof (verdict.realRun as WorkLedgerRealRun).receipt === "string" &&
        (verdict.realRun as WorkLedgerRealRun).receipt.length <= WORK_LEDGER_LIMITS.receipt))
  );
}

const rejected = (reason: WorkLedgerRejection, message?: string): WorkLedgerOutcome =>
  message ? { applied: false, reason, message } : { applied: false, reason };

function isActor(value: unknown): value is WorkLedgerActor {
  if (typeof value !== "object" || value === null) return false;
  const actor = value as Partial<WorkLedgerActor>;
  return typeof actor.name === "string" && actor.name.length > 0 && actor.name.length <= WORK_LEDGER_LIMITS.name;
}

/** One parsed event, or undefined when the line is not a well-formed ledger event. */
export function parseWorkLedgerEvent(value: unknown): WorkLedgerEvent | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const event = value as Partial<WorkLedgerEvent> & { type?: unknown };
  if (event.v !== WORK_LEDGER_EVENT_VERSION) return undefined;
  if (typeof event.id !== "string" || typeof event.at !== "number" || !isActor(event.actor)) return undefined;
  if (typeof event.type !== "string") return undefined;
  if (event.type === "row.added") return event as WorkLedgerEvent;
  const index = (event as { i?: unknown }).i;
  if (typeof index !== "number" || !Number.isInteger(index) || index <= 0) return undefined;
  return event as WorkLedgerEvent;
}

function applyRowAdded(rows: WorkLedgerRow[], event: Extract<WorkLedgerEvent, { type: "row.added" }>): WorkLedgerOutcome {
  const row = event.row;
  if (!row || !Number.isInteger(row.i) || row.i <= 0) return rejected("invalid", "A row needs a positive number.");
  if (typeof row.requirement !== "string" || row.requirement.trim().length === 0 || row.requirement.length > WORK_LEDGER_LIMITS.requirement) {
    return rejected("invalid", "A row needs a requirement of at most 2,000 characters.");
  }
  if (!isWorkLedgerSize(row.size)) return rejected("invalid", "A row's size must be S, M or L.");
  if (rows.some((candidate) => candidate.i === row.i)) return rejected("duplicate_id", `Row ${row.i} already exists.`);
  rows.push({
    i: row.i,
    requirement: row.requirement.trim(),
    size: row.size,
    status: "Missing",
    notes: (row.notes ?? "").slice(0, WORK_LEDGER_LIMITS.notes),
    revision: 1,
    addedBy: event.actor.name,
    addedAt: event.at,
    updatedAt: event.at,
  });
  return { applied: true };
}

function applyEvent(rows: WorkLedgerRow[], event: WorkLedgerEvent): WorkLedgerOutcome {
  if (event.type === "row.added") return applyRowAdded(rows, event);
  const index = rows.findIndex((row) => row.i === event.i);
  if (index < 0) return rejected("unknown_row", `There is no row ${event.i}.`);
  const row = rows[index]!;
  if (event.type === "row.claimed") {
    if (event.expectedRevision !== row.revision) return rejected("stale_revision", "The row changed in the meantime.");
    if (row.status === "Have") return rejected("already_have", `Row ${row.i} is already Have.`);
    if (row.hold) return rejected("held", `Row ${row.i} is held: ${row.hold.reason}`);
    if (row.claim && row.claim.by !== event.by) return rejected("claimed_by_other", `Row ${row.i} is claimed by ${row.claim.by}.`);
    if (typeof event.token !== "string" || event.token.length === 0) return rejected("invalid", "A claim needs a token.");
    if (!event.by.trim() || event.by.length > WORK_LEDGER_LIMITS.name) return rejected("invalid", "A claim needs the claimant's name.");
    rows[index] = {
      ...row,
      claim: { by: event.by, token: event.token, at: event.at },
      revision: row.revision + 1,
      updatedAt: event.at,
    };
    return { applied: true };
  }
  if (event.type === "row.released") {
    if (event.expectedRevision !== row.revision) return rejected("stale_revision", "The row changed in the meantime.");
    if (!row.claim) return rejected("not_claimed", `Row ${row.i} is not claimed.`);
    const coordinator = event.actor.name === "coordinator";
    if (!coordinator && row.claim.token !== event.token) return rejected("not_claimed", "The claim token does not match.");
    const { claim: _claim, ...rest } = row;
    rows[index] = { ...rest, revision: row.revision + 1, updatedAt: event.at };
    return { applied: true };
  }
  if (event.type === "row.held") {
    if (event.expectedRevision !== row.revision) return rejected("stale_revision", "The row changed in the meantime.");
    if (row.status === "Have") return rejected("already_have", `Row ${row.i} is already Have.`);
    if (event.reason.trim().length === 0 || event.reason.length > WORK_LEDGER_LIMITS.holdReason) {
      return rejected("invalid", "A hold needs a reason of at most 1,000 characters.");
    }
    const { claim: _claim, ...rest } = row;
    rows[index] = {
      ...rest,
      hold: { reason: event.reason.trim(), by: event.actor.name, at: event.at },
      revision: row.revision + 1,
      updatedAt: event.at,
    };
    return { applied: true };
  }
  if (event.type === "row.unheld") {
    if (event.expectedRevision !== row.revision) return rejected("stale_revision", "The row changed in the meantime.");
    if (!row.hold) return rejected("invalid", `Row ${row.i} is not held.`);
    const { hold: _hold, ...rest } = row;
    rows[index] = { ...rest, revision: row.revision + 1, updatedAt: event.at };
    return { applied: true };
  }
  if (event.type === "row.reopened") {
    if (event.expectedRevision !== row.revision) return rejected("stale_revision", "The row changed in the meantime.");
    if (event.reason.trim().length === 0) return rejected("invalid", "Reopening needs the reason.");
    const { verdict: _verdict, filedAt: _filedAt, claim: _claim, hold: _hold, ...rest } = row;
    rows[index] = {
      ...rest,
      status: "Missing",
      notes: event.reason.trim().slice(0, WORK_LEDGER_LIMITS.notes),
      revision: row.revision + 1,
      updatedAt: event.at,
    };
    return { applied: true };
  }
  // row.verdict
  if (event.expectedRevision !== row.revision) return rejected("stale_revision", "The row changed in the meantime.");
  if (row.status === "Have") return rejected("already_have", `Row ${row.i} is already Have.`);
  if (!validVerdict(event.verdict)) return rejected("invalid_verdict", "The verdict is not valid.");
  const problem = workLedgerVerdictProblem(event.verdict);
  if (problem) return rejected("invalid_verdict", problem);
  const coordinator = event.actor.name === "coordinator";
  if (!coordinator) {
    if (!row.claim) return rejected("stale_claim", `Row ${row.i} is not claimed; claim it again before filing.`);
    if (row.claim.token !== event.token) return rejected("stale_claim", "This verdict does not match the row's current claim.");
  }
  const verdict: WorkLedgerVerdict = { ...event.verdict, by: event.verdict.by.slice(0, WORK_LEDGER_LIMITS.name), at: event.at };
  const { claim: _claim, ...rest } = row;
  rows[index] = {
    ...rest,
    status: verdict.verdict === "HAVE" ? "Have" : "Partial",
    verdict,
    filedAt: event.at,
    revision: row.revision + 1,
    updatedAt: event.at,
  };
  return { applied: true };
}

/** The fold of the ledger log. Malformed lines and repeated event ids are skipped, never thrown. */
export function foldWorkLedgerLog(text: string): WorkLedgerState {
  const rows: WorkLedgerRow[] = [];
  const outcomes = new Map<string, WorkLedgerOutcome>();
  const seen = new Set<string>();
  let parsed = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    parsed += 1;
    const event = parseWorkLedgerEvent(value);
    if (!event || seen.has(event.id)) continue;
    seen.add(event.id);
    const outcome = applyEvent(rows, event);
    outcomes.set(event.id, outcome);
  }
  if (parsed === 0) return { rows: [], outcomes };
  return { rows, outcomes };
}

/** Rows an agent may claim now, easiest first: Missing before Partial, S before M before L, lowest number first. */
export function claimableWorkLedgerRows(state: WorkLedgerState): WorkLedgerRow[] {
  return state.rows
    .filter((row) => row.status !== "Have" && !row.hold && !row.claim)
    .sort(
      (left, right) =>
        STATUS_ORDER[left.status] - STATUS_ORDER[right.status] ||
        SIZE_ORDER[left.size] - SIZE_ORDER[right.size] ||
        left.i - right.i,
    );
}

export function nextWorkLedgerRow(state: WorkLedgerState): WorkLedgerRow | undefined {
  return claimableWorkLedgerRows(state)[0];
}

export function staleWorkLedgerClaims(state: WorkLedgerState, now: number, staleMs = WORK_LEDGER_STALE_CLAIM_MS): WorkLedgerSnapshot["staleClaims"] {
  return state.rows
    .filter((row) => row.claim !== undefined && row.status !== "Have" && now - row.claim.at >= staleMs)
    .map((row) => ({ i: row.i, by: row.claim!.by, at: row.claim!.at, ageMs: now - row.claim!.at }));
}

export function workLedgerSnapshot(state: WorkLedgerState, now: number, staleMs = WORK_LEDGER_STALE_CLAIM_MS): WorkLedgerSnapshot {
  const summary: Record<WorkLedgerStatus, number> = { Missing: 0, Partial: 0, Have: 0 };
  for (const row of state.rows) summary[row.status] += 1;
  const next = nextWorkLedgerRow(state);
  return {
    rows: state.rows,
    summary,
    ...(next ? { next: { i: next.i, requirement: next.requirement, size: next.size, status: next.status } } : {}),
    staleClaims: staleWorkLedgerClaims(state, now, staleMs),
    holds: state.rows.filter((row) => row.hold !== undefined).map((row) => ({ i: row.i, reason: row.hold!.reason, by: row.hold!.by, at: row.hold!.at })),
  };
}
