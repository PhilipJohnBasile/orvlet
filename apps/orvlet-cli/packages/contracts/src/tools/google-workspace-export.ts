import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

// ExportGoogleWorkspace (specs/google-docs-slides-export.md): creates a native, editable Google Docs
// document or Google Slides deck in the Google account the user connected, after the user approves.

export const GOOGLE_WORKSPACE_EXPORT_TOOL_NAME = "ExportGoogleWorkspace";

const run = z
  .object({
    text: z.string().min(1).max(20_000).describe("One line of text (no line breaks)."),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    code: z.boolean().optional().describe("Monospace."),
    link: z.string().max(2_000).optional().describe("An http or https link for this text."),
  })
  .strict();
const runs = z.array(run).min(1).max(200);

const documentBlock = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heading"), level: z.number().int().min(1).max(6), runs }).strict(),
  z.object({ type: z.literal("paragraph"), runs }).strict(),
  z.object({ type: z.literal("list"), ordered: z.boolean().optional(), items: z.array(runs).min(1).max(500) }).strict(),
]);

const documentContent = z
  .object({ title: z.string().min(1).max(200), blocks: z.array(documentBlock).min(1).max(2_000) })
  .strict();
const deckContent = z
  .object({
    title: z.string().min(1).max(200),
    slides: z.array(z.object({ title: runs, body: z.array(runs).max(40).optional().describe("Bullet points of the slide.") }).strict()).min(1).max(200),
  })
  .strict();

export const ExportGoogleWorkspaceInputSchema = z
  .object({
    kind: z.enum(["document", "deck"]).describe("document: a Google Docs document. deck: a Google Slides presentation."),
    content: z
      .union([documentContent, deckContent])
      .describe(
        "document: { title, blocks: [heading {level, runs} | paragraph {runs} | list {ordered?, items: [runs]}] }. deck: { title, slides: [{ title: runs, body?: [runs] }] }. A run is { text, bold?, italic?, code?, link? }. Tables, images and speaker notes are not supported and are refused.",
      ),
    folderId: z.string().max(128).optional().describe("Optional Google Drive folder id to create the file in. Omit for My Drive."),
    requestId: z
      .string()
      .max(128)
      .optional()
      .describe("Optional. The same id never creates a second file. Omit it to reuse the earlier file for identical content in this task; pass a new id only when the user wants another copy."),
    acknowledgeUncertain: z
      .boolean()
      .optional()
      .describe("Only after the user checked Google Drive and confirmed that an earlier create with this id left no file."),
    // Filled by the runtime before the user is asked; the model never sets it.
    account: z.string().optional().describe("Set by Orvlet: the Google account the file will be created in."),
  })
  .strict();
export type ExportGoogleWorkspaceInput = z.infer<typeof ExportGoogleWorkspaceInputSchema>;
export const ExportGoogleWorkspaceInputJsonSchema = lazyToolJsonSchema(ExportGoogleWorkspaceInputSchema);

export const ExportGoogleWorkspaceOutputSchema = z
  .object({
    status: z.enum(["verified", "inProgress", "uncertain", "failed", "accountMismatch", "incomplete", "invalid", "requestReused", "unavailable"]),
    message: z.string(),
    account: z.string().optional(),
    remoteId: z.string().optional(),
    url: z.string().optional(),
    mismatches: z.array(z.string()).optional(),
  })
  .strict();
export type ExportGoogleWorkspaceOutput = z.infer<typeof ExportGoogleWorkspaceOutputSchema>;
export const ExportGoogleWorkspaceOutputJsonSchema = lazyToolJsonSchema(ExportGoogleWorkspaceOutputSchema);
