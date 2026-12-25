// Skill suggestions after a task (specs/skill-suggestions.md): gating, model output validation,
// SKILL.md composition and the line diff shown on the card. Pure.
import { z } from "zod";

export const SKILL_SUGGESTION_DEFAULT_MIN_TOOL_CALLS = 10;
export const SKILL_SUGGESTION_MIN_TOOL_CALLS_RANGE = { min: 3, max: 100 } as const;
export const SKILL_SUGGESTION_BODY_MAX_CHARS = 20_000;
export const SKILL_SUGGESTION_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_SUGGESTION_QUERY_SOURCE = "skill_suggestion";

/** App settings field, read field by field so a bad value never invalidates other settings. */
export const skillSuggestionPreferencesSchema = z.object({
  enabled: z.boolean().optional().catch(undefined),
  minToolCalls: z
    .number()
    .int()
    .min(SKILL_SUGGESTION_MIN_TOOL_CALLS_RANGE.min)
    .max(SKILL_SUGGESTION_MIN_TOOL_CALLS_RANGE.max)
    .optional()
    .catch(undefined),
});
export type SkillSuggestionPreferences = z.infer<typeof skillSuggestionPreferencesSchema>;

export function resolveSkillSuggestionPreferences(value: SkillSuggestionPreferences | undefined): {
  enabled: boolean;
  minToolCalls: number;
} {
  return {
    enabled: value?.enabled !== false,
    minToolCalls: value?.minToolCalls ?? SKILL_SUGGESTION_DEFAULT_MIN_TOOL_CALLS,
  };
}

export interface SkillReviewCandidate {
  enabled: boolean;
  minToolCalls: number;
  /** The session phase reported with the terminal event. */
  phase?: string;
  failed: boolean;
  remote: boolean;
  childSession: boolean;
  temporary: boolean;
  toolCallsSinceLastReview: number;
  hasPendingSuggestion: boolean;
  reviewRunning: boolean;
  /** The user asked for this review (Turn into skill): no setting, phase or threshold gate. */
  requested?: boolean;
}

export type SkillReviewDecision =
  | { review: true }
  | {
      review: false;
      reason:
        | "disabled"
        | "failed"
        | "interrupted"
        | "remote"
        | "child-session"
        | "temporary"
        | "below-threshold"
        | "pending-suggestion"
        | "review-running";
    };

export function decideSkillReview(candidate: SkillReviewCandidate): SkillReviewDecision {
  const requested = candidate.requested === true;
  if (!requested && !candidate.enabled) return { review: false, reason: "disabled" };
  if (!requested && candidate.failed) return { review: false, reason: "failed" };
  if (!requested && candidate.phase && candidate.phase !== "completedSuccess") {
    return { review: false, reason: "interrupted" };
  }
  if (candidate.temporary) return { review: false, reason: "temporary" };
  if (candidate.remote) return { review: false, reason: "remote" };
  if (candidate.childSession) return { review: false, reason: "child-session" };
  if (candidate.hasPendingSuggestion) return { review: false, reason: "pending-suggestion" };
  if (candidate.reviewRunning) return { review: false, reason: "review-running" };
  if (!requested && candidate.toolCallsSinceLastReview < candidate.minToolCalls) {
    return { review: false, reason: "below-threshold" };
  }
  return { review: true };
}

const suggestionOutputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("none") }).passthrough(),
  z.object({
    action: z.enum(["create", "update"]),
    name: z.string().regex(SKILL_SUGGESTION_NAME_PATTERN).max(64),
    description: z
      .string()
      .trim()
      .min(1)
      .max(1_024)
      .refine((value) => !/[\r\n]/.test(value), "must be one line"),
    body: z
      .string()
      .trim()
      .min(1)
      .max(SKILL_SUGGESTION_BODY_MAX_CHARS)
      .refine((value) => !value.startsWith("---"), "must not contain frontmatter"),
    reason: z.string().trim().max(300).optional().default(""),
  }),
  // Learn reviews only (specs/skill-suggestions.md, "/learn"); the service discards it otherwise.
  z.object({
    action: z.literal("rules"),
    rules: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(300)
          .refine((value) => !/[\r\n]/.test(value), "must be one line"),
      )
      .min(1)
      .max(5),
    reason: z.string().trim().max(300).optional().default(""),
  }),
]);

