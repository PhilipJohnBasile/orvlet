// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Independent review of each finished plan step (specs/plan-step-review.md, ledger row 2028): the
 * strictly validated verdict contract, its parser, the reviewer's tool allowlist, the per-project
 * settings limits, the record the Local Host publishes to the Review pane and the pure helpers that
 * turn a verdict into Review pane findings and a fix request. Pure: no file system or process access.
 */
import { z } from "zod";
import {
  CHANGE_REVIEW_BODY_MAX_LENGTH,
  CHANGE_REVIEW_MAX_ANSWER_LENGTH,
  CHANGE_REVIEW_SUMMARY_MAX_LENGTH,
  CHANGE_REVIEW_TITLE_MAX_LENGTH,
  extractJsonObjectWithKey,
} from "./change-review-limits.js";

/** Read-only tools of the step reviewer. Bash is further limited to read-only commands. */
export const PLAN_STEP_REVIEW_TOOL_NAMES = [
  "Read",
  "Grep",
  "Glob",
  "Bash",
  "SpecGrep",
  "SpecGet",
  "SpecSlice",
  "SpecValidate",
] as const;

export const PLAN_STEP_REVIEW_MAX_FIX_ROUNDS = 3;
export const PLAN_STEP_REVIEW_DEFAULT_FIX_ROUNDS = 2;
export const PLAN_STEP_REVIEW_MAX_FINDINGS = 30;
export const PLAN_STEP_REVIEW_MAX_READING_ORDER = 30;
export const PLAN_STEP_REVIEW_MAX_FILES = 40;

export const planStepReviewSeveritySchema = z.enum(["blocker", "major", "minor", "nit"]);
export type PlanStepReviewSeverity = z.infer<typeof planStepReviewSeveritySchema>;

export const planStepReviewFindingSchema = z
  .object({
    path: z.string().trim().min(1).max(4_096),
    line: z.number().int().min(1).optional(),
    severity: planStepReviewSeveritySchema,
    body: z.string().trim().min(1).max(CHANGE_REVIEW_BODY_MAX_LENGTH),
  })
  .strict();
export type PlanStepReviewFinding = z.infer<typeof planStepReviewFindingSchema>;

/**
 * The reviewer's verdict. Strict: an unknown key, a wrong enum value or a wrong type anywhere makes
 * the whole answer invalid, and an invalid answer is a failed review, never an approval. A
 * `request_changes` verdict must carry at least one finding (it would send the worker nothing to fix).
 * `summary` and `readingOrder` are consumed by the guide rail (row 2029).
 */
export const planStepReviewVerdictSchema = z
  .object({
    verdict: z.enum(["approve", "request_changes"]),
    summary: z.string().trim().max(CHANGE_REVIEW_SUMMARY_MAX_LENGTH),
    findings: z.array(planStepReviewFindingSchema).max(PLAN_STEP_REVIEW_MAX_FINDINGS),
    readingOrder: z
      .array(
        z
          .object({ path: z.string().trim().min(1).max(4_096), why: z.string().trim().max(CHANGE_REVIEW_TITLE_MAX_LENGTH) })
          .strict(),
      )
      .max(PLAN_STEP_REVIEW_MAX_READING_ORDER)
      .optional(),
  })
  .strict()
  .refine((value) => value.verdict !== "request_changes" || value.findings.length > 0, {
    message: "request_changes needs at least one finding",
    path: ["findings"],
  });
export type PlanStepReviewVerdict = z.infer<typeof planStepReviewVerdictSchema>;

export type PlanStepReviewParseResult = { ok: true; verdict: PlanStepReviewVerdict } | { ok: false; error: string };

/** Validates an already parsed value. */
export function validatePlanStepReviewVerdict(value: unknown): PlanStepReviewParseResult {
  const parsed = planStepReviewVerdictSchema.safeParse(value);
  if (parsed.success) return { ok: true, verdict: parsed.data };
  const issue = parsed.error.issues[0];
  const where = issue && issue.path.length > 0 ? ` (${issue.path.join(".")})` : "";
  return { ok: false, error: `The verdict does not match the schema${where}: ${issue?.message ?? "invalid"}.` };
}

