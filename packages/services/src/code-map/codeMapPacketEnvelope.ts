// The serialized envelope of a task context packet (specs/code-map.md, "Task context packets"): its
// types and the small pure helpers that shape it. The packet builder (codeMapPacket.ts) fills this
// in; the budget is enforced on the whole serialized envelope, provenance and fallback included.
import { CODE_MAP_PACKET_FORMAT, ESTIMATED_TOKEN_CHAR_DIVISOR, type CodeMapPacketFreshness } from "@orvlet/shared";
import { qualifiedName, type StoredCodeFile, type StoredCodeRevision } from "./codeMapModel.js";
import { CodeMapRequestError } from "./codeMapProjectFile.js";

const EXCERPT_MAX_LINES = 80;
const EXCERPT_HEAD_LINES = 50;
const EXCERPT_TAIL_LINES = 20;

export type PacketFileState = "verified" | "stale" | "missing" | "unreadable" | "unverified";

export interface PacketAnchor {
  file: number;
  definition: number;
  role: "trace" | "diagnostic" | "focus" | "focus-file" | "related";
}

/** One frame of a pasted stack trace, in stack order (specs/code-map.md, "Stack traces"). */
export interface PacketTraceFrame {
  order: number;
  /** The path as the trace wrote it. */
  frame: string;
  line?: number;
  match: "matched" | "unmatched";
  /** Matched: the indexed file, its innermost scope at the line and the file's verification state. */
  path?: string;
  scope?: string | null;
  state?: PacketFileState;
}

export interface PacketSymbol {
  id: string;
  kind: string;
  lines: string;
  signature: string;
  role: PacketAnchor["role"];
  state: PacketFileState;
}

export interface PacketRelation {
  from: string;
  kind: "calls" | "calledBy" | "imports" | "importedBy";
  to: string;
}

export interface PacketTest {
  path: string;
  state: PacketFileState;
  refers: string[];
}

export interface PacketDiagnostic {
  path: string;
  line?: number;
  message: string;
  scope: string | null;
  state: PacketFileState | "not-indexed";
}

export interface PacketExcerpt {
  symbol: string;
  lines: string;
  text: string;
}

export interface PacketOmitted {
  item: string;
  reason: string;
}

/** The serialized shape of a task context packet (`text` is this object as compact JSON). */
export interface Envelope {
  packet: typeof CODE_MAP_PACKET_FORMAT;
  task: string;
  workspace: { key: string; root: string };
  revision: {
    indexed: StoredCodeRevision | null;
    observed: StoredCodeRevision | null;
    /** Both commits are known and equal. */
    same: boolean | null;
  };
  index: { indexedAt: number; extractorVersion: number; files: number; skippedFiles: number; limitReached: boolean };
  freshness: {
    status: CodeMapPacketFreshness;
    observedAt: number;
    method: string;
    added?: number;
    changed?: number;
    removed?: number;
    note?: string;
  };
  budget: { tokens: number; used: number; estimator: string };
  /** Present when the request carried a stack trace; frames outside the workspace are only counted. */
  trace?: { frames: PacketTraceFrame[]; matched: number; unmatched: number; outsideWorkspace: number; truncated: boolean };
  coverage: {
    focusFiles: { requested: number; resolved: number };
    focusSymbols: { requested: number; resolved: number };
    diagnostics: { requested: number; anchored: number };
    files: { verified: number; stale: number; missing: number; unreadable: number; unverified: number };
    stale: string[];
    missing: string[];
    unreadable: string[];
    unverified: string[];
    omitted: number;
  };
  omitted: PacketOmitted[];
  symbols: PacketSymbol[];
  relationships: PacketRelation[];
  tests: PacketTest[];
  diagnostics: PacketDiagnostic[];
  excerpts: PacketExcerpt[];
  fallback: { when: string; use: string };
}

export function lineRange(definition: { line: number; endLine: number }): string {
  return definition.line === definition.endLine ? String(definition.line) : `${definition.line}-${definition.endLine}`;
}

export function symbolId(files: readonly StoredCodeFile[], file: number, definition: number): string {
  return definition < 0 ? `${files[file]!.path}:(module)` : `${files[file]!.path}:${qualifiedName(files[file]!, definition)}`;
}

export function excerptText(text: string, line: number, endLine: number): { lines: string; text: string } {
  const all = text.replace(/\r\n?/gu, "\n").split("\n");
  const start = Math.max(1, line);
  const end = Math.min(endLine, all.length);
  const span = end - start + 1;
  if (span <= EXCERPT_MAX_LINES) return { lines: `${start}-${end}`, text: all.slice(start - 1, end).join("\n") };
  const head = all.slice(start - 1, start - 1 + EXCERPT_HEAD_LINES);
  const tail = all.slice(end - EXCERPT_TAIL_LINES, end);
  return { lines: `${start}-${end}`, text: [...head, `⋮ (${span - EXCERPT_HEAD_LINES - EXCERPT_TAIL_LINES} lines not shown)`, ...tail].join("\n") };
}

