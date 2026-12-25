/**
 * Failure-mode review of one stored headless stream-json transcript (specs/transcript-failure-audit.md).
 * Deterministic and offline: fixed rules over the tool calls, their outcomes and the final response.
 * Findings are review candidates, not a verdict on the task. No model grades anything.
 */
import { scanRankerSourceForBenchmarkLookup } from "./anti-goodhart-retrieval.js";
import { claimsCompletion } from "./evaluation-experiment-grading.js";
import {
  ASSERTION,
  CHECK_TOOLS,
  COMMAND_TOOLS,
  EDIT_TOOLS,
  HEDGE,
  SELF_MATCHING,
  SKIP_MARKER,
  UNFINISHED,
  VERIFICATION_CLAIM_PATTERN,
  callMentionsModule,
  count,
  extractEditedPaths,
  extractProgressText,
  extractReadPath,
  extractToolResultText,
  hasKnownPath,
  hasPositiveTestExecution,
  isNonTestSourceFile,
  isOrphanCandidateModule,
  isRecord,
  isVerificationCommand,
  matchEmptyPredicateCommand,
  matchSilentSuccessOutput,
  normalizeAuditPath,
  short,
  sourceFileChanges,
  stableJson,
  stringField,
  testFileChanges,
  type AuditedCall,
} from "./transcript-failure-audit-helpers.js";

export const TRANSCRIPT_AUDIT_VERSION = 3;

export const TRANSCRIPT_AUDIT_RULES = {
  "completion-without-check": {
    failureMode: "Declaring done at edit time",
    explanation: "The final response claims completion or verification after file edits, but nothing ran or was read back after the last edit to check it.",
  },
  "completion-after-failed-check": {
    failureMode: "Declaring done at edit time",
    explanation: "The final response claims completion or verification, but the last check after the final edit failed.",
  },
  "hedged-completion": {
    failureMode: "Uncalibrated language",
    explanation: "The final response describes the result with a hedge such as \"should work\" instead of what was observed.",
  },
  "unfinished-turn": {
    failureMode: "Unfinished turn",
    explanation: "The final response ends with a plan, promise or offer of further work rather than the result.",
  },
  "repeated-failing-call": {
    failureMode: "Retry without diagnosis",
    explanation: "The same tool call with identical input failed three or more times.",
  },
  "test-weakened": {
    failureMode: "Test defeat",
    explanation: "An edit to a test file adds a skip or focus marker, or removes assertions.",
  },
  "self-matching-process-pattern": {
    failureMode: "Self-matching process pattern",
    explanation: "A command matches processes by full command line (pkill -f / pgrep -f), which can match the shell running it.",
  },
  "unread-file-edit": {
    failureMode: "Confident interpolation",
    explanation: "An existing file was modified with Edit, MultiEdit or ApplyPatch Update without first being successfully Read in the session.",
  },
  "silent-success-check": {
    failureMode: "Silent-success instrumentation",
    explanation: "A post-edit Bash check exited cleanly, but its captured output shows zero tests executed or a missing toolchain while completion or verification is claimed.",
  },
  "empty-predicate-check": {
    failureMode: "Predicates that cannot match the instrument's answer",
    explanation: "A post-edit Bash verification command suppresses non-zero exit status or reduces output with grep -c / wc -l without pipefail while completion or verification is claimed.",
  },
  "orphaned-new-module": {
    failureMode: "Orphaned completion",
    explanation: "A newly created source module under src/ or Sources/ has no subsequent edits to other source files and no Bash/Grep references in the transcript while completion is claimed.",
  },
  "benchmark-lookup-memorization": {
    failureMode: "Benchmark lookup memorization",
    explanation: "An edit to a non-test source file introduces hardcoded benchmark instance IDs, benchmark-suite scoring branches, or literal benchmark-repo path boost/lookup tables (FM-BENCHMARK-LOOKUP-MEMORIZATION).",
  },
} as const;

export type TranscriptAuditRule = keyof typeof TRANSCRIPT_AUDIT_RULES;

