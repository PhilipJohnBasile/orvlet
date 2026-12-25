// ============================================================
// CreateDocument Tool Handler (specs/document-skills.md)
// ============================================================
// Writes one Word, PowerPoint, Excel, PDF or LaTeX file with Orvlet's own writers. The file goes
// through the workspace's FileSystemPort, so a remote workspace writes on its own Host, and the
// tool has the same path policy and approval as Write.

import {
  CREATE_DOCUMENT_MAX_BYTES,
  CREATE_DOCUMENT_MAX_SHEET_CELLS,
  CREATE_DOCUMENT_TOOL_NAME,
  CoreErrorType,
  CreateDocumentInputJsonSchema,
  CreateDocumentInputSchema,
  CreateDocumentOutputJsonSchema,
  CreateDocumentOutputSchema,
  createCoreError,
  isFileSystemPortError,
  type CreateDocumentFormat,
  type CreateDocumentInput,
  type CreateDocumentOutput,
  type ModelMessageContent,
} from "@orvlet/contracts";
import { buildTrackedRevisionDocx } from "@orvlet/shared/docx-tracked-revisions";
import { createDocx } from "../../documents/docx.js";
import { createLatex } from "../../documents/latex.js";
import { parseMarkdown } from "../../documents/markdown.js";
import { createPdf } from "../../documents/pdf.js";
import { createPptx } from "../../documents/pptx.js";
import { createXlsx } from "../../documents/xlsx.js";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";

const TIMEOUT_MS = 60_000;
const MODEL_BYTES = 4_000;

const DESCRIPTION = [
  "Creates a Word (.docx), PowerPoint (.pptx), Excel (.xlsx), PDF (.pdf) or LaTeX (.tex) file. Works offline; no Office or Python needed.",
  "",
  "- .docx, .pdf, .tex: pass `content` as Markdown (# headings, paragraphs, - / 1. lists, pipe tables, fenced code, --- page break, **bold**, *italic*, `code`).",
  "- .docx with tracked changes: instead of `content`, pass `trackedRevisions` (author, ISO date, paragraphs of keep/insert/delete segments built from the source text you revised); the file carries real Word insertions/deletions.",
  "- .pptx: pass `slides` (title, bullets, body, notes, table).",
  "- .xlsx: pass `sheets` (name, rows); a string starting with = is a formula.",
  "- An existing file is refused unless overwrite is true. The user can preview the result in Orvlet.",
].join("\n");

export class CreateDocumentInputError extends Error {}

export function documentFormatForPath(filePath: string): CreateDocumentFormat | null {
  const match = /\.([A-Za-z]+)$/.exec(filePath.trim());
  const extension = match?.[1]?.toLowerCase();
  return extension === "docx" || extension === "pptx" || extension === "xlsx" || extension === "pdf" || extension === "tex"
    ? extension
    : null;
}

export interface BuiltDocument {
  format: CreateDocumentFormat;
  bytes: Buffer;
  pages?: number;
  slides?: number;
  sheets?: number;
  replacedCharacters?: number;
}

/** Builds the document bytes; pure apart from the clock value it is given. */
export function buildDocument(input: CreateDocumentInput, createdIso: string): BuiltDocument {
  const format = documentFormatForPath(input.file_path);
  if (!format) {
    throw new CreateDocumentInputError("CreateDocument writes .docx, .pptx, .xlsx, .pdf or .tex files; use one of these extensions.");
  }
  const title = input.title?.trim() || undefined;
  const options = { ...(title ? { title } : {}), createdIso };
  if (input.trackedRevisions !== undefined && format !== "docx") {
    throw new CreateDocumentInputError("`trackedRevisions` writes Word tracked changes, so it needs a .docx file; use `content` for other formats.");
  }
  switch (format) {
    case "docx":
    case "pdf":
    case "tex": {
      // A tracked-revision draft is its own body (row 1480): the shared writer re-validates it.
      if (format === "docx" && input.trackedRevisions !== undefined) {
        return { format, bytes: Buffer.from(buildTrackedRevisionDocx(input.trackedRevisions)) };
      }
      if (input.content === undefined || input.content.trim() === "") {
        throw new CreateDocumentInputError(`A .${format} document needs \`content\` (Markdown).`);
      }
      const blocks = parseMarkdown(input.content);
      if (format === "docx") return { format, bytes: createDocx(blocks, options) };
      if (format === "tex") return { format, bytes: Buffer.from(createLatex(blocks, options), "utf8") };
      const pdf = createPdf(blocks, options);
      return { format, bytes: pdf.bytes, pages: pdf.pages, replacedCharacters: pdf.replacedCharacters };
    }
    case "pptx": {
      if (!input.slides?.length) throw new CreateDocumentInputError("A .pptx document needs `slides`.");
      return { format, bytes: createPptx(input.slides, options), slides: input.slides.length };
    }
    case "xlsx": {
      if (!input.sheets?.length) throw new CreateDocumentInputError("A .xlsx document needs `sheets`.");
      for (const sheet of input.sheets) {
        const cells = sheet.rows.reduce((sum, row) => sum + row.length, 0);
        if (cells > CREATE_DOCUMENT_MAX_SHEET_CELLS) {
          throw new CreateDocumentInputError(`Sheet "${sheet.name}" has more than ${CREATE_DOCUMENT_MAX_SHEET_CELLS} cells.`);
        }
      }
      return { format, bytes: createXlsx(input.sheets, options), sheets: input.sheets.length };
    }
  }
}