/** Compact JSON: every character counts against the budget. */
export function serialize(envelope: Envelope): string {
  return JSON.stringify(envelope);
}

const FALLBACK_TASK_CHARS = 200;
/** How many omitted items the envelope lists by name; the rest are only counted. */
export const MAX_OMITTED_ENTRIES = 20;

/**
 * Drops the envelope's content (lowest value first) until the whole serialized envelope — task,
 * provenance, accounting and fallback included — fits the budget. Every drop is counted in
 * `coverage.omitted`. Throws only when even the smallest envelope does not fit.
 */
export function enforceEnvelopeBudget(envelope: Envelope, budget: number): { text: string; tokens: number } {
  // `budget.used` is serialized inside the envelope it measures, so it is re-measured until the
  // number that ships is the number that was measured.
  const settleUsed = (): number => {
    for (let pass = 0; pass < 4; pass += 1) {
      const measured = estimateTokens(serialize(envelope));
      if (measured === envelope.budget.used) return measured;
      envelope.budget.used = measured;
    }
    return estimateTokens(serialize(envelope));
  };
  let omittedCollapsed = false;
  const dropLast = <T>(list: T[], label: (item: T) => string): boolean => {
    const item = list.pop();
    if (item === undefined) return false;
    envelope.coverage.omitted += 1;
    if (!omittedCollapsed && envelope.omitted.length < MAX_OMITTED_ENTRIES) envelope.omitted.push({ item: label(item), reason: "budget" });
    return true;
  };
  // Lowest-value items go first; every drop is counted in coverage.omitted, so the packet never
  // pretends to be complete. The loop ends because every step eventually returns false.
  const steps: (() => boolean)[] = [
    () => dropLast(envelope.excerpts, (item) => `excerpt ${item.symbol}`),
    () => dropLast(envelope.tests, (item) => `test ${item.path}`),
    () => dropLast(envelope.relationships, (item) => `${item.from} ${item.kind} ${item.to}`),
    () => (envelope.symbols.at(-1)?.role === "related" ? dropLast(envelope.symbols, (item) => item.id) : false),
    () => {
      if (omittedCollapsed) return false;
      omittedCollapsed = true;
      envelope.omitted = [{ item: "omitted list", reason: "budget; the items are counted in coverage.omitted only" }];
      return true;
    },
    () => dropLast(envelope.symbols, (item) => item.id),
    () => dropLast(envelope.diagnostics, (item) => `diagnostic ${item.path}`),
    () => (envelope.trace ? dropLast(envelope.trace.frames, (item) => `trace frame ${item.order} ${item.frame}`) : false),
    () => {
      if (envelope.task.length <= FALLBACK_TASK_CHARS) return false;
      // One-shot: the ellipsis keeps the result at exactly FALLBACK_TASK_CHARS characters.
      envelope.task = `${envelope.task.slice(0, FALLBACK_TASK_CHARS - 1)}…`;
      return true;
    },
  ];
  let step = 0;
  while (settleUsed() > budget && step < steps.length) {
    if (!steps[step]!()) step += 1;
  }
  let text = serialize(envelope);
  let tokens = estimateTokens(text);
  if (tokens > budget) {
    // Even the reduced envelope does not fit (a very small budget and long paths): the smallest
    // packet that still carries provenance and the fallback, or a refusal rather than an over-budget
    // text leaving this function.
    const minimal = {
      packet: CODE_MAP_PACKET_FORMAT,
      workspace: { key: envelope.workspace.key },
      freshness: { status: envelope.freshness.status, observedAt: envelope.freshness.observedAt },
      budget: { tokens: budget },
      coverage: { omitted: envelope.coverage.omitted + envelope.symbols.length + envelope.diagnostics.length },
      fallback: { use: `The budget of ${budget} tokens is smaller than the packet envelope; raise budgetTokens or use CodeMap map, search and slice.` },
    };
    text = JSON.stringify(minimal);
    tokens = estimateTokens(text);
    if (tokens > budget) {
      throw new CodeMapRequestError(
        `The budget of ${budget} tokens does not fit the packet envelope; raise budgetTokens or use CodeMap map, search and slice.`,
      );
    }
    envelope.coverage.omitted = minimal.coverage.omitted;
  }
  return { text, tokens };
}


function estimateTokens(text: string): number {
  return Math.ceil(text.length / ESTIMATED_TOKEN_CHAR_DIVISOR);
}
