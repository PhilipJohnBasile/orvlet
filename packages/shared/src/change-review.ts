/**
 * Review changes (specs/change-review.md): the wire contract between the renderer, the Host and
 * the agent process, the reviewer's tool allowlist and the strict parser of the reviewer's answer.
 *
 * This module is pure: no file system or process access, so it is safe in every environment.
 */
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";
import {
  CHANGE_REVIEW_BODY_MAX_LENGTH,
  CHANGE_REVIEW_MAX_ANSWER_LENGTH,
  CHANGE_REVIEW_SUMMARY_MAX_LENGTH,
  CHANGE_REVIEW_TITLE_MAX_LENGTH,
  extractJsonObjectWithKey,
} from "./change-review-limits.js";
import { PLAN_STEP_REVIEW_MAX_READING_ORDER, planStepReviewVerdictSchema } from "./plan-step-review.js";
import { changeReviewReadingStepSchema, normalizeChangeReviewReadingOrder, type ChangeReviewReadingStep } from "./change-review-reading-order.js";
import { changeReviewRulesSchema } from "./change-review-rules.js";
import { CHANGE_SIMPLIFY_MAX_EDITS, changeReviewModeSchema, changeSimplifyEditSchema } from "./change-review-simplify.js";

export {
  CHANGE_REVIEW_BODY_MAX_LENGTH,
  CHANGE_REVIEW_SUMMARY_MAX_LENGTH,
  CHANGE_REVIEW_TITLE_MAX_LENGTH,
  extractJsonObjectWithKey,
} from "./change-review-limits.js";
export * from "./change-review-rules.js";
export * from "./change-review-reading-order.js";
export * from "./change-review-simplify.js";

/** Agent protocol request that runs one review. Cancelled with `workspace/cancelGenerateText`. */
export const CHANGE_REVIEW_METHOD = "workspace/reviewChanges";
/** Agent → Host notification with the progress of one review. */
export const CHANGE_REVIEW_PROGRESS_NOTIFICATION = "workspace/reviewChangesProgress";
/** Query source of the reviewer's model requests; never a conversation row. */
export const CHANGE_REVIEW_QUERY_SOURCE = "change_review";

/** The only tools the reviewer is offered and may run. All are read-only. */
export const CHANGE_REVIEW_TOOL_NAMES = [
  "Read",
  "Grep",
  "Glob",
  "lsp_diagnostics",
  "lsp_definition",
  "lsp_references",
  "lsp_hover",
  "lsp_symbols",
] as const;

export const CHANGE_REVIEW_MAX_FILES = 40;
export const CHANGE_REVIEW_MAX_TOTAL_PATCH_CHARS = 200_000;
export const CHANGE_REVIEW_MAX_FILE_PATCH_CHARS = 40_000;
export const CHANGE_REVIEW_MAX_FINDINGS = 20;
export const CHANGE_REVIEW_MAX_MODEL_REQUESTS = 12;
export const CHANGE_REVIEW_TIMEOUT_MS = 10 * 60_000;
export const CHANGE_REVIEW_MIN_REVIEWERS = 2;
export const CHANGE_REVIEW_MAX_REVIEWERS = 3;

export const changeReviewSeveritySchema = z.enum(["high", "medium", "low"]);
export type ChangeReviewSeverity = z.infer<typeof changeReviewSeveritySchema>;

/**
 * Ranked priority of a finding (specs/multi-agent-commands.md, "Ranked verdict"): P0 must not merge,
 * P1 fix before merging, P2 fix soon, P3 minor. Optional on the wire; see changeReviewFindingPriority.
 */
export const changeReviewPrioritySchema = z.enum(["P0", "P1", "P2", "P3"]);
export type ChangeReviewPriority = z.infer<typeof changeReviewPrioritySchema>;
export const CHANGE_REVIEW_PRIORITIES: readonly ChangeReviewPriority[] = ["P0", "P1", "P2", "P3"];

export const changeReviewFindingSchema = z
  .object({
    path: z.string().trim().min(1).max(4_096),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    severity: changeReviewSeveritySchema,
    priority: changeReviewPrioritySchema.optional(),
    title: z.string().trim().min(1).max(CHANGE_REVIEW_TITLE_MAX_LENGTH),
    body: z.string().trim().max(CHANGE_REVIEW_BODY_MAX_LENGTH),
    /** Parallel reviewers (specs/multi-agent-commands.md): the 1-based reviewers that reported it. */
    foundBy: z.array(z.number().int().min(1).max(CHANGE_REVIEW_MAX_REVIEWERS)).optional(),
    /** Repository review rules the finding applies (specs/change-review.md, "Repository review rules"). */
    ruleIds: z.array(z.string().trim().min(1).max(8)).max(10).optional(),
  })
  .strict();
