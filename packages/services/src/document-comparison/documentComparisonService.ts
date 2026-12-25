import { createHash } from "node:crypto";
import { chmod, open, mkdir, realpath, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  DOCUMENT_COMPARISON_MAX_DOCUMENT_CHARS,
  DOCUMENT_COMPARISON_MAX_FILE_BYTES,
  DOCUMENT_COMPARISON_MAX_FILES,
  DOCUMENT_COMPARISON_MAX_OUTPUT_TOKENS,
  DOCUMENT_COMPARISON_QUERY_SOURCE,
  DOCUMENT_COMPARISON_SUGGEST_MAX_OUTPUT_TOKENS,
  DOCUMENT_COMPARISON_TRUNCATION_NOTICE,
  documentComparisonColumnsSchema,
  documentComparisonFileListSchema,
  documentComparisonPathSchema,
  documentComparisonSelectionSchema,
  documentComparisonSuggestionPrompt,
  documentComparisonWorkspaceRefSchema,
  documentComparisonTool,
  parseDocumentComparisonAnswer,
  parseDocumentComparisonSuggestions,
  renderDocumentComparisonArtifactMarkdown,
} from "@orvlet/shared/document-comparison";
import { hardLinkMayExposeSecret, isSecretFilePath } from "@orvlet/shared/secret-file-paths";
import { officeDocumentKind } from "@orvlet/shared/office-text";
import {
  createHelperPdfExtractor,
  resolvePdfTextHelper,
  type KnowledgePdfExtractor,
} from "../knowledge/knowledgePdf.js";
import { extractOfficeTextOffThread } from "../extraction/officeExtraction.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { IOrvletAgentService } from "../orvlet-agent/orvletAgent.js";
import type { IDocumentComparisonService } from "./documentComparison.js";
import { DOCUMENT_COMPARISON_TABLE_ERROR } from "@orvlet/shared/document-comparison";
import { z } from "zod";

const TEXT_PREFIX_BYTES = 8 * 1024;
const MAX_PATH_LENGTH = 4096;
const PDF_UNAVAILABLE = "PDF text extraction is not available on this host.";
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".tiff", ".heic"]);
const OFFICE_EXTENSIONS = new Set([".docx", ".xlsx", ".pptx"]);
const COMPARISON_ROW_MAX = DOCUMENT_COMPARISON_MAX_FILES;

function isSafeProjectRelativePath(path: string): boolean {
  return (
    !isAbsolute(path) &&
    !/^[A-Za-z]:/u.test(path) &&
    !path.includes("\\") &&
    !path.split("/").some((segment) => segment === ".." || segment === ".")
  );
}

export interface CreateDocumentComparisonServiceOptions {
  agent: Pick<IOrvletAgentService, "generateWorkspaceText" | "cancelWorkspaceText">;
  dataRoot: () => string;
  /** Tests can inject the bundled helper or pass null to model a Host without it. */
  pdfExtractor?: KnowledgePdfExtractor | null;
  extractOffice?: typeof extractOfficeTextOffThread;
  now?: () => number;
  logger?: ReturnType<typeof createServiceLogger>;
}

interface ReadDocumentResult {
  filePath: string;
  text: string;
  truncated: boolean;
  bytes: number;
}

function workspaceKey(params: { workspacePath: string; workspaceIdentity?: string }): string {
  return params.workspaceIdentity?.trim() || params.workspacePath;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function clipText(text: string): { text: string; truncated: boolean } {
  return text.length > DOCUMENT_COMPARISON_MAX_DOCUMENT_CHARS
    ? { text: text.slice(0, DOCUMENT_COMPARISON_MAX_DOCUMENT_CHARS), truncated: true }
    : { text, truncated: false };
}

async function getPdfExtractor(
  options: CreateDocumentComparisonServiceOptions,
): Promise<KnowledgePdfExtractor | undefined> {
  if (options.pdfExtractor !== undefined) return options.pdfExtractor ?? undefined;
  const helper = await resolvePdfTextHelper();
  return helper ? createHelperPdfExtractor(helper) : undefined;
}

async function readBoundedFile(path: string): Promise<{ bytes: Buffer; size: number }> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Choose a regular file.");
    if (info.size > DOCUMENT_COMPARISON_MAX_FILE_BYTES)
      throw new Error("The document is larger than 20 MiB.");
    if (hardLinkMayExposeSecret(path, { isFile: info.isFile(), linkCount: info.nlink })) {
      throw new Error("This document may contain secrets and cannot be compared.");
    }
    const buffer = Buffer.alloc(info.size + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    const afterRead = await handle.stat();
    if (afterRead.size !== info.size || bytesRead !== info.size) {
      throw new Error("The document changed while it was being read.");
    }
    if (bytesRead > DOCUMENT_COMPARISON_MAX_FILE_BYTES)
      throw new Error("The document is larger than 20 MiB.");
    return { bytes: buffer.subarray(0, bytesRead), size: bytesRead };
  } finally {
    await handle.close();
  }
}

