/**
 * Simplify changes (specs/simplify-changes.md; ledger row 1655): the request mode, the validated edit
 * schema, the parser of the simplifier's answer and the pure application of one edit.
 */
import { z } from "zod";
import {
  CHANGE_REVIEW_BODY_MAX_LENGTH,
  CHANGE_REVIEW_MAX_ANSWER_LENGTH,
  CHANGE_REVIEW_SUMMARY_MAX_LENGTH,
  CHANGE_REVIEW_TITLE_MAX_LENGTH,
  extractJsonObjectWithKey,
} from "./change-review-limits.js";

export const changeReviewModeSchema = z.enum(["review", "simplify", "plan-step"]);
export type ChangeReviewMode = z.infer<typeof changeReviewModeSchema>;

export const CHANGE_SIMPLIFY_MAX_EDITS = 20;
export const CHANGE_SIMPLIFY_MAX_TEXT_LENGTH = 20_000;
export const CHANGE_SIMPLIFY_MAX_PATCH_LENGTH = 40_000;

export const changeSimplifyKindSchema = z.enum(["duplication", "dead-code", "complexity", "reuse", "other"]);
export type ChangeSimplifyKind = z.infer<typeof changeSimplifyKindSchema>;

/** One proposed cleanup edit, validated against the file by the agent before it is returned. */
export const changeSimplifyEditSchema = z
  .object({
    id: z.string().min(1).max(40),
    path: z.string().trim().min(1).max(4_096),
    kind: changeSimplifyKindSchema,
    title: z.string().trim().min(1).max(CHANGE_REVIEW_TITLE_MAX_LENGTH),
    body: z.string().trim().max(CHANGE_REVIEW_BODY_MAX_LENGTH),
    /** Exact text that occurs once in the file when the edit was proposed. */
    search: z.string().min(1).max(CHANGE_SIMPLIFY_MAX_TEXT_LENGTH),
    replace: z.string().max(CHANGE_SIMPLIFY_MAX_TEXT_LENGTH),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    /** Unified diff of this one edit, for review. */
    patch: z.string().min(1).max(CHANGE_SIMPLIFY_MAX_PATCH_LENGTH),
  })
  .strict();
export type ChangeSimplifyEdit = z.infer<typeof changeSimplifyEditSchema>;




const simplifyAnswerEditSchema = z
  .object({
    path: z.string().trim().min(1).max(4_096),
    kind: z.string().optional(),
    title: z.string().trim().min(1).max(CHANGE_REVIEW_TITLE_MAX_LENGTH),
    body: z.string().trim().max(CHANGE_REVIEW_BODY_MAX_LENGTH).optional(),
    search: z.string().min(1).max(CHANGE_SIMPLIFY_MAX_TEXT_LENGTH),
    replace: z.string().max(CHANGE_SIMPLIFY_MAX_TEXT_LENGTH),
  })
  .passthrough();

export interface ChangeSimplifyProposal {
  path: string;
  kind: ChangeSimplifyKind;
  title: string;
  body: string;
  search: string;
  replace: string;
}

export type ChangeSimplifyAnswerParseResult =
  | { ok: true; edits: ChangeSimplifyProposal[]; droppedCount: number; summary?: string }
  | { ok: false; error: string };

/**
 * Parses the simplifier's answer: one JSON object `{ "edits": [...], "summary"? }` with the same
 * tolerance as the review answer (reasoning blocks, one fence, prose before a final object).
 * Edits that do not validate, or whose replacement equals the search text, are dropped and counted.
 */
export function parseChangeSimplifyAnswer(answer: string): ChangeSimplifyAnswerParseResult {
  if (typeof answer !== "string") return { ok: false, error: "The answer is not text." };
  if (answer.length > CHANGE_REVIEW_MAX_ANSWER_LENGTH) return { ok: false, error: "The answer is too long." };
  let text = answer.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, "").trim();
  const withoutThinking = text;
  const whole = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/i.exec(text);
  if (whole) text = whole[1]!.trim();
  else if (!text.startsWith("{")) {
    const blocks = [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)\n?```/gi)];
    if (blocks.length === 1) text = blocks[0]![1]!.trim();
  }
  if (!text.startsWith("{") || !text.endsWith("}")) {
    const trailing = extractJsonObjectWithKey(withoutThinking, "edits");
    if (!trailing) return { ok: false, error: "The answer is not a single JSON object." };
    text = trailing;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The answer is not valid JSON." };
  }
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { edits?: unknown }).edits)) {
    return { ok: false, error: 'The answer must be an object with an "edits" list.' };
  }
  const edits: ChangeSimplifyProposal[] = [];
  let droppedCount = 0;
  for (const candidate of (raw as { edits: unknown[] }).edits) {
    const parsed = simplifyAnswerEditSchema.safeParse(candidate);
    if (!parsed.success || parsed.data.search === parsed.data.replace || edits.length >= CHANGE_SIMPLIFY_MAX_EDITS) {
      droppedCount += 1;
      continue;
    }
    const kind = changeSimplifyKindSchema.safeParse(parsed.data.kind?.trim().toLowerCase());
    edits.push({
      path: parsed.data.path,
      kind: kind.success ? kind.data : "other",
      title: parsed.data.title,
      body: parsed.data.body ?? "",
      search: parsed.data.search,
      replace: parsed.data.replace,
    });
  }
  const rawSummary = (raw as { summary?: unknown }).summary;
  const summary =
    typeof rawSummary === "string" && rawSummary.trim() ? rawSummary.trim().slice(0, CHANGE_REVIEW_SUMMARY_MAX_LENGTH) : undefined;
  return { ok: true, edits, droppedCount, ...(summary ? { summary } : {}) };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  for (let index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + 1)) {
    count += 1;
    if (count > 1) return count;
  }
  return count;
}

export type ChangeSimplifyApplyResult =
  | { ok: true; text: string; startLine: number; endLine: number }
  | { ok: false; reason: "not-found" | "ambiguous" | "unchanged" };

/**
 * Applies one edit to the file's text: the search text must occur exactly once. Pure; the agent
 * uses it to validate a proposal and the renderer to apply an accepted one to the current file.
 */
export function applyChangeSimplifyEdit(
  fileText: string,
  edit: Pick<ChangeSimplifyProposal, "search" | "replace">,
): ChangeSimplifyApplyResult {
  if (edit.search === edit.replace) return { ok: false, reason: "unchanged" };
  const occurrences = countOccurrences(fileText, edit.search);
  if (occurrences === 0) return { ok: false, reason: "not-found" };
  if (occurrences > 1) return { ok: false, reason: "ambiguous" };
  const index = fileText.indexOf(edit.search);
  const startLine = fileText.slice(0, index).split("\n").length;
  const endLine = startLine + edit.search.replace(/\n$/u, "").split("\n").length - 1;
  return {
    ok: true,
    text: `${fileText.slice(0, index)}${edit.replace}${fileText.slice(index + edit.search.length)}`,
    startLine,
    endLine,
  };
}

/** The path normalization of anchoring: "./a.ts", "b/a.ts" and "a\\b.ts" name a reviewed path. */
export function normalizeChangeReviewPath(path: string): string {
  return path.trim().replace(/\\/gu, "/").replace(/^\.\/+/u, "").replace(/^[ab]\//u, "");
}