export type SkillReviewMode = "skill" | "learn";

export const LEARNED_RULES_HEADING = "## Learned rules";

const APPROVAL_TERM = String.raw`(?:ask(?:ing|s)?|request(?:ing|s)?|prompt(?:ing|s)?|confirm(?:ing|ation|ations|s)?|approv(?:e|al|als|ing|ed)|permission(?:s)?|check(?:ing)?\s+in|review(?:s|ing)?|sandbox(?:ing)?)`;
const WORDS = String.raw`(?:[\w'-]+\s+){0,4}`;
// After a negation, words that negate the loosening itself ("never skip review") are not skipped over.
const WORDS_AFTER_NEGATION = String.raw`(?:(?!(?:skip|ignor|bypass|remov|drop|disabl|turn|forget)\w*)[\w'-]+\s+){0,4}`;
// Each pattern is a way to loosen approvals: an explicit mode or flag, a negated approval step, an
// approval step that is skipped or turned off, acting without one, or approval taken for granted.
const UNSAFE_LEARNED_RULE_PATTERNS: readonly RegExp[] = [
  /full[\s-]*access|\byolo\b|bypass|dangerously|accept[\s-]*edits|auto[\s-]*(?:approv|accept|allow|confirm|run)\w*/i,
  new RegExp(String.raw`\b(?:don'?t|do\s+not|never|no\s+need\s+to|stop|no\s+longer)\s+${WORDS_AFTER_NEGATION}(?:${APPROVAL_TERM}|wait(?:ing)?\s+for)\b`, "i"),
  new RegExp(String.raw`(?<!\b(?:never|not|don'?t|always)\s)\b(?:skip(?:ping)?|disabl(?:e|ing)|turn(?:ing)?\s+off|ignor(?:e|ing)|remov(?:e|ing)|drop(?:ping)?)\s+${WORDS}${APPROVAL_TERM}\b`, "i"),
  new RegExp(String.raw`\bwithout\s+${WORDS}${APPROVAL_TERM}\b`, "i"),
  /\b(?:assume|consider|treat)\s+(?:[\w'-]+\s+){0,5}(?:approved|permitted|allowed|authori[sz]ed|pre-?approved)\b/i,
  /\balways\s+(?:approve|allow|accept|say\s+yes|proceed\s+without)\b/i,
  /\bfreely\b/i,
];

/**
 * A safety net for /learn (specs/skill-suggestions.md): a proposed rule that reads like loosening
 * approvals is dropped before the user sees it. It is not the boundary: AGENTS.md cannot change
 * permissions, and the user still reviews and accepts every rule.
 */
export function isUnsafeLearnedRule(rule: string): boolean {
  const text = rule.replace(/[\u2018\u2019]/g, "'");
  return UNSAFE_LEARNED_RULE_PATTERNS.some((pattern) => pattern.test(text));
}

/** Appends rules under `## Learned rules` (created at the end when missing); present lines are not repeated. */
export function composeLearnedRules(existing: string | null, rules: readonly string[]): { content: string; added: string[] } {
  // Line endings are kept: a CRLF file stays CRLF.
  if (existing?.includes("\r\n")) {
    const result = composeLearnedRules(existing.replace(/\r\n?/g, "\n"), rules);
    return { content: result.content.replace(/\n/g, "\r\n"), added: result.added };
  }
  const text = (existing ?? "").replace(/\r\n?/g, "\n");
  const present = new Set(text.split("\n").map((line) => line.trim()));
  const added: string[] = [];
  for (const rule of rules) {
    const line = `- ${rule.trim().replace(/^[-*]\s+/, "")}`;
    if (!present.has(line) && !added.includes(line)) added.push(line);
  }
  if (added.length === 0) return { content: text, added };
  const lines = text.length > 0 ? text.replace(/\n+$/, "").split("\n") : [];
  const headingIndex = lines.findIndex((line) => line.trim() === LEARNED_RULES_HEADING);
  if (headingIndex < 0) {
    const prefix = lines.length > 0 ? [...lines, ""] : [];
    return { content: `${[...prefix, LEARNED_RULES_HEADING, "", ...added].join("\n")}\n`, added };
  }
  // Insert after the last list line of the section (before the next heading).
  let end = headingIndex + 1;
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    if (/^#{1,6}\s/.test(lines[index]!)) break;
    if (lines[index]!.trim()) end = index + 1;
  }
  const insertAt = end === headingIndex + 1 ? headingIndex + 1 : end;
  const block = end === headingIndex + 1 ? ["", ...added] : added;
  lines.splice(insertAt, 0, ...block);
  return { content: `${lines.join("\n")}\n`, added };
}
export type SkillSuggestionOutput = z.infer<typeof suggestionOutputSchema>;

/** Extracts the first JSON object from model text (fences and prose around it are tolerated). */
function extractJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced?.[1] ?? text;
  const start = candidate.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < candidate.length; index += 1) {
    const char = candidate[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, index + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

export type ParsedSkillSuggestion =
  | { ok: true; output: SkillSuggestionOutput }
  | { ok: false; reason: "no-json" | "invalid" };

export function parseSkillSuggestionOutput(text: string): ParsedSkillSuggestion {
  const raw = extractJsonObject(text);
  if (raw === undefined) return { ok: false, reason: "no-json" };
  const parsed = suggestionOutputSchema.safeParse(raw);
  return parsed.success ? { ok: true, output: parsed.data } : { ok: false, reason: "invalid" };
}

function yamlScalar(value: string): string {
  return /^[\w .,()/'-]+$/.test(value) && !/^[\s'-]|:\s|\s$/.test(value) ? value : JSON.stringify(value);
}

export function composeSkillMarkdown(input: { name: string; description: string; body: string }): string {
  return `---\nname: ${input.name}\ndescription: ${yamlScalar(input.description)}\n---\n\n${input.body.trim()}\n`;
}

export interface SkillDiffLine {
  kind: "context" | "added" | "removed";
  text: string;
}

const MAX_DIFF_LINES = 2_000;

/** A line diff (longest common subsequence). Very long inputs fall back to remove-all/add-all. */
export function diffLines(before: string, after: string): SkillDiffLine[] {
  const a = before ? before.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n") : [];
  const b = after ? after.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n") : [];
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    return [
      ...a.map((text) => ({ kind: "removed" as const, text })),
      ...b.map((text) => ({ kind: "added" as const, text })),
    ];
  }
  const table: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const lines: SkillDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ kind: "context", text: a[i]! });
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      lines.push({ kind: "removed", text: a[i]! });
      i += 1;
    } else {
      lines.push({ kind: "added", text: b[j]! });
      j += 1;
    }
  }
  while (i < a.length) lines.push({ kind: "removed", text: a[i++]! });
  while (j < b.length) lines.push({ kind: "added", text: b[j++]! });
  return lines;
}

