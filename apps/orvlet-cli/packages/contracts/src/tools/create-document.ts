import { trackedRevisionInputSchema } from "@orvlet/shared/docx-tracked-revisions";
import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// CreateDocument (specs/document-skills.md): writes one .docx, .pptx, .xlsx, .pdf or .tex file from
// structured content with Orvlet's own writers. Offline, no Office installation, no Python.

export const CREATE_DOCUMENT_TOOL_NAME = "CreateDocument";
export const CREATE_DOCUMENT_FORMATS = ["docx", "pptx", "xlsx", "pdf", "tex"] as const;
export type CreateDocumentFormat = (typeof CREATE_DOCUMENT_FORMATS)[number];
export const CREATE_DOCUMENT_MAX_BYTES = 25 * 1024 * 1024;
export const CREATE_DOCUMENT_MAX_CONTENT_CHARS = 2_000_000;
export const CREATE_DOCUMENT_MAX_SLIDES = 200;
export const CREATE_DOCUMENT_MAX_SHEETS = 50;
export const CREATE_DOCUMENT_MAX_SHEET_CELLS = 2_000_000;

const cellSchema = z.union([z.string().max(32_767), z.number(), z.boolean(), z.null()]);

export const CreateDocumentInputSchema = z
  .object({
    file_path: z
      .string()
      .trim()
      .min(1)
      .describe("Output path. The extension picks the format: .docx, .pptx, .xlsx, .pdf or .tex."),
    title: z.string().trim().max(500).optional().describe("Document title (shown as the title and stored in the document properties)."),
    content: z
      .string()
      .max(CREATE_DOCUMENT_MAX_CONTENT_CHARS)
      .optional()
      .describe(
        "For .docx, .pdf and .tex: Markdown with # headings, paragraphs, - or 1. lists, pipe tables, fenced code, --- for a page break, **bold**, *italic* and `code`.",
      ),
    slides: z
      .array(
        z
          .object({
            title: z.string().max(500),
            bullets: z.array(z.string().max(2_000)).max(40).optional(),
            body: z.string().max(10_000).optional(),
            notes: z.string().max(20_000).optional().describe("Speaker notes."),
            table: z
              .object({
                header: z.array(z.string().max(500)).min(1).max(12),
                rows: z.array(z.array(z.string().max(500)).max(12)).max(20),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(CREATE_DOCUMENT_MAX_SLIDES)
      .optional()
      .describe("For .pptx: the slides in order (16:9)."),
    sheets: z
      .array(
        z
          .object({
            name: z.string().max(100),
            rows: z.array(z.array(cellSchema).max(200)).max(10_000),
            header: z.boolean().optional().describe("Bold, frozen first row. Default true."),
          })
          .strict(),
      )
      .min(1)
      .max(CREATE_DOCUMENT_MAX_SHEETS)
      .optional()
      .describe('For .xlsx: sheets of rows. A string starting with "=" is written as a formula.'),
    trackedRevisions: trackedRevisionInputSchema
      .optional()
      .describe(
        "For .docx only, when the user asks for a draft with tracked changes: the source paragraphs as keep/insert/delete segments (a keep segment may carry boldFix, a paragraph one comment), with author and an ISO date. When given, this is the document body and `content` is not needed; the written file carries real Word tracked insertions/deletions.",
      ),
    overwrite: z.boolean().optional().describe("Replace an existing file. Default false."),
  })
  .strict();

export type CreateDocumentInput = z.infer<typeof CreateDocumentInputSchema>;
export const CreateDocumentInputJsonSchema = lazyToolJsonSchema(CreateDocumentInputSchema);

export const CreateDocumentOutputSchema = z
  .object({
    filePath: z.string(),
    format: z.enum(CREATE_DOCUMENT_FORMATS),
    bytes: contractInteger().nonnegative(),
    pages: contractInteger().nonnegative().optional(),
    slides: contractInteger().nonnegative().optional(),
    sheets: contractInteger().nonnegative().optional(),
    replacedCharacters: contractInteger().nonnegative().optional(),
    created: z.boolean(),
  })
  .strict();

export type CreateDocumentOutput = z.infer<typeof CreateDocumentOutputSchema>;
export const CreateDocumentOutputJsonSchema = lazyToolJsonSchema(CreateDocumentOutputSchema);
