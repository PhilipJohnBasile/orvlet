// Edit suggestions in the file editor (specs/edit-suggestions.md): the runtime-validated protocol of
// `IEditorCompletionService.suggestEdit`, the chat prompt, parsing a model's answer and the line
// diff the editor previews. Pure; the model request itself is made by the Local Host.
import { z } from "zod";
import { CHAT_COMPLETION_CURSOR } from "./inlineCompletions.js";
import { baseNameOf, editorCompletionWorkspaceSchema, isAbsoluteWorkspacePath } from "./editorCompletions.js";

export const EDIT_SUGGESTION_MAX_BEFORE_CHARS = 4_000;
export const EDIT_SUGGESTION_MAX_REGION_CHARS = 3_000;
export const EDIT_SUGGESTION_MAX_AFTER_CHARS = 2_000;
export const EDIT_SUGGESTION_MAX_RECENT_EDITS = 5;
export const EDIT_SUGGESTION_MAX_RECENT_EDIT_CHARS = 400;
export const EDIT_SUGGESTION_MAX_OUTPUT_TOKENS = 1_024;
export const EDIT_SUGGESTION_LINES_ABOVE = 5;
export const EDIT_SUGGESTION_LINES_BELOW = 10;
export const EDIT_REGION_START = "<|editable_region_start|>";
export const EDIT_REGION_END = "<|editable_region_end|>";

export const editSuggestionRecentEditSchema = z
  .object({
    before: z.string().max(EDIT_SUGGESTION_MAX_RECENT_EDIT_CHARS),
    after: z.string().max(EDIT_SUGGESTION_MAX_RECENT_EDIT_CHARS),
  })
  .strict();
export type EditSuggestionRecentEdit = z.infer<typeof editSuggestionRecentEditSchema>;

export const editSuggestionRequestSchema = editorCompletionWorkspaceSchema
  .extend({
    requestId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/u, "Invalid id."),
    fileName: z
      .string()
      .min(1)
      .max(255)
      .refine((value) => !value.includes("/") && !value.includes("\\") && !value.includes("\0"), "Expected a file name, not a path."),
    /** The file's absolute path: checked by the Host (real path, secrets) and never sent to the model. */
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine(isAbsoluteWorkspacePath, "Expected an absolute path."),
    languageId: z.string().min(1).max(64),
    before: z.string().max(EDIT_SUGGESTION_MAX_BEFORE_CHARS),
    region: z.string().min(1).max(EDIT_SUGGESTION_MAX_REGION_CHARS),
    after: z.string().max(EDIT_SUGGESTION_MAX_AFTER_CHARS),
    cursor: z.number().int().nonnegative(),
    recentEdits: z.array(editSuggestionRecentEditSchema).max(EDIT_SUGGESTION_MAX_RECENT_EDITS),
    remoteConsentProviderId: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((value) => value.cursor <= value.region.length, { message: "The cursor is outside the region.", path: ["cursor"] })
  .refine((value) => baseNameOf(value.path) === value.fileName, { message: "The file name must be the path's base name.", path: ["fileName"] });
export type EditSuggestionRequest = z.infer<typeof editSuggestionRequestSchema>;

export const editorSpeculationObservationSchema = z.object({
  mechanism: z.enum(["original-text", "draft-model"]),
  acceptedTokens: z.number().int().nonnegative().max(1_000_000),
  rejectedTokens: z.number().int().nonnegative().max(1_000_000),
  draftModelId: z.string().min(1).max(512).optional(),
}).strict().refine((value) => value.mechanism === "draft-model" ? value.draftModelId !== undefined : value.draftModelId === undefined,
  "Only paired draft verification names its draft model.");
export type EditorSpeculationObservation = z.infer<typeof editorSpeculationObservationSchema>;

export const editSuggestionResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      region: z.string().max(EDIT_SUGGESTION_MAX_REGION_CHARS * 3 + 2_000),
      providerId: z.string(),
      modelId: z.string(),
      latencyMs: z.number().nonnegative(),
      speculation: editorSpeculationObservationSchema.optional(),
    })
    .strict(),
  z.object({ status: z.literal("empty"), latencyMs: z.number().nonnegative() }).strict(),
  z.object({ status: z.literal("cancelled") }).strict(),
  z
    .object({ status: z.enum(["unavailable", "needs-consent", "failed"]), message: z.string().max(2000), providerId: z.string().optional() })
    .strict(),
]);
export type EditSuggestionResult = z.infer<typeof editSuggestionResultSchema>;

