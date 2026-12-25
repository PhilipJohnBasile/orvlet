import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { EditDiffHunkSchema } from "./edit.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// EditDocumentElements (specs/element-feedback.md, "Applying edits"): changes named elements of one
// document — text ranges of Markdown/text or Word files, Excel cells, PowerPoint shape text,
// HTML/SVG elements by id, PNG regions — after checking the file's SHA-256, and proves that nothing
// else in the file changed. The element shapes are validated again with @orvlet/shared's
// elementEditSchema by the handler.

export const EDIT_DOCUMENT_ELEMENTS_TOOL_NAME = "EditDocumentElements";

const fraction = z.number().min(0).max(1);

const textEdit = z
  .object({
    type: z.literal("text"),
    quote: z.string().min(1).describe("The exact text to replace (the item's Quote)."),
    start: contractInteger().nonnegative().describe('Offset of the quote in the file\'s text: "Text at character N" is N - 1.'),
    prefix: z.string().optional().describe("The anchor's text before the quote, from the item's edit target."),
    suffix: z.string().optional().describe("The anchor's text after the quote, from the item's edit target."),
    occurrences: contractInteger().positive().optional(),
    new_text: z.string().describe("The replacement for the quote only. Keep it scoped; never rewrite the document."),
  })
  .strict();

const cellEdit = z
  .object({
    type: z.literal("cell"),
    sheet: z.string().min(1),
    cell: z.string().min(2).describe("A1-style reference, e.g. C3."),
    value: z.string().optional().describe("The value the cell must hold now; the edit is refused when it differs."),
    row_key: z.string().optional().describe("The anchor's row label, from the item's edit target."),
    column_key: z.string().optional().describe("The anchor's column header, from the item's edit target."),
    row_fingerprint: z.string().optional().describe("The anchor's row fingerprint, from the item's edit target."),
    column_fingerprint: z.string().optional().describe("The anchor's column fingerprint, from the item's edit target; with any anchor field the cell must still be the commented one."),
    new_value: z.string().min(1).describe("The new value; a plain number is stored as a number."),
  })
  .strict();

const slideObjectEdit = z
  .object({
    type: z.literal("slideObject"),
    slide_id: z.string().describe("The slide's id (p:sldId id), not its position."),
    object_id: z.string().describe("The object's id on that slide."),
    text: z.string().optional().describe("The text the object must have now."),
    new_text: z.string().min(1).describe("The new text; line breaks start new paragraphs."),
  })
  .strict();

const markupEdit = z
  .object({
    type: z.literal("markupElement"),
    element_id: z.string().min(1).describe("The element's id attribute."),
    text: z.string().optional().describe("The text the element must have now."),
    new_text: z.string().describe("The element's new text (it must contain only text)."),
  })
  .strict();

const regionEdit = z
  .object({
    type: z.literal("imageRegion"),
    x: fraction,
    y: fraction,
    w: fraction,
    h: fraction,
    fill: z.string().describe('Fill color of the region, "#rrggbb" or "#rrggbbaa" (PNG images).'),
  })
  .strict();

export const EditDocumentElementsInputSchema = z
  .object({
    file_path: z.string().trim().min(1).describe("The document to edit (.md, .txt, .docx, .xlsx, .pptx, .html, .svg or .png)."),
    expected_sha256: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/u)
      .describe("The file's SHA-256 checked when the feedback task was created. A different hash is refused: the file changed."),
    edits: z.array(z.discriminatedUnion("type", [textEdit, cellEdit, slideObjectEdit, markupEdit, regionEdit])).min(1).max(50),
    sources: z
      .array(z.string().trim().min(1))
      .max(20)
      .optional()
      .describe("Workspace files the new content cites; each must exist. Their SHA-256 is recorded in the result."),
  })
  .strict();

export type EditDocumentElementsInput = z.infer<typeof EditDocumentElementsInputSchema>;
export const EditDocumentElementsInputJsonSchema = lazyToolJsonSchema(EditDocumentElementsInputSchema);


export const EditDocumentElementsOutputSchema = z
  .object({
    filePath: z.string(),
    kind: z.string(),
    previousSha256: z.string(),
    sha256: z.string(),
    changes: z.array(z.object({ label: z.string(), before: z.string(), after: z.string() }).strict()),
    proof: z
      .object({
        unchangedElements: contractInteger().nonnegative(),
        unchangedParts: contractInteger().nonnegative().optional(),
        editedParts: z.array(z.string()).optional(),
        unchangedCharacters: contractInteger().nonnegative().optional(),
        unchangedPixels: contractInteger().nonnegative().optional(),
      })
      .strict(),
    sources: z.array(z.object({ path: z.string(), sha256: z.string() }).strict()).optional(),
    /** Text files only: the checkpoint the task's undo (checkpoint restore) uses. */
    originalFile: z.string().optional(),
    content: z.string().optional(),
    structuredPatch: z.array(EditDiffHunkSchema).optional(),
  })
  .strict();

export type EditDocumentElementsOutput = z.infer<typeof EditDocumentElementsOutputSchema>;
export const EditDocumentElementsOutputJsonSchema = lazyToolJsonSchema(EditDocumentElementsOutputSchema);