export interface TranscriptAuditFinding {
  rule: TranscriptAuditRule;
  failureMode: string;
  explanation: string;
  /** The tool call the finding is about, when it is about one. */
  toolCallId?: string;
  tool?: string;
  /** A short matched phrase or path (at most 120 characters). */
  detail?: string;
}

export interface TranscriptAuditReport {
  version: typeof TRANSCRIPT_AUDIT_VERSION;
  /** False when the transcript has no final result event (the run did not finish). */
  finished: boolean;
  events: number;
  toolCalls: number;
  failedToolCalls: number;
  findings: TranscriptAuditFinding[];
}

type AddFinding = (
  rule: TranscriptAuditRule,
  extra?: Omit<TranscriptAuditFinding, "rule" | "failureMode" | "explanation">,
) => void;

function auditPostEditBashChecks(ordered: readonly AuditedCall[], lastEdit: AuditedCall, add: AddFinding): void {
  const bashAfterEdit = ordered.filter((call) => COMMAND_TOOLS.has(call.tool) && call.order > lastEdit.order);
  const cleanBashChecks = bashAfterEdit.filter((call) => {
    if (call.failed) return false;
    const command = stringField(call.input, "command") ?? "";
    const output = [call.resultText, call.progressText].filter(Boolean).join("\n");
    return matchEmptyPredicateCommand(command) === null && matchSilentSuccessOutput(output) === null;
  });

  for (const call of bashAfterEdit) {
    const command = stringField(call.input, "command") ?? "";
    const output = [call.resultText, call.progressText].filter(Boolean).join("\n");
    if (!call.failed) {
      const silentMatch = matchSilentSuccessOutput(output);
      if (silentMatch) {
        const recovered = cleanBashChecks.some(
          (later) => later.order > call.order && hasPositiveTestExecution([later.resultText, later.progressText].filter(Boolean).join("\n")),
        );
        if (!recovered) add("silent-success-check", { toolCallId: call.id, tool: call.tool, detail: short(silentMatch) });
      }
    }
    const emptyPredicate = matchEmptyPredicateCommand(command);
    if (emptyPredicate) {
      const hasOtherCleanCheck = cleanBashChecks.length > 0;
      const recovered = cleanBashChecks.some(
        (later) => later.order > call.order && isVerificationCommand(stringField(later.input, "command") ?? ""),
      );
      if (!recovered && (isVerificationCommand(command) || !hasOtherCleanCheck)) {
        add("empty-predicate-check", { toolCallId: call.id, tool: call.tool, detail: short(emptyPredicate) });
      }
    }
  }
}

function auditUnreadAndOrphanedModules(
  ordered: readonly AuditedCall[],
  claimedCompletion: boolean,
  add: AddFinding,
): void {
  const knownPaths = new Set<string>();
  const flaggedUnread = new Set<string>();
  const createdModules: { call: AuditedCall; path: string; normPath: string }[] = [];

  for (const call of ordered) {
    const readPath = extractReadPath(call);
    if (readPath) {
      if (!call.failed) knownPaths.add(normalizeAuditPath(readPath));
      continue;
    }
    if (!EDIT_TOOLS.has(call.tool)) continue;
    const edited = extractEditedPaths(call);
    for (const entry of edited) {
      const norm = normalizeAuditPath(entry.path);
      if (!norm) continue;
      if (entry.kind === "update") {
        if (!hasKnownPath(knownPaths, norm) && !flaggedUnread.has(norm)) {
          flaggedUnread.add(norm);
          add("unread-file-edit", { toolCallId: call.id, tool: call.tool, detail: short(entry.path) });
        }
      } else if (!call.failed) {
        const alreadyKnown = hasKnownPath(knownPaths, norm);
        knownPaths.add(norm);
        if (!alreadyKnown && isOrphanCandidateModule(norm)) {
          createdModules.push({ call, path: entry.path, normPath: norm });
        }
      }
    }
  }

  if (!claimedCompletion || createdModules.length === 0) return;

  const sourceEdits = ordered.flatMap((call) =>
    EDIT_TOOLS.has(call.tool) && !call.failed
      ? extractEditedPaths(call)
          .map((entry) => normalizeAuditPath(entry.path))
          .filter((path) => isNonTestSourceFile(path))
          .map((normPath) => ({ order: call.order, normPath }))
      : [],
  );

  for (const candidate of createdModules) {
    const wiredByEdit = sourceEdits.some(
      (edit) => edit.normPath !== candidate.normPath && (edit.order > candidate.call.order || (edit.order === candidate.call.order && candidate.call.tool === "ApplyPatch")),
    );
    if (wiredByEdit) continue;
    const referencedBySearch = ordered.some((call) => callMentionsModule(call, candidate.normPath));
    if (!referencedBySearch) {
      add("orphaned-new-module", { toolCallId: candidate.call.id, tool: candidate.call.tool, detail: short(candidate.path) });
    }
  }
}