/** The fixed chat prompt of an edit suggestion (specs/edit-suggestions.md, "Host operation"). */
export function buildEditSuggestionPrompt(input: Pick<EditSuggestionRequest, "fileName" | "languageId" | "before" | "region" | "after" | "cursor" | "recentEdits">): string {
  // The path is never part of the prompt; only the base name is.
  const region = `${input.region.slice(0, input.cursor)}${CHAT_COMPLETION_CURSOR}${input.region.slice(input.cursor)}`;
  const edits = input.recentEdits.length
    ? [
        "The user's recent edits in this file, oldest first:",
        ...input.recentEdits.map((edit, index) => [`<edit ${index + 1}>`, "<before>", edit.before, "</before>", "<after>", edit.after, "</after>", `</edit ${index + 1}>`].join("\n")),
      ].join("\n")
    : "The user has no recent edits in this file.";
  return [
    "You are a code editing engine. The user is editing the file below; the cursor is at " + CHAT_COMPLETION_CURSOR + ".",
    `Rewrite only the text between ${EDIT_REGION_START} and ${EDIT_REGION_END} to make the edit the user is most likely to make next, consistent with their recent edits. You may add, delete or change lines in that region. Keep everything else unchanged.`,
    `Answer with the rewritten region between ${EDIT_REGION_START} and ${EDIT_REGION_END} and nothing else: no explanations and no Markdown code fences. If no change is needed, answer with the region unchanged.`,
    edits,
    `File: ${input.fileName} (${input.languageId})`,
    "<file>",
    `${input.before}${EDIT_REGION_START}${region}${EDIT_REGION_END}${input.after}`,
    "</file>",
  ].join("\n");
}

function stripFence(text: string): string {
  const fenced = /^\s*```[\w+-]*[ \t]*\n([\s\S]*?)\n?[ \t]*```\s*$/u.exec(text);
  return fenced ? (fenced[1] ?? "") : text;
}

/**
 * The rewritten region of a model's answer, or null for no suggestion (unchanged, runaway, or an
 * answer that lost most of the region). Pure.
 */
export function parseEditSuggestion(
  raw: string,
  region: string,
  recentEdits: ReadonlyArray<{ before: string; after: string }> = [],
): string | null {
  let text = stripFence(raw.replace(/\r\n?/gu, "\n"));
  const start = text.indexOf(EDIT_REGION_START);
  if (start >= 0) text = text.slice(start + EDIT_REGION_START.length);
  const end = text.indexOf(EDIT_REGION_END);
  if (end >= 0) text = text.slice(0, end);
  text = stripFence(text).split(CHAT_COMPLETION_CURSOR).join("");
  // The region usually begins at a line start and ends at a line end: keep its edges as they were.
  if (region.endsWith("\n") && !text.endsWith("\n")) text += "\n";
  else if (!region.endsWith("\n") && text.endsWith("\n")) text = text.replace(/\n+$/u, "");
  if (text.length > region.length * 3 + 2_000) return null;
  if (text === region) return null;
  const hunks = diffEditRegion(region, text);
  if (hunks.length === 0) return null;
  const regionLines = region.split("\n").length;
  const removed = hunks.reduce((sum, hunk) => sum + hunk.removed.length, 0);
  const added = hunks.reduce((sum, hunk) => sum + hunk.added.length, 0);
  if (regionLines >= 4 && added === 0 && removed * 2 > regionLines) return null;
  // Collapse guard (specs/edit-suggestions.md): a rewrite that keeps fewer than half the lines of a
  // region of 8 or more lines lost the region, unless the user's own recent edits removed lines.
  const longRegionLines = contentLines(region);
  if (longRegionLines >= 8 && contentLines(text) * 2 < longRegionLines
    && !recentEdits.some((edit) => contentLines(edit.after) < contentLines(edit.before))) return null;
  return text;
}

/** Lines of `text` without a single trailing line break (an empty text has none). */
function contentLines(text: string): number {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body.length === 0 ? 0 : body.split("\n").length;
}