export type ChangeReviewFinding = z.infer<typeof changeReviewFindingSchema>;

/** Parallel reviewers of `/review --parallel` and `/review --models` (specs/multi-agent-commands.md). */
export const changeReviewFocusSchema = z.enum(["general", "correctness", "security", "tests"]);
export type ChangeReviewFocus = z.infer<typeof changeReviewFocusSchema>;

export const changeReviewReviewerSchema = z
  .object({
    focus: changeReviewFocusSchema,
    modelSelection: z
      .object({ providerId: z.string().trim().min(1), modelId: z.string().trim().min(1) })
      .strict()
      .optional(),
  })
  .strict();
export type ChangeReviewReviewer = z.infer<typeof changeReviewReviewerSchema>;

export const changeReviewVoteSchema = z.enum(["accept", "revise", "reject"]);
export type ChangeReviewVote = z.infer<typeof changeReviewVoteSchema>;

export const changeReviewFileSchema = z
  .object({
    path: z.string().min(1).max(4_096),
    patch: z.string().min(1).max(CHANGE_REVIEW_MAX_FILE_PATCH_CHARS + 200),
  })
  .strict();
export type ChangeReviewFile = z.infer<typeof changeReviewFileSchema>;

export const changeReviewParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    operationId: z.string().min(1).max(200),
    /** The task whose session hosts the review; absent when no task is open. */
    sessionId: z.string().min(1).optional(),
    /** "unstaged changes", "staged changes" or "changes on branch …". */
    sourceLabel: z.string().min(1).max(300),
    files: z.array(changeReviewFileSchema).min(1).max(CHANGE_REVIEW_MAX_FILES),
    /** 2–3 parallel reviewers; absent means one reviewer (specs/multi-agent-commands.md). */
    reviewers: z
      .array(changeReviewReviewerSchema)
      .min(CHANGE_REVIEW_MIN_REVIEWERS)
      .max(CHANGE_REVIEW_MAX_REVIEWERS)
      .optional(),
    /** `simplify` proposes cleanup edits instead of findings (specs/simplify-changes.md); absent means `review`. */
    mode: changeReviewModeSchema.optional(),
    /**
     * The one reviewer's model (the `/review` model setting, specs/multi-agent-commands.md, "Review
     * delivery"); ignored with `reviewers`, which carry their own. Must be a configured, enabled model.
     */
    modelSelection: z
      .object({ providerId: z.string().trim().min(1), modelId: z.string().trim().min(1) })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.files.reduce((total, file) => total + file.patch.length, 0) <=
      CHANGE_REVIEW_MAX_TOTAL_PATCH_CHARS + CHANGE_REVIEW_MAX_FILES * 200,
    { message: "The changes are too large to review" },
  );
export type ChangeReviewParams = z.infer<typeof changeReviewParamsSchema>;

export const changeReviewUsageSchema = z
  .object({
    inputTokens: z.number().nonnegative(),
    outputTokens: z.number().nonnegative(),
    totalTokens: z.number().nonnegative(),
  })
  .strict();
export type ChangeReviewUsage = z.infer<typeof changeReviewUsageSchema>;