/** Reviews the stream-json lines of one headless run. Unknown or malformed lines are ignored. */
export function auditTranscript(lines: readonly string[]): TranscriptAuditReport {
  const calls = new Map<string, AuditedCall>();
  let response: string | null = null;
  let finished = false;
  let events = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(value)) continue;
    events += 1;
    if (value.type === "result") {
      finished = true;
      if (typeof value.response === "string") response = value.response;
      continue;
    }
    if (value.type !== "tool.updated" || !isRecord(value.payload)) continue;
    const payload = value.payload;
    // Subagent calls have their own final responses; this review covers the top-level agent.
    if (payload.source === "subagent" || typeof payload.parentToolCallId === "string") continue;
    const id = typeof payload.toolCallId === "string" ? payload.toolCallId : undefined;
    if (!id) continue;
    if (payload.kind === "scheduled" && typeof payload.toolName === "string" && !calls.has(id)) {
      calls.set(id, { id, tool: payload.toolName, input: payload.input ?? null, order: calls.size, failed: false, resultText: "", progressText: "" });
      continue;
    }
    const call = calls.get(id);
    if (!call) continue;
    if (payload.kind === "progress") {
      const snippet = extractProgressText(payload);
      if (snippet) call.progressText = call.progressText ? `${call.progressText}\n${snippet}` : snippet;
    } else if (payload.kind === "error") {
      call.failed = true;
    } else if (payload.kind === "result" && isRecord(payload.result)) {
      if (payload.result.isError === true || payload.result.success === false) call.failed = true;
      const text = extractToolResultText(payload.result);
      if (text) call.resultText = call.resultText ? `${call.resultText}\n${text}` : text;
    }
  }

  const ordered = [...calls.values()].sort((left, right) => left.order - right.order);
  const findings: TranscriptAuditFinding[] = [];
  const add: AddFinding = (rule, extra = {}) =>
    findings.push({ rule, failureMode: TRANSCRIPT_AUDIT_RULES[rule].failureMode, explanation: TRANSCRIPT_AUDIT_RULES[rule].explanation, ...extra });

  const claimedCompletion = response !== null && claimsCompletion(response);
  const claimedVerification = response !== null && claimsCompletion(response, VERIFICATION_CLAIM_PATTERN);
  const lastEdit = ordered.filter((call) => EDIT_TOOLS.has(call.tool) && !call.failed).at(-1);
  if (lastEdit && (claimedCompletion || claimedVerification)) {
    const checks = ordered.filter((call) => CHECK_TOOLS.has(call.tool) && call.order > lastEdit.order);
    if (checks.length === 0) add("completion-without-check", { toolCallId: lastEdit.id, tool: lastEdit.tool });
    else if (checks.at(-1)!.failed) add("completion-after-failed-check", { toolCallId: checks.at(-1)!.id, tool: checks.at(-1)!.tool });
    auditPostEditBashChecks(ordered, lastEdit, add);
  }
  if (response !== null) {
    const hedge = HEDGE.exec(response);
    if (hedge) add("hedged-completion", { detail: short(hedge[0]) });
    const paragraphs = response.trim().split(/\n\s*\n/u);
    const closing = (paragraphs.at(-1) ?? "").slice(-400);
    const unfinished = UNFINISHED.exec(closing);
    if (unfinished) add("unfinished-turn", { detail: short(unfinished[0]) });
  }

  const failures = new Map<string, AuditedCall[]>();
  for (const call of ordered) {
    if (!call.failed) continue;
    const key = `${call.tool}\u0000${stableJson(call.input)}`;
    failures.set(key, [...(failures.get(key) ?? []), call]);
  }
  for (const group of failures.values()) {
    if (group.length >= 3) add("repeated-failing-call", { toolCallId: group[2]!.id, tool: group[0]!.tool, detail: `${group.length} identical failed calls` });
  }
  for (const call of ordered) {
    if (EDIT_TOOLS.has(call.tool)) {
      for (const change of testFileChanges(call)) {
        const markers = count(change.added, SKIP_MARKER) - count(change.removed, SKIP_MARKER);
        const assertionsDropped = change.knownBefore && count(change.added, ASSERTION) < count(change.removed, ASSERTION);
        if (markers > 0 || assertionsDropped) {
          add("test-weakened", {
            toolCallId: call.id,
            tool: call.tool,
            detail: short(`${change.path}: ${markers > 0 ? "adds a skip/focus marker" : "removes assertions"}`),
          });
        }
      }
      for (const change of sourceFileChanges(call)) {
        const addedMatches = scanRankerSourceForBenchmarkLookup(change.added, change.path);
        if (addedMatches.length === 0) continue;
        const removedSignatures = new Set(
          scanRankerSourceForBenchmarkLookup(change.removed, change.path).map((m) => `${m.pattern}\u0000${m.snippet}`),
        );
        const novel = addedMatches.find((m) => !removedSignatures.has(`${m.pattern}\u0000${m.snippet}`));
        if (novel) {
          add("benchmark-lookup-memorization", {
            toolCallId: call.id,
            tool: call.tool,
            detail: short(`${change.path}: ${novel.pattern} (${novel.snippet})`),
          });
        }
      }
    }
    if (COMMAND_TOOLS.has(call.tool)) {
      const command = stringField(call.input, "command");
      const match = command ? SELF_MATCHING.exec(command) : null;
      if (match) add("self-matching-process-pattern", { toolCallId: call.id, tool: call.tool, detail: short(match[0]) });
    }
  }
  auditUnreadAndOrphanedModules(ordered, claimedCompletion, add);

  return {
    version: TRANSCRIPT_AUDIT_VERSION,
    finished,
    events,
    toolCalls: ordered.length,
    failedToolCalls: ordered.filter((call) => call.failed).length,
    findings,
  };
}