/**
 * Parses the reviewer's final answer: one JSON object. Reasoning blocks and one Markdown code fence
 * are removed, and prose before a final object that starts with `{"verdict":` is tolerated. Nothing
 * else is repaired: anything that does not validate fails.
 */
export function parsePlanStepReviewAnswer(answer: string): PlanStepReviewParseResult {
  if (typeof answer !== "string") return { ok: false, error: "The answer is not text." };
  if (answer.length > CHANGE_REVIEW_MAX_ANSWER_LENGTH) return { ok: false, error: "The answer is too long." };
  const withoutThinking = answer.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, "").trim();
  let text = withoutThinking;
  const whole = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/i.exec(text);
  if (whole) {
    text = whole[1]!.trim();
  } else if (!text.startsWith("{")) {
    const blocks = [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)\n?```/gi)];
    if (blocks.length === 1) text = blocks[0]![1]!.trim();
  }
  if (!text.startsWith("{") || !text.endsWith("}")) {
    const trailing = extractJsonObjectWithKey(withoutThinking, "verdict");
    if (!trailing) return { ok: false, error: "The answer is not a single JSON object." };
    text = trailing;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The answer is not valid JSON." };
  }
  return validatePlanStepReviewVerdict(raw);
}

// ── Settings ──

/** 0–3, default 2; anything else (including a missing value) reads as the default. */
export function resolvePlanStepFixRounds(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= PLAN_STEP_REVIEW_MAX_FIX_ROUNDS
    ? value
    : PLAN_STEP_REVIEW_DEFAULT_FIX_ROUNDS;
}

// ── Records published to the Review pane ──

export const planStepReviewStatusSchema = z.enum([
  "reviewing",
  "approved",
  "changes-requested",
  "fix-rounds-exhausted",
  "failed",
  "skipped",
]);
export type PlanStepReviewStatus = z.infer<typeof planStepReviewStatusSchema>;

/**
 * One review of one finished step, as the Local Host publishes it. `round` is 0 for the first review
 * and counts fix cycles after that. `files` are the step's patches the reviewer read, so the Review
 * pane can anchor the findings.
 */
export const planStepReviewRecordSchema = z
  .object({
    id: z.string().min(1).max(100),
    at: z.number().int().nonnegative(),
    taskId: z.string().max(256),
    workspacePath: z.string().max(4_096),
    workspaceIdentity: z.string().max(4_096).optional(),
    step: z.string().max(500),
    round: z.number().int().min(0).max(PLAN_STEP_REVIEW_MAX_FIX_ROUNDS + 1),
    fixRounds: z.number().int().min(0).max(PLAN_STEP_REVIEW_MAX_FIX_ROUNDS),
    status: planStepReviewStatusSchema,
    message: z.string().max(2_000),
    model: z.object({ providerId: z.string(), modelId: z.string() }).strict().optional(),
    sameModelAsWorker: z.boolean().optional(),
    verdict: planStepReviewVerdictSchema.optional(),
    files: z
      .array(z.object({ path: z.string().max(4_096), patch: z.string() }).strict())
      .max(PLAN_STEP_REVIEW_MAX_FILES)
      .optional(),
  })
  .strict();
export type PlanStepReviewRecord = z.infer<typeof planStepReviewRecordSchema>;

export const PLAN_STEP_REVIEW_STATUS_LABEL: Readonly<Record<PlanStepReviewStatus, string>> = {
  reviewing: "Reviewing",
  approved: "Approved",
  "changes-requested": "Changes requested",
  "fix-rounds-exhausted": "Fix rounds exhausted",
  failed: "Review failed",
  skipped: "Not reviewed",
};

// ── Mapping to Review pane findings ──

const SEVERITY_MAP = {
  blocker: { severity: "high", priority: "P0" },
  major: { severity: "high", priority: "P1" },
  minor: { severity: "medium", priority: "P2" },
  nit: { severity: "low", priority: "P3" },
} as const;

/** A finding in the Review pane's own shape (`ChangeReviewFinding`), tagged with the step in its title. */
export function planStepFindingToChangeReviewFinding(
  finding: PlanStepReviewFinding,
  step: string,
): {
  path: string;
  startLine: number;
  endLine: number;
  severity: "high" | "medium" | "low";
  priority: "P0" | "P1" | "P2" | "P3";
  title: string;
  body: string;
} {
  const mapped = SEVERITY_MAP[finding.severity];
  const firstLine = finding.body.split("\n")[0]!.trim();
  const tag = `[${step.slice(0, 60)}] `;
  const title = `${tag}${firstLine}`.slice(0, CHANGE_REVIEW_TITLE_MAX_LENGTH);
  const line = finding.line ?? 1;
  return { path: finding.path, startLine: line, endLine: line, ...mapped, title, body: finding.body };
}

/**
 * The fix request posted to the worker's chat: the step, the round, and one numbered line per
 * finding. Findings are data from a model; the request tells the worker to check each one.
 */
export function buildPlanStepFixRequest(input: {
  step: string;
  round: number;
  fixRounds: number;
  summary: string;
  findings: readonly PlanStepReviewFinding[];
}): string {
  const list = input.findings
    .map((finding, index) => `${index + 1}. [${finding.severity}] ${finding.path}${finding.line ? `:${finding.line}` : ""} - ${finding.body.replace(/\s+/gu, " ").trim()}`)
    .join("\n");
  return [
    `An independent reviewer checked the plan step "${input.step}" and asked for changes (fix round ${input.round} of ${input.fixRounds}).`,
    input.summary ? `Reviewer summary: ${input.summary}` : "",
    "Check each finding against the code. Fix the ones that are real, change only what each finding needs, run the relevant tests, and say briefly why any finding is not a problem.",
    list,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ── Per-step revisions (ledger row 2189) ──

export type PlanStepDeltaKind = "new" | "changed";

export interface PlanStepRevisionDelta {
  path: string;
  kind: PlanStepDeltaKind;
}

export interface PlanStepRevision {
  /** 1-based, in review order: revision 1 is the finished step, the next ones follow each fix round. */
  revision: number;
  recordId: string;
  status: PlanStepReviewStatus;
  findingCount: number;
  /** Files whose patch is new or different since the previous revision's review; empty for revision 1. */
  delta: PlanStepRevisionDelta[];
}

export interface PlanStepTimeline {
  taskId: string;
  step: string;
  revisions: PlanStepRevision[];
}

/**
 * The revisions of each plan step in order, from the review records the Local Host published, with the
 * change since the last review of the step: a file counts as new when the previous review did not read it
 * and as changed when its patch differs. Only that delta needs another look. Steps keep the order in which
 * their first record appeared; the records of one review run of a step (`<run>:<round>` ids) are ordered by round, then time.
 */
export function buildPlanStepTimelines(records: readonly PlanStepReviewRecord[]): PlanStepTimeline[] {
  const groups = new Map<string, PlanStepReviewRecord[]>();
  for (const record of records) {
    // One review run of one step: the Host numbers its records `<run>:<round>`.
    const key = /:\d+$/u.test(record.id) ? record.id.replace(/:\d+$/u, "") : `${record.taskId}\u0000${record.step}`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups.values()].map((group) => {
    const ordered = [...group].sort((left, right) => left.round - right.round || left.at - right.at);
    let previous: PlanStepReviewRecord | undefined;
    const revisions = ordered.map((record, index): PlanStepRevision => {
      const delta: PlanStepRevisionDelta[] = [];
      if (previous) {
        const before = new Map((previous.files ?? []).map((file) => [file.path, file.patch]));
        for (const file of record.files ?? []) {
          const patch = before.get(file.path);
          if (patch === undefined) delta.push({ path: file.path, kind: "new" });
          else if (patch !== file.patch) delta.push({ path: file.path, kind: "changed" });
        }
      }
      previous = record;
      return { revision: index + 1, recordId: record.id, status: record.status, findingCount: record.verdict?.findings.length ?? 0, delta };
    });
    return { taskId: ordered[0]!.taskId, step: ordered[0]!.step, revisions };
  });
}
