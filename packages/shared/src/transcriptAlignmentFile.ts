/**
 * `/align-transcript` (specs/local-transcript-alignment.md, "Desktop entry point"): the bounded result
 * Main returns to the renderer. No path, transcript, audio or token crosses this boundary. Pure.
 */
import { z } from "zod";

export const TRANSCRIPT_ALIGNMENT_OUTPUT_FORMATS = ["srt", "vtt", "tsv", "json"] as const;
export type TranscriptAlignmentOutputFormat = (typeof TRANSCRIPT_ALIGNMENT_OUTPUT_FORMATS)[number];

export const transcriptAlignmentFileResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      /** The saved file's name (not its folder). */
      outputName: z.string().min(1).max(512),
      format: z.enum(TRANSCRIPT_ALIGNMENT_OUTPUT_FORMATS),
      words: z.number().int().min(1).max(2_048),
      matchedWords: z.number().int().min(0).max(2_048),
    })
    .strict()
    .refine((value) => value.matchedWords <= value.words, "matched words exceed supplied words"),
  z.object({ ok: z.literal(false), cancelled: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), message: z.string().min(1).max(2_000) }).strict(),
]);
export type TranscriptAlignmentFileResult = z.infer<typeof transcriptAlignmentFileResultSchema>;

/** The toast for a finished flow. */
export function transcriptAlignmentFileMessage(result: TranscriptAlignmentFileResult): string | null {
  if (result.ok) {
    return `Saved word timings to ${result.outputName}: ${result.matchedWords} of ${result.words} words matched.`;
  }
  return "cancelled" in result ? null : result.message;
}
