// Content model for direct Google Docs / Slides export (specs/google-docs-slides-export.md).
import { z } from "zod";

const noNul = (value: string) => !value.includes("\u0000");
const runText = z.string().min(1).max(20_000).refine(noNul, "Text cannot contain NUL.").refine((v) => !/[\r\n]/u.test(v), "A run is one line.");
const httpsLink = z.string().url().max(2_000).refine((v) => /^https?:\/\//iu.test(v), "Links must be http or https.");

export const textRunSchema = z
  .object({ text: runText, bold: z.boolean().optional(), italic: z.boolean().optional(), code: z.boolean().optional(), link: httpsLink.optional() })
  .strict();
export type TextRun = z.infer<typeof textRunSchema>;
const runs = z.array(textRunSchema).min(1).max(200);

export const documentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heading"), level: z.number().int().min(1).max(6), runs }).strict(),
  z.object({ type: z.literal("paragraph"), runs }).strict(),
  z.object({ type: z.literal("list"), ordered: z.boolean().optional(), items: z.array(runs).min(1).max(500) }).strict(),
]);
export type DocumentBlock = z.infer<typeof documentBlockSchema>;

export const googleDocumentSchema = z
  .object({ title: z.string().trim().min(1).max(200).refine((v) => !/[\r\n]/u.test(v) && noNul(v)), blocks: z.array(documentBlockSchema).min(1).max(2_000) })
  .strict();
export type GoogleDocumentContent = z.infer<typeof googleDocumentSchema>;

export const deckSlideSchema = z
  .object({ title: runs.max(20), body: z.array(runs).max(40).optional() })
  .strict();
export type DeckSlide = z.infer<typeof deckSlideSchema>;

export const googleDeckSchema = z
  .object({ title: z.string().trim().min(1).max(200).refine((v) => !/[\r\n]/u.test(v) && noNul(v)), slides: z.array(deckSlideSchema).min(1).max(200) })
  .strict();
export type GoogleDeckContent = z.infer<typeof googleDeckSchema>;

export type GoogleWorkspaceKind = "document" | "deck";
export const joinRuns = (value: readonly TextRun[]): string => value.map((run) => run.text).join("");