/** Resolves a user-selected file only inside the actual project root, following safe in-root links. */
export async function readDocumentComparisonFile(params: {
  workspacePath: string;
  filePath: string;
  pdfExtractor?: KnowledgePdfExtractor;
  extractOffice?: typeof extractOfficeTextOffThread;
}): Promise<ReadDocumentResult> {
  const inputPath = documentComparisonPathSchema.parse(params.filePath);
  if (inputPath.length > MAX_PATH_LENGTH) throw new Error("The document path is too long.");
  const workspaceRoot = resolve(params.workspacePath);
  const projectRoot = await realpath(workspaceRoot);
  const requestedPath = isAbsolute(inputPath)
    ? resolve(inputPath)
    : resolve(workspaceRoot, inputPath);
  if (!isInside(workspaceRoot, requestedPath))
    throw new Error("Choose files inside the current project.");
  if (isSecretFilePath(relative(workspaceRoot, requestedPath))) {
    throw new Error("This document may contain secrets and cannot be compared.");
  }

  const resolvedPath = await realpath(requestedPath).catch(() => {
    throw new Error("The selected document is no longer available.");
  });
  if (!isInside(projectRoot, resolvedPath))
    throw new Error("Choose files inside the current project.");
  const relativePath = relative(projectRoot, resolvedPath).split(sep).join("/");
  if (isSecretFilePath(relativePath) || isSecretFilePath(resolvedPath)) {
    throw new Error("This document may contain secrets and cannot be compared.");
  }

  // The file handle is opened only after the lexical and real path checks above; hard links are
  // refused by readBoundedFile because their other names cannot be checked without scanning disk.
  const { bytes, size } = await readBoundedFile(resolvedPath);
  const ext = extname(resolvedPath).toLowerCase();
  const kind = OFFICE_EXTENSIONS.has(ext) ? officeDocumentKind(resolvedPath) : null;
  let extracted: string;
  if (kind) {
    extracted = await (params.extractOffice ?? extractOfficeTextOffThread)(bytes, kind);
  } else if (ext === ".pdf" || IMAGE_EXTENSIONS.has(ext)) {
    if (!params.pdfExtractor) throw new Error(PDF_UNAVAILABLE);
    const result =
      ext === ".pdf"
        ? await params.pdfExtractor(resolvedPath)
        : await params.pdfExtractor.ocrImage?.(resolvedPath);
    if (!result) throw new Error(PDF_UNAVAILABLE);
    extracted = result.pages
      .map((page) => page.text)
      .filter(Boolean)
      .join("\n\n");
  } else {
    if (bytes.subarray(0, Math.min(bytes.length, TEXT_PREFIX_BYTES)).includes(0)) {
      throw new Error("Not a text document.");
    }
    extracted = bytes.toString("utf8");
  }
  const clipped = clipText(extracted);
  return { filePath: relativePath, text: clipped.text, truncated: clipped.truncated, bytes: size };
}

const suggestParamsSchema = documentComparisonWorkspaceRefSchema
  .extend({
    files: documentComparisonFileListSchema,
    selection: documentComparisonSelectionSchema,
  })
  .strict();
const extractParamsSchema = documentComparisonWorkspaceRefSchema
  .extend({
    filePath: documentComparisonPathSchema,
    columns: documentComparisonColumnsSchema,
    selection: documentComparisonSelectionSchema,
    operationId: z.string().trim().min(1).max(128),
  })
  .strict();
const cancelParamsSchema = documentComparisonWorkspaceRefSchema
  .extend({
    operationId: z.string().trim().min(1).max(128),
  })
  .strict();
const comparisonRowSchema = z
  .object({
    filePath: documentComparisonPathSchema,
    status: z.enum(["pending", "done", "error"]),
    values: z.array(z.string().max(300)).max(12),
    error: z.string().max(1000).optional(),
    truncated: z.boolean().optional(),
  })
  .strict();
const saveParamsSchema = documentComparisonWorkspaceRefSchema
  .extend({
    taskId: z.string().trim().min(1).max(256),
    columns: documentComparisonColumnsSchema,
    rows: z.array(comparisonRowSchema).min(1).max(COMPARISON_ROW_MAX),
  })
  .strict()
  .superRefine((params, context) => {
    params.rows.forEach((row, index) => {
      if (row.values.length !== params.columns.length) {
        context.addIssue({
          code: "custom",
          path: ["rows", index, "values"],
          message: "Each row must include one value per column.",
        });
      }
      if (!isSafeProjectRelativePath(row.filePath)) {
        context.addIssue({
          code: "custom",
          path: ["rows", index, "filePath"],
          message: "File paths must be project-relative.",
        });
      }
    });
  });

function parseServiceParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new Error("Invalid document comparison request.");
  return parsed.data;
}

