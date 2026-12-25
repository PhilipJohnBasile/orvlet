import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

// MarkChapter (specs/session-chapters.md): the agent marks the start of a new phase of the task.
// The tool call itself is the record: it is persisted with the session's events and the desktop
// derives the chapter rail from it. Nothing else is stored and nothing leaves the machine.

export const MARK_CHAPTER_TOOL_NAME = "MarkChapter";
export const MARK_CHAPTER_TITLE_MAX_CHARS = 80;
export const MARK_CHAPTER_SUMMARY_MAX_CHARS = 200;

export const MarkChapterInputSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(MARK_CHAPTER_TITLE_MAX_CHARS)
      .describe('A short noun phrase naming the new phase, e.g. "Test fixes".'),
    summary: z
      .string()
      .trim()
      .max(MARK_CHAPTER_SUMMARY_MAX_CHARS)
      .optional()
      .describe("Optional one-line summary of what this phase covers."),
  })
  .strict();

export type MarkChapterInput = z.infer<typeof MarkChapterInputSchema>;

export const MarkChapterInputJsonSchema = lazyToolJsonSchema(MarkChapterInputSchema);

export const MarkChapterOutputSchema = z
  .object({
    status: z.literal("marked"),
    title: z.string(),
    summary: z.string().optional(),
  })
  .strict();

export type MarkChapterOutput = z.infer<typeof MarkChapterOutputSchema>;

export const MarkChapterOutputJsonSchema = lazyToolJsonSchema(MarkChapterOutputSchema);