export const changeReviewResultSchema = z
  .object({
    findings: z.array(changeReviewFindingSchema).max(CHANGE_REVIEW_MAX_FINDINGS),
    /** The reviewer's overall summary, when it gave one. */
    summary: z.string().max(CHANGE_REVIEW_SUMMARY_MAX_LENGTH).optional(),
    /** The reviewer's reading order for the guide rail; absent when it gave none. */
    readingOrder: z.array(changeReviewReadingStepSchema).max(PLAN_STEP_REVIEW_MAX_READING_ORDER).optional(),
    droppedCount: z.number().int().nonnegative(),
    model: z.object({ providerId: z.string(), modelId: z.string() }).strict(),
    usage: changeReviewUsageSchema,
    costUsd: z.number().nonnegative().optional(),
    requestCount: z.number().int().nonnegative(),
    toolCallCount: z.number().int().nonnegative(),
    /** One entry per parallel reviewer, in request order. */
    reviewers: z
      .array(
        z
          .object({
            focus: changeReviewFocusSchema,
            model: z.object({ providerId: z.string(), modelId: z.string() }).strict(),
            status: z.enum(["done", "failed"]),
            vote: changeReviewVoteSchema.optional(),
            findingCount: z.number().int().nonnegative().optional(),
            error: z.string().max(1_000).optional(),
            usage: changeReviewUsageSchema.optional(),
            costUsd: z.number().nonnegative().optional(),
          })
          .strict(),
      )
      .max(CHANGE_REVIEW_MAX_REVIEWERS)
      .optional(),
    consensus: z
      .object({
        vote: changeReviewVoteSchema,
        accept: z.number().int().nonnegative(),
        revise: z.number().int().nonnegative(),
        reject: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    /** The repository review rules of this review; absent from agents that predate them. */
    reviewRules: changeReviewRulesSchema.optional(),
    /** Simplify mode: the validated cleanup edits (findings are empty). */
    simplifyEdits: z.array(changeSimplifyEditSchema).max(CHANGE_SIMPLIFY_MAX_EDITS).optional(),
    /** Plan-step mode (specs/plan-step-review.md): the validated verdict (findings are empty). */
    planStepVerdict: planStepReviewVerdictSchema.optional(),
    /** Plan-step mode: the reviewer ran on the same model as the worker task. */
    sameModelAsWorker: z.boolean().optional(),
  })
  .strict();
export type ChangeReviewResult = z.infer<typeof changeReviewResultSchema>;

export const changeReviewProgressPhaseSchema = z.enum(["reviewing", "reading", "finishing"]);
export type ChangeReviewProgressPhase = z.infer<typeof changeReviewProgressPhaseSchema>;

export const changeReviewProgressSchema = z
  .object({
    operationId: z.string().min(1),
    phase: changeReviewProgressPhaseSchema,
    /** For `reading`: the tool and a workspace-relative path, never file contents. */
    detail: z.string().max(500).optional(),
  })
  .strict();
export type ChangeReviewProgress = z.infer<typeof changeReviewProgressSchema>;

const answerEnvelopeSchema = z
  .object({ findings: z.array(z.unknown()), summary: z.unknown().optional(), readingOrder: z.unknown().optional() })
  .strict();

export type ChangeReviewAnswerParseResult =
  | { ok: true; findings: ChangeReviewFinding[]; droppedCount: number; summary?: string; readingOrder?: ChangeReviewReadingStep[] }
  | { ok: false; error: string };

/**
 * "p1" becomes "P1"; a priority that is not P0–P3 is removed so the finding ranks by severity.
 * Cited rule ids are kept as strings ("R2", or 2 becomes "2"); anything else in `ruleIds` is removed
 * so a malformed citation never drops the finding.
 */
function normalizeFindingPriority(candidate: unknown): unknown {
  if (typeof candidate !== "object" || candidate === null) return candidate;
  let record = candidate as Record<string, unknown>;
  if ("ruleIds" in record) {
    const { ruleIds, ...rest } = record;
    const ids = Array.isArray(ruleIds)
      ? ruleIds
          .filter((id) => typeof id === "string" || (typeof id === "number" && Number.isInteger(id)))
          .map((id) => String(id).trim())
          .filter((id) => id.length > 0 && id.length <= 8)
          .slice(0, 10)
      : [];
    record = ids.length > 0 ? { ...rest, ruleIds: ids } : rest;
  }
  if (!("priority" in record)) return record;
  const { priority, ...rest } = record;
  const normalized = typeof priority === "string" ? priority.trim().toUpperCase() : undefined;
  return changeReviewPrioritySchema.safeParse(normalized).success ? { ...rest, priority: normalized } : rest;
}

/**
 * Parses the reviewer's final answer: one JSON object `{ "findings": [...] }`. Reasoning blocks and
 * one Markdown code fence are removed; prose around exactly one fenced JSON block is tolerated.
 * Findings that do not validate are dropped and counted; at most 20 are kept.
 */
export function parseChangeReviewAnswer(answer: string): ChangeReviewAnswerParseResult {
  if (typeof answer !== "string") return { ok: false, error: "The answer is not text." };
  if (answer.length > CHANGE_REVIEW_MAX_ANSWER_LENGTH) {
    return { ok: false, error: "The answer is too long." };
  }
  let text = answer.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, "").trim();
  const withoutThinking = text;
  const whole = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/i.exec(text);
  if (whole) {
    text = whole[1]!.trim();
  } else if (!text.startsWith("{")) {
    const blocks = [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)\n?```/gi)];
    if (blocks.length === 1) text = blocks[0]![1]!.trim();
  }
  if (!text.startsWith("{") || !text.endsWith("}")) {
    // Local models often think aloud first and end with the object: take the last one that starts
    // with the required key.
    const trailing = extractJsonObjectWithKey(withoutThinking, "findings");
    if (!trailing) return { ok: false, error: "The answer is not a single JSON object." };
    text = trailing;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The answer is not valid JSON." };
  }
  const envelope = answerEnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    return { ok: false, error: 'The answer must be an object with a "findings" list.' };
  }
  const findings: ChangeReviewFinding[] = [];
  let droppedCount = 0;
  for (const candidate of envelope.data.findings) {
    const parsed = changeReviewFindingSchema.safeParse(normalizeFindingPriority(candidate));
    if (!parsed.success || findings.length >= CHANGE_REVIEW_MAX_FINDINGS) {
      droppedCount += 1;
      continue;
    }
    const { startLine, endLine } = parsed.data;
    findings.push({
      ...parsed.data,
      startLine: Math.min(startLine, endLine),
      endLine: Math.max(startLine, endLine),
    });
  }
  // A summary that is not text is ignored rather than failing the whole answer.
  const rawSummary = envelope.data.summary;
  const summary =
    typeof rawSummary === "string" && rawSummary.trim()
      ? rawSummary.trim().slice(0, CHANGE_REVIEW_SUMMARY_MAX_LENGTH)
      : undefined;
  // Reading-order steps that do not validate, repeat a path or exceed the cap are skipped, never failing the answer.
  const readingOrder = normalizeChangeReviewReadingOrder(envelope.data.readingOrder);
  return {
    ok: true,
    findings,
    droppedCount,
    ...(summary ? { summary } : {}),
    ...(readingOrder.length > 0 ? { readingOrder } : {}),
  };
}


const SEVERITY_PRIORITY: Readonly<Record<ChangeReviewSeverity, ChangeReviewPriority>> = {
  high: "P1",
  medium: "P2",
  low: "P3",
};

/** The finding's priority; a finding without one ranks by severity (high P1, medium P2, low P3). */
export function changeReviewFindingPriority(
  finding: Pick<ChangeReviewFinding, "severity" | "priority">,
): ChangeReviewPriority {
  return finding.priority ?? SEVERITY_PRIORITY[finding.severity];
}

/** Findings ordered P0 → P3, stable within one priority. */
export function rankChangeReviewFindings<T extends Pick<ChangeReviewFinding, "severity" | "priority">>(
  findings: readonly T[],
): T[] {
  return findings
    .map((finding, index) => ({ finding, index, rank: CHANGE_REVIEW_PRIORITIES.indexOf(changeReviewFindingPriority(finding)) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.finding);
}

export type ChangeReviewVerdict = "blocking" | "changes-requested" | "approve-with-suggestions" | "no-issues";

export const CHANGE_REVIEW_VERDICT_LABELS: Readonly<Record<ChangeReviewVerdict, string>> = {
  blocking: "Blocking issues",
  "changes-requested": "Changes requested",
  "approve-with-suggestions": "Approve with suggestions",
  "no-issues": "No issues found",
};

export interface ChangeReviewVerdictSummary {
  verdict: ChangeReviewVerdict;
  label: string;
  counts: Record<ChangeReviewPriority, number>;
}

/** The verdict is computed from the priorities, never taken from the model. */
export function computeChangeReviewVerdict(
  findings: readonly Pick<ChangeReviewFinding, "severity" | "priority">[],
): ChangeReviewVerdictSummary {
  const counts: Record<ChangeReviewPriority, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const finding of findings) counts[changeReviewFindingPriority(finding)] += 1;
  const verdict: ChangeReviewVerdict =
    counts.P0 > 0
      ? "blocking"
      : counts.P1 > 0
        ? "changes-requested"
        : counts.P2 + counts.P3 > 0
          ? "approve-with-suggestions"
          : "no-issues";
  return { verdict, label: CHANGE_REVIEW_VERDICT_LABELS[verdict], counts };
}

/** "Changes requested — 1 P1, 2 P3" */
export function formatChangeReviewVerdict(summary: ChangeReviewVerdictSummary): string {
  const parts = CHANGE_REVIEW_PRIORITIES.filter((priority) => summary.counts[priority] > 0).map(
    (priority) => `${summary.counts[priority]} ${priority}`,
  );
  return parts.length > 0 ? `${summary.label} — ${parts.join(", ")}` : summary.label;
}

// ── Parallel reviewers (specs/multi-agent-commands.md, "Parallel reviewers and consensus") ──

/** What each focused reviewer is told to concentrate on. */
export const CHANGE_REVIEW_FOCUS_INSTRUCTIONS: Readonly<Record<ChangeReviewFocus, string>> = {
  general: "Review every aspect of the changes.",
  correctness:
    "Focus on correctness: logic errors, crashes, wrong results, data loss, broken builds and race conditions. Other reviewers cover security and tests.",
  security:
    "Focus on security: injection, unsafe input handling, secrets in code or logs, missing permission checks and unsafe defaults. Other reviewers cover correctness and tests.",
  tests:
    "Focus on tests and maintainability: missing or wrong tests, unhandled errors and edge cases, and code that will be hard to change. Other reviewers cover correctness and security.",
};

/** A reviewer's vote, computed from its own findings and never taken from the model. */
export function changeReviewVote(findings: readonly Pick<ChangeReviewFinding, "severity" | "priority">[]): ChangeReviewVote {
  const { verdict } = computeChangeReviewVerdict(findings);
  return verdict === "blocking" ? "reject" : verdict === "changes-requested" ? "revise" : "accept";
}

const VOTE_STRICTNESS: Readonly<Record<ChangeReviewVote, number>> = { accept: 0, revise: 1, reject: 2 };

/** The vote with the most reviewers; a tie goes to the stricter vote. Undefined without votes. */
export function changeReviewConsensus(
  votes: readonly ChangeReviewVote[],
): { vote: ChangeReviewVote; accept: number; revise: number; reject: number } | undefined {
  if (votes.length === 0) return undefined;
  const counts = { accept: 0, revise: 0, reject: 0 };
  for (const vote of votes) counts[vote] += 1;
  const vote = (["reject", "revise", "accept"] as const).reduce((best, candidate) =>
    counts[candidate] > counts[best] ||
    (counts[candidate] === counts[best] && VOTE_STRICTNESS[candidate] > VOTE_STRICTNESS[best])
      ? candidate
      : best,
  );
  return { vote, ...counts };
}

function titleWords(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length >= 3),
  );
}

/** Same path, overlapping lines and titles sharing at least half of their words. */
export function isSameChangeReviewFinding(
  left: Pick<ChangeReviewFinding, "path" | "startLine" | "endLine" | "title">,
  right: Pick<ChangeReviewFinding, "path" | "startLine" | "endLine" | "title">,
): boolean {
  if (left.path !== right.path) return false;
  if (left.endLine < right.startLine || right.endLine < left.startLine) return false;
  const a = titleWords(left.title);
  const b = titleWords(right.title);
  if (a.size === 0 || b.size === 0) return left.title.trim().toLowerCase() === right.title.trim().toLowerCase();
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared * 2 >= Math.min(a.size, b.size);
}

/**
 * Merges the findings of parallel reviewers (index 0 is reviewer 1): duplicates become one finding
 * with the highest priority, the longer body and `foundBy`; ranked P0 → P3, then by how many
 * reviewers found them, and capped at 20.
 */
export function mergeChangeReviewFindings(
  perReviewer: ReadonlyArray<readonly ChangeReviewFinding[] | undefined>,
): { findings: ChangeReviewFinding[]; droppedCount: number } {
  const merged: ChangeReviewFinding[] = [];
  perReviewer.forEach((findings, index) => {
    for (const finding of findings ?? []) {
      const reviewer = index + 1;
      const existing = merged.find((candidate) => isSameChangeReviewFinding(candidate, finding));
      if (!existing) {
        merged.push({ ...finding, foundBy: [reviewer] });
        continue;
      }
      const existingRank = CHANGE_REVIEW_PRIORITIES.indexOf(changeReviewFindingPriority(existing));
      const incomingRank = CHANGE_REVIEW_PRIORITIES.indexOf(changeReviewFindingPriority(finding));
      if (incomingRank < existingRank) {
        existing.priority = changeReviewFindingPriority(finding);
        existing.severity = finding.severity;
      }
      if (finding.body.length > existing.body.length) existing.body = finding.body;
      if (finding.ruleIds?.length) existing.ruleIds = [...new Set([...(existing.ruleIds ?? []), ...finding.ruleIds])].slice(0, 10);
      existing.startLine = Math.min(existing.startLine, finding.startLine);
      existing.endLine = Math.max(existing.endLine, finding.endLine);
      if (!existing.foundBy!.includes(reviewer)) existing.foundBy!.push(reviewer);
    }
  });
  const ranked = merged
    .map((finding, index) => ({
      finding,
      index,
      rank: CHANGE_REVIEW_PRIORITIES.indexOf(changeReviewFindingPriority(finding)),
      found: finding.foundBy?.length ?? 1,
    }))
    .sort((left, right) => left.rank - right.rank || right.found - left.found || left.index - right.index)
    .map((entry) => entry.finding);
  return {
    findings: ranked.slice(0, CHANGE_REVIEW_MAX_FINDINGS),
    droppedCount: Math.max(0, ranked.length - CHANGE_REVIEW_MAX_FINDINGS),
  };
}