async function writePrivateMarkdown(
  dataRoot: string,
  taskKey: string,
  markdown: string,
  timestamp: number,
  sequence: number,
): Promise<string> {
  const directory = join(dataRoot, "comparisons", taskKey);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  for (let attempt = sequence; attempt < sequence + 100; attempt += 1) {
    const filePath = join(directory, `comparison-${timestamp}-${attempt}.md`);
    try {
      await writeFile(filePath, markdown, { encoding: "utf8", flag: "wx", mode: 0o600 });
      return filePath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("The comparison artifact could not be saved.");
}

export function createDocumentComparisonService(
  options: CreateDocumentComparisonServiceOptions,
): IDocumentComparisonService {
  const now = options.now ?? Date.now;
  let saveSequence = 0;
  const extractOffice = options.extractOffice ?? extractOfficeTextOffThread;
  const log = options.logger ?? createServiceLogger("document-comparison");
  return {
    async getAvailability() {
      return { available: true };
    },
    async suggestColumns(rawParams) {
      const params = parseServiceParams(suggestParamsSchema, rawParams);
      const docs: Array<{ name: string; text: string }> = [];
      for (const filePath of params.files.slice(0, 3)) {
        const read = await readDocumentComparisonFile({
          workspacePath: params.workspacePath,
          filePath,
          pdfExtractor: await getPdfExtractor(options),
          extractOffice,
        });
        docs.push({ name: read.filePath, text: read.text.slice(0, 6_000) });
      }
      const startedAt = now();
      const result = await options.agent.generateWorkspaceText({
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity?.trim()
          ? { workspaceIdentity: params.workspaceIdentity.trim() }
          : {}),
        ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
        selection: params.selection,
        prompt: documentComparisonSuggestionPrompt(docs),
        querySource: DOCUMENT_COMPARISON_QUERY_SOURCE,
        maxOutputTokens: DOCUMENT_COMPARISON_SUGGEST_MAX_OUTPUT_TOKENS,
      });
      log.info(undefined, "document comparison columns suggested", {
        documentCount: docs.length,
        durationMs: Math.max(0, now() - startedAt),
      });
      return parseDocumentComparisonSuggestions(result.text).slice(0, 8);
    },
    async extractRow(rawParams) {
      const params = parseServiceParams(extractParamsSchema, rawParams);
      const startedAt = now();
      let read: ReadDocumentResult | undefined;
      try {
        read = await readDocumentComparisonFile({
          workspacePath: params.workspacePath,
          filePath: params.filePath,
          pdfExtractor: await getPdfExtractor(options),
          extractOffice,
        });
        const tool = documentComparisonTool(params.columns);
        const result = await options.agent.generateWorkspaceText({
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity?.trim()
            ? { workspaceIdentity: params.workspaceIdentity.trim() }
            : {}),
          ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
          selection: params.selection,
          prompt: [
            "Extract one comparison row from this document.",
            "Use only facts directly stated in the document. Do not fill gaps with assumptions.",
            `Return every requested value as a string and keep each at or below 300 characters. Use an empty string when the document does not say.`,
            `If text was shortened, remember this notice: ${DOCUMENT_COMPARISON_TRUNCATION_NOTICE}`,
            "Call the record_row tool exactly once with the extracted values.",
            "\nDocument text:\n",
            read.text,
          ].join("\n\n"),
          tools: [tool],
          querySource: DOCUMENT_COMPARISON_QUERY_SOURCE,
          maxOutputTokens: DOCUMENT_COMPARISON_MAX_OUTPUT_TOKENS,
          operationId: params.operationId,
        });
        const values = parseDocumentComparisonAnswer(result, params.columns);
        log.info(undefined, "document comparison row completed", {
          byteCount: read.bytes,
          durationMs: Math.max(0, now() - startedAt),
          truncated: read.truncated,
        });
        return { filePath: read.filePath, values, truncated: read.truncated };
      } catch (error) {
        log.warn(undefined, "document comparison row failed", {
          byteCount: read?.bytes ?? 0,
          durationMs: Math.max(0, now() - startedAt),
        });
        if (error instanceof Error) throw error;
        throw new Error(DOCUMENT_COMPARISON_TABLE_ERROR);
      }
    },
    async cancel(rawParams) {
      const params = parseServiceParams(cancelParamsSchema, rawParams);
      await options.agent.cancelWorkspaceText({
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity?.trim()
          ? { workspaceIdentity: params.workspaceIdentity.trim() }
          : {}),
        ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
        operationId: params.operationId,
      });
    },
    async saveTable(rawParams) {
      const params = parseServiceParams(saveParamsSchema, rawParams);
      const key = createHash("sha256")
        .update(workspaceKey(params))
        .update("\0")
        .update(params.taskId)
        .digest("hex")
        .slice(0, 20);
      const path = await writePrivateMarkdown(
        options.dataRoot(),
        key,
        renderDocumentComparisonArtifactMarkdown(params.columns, params.rows, params),
        now(),
        ++saveSequence,
      );
      return { path, title: "Document comparison" };
    },
  };
}
