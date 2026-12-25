// ============================================================
// MarkChapter Tool Handler (specs/session-chapters.md)
// ============================================================
// Marks the start of a new phase of the task. The tool call is the record: it is stored with the
// session's events like every other tool call, and the desktop derives the chapter rail from it.

import {
  MARK_CHAPTER_TOOL_NAME,
  MarkChapterInputJsonSchema,
  MarkChapterInputSchema,
  MarkChapterOutputJsonSchema,
  MarkChapterOutputSchema,
  type MarkChapterOutput,
  type ModelMessageContent,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

const MARK_CHAPTER_TIMEOUT_MS = 5_000;
const MARK_CHAPTER_MODEL_BYTES = 1_000;

const MARK_CHAPTER_DESCRIPTION = [
  "Marks the start of a new chapter of this task, shown to the user as a divider and in a chapter list they can jump through.",
  "",
  "- Call it when the work moves into a clearly different phase: exploring is done and editing starts, a fix landed and verification starts, or the user switched to an unrelated request.",
  "- Use it sparingly: a few chapters per task, never one per tool call, and not for the first message (the task start is implicit).",
  '- The title is a short noun phrase such as "Test fixes", not a sentence.',
].join("\n");

const markChapterHandler: ToolHandler = async (input) => {
  const parsed = MarkChapterInputSchema.parse(input);
  const summary = parsed.summary?.trim();
  return {
    status: "marked",
    title: parsed.title,
    ...(summary ? { summary } : {}),
  } satisfies MarkChapterOutput;
};

export function formatMarkChapterModelContent(output: unknown): ModelMessageContent {
  const parsed = MarkChapterOutputSchema.safeParse(output);
  if (!parsed.success) return "MarkChapter returned an invalid result.";
  return `Chapter marked: "${parsed.data.title}". Continue with the current work.`;
}

export const markChapterToolEntry: ToolEntry = {
  capability: "Mark the start of a new chapter of the task for the user's chapter list",
  metadata: {
    name: MARK_CHAPTER_TOOL_NAME,
    description: MARK_CHAPTER_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: MARK_CHAPTER_TIMEOUT_MS,
    maxOutputBytes: MARK_CHAPTER_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: markChapterHandler,
  formatModelContent: formatMarkChapterModelContent,
  inputSchema: MarkChapterInputJsonSchema,
  outputSchema: MarkChapterOutputJsonSchema,
  runtimeInputSchema: MarkChapterInputSchema,
  runtimeOutputSchema: MarkChapterOutputSchema,
  permission: {
    permission: "session.chapter.mark",
    reason: "MarkChapter only records a chapter title in this task's own history",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MARK_CHAPTER_MODEL_BYTES,
    maxModelBytes: MARK_CHAPTER_MODEL_BYTES,
    strategy: "truncate",
    preview: { maxBytes: MARK_CHAPTER_MODEL_BYTES, direction: "head" },
  },
  timeout: {
    kind: "timed",
    defaultMs: MARK_CHAPTER_TIMEOUT_MS,
    maxMs: MARK_CHAPTER_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "MarkChapter was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