/** One changed stretch of lines: `removed` lines starting at 0-based `oldLine`, replaced by `added`. */
export interface EditRegionHunk {
  oldLine: number;
  removed: string[];
  added: string[];
}

const MAX_DIFF_LINES = 400;

/** The changed lines between a region and its rewrite (common lines trimmed; LCS in between). Pure. */
export function diffEditRegion(before: string, after: string): EditRegionHunk[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  if (midA.length === 0 && midB.length === 0) return [];
  if (midA.length > MAX_DIFF_LINES || midB.length > MAX_DIFF_LINES) return [{ oldLine: head, removed: midA, added: midB }];
  const table: Uint32Array[] = Array.from({ length: midA.length + 1 }, () => new Uint32Array(midB.length + 1));
  for (let i = midA.length - 1; i >= 0; i -= 1) {
    for (let j = midB.length - 1; j >= 0; j -= 1) {
      table[i]![j] = midA[i] === midB[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const hunks: EditRegionHunk[] = [];
  let current: EditRegionHunk | null = null;
  let i = 0;
  let j = 0;
  const flush = () => {
    if (current && (current.removed.length > 0 || current.added.length > 0)) hunks.push(current);
    current = null;
  };
  while (i < midA.length || j < midB.length) {
    if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
      flush();
      i += 1;
      j += 1;
    } else if (j >= midB.length || (i < midA.length && table[i + 1]![j]! >= table[i]![j + 1]!)) {
      current ??= { oldLine: head + i, removed: [], added: [] };
      current.removed.push(midA[i]!);
      i += 1;
    } else {
      current ??= { oldLine: head + i, removed: [], added: [] };
      current.added.push(midB[j]!);
      j += 1;
    }
  }
  flush();
  return hunks;
}

/**
 * The region around a cursor for an edit request: whole lines from `linesAbove` above the cursor's
 * line to `linesBelow` below it, cut to the character limits at line boundaries. Offsets are into
 * `text`. Pure.
 */
export function editRegionAround(
  text: string,
  cursor: number,
  limits: { linesAbove?: number; linesBelow?: number } = {},
): { before: string; region: string; after: string; regionFrom: number; regionTo: number; cursor: number } {
  const above = limits.linesAbove ?? EDIT_SUGGESTION_LINES_ABOVE;
  const below = limits.linesBelow ?? EDIT_SUGGESTION_LINES_BELOW;
  const lineStart = (pos: number) => text.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
  let from = lineStart(cursor);
  if (cursor > 0 && text[cursor - 1] === "\n") from = cursor;
  for (let count = 0; count < above && from > 0; count += 1) from = lineStart(from - 1);
  let to = text.indexOf("\n", cursor);
  to = to < 0 ? text.length : to + 1;
  for (let count = 0; count < below && to < text.length; count += 1) {
    const next = text.indexOf("\n", to);
    to = next < 0 ? text.length : next + 1;
  }
  // Shrink to the character limit from both ends, keeping the cursor's line.
  while (to - from > EDIT_SUGGESTION_MAX_REGION_CHARS) {
    const lastLineStart = text.lastIndexOf("\n", to - 2) + 1;
    if (lastLineStart > cursor) to = lastLineStart;
    else {
      const firstLineEnd = text.indexOf("\n", from) + 1;
      if (firstLineEnd > 0 && firstLineEnd <= cursor) from = firstLineEnd;
      else break;
    }
  }
  let beforeFrom = Math.max(0, from - EDIT_SUGGESTION_MAX_BEFORE_CHARS);
  if (beforeFrom > 0) beforeFrom = text.indexOf("\n", beforeFrom) + 1 || from;
  let afterTo = Math.min(text.length, to + EDIT_SUGGESTION_MAX_AFTER_CHARS);
  if (afterTo < text.length) afterTo = Math.max(to, text.lastIndexOf("\n", afterTo) + 1);
  return {
    before: text.slice(beforeFrom, from),
    region: text.slice(from, to).slice(0, EDIT_SUGGESTION_MAX_REGION_CHARS),
    after: text.slice(to, afterTo),
    regionFrom: from,
    regionTo: Math.min(to, from + EDIT_SUGGESTION_MAX_REGION_CHARS),
    cursor: Math.min(cursor - from, EDIT_SUGGESTION_MAX_REGION_CHARS),
  };
}