function inputError(context: ToolExecutionContext, message: string): Error {
  return createCoreError(CoreErrorType.InvalidInput, message, {
    context: { toolCallId: context.toolCallId, toolName: CREATE_DOCUMENT_TOOL_NAME },
    recoverable: true,
  });
}

const createDocumentHandler: ToolHandler = async (rawInput, context) => {
  const input = CreateDocumentInputSchema.parse(rawInput);
  const fileSystemPort = context.fileSystemPort;
  if (!fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured for CreateDocument", {
      context: { toolCallId: context.toolCallId, toolName: CREATE_DOCUMENT_TOOL_NAME },
      recoverable: false,
    });
  }
  const filePath = resolveWorkspacePath({
    inputPath: input.file_path,
    operation: "write",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });

  let built: BuiltDocument;
  try {
    built = buildDocument({ ...input, file_path: filePath }, new Date().toISOString());
  } catch (error) {
    if (error instanceof CreateDocumentInputError) throw inputError(context, error.message);
    throw error;
  }
  if (built.bytes.length > CREATE_DOCUMENT_MAX_BYTES) {
    throw inputError(context, `The document would be ${built.bytes.length} bytes; the limit is ${CREATE_DOCUMENT_MAX_BYTES}.`);
  }

  let exists = false;
  try {
    const info = await fileSystemPort.stat({ path: filePath }, { signal: context.abortSignal });
    exists = info.kind !== "missing";
  } catch (error) {
    if (!isFileSystemPortError(error) || error.code !== "not_found") throw error;
  }
  if (exists && input.overwrite !== true) {
    throw inputError(context, `${filePath} already exists. Pass overwrite: true to replace it, or choose another name.`);
  }

  await fileSystemPort.writeTextFile(
    {
      path: filePath,
      content: built.bytes.toString("base64"),
      encoding: "base64",
      createParents: true,
      atomic: true,
    },
    { signal: context.abortSignal },
  );

  return {
    filePath,
    format: built.format,
    bytes: built.bytes.length,
    ...(built.pages !== undefined ? { pages: built.pages } : {}),
    ...(built.slides !== undefined ? { slides: built.slides } : {}),
    ...(built.sheets !== undefined ? { sheets: built.sheets } : {}),
    ...(built.replacedCharacters ? { replacedCharacters: built.replacedCharacters } : {}),
    created: !exists,
  } satisfies CreateDocumentOutput;
};

export function formatCreateDocumentModelContent(output: unknown): ModelMessageContent {
  const parsed = CreateDocumentOutputSchema.safeParse(output);
  if (!parsed.success) return "CreateDocument returned an invalid result.";
  const result = parsed.data;
  const counts = [
    result.pages !== undefined ? `${result.pages} page(s)` : "",
    result.slides !== undefined ? `${result.slides} slide(s)` : "",
    result.sheets !== undefined ? `${result.sheets} sheet(s)` : "",
  ].filter(Boolean);
  const replaced = result.replacedCharacters
    ? ` ${result.replacedCharacters} character(s) outside the PDF font's Latin set were written as "?"; use .docx for other scripts.`
    : "";
  return `${result.created ? "Created" : "Replaced"} ${result.format.toUpperCase()} document ${result.filePath} (${result.bytes} bytes${counts.length ? `, ${counts.join(", ")}` : ""}). The user can preview it in Orvlet.${replaced}`;
}

export const createDocumentToolEntry: ToolEntry = {
  capability: "Create a Word, PowerPoint, Excel, PDF or LaTeX file through the file-system adapter",
  metadata: {
    name: CREATE_DOCUMENT_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: TIMEOUT_MS,
    maxOutputBytes: MODEL_BYTES,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: createDocumentHandler,
  formatModelContent: formatCreateDocumentModelContent,
  inputSchema: CreateDocumentInputJsonSchema,
  outputSchema: CreateDocumentOutputJsonSchema,
  runtimeInputSchema: CreateDocumentInputSchema,
  runtimeOutputSchema: CreateDocumentOutputSchema,
  permission: {
    permission: "edit",
    reason: "CreateDocument creates or overwrites a document file through the file-system adapter",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MODEL_BYTES,
    maxModelBytes: MODEL_BYTES,
    strategy: "truncate",
    preview: { maxBytes: MODEL_BYTES, direction: "head" },
  },
  timeout: { kind: "timed", defaultMs: TIMEOUT_MS, maxMs: TIMEOUT_MS, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "CreateDocument was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