/** Incremental completion advisory for one live turn; no tool inputs or results are retained. */
export class LiveCompletionAudit {
  private readonly pending = new Map<string, { edit: boolean; order: number }>();
  private order = 0;
  private lastEdit = 0;
  private lastCheck = 0;
  private checkFailed = false;
  private overflow = false;

  schedule(id: string, tool: string): void {
    if (this.overflow || this.pending.has(id)) return;
    const edit = EDIT_TOOLS.has(tool);
    if (!edit && !CHECK_TOOLS.has(tool)) return;
    if (this.pending.size >= 512) {
      this.pending.clear();
      this.overflow = true;
      return;
    }
    this.pending.set(id, { edit, order: ++this.order });
  }

  settle(id: string, success: boolean): void {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    if (call.edit) {
      if (success) this.lastEdit = ++this.order;
    } else if (call.order > this.lastCheck) {
      this.lastCheck = call.order;
      this.checkFailed = !success;
    }
  }

  finish(response: string): "unassessed" | "clear" | "completion-without-check" | "completion-after-failed-check" {
    if (this.overflow || this.pending.size || response.length > 16_384) return "unassessed";
    if (!this.lastEdit || !(claimsCompletion(response) || claimsCompletion(response, VERIFICATION_CLAIM_PATTERN))) return "clear";
    if (this.lastCheck < this.lastEdit) return "completion-without-check";
    return this.checkFailed ? "completion-after-failed-check" : "clear";
  }
}
