import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

// In-place Google Docs, Sheets and Slides edits (specs/google-workspace-in-place-edit.md, row 1657):
// read a selection, propose an edit (nothing written), then apply exactly the proposal the user
// approved on the diff card. The Local Host holds the sign-in, the proposals and every request.

export const READ_GOOGLE_SELECTION_TOOL_NAME = "ReadGoogleSelection";
export const PROPOSE_GOOGLE_EDIT_TOOL_NAME = "ProposeGoogleEdit";
export const APPLY_GOOGLE_EDIT_TOOL_NAME = "ApplyGoogleEdit";
export const GOOGLE_WORKSPACE_EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  READ_GOOGLE_SELECTION_TOOL_NAME,
  PROPOSE_GOOGLE_EDIT_TOOL_NAME,
  APPLY_GOOGLE_EDIT_TOOL_NAME,
]);

const fileField = z
  .string()
  .min(10)
  .max(2_000)
  .describe("The file: a docs.google.com link (Docs, Sheets or Slides) the user gave, or document:<id> / spreadsheet:<id> / presentation:<id>.");
const numberRange = (unit: string) =>
  z
    .object({ from: z.number().int().min(1).max(100_000), to: z.number().int().min(1).max(100_000) })
    .strict()
    .describe(`1-based ${unit} numbers, inclusive.`);

const selectionShape = {
  file: fileField,
  paragraphs: numberRange("paragraph").optional().describe("Google Docs only: the paragraphs to read or edit. Omit for the whole document."),
  range: z.string().min(2).max(200).optional().describe("Google Sheets only (required there): an A1 range such as Sheet1!A1:C10."),
  slides: numberRange("slide").optional().describe("Google Slides only: the slides to read or edit. Omit for all slides."),
};

export const ReadGoogleSelectionInputSchema = z.object(selectionShape).strict();
export type ReadGoogleSelectionInput = z.infer<typeof ReadGoogleSelectionInputSchema>;
export const ReadGoogleSelectionInputJsonSchema = lazyToolJsonSchema(ReadGoogleSelectionInputSchema);

const selectionItem = z
  .object({ location: z.string(), text: z.string(), paragraph: z.number().int().optional(), objectId: z.string().optional() })
  .strict();

export const ReadGoogleSelectionOutputSchema = z
  .object({
    status: z.enum(["read", "unavailable"]),
    message: z.string(),
    kind: z.enum(["document", "spreadsheet", "presentation"]).optional(),
    title: z.string().optional(),
    revision: z.string().optional(),
    range: z.string().optional(),
    values: z.array(z.array(z.string())).optional(),
    items: z.array(selectionItem).optional(),
    truncated: z.boolean().optional(),
    code: z.string().optional(),
  })
  .strict();
export type ReadGoogleSelectionOutput = z.infer<typeof ReadGoogleSelectionOutputSchema>;
export const ReadGoogleSelectionOutputJsonSchema = lazyToolJsonSchema(ReadGoogleSelectionOutputSchema);

export const ProposeGoogleEditInputSchema = z
  .object({
    ...selectionShape,
    edits: z
      .object({
        paragraphs: z
          .array(z.object({ paragraph: z.number().int().min(1).max(100_000), text: z.string().max(65_536) }).strict())
          .min(1)
          .max(500)
          .optional()
          .describe("Google Docs: the new text of each paragraph (1-based paragraph numbers from ReadGoogleSelection). Paragraph style is kept."),
        values: z
          .array(z.array(z.string().max(50_000)).max(1_000))
          .min(1)
          .max(5_000)
          .optional()
          .describe("Google Sheets: the rows of the selected range, as typed into Sheets (a leading = makes a formula)."),
        shapes: z
          .array(z.object({ objectId: z.string().min(1).max(200), text: z.string().max(65_536) }).strict())
          .min(1)
          .max(500)
          .optional()
          .describe("Google Slides: the new text of each text box (objectId from ReadGoogleSelection)."),
      })
      .strict()
      .describe("Exactly one of paragraphs (Docs), values (Sheets) or shapes (Slides)."),
  })
  .strict();
export type ProposeGoogleEditInput = z.infer<typeof ProposeGoogleEditInputSchema>;
export const ProposeGoogleEditInputJsonSchema = lazyToolJsonSchema(ProposeGoogleEditInputSchema);

const diffLine = z.object({ location: z.string(), before: z.string(), after: z.string() }).strict();

export const googleEditProposalViewSchema = z
  .object({
    kind: z.enum(["document", "spreadsheet", "presentation"]),
    fileId: z.string(),
    title: z.string(),
    account: z.string(),
    basedOn: z.string(),
    diff: z.array(diffLine).min(1).max(5_000),
  })
  .strict();
export type GoogleEditProposalView = z.infer<typeof googleEditProposalViewSchema>;

export const ProposeGoogleEditOutputSchema = z
  .object({
    status: z.enum(["proposed", "unavailable"]),
    message: z.string(),
    proposalDigest: z.string().optional(),
    proposal: googleEditProposalViewSchema.optional(),
    code: z.string().optional(),
  })
  .strict();
export type ProposeGoogleEditOutput = z.infer<typeof ProposeGoogleEditOutputSchema>;
export const ProposeGoogleEditOutputJsonSchema = lazyToolJsonSchema(ProposeGoogleEditOutputSchema);

export const ApplyGoogleEditInputSchema = z
  .object({
    proposalDigest: z.string().regex(/^[0-9a-f]{64}$/u).describe("The proposalDigest that ProposeGoogleEdit returned."),
    // Filled by the runtime from the Host before the user is asked; the model never sets it.
    proposal: googleEditProposalViewSchema.optional().describe("Set by Orvlet: the proposal the user approves."),
  })
  .strict();
export type ApplyGoogleEditInput = z.infer<typeof ApplyGoogleEditInputSchema>;
export const ApplyGoogleEditInputJsonSchema = lazyToolJsonSchema(ApplyGoogleEditInputSchema);

export const ApplyGoogleEditOutputSchema = z
  .object({
    status: z.enum(["applied", "readbackMismatch", "stale", "unavailable"]),
    message: z.string(),
    revision: z.string().optional(),
    readbackMatches: z.boolean().optional(),
    code: z.string().optional(),
  })
  .strict();
export type ApplyGoogleEditOutput = z.infer<typeof ApplyGoogleEditOutputSchema>;
export const ApplyGoogleEditOutputJsonSchema = lazyToolJsonSchema(ApplyGoogleEditOutputSchema);