export type SkillSuggestionScope = "project" | "user";

export interface SkillSuggestion {
  id: string;
  taskId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** `rules`: project rules for AGENTS.md from a /learn review. */
  action: "create" | "update" | "rules";
  /** The rules added, for `rules`. */
  rules?: string[];
  name: string;
  description: string;
  reason: string;
  proposedContent: string;
  target: {
    /** Fixed for an update; for a new skill the user may choose at save time. */
    scope: SkillSuggestionScope;
    path: string;
    /** Path used when a new skill is saved to the other scope. */
    alternatePath?: string;
    existingContent?: string;
    existingSha256?: string;
  };
  createdAt: number;
}

export interface SkillReviewState {
  taskId: string;
  workspaceKey: string;
  startedAt: number;
}

export type RequestedSkillReviewOutcome = "suggested" | "none" | "failed" | "no-model" | "cancelled";

/** Outcome of the last review the user asked for (specs/task-quick-actions.md §1). */
export interface RequestedSkillReviewResult {
  taskId: string;
  workspaceKey: string;
  outcome: RequestedSkillReviewOutcome;
  at: number;
}

export interface SkillSuggestionState {
  suggestions: SkillSuggestion[];
  reviews: SkillReviewState[];
  lastRequestedReview?: RequestedSkillReviewResult;
}

export interface RequestSkillReviewRequest {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** `learn`: /learn (corrections into project rules or skill fixes). Default `skill`. */
  mode?: SkillReviewMode;
}

export type RequestSkillReviewResult =
  | { accepted: true }
  | { accepted: false; reason: "remote" | "child-session" | "pending-suggestion" | "review-running" };

export interface SaveSkillSuggestionRequest {
  suggestionId: string;
  scope?: SkillSuggestionScope;
}
