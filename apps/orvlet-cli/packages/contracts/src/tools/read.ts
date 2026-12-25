// ============================================================
// Read Tool - File Reading Tool
// ============================================================
// Reference: file read input / output shape

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { VIDEO_INPUT_MAX_BYTES } from "@orvlet/shared";
import type { ToolCallId, TraceId } from "../interfaces/shared.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import { getReadPdfPagesValidationFailure, READ_PDF_PAGES_DESCRIPTION } from "./read-pdf.js";

export * from "./read-pdf.js";
export * from "./read-state.js";

export const READ_MAX_FILE_SIZE_BYTES = 256 * 1024;
export const READ_MAX_OUTPUT_TOKENS = 25_000;
export const READ_DEFAULT_MAX_LINES = 2_000;
export const READ_IMAGE_MAX_BASE64_BYTES = 5 * 1024 * 1024;
export const READ_IMAGE_TARGET_BYTES = Math.floor((READ_IMAGE_MAX_BASE64_BYTES * 3) / 4);
export const READ_IMAGE_MAX_DIMENSION = 2000;
/** Longest side of an `original` detail image; the base64 size cap still applies. */
export const READ_IMAGE_ORIGINAL_MAX_DIMENSION = 6000;
export const READ_IMAGE_MAX_INPUT_BYTES = 20 * 1024 * 1024;
export const READ_IMAGE_TOKEN_TO_BASE64_CHAR_RATIO = 0.125;
export const READ_VIDEO_MAX_INPUT_BYTES = VIDEO_INPUT_MAX_BYTES;

// -----------------------------------------------
// Input Schema
// -----------------------------------------------

const UNSUPPORTED_BINARY_EXTENSIONS = new Set([
  ".7z",
  ".a",
  ".bin",
  ".bz2",
  ".class",
  ".dll",
  ".dmg",
  ".dylib",
  ".exe",
  ".gz",
  ".o",
  ".pyc",
  ".rar",
  ".so",
  ".wasm",
]);
const BLOCKING_DEVICE_PATHS = new Set([
  "/dev/console",
  "/dev/fd/0",
  "/dev/fd/1",
  "/dev/fd/2",
  "/dev/full",
  "/dev/random",
  "/dev/stderr",
  "/dev/stdin",
  "/dev/stdout",
  "/dev/tty",
  "/dev/urandom",
  "/dev/zero",
]);

const ReadProviderInputBaseSchema = z.object({
  /**
   * The absolute path to the file to read.
   */
  file_path: z.string().describe("The absolute path to the file to read"),
  /**
   * 1-based starting line index when reading a slice of a large file.
   */
  offset: contractInteger()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe(
      "Optional 1-based starting line when slicing a large file.",
    ),
  /**
   * Maximum line count to return when slicing a large file.
   */
  limit: contractInteger()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe(
      "Optional maximum line count when reading a slice of a large file.",
    ),
  /**
   * Optional search term to return only matching lines (with surrounding context) from a large file.
   */
  query: z
    .string()
    .optional()
    .describe(
      "Optional keyword to return only matching lines with line numbers from a large file.",
    ),
  /**
   * Image detail (specs/view-image-original-detail.md): `original` asks for the image without the usual downscale.
   */
  detail: z
    .enum(["auto", "original"])
    .optional()
    .describe(
      "For images only: `original` returns the image at full resolution (for small text in screenshots) when the model supports it; otherwise the usual downscaled image is returned with a note.",
    ),
});

const ReadProviderPdfInputSchema = ReadProviderInputBaseSchema.extend({
  pages: z.string().optional().describe(READ_PDF_PAGES_DESCRIPTION),
});

export const ReadInputSchema = ReadProviderPdfInputSchema.superRefine(validateReadInputSemantics);

export const ReadInputJsonSchema = lazyToolJsonSchema(ReadProviderInputBaseSchema);
export const ReadPdfInputJsonSchema = lazyToolJsonSchema(ReadProviderPdfInputSchema);

function validateReadInputSemantics(
  input: { file_path?: unknown; pages?: unknown },
  context: z.RefinementCtx,
): void {
  if (typeof input.file_path !== "string") return;
  const filePath = input.file_path;
  const lowerPath = filePath.toLowerCase();

  const pagesFailure =
    typeof input.pages === "string"
      ? getReadPdfPagesValidationFailure(filePath, input.pages)
      : undefined;
  if (pagesFailure) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["pages"],
      message: pagesFailure.message,
    });
    return;
  }

  validateReadPathSemantics(filePath, lowerPath, context);
}

function validateReadPathSemantics(
  filePath: string,
  lowerPath: string,
  context: z.RefinementCtx,
): void {
  if (BLOCKING_DEVICE_PATHS.has(lowerPath)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["file_path"],
      message: `Cannot read '${filePath}': this device file would block or produce infinite output.`,
    });
    return;
  }

  const extension = readFileExtension(lowerPath);
  if (!extension || !UNSUPPORTED_BINARY_EXTENSIONS.has(extension)) return;
  // Read lists .zip, .jar, .tar, .tgz and .tar.gz archives (specs/document-reading.md).
  if (lowerPath.endsWith(".tar.gz")) return;

  context.addIssue({
    code: z.ZodIssueCode.custom,
    path: ["file_path"],
    message: `Unsupported binary format (${extension}): Read only handles text, images, audio, video, PDFs, Office documents, archives, and SQLite databases.`,
  });
}

export type ReadInput = z.infer<typeof ReadInputSchema>;

function readFileExtension(path: string): string | undefined {
  const lastSlash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const basename = path.slice(lastSlash + 1);
  const dotIndex = basename.lastIndexOf(".");
  if (dotIndex <= 0) return undefined;
  return basename.slice(dotIndex);
}

// -----------------------------------------------
// Output Types
// -----------------------------------------------

export interface ReadTextOutput {
  type: "text";
  filePath: string;
  content: string;
  numLines: number;
  startLine: number;
  totalLines: number;
  sizeBytes?: number;
  bytesRead?: number;
  truncated?: boolean;
  truncatedByTokenCap?: boolean;
  partialViewNotice?: string;
  /** Lines are shown as `<line>:<hash>|<content>` for HashlineEdit (specs/hashline-edits.md). */
  display?: "hashline";
}

export interface ReadImageOutput {
  type: "image";
  base64: string;
  mimeType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  originalSize: number;
  transformedSize?: number;
  resized?: boolean;
  compressed?: boolean;
  compressionStrategy?: string;
  /** Which image processor prepared the image: the native macOS helper or the jimp fallback. */
  imageProcessor?: "native-helper" | "jimp";
  /** `original` when the image was returned without the usual downscale. */
  detail?: "original";
  /** Why an `original` request was answered with the downscaled image. */
  detailNote?: string;
  dimensions?: {
    originalWidth?: number;
    originalHeight?: number;
    displayWidth?: number;
    displayHeight?: number;
  };
}

/** Small inline video, or an approved local source for bounded full-video analysis. */
export interface ReadVideoOutput {
  type: "video";
  filePath?: string;
  base64: string;
  mimeType:
    | "video/mp4"
    | "video/quicktime"
    | "video/webm"
    | "video/x-matroska"
    | "video/x-m4v"
    | "video/x-msvideo";
  originalSize: number;
}

export interface ReadNotebookOutput {
  type: "notebook";
  notebookPath: string;
  cells: NotebookCell[];
}

export interface NotebookCell {
  cellType: "code" | "markdown";
  source: string;
  outputs?: CellOutput[];
}

export interface CellOutput {
  type: "stream" | "execute_result" | "error" | "display_data";
  text: string;
  metadata?: Record<string, unknown>;
}

export interface ReadPdfOutput {
  type: "pdf";
  filePath: string;
  base64: string;
  originalSize: number;
  pages?: string;
}

export interface ReadPartsOutput {
  type: "parts";
  filePath: string;
  numParts: number;
  originalSize: number;
  pages: Array<ReadImageOutput & { pageNumber: number }>;
}

/** An audio file read for a model that takes audio (specs/orvlet-engine-audio-input.md, "Audio from tools"). */
export interface ReadAudioOutput {
  type: "audio";
  base64: string;
  mimeType: "audio/wav" | "audio/mpeg";
  originalSize: number;
  /** Set when the file was converted to WAV: its own format. */
  convertedFrom?: "m4a" | "aac" | "flac";
}

export interface ReadUnchangedOutput {
  type: "file_unchanged";
  filePath: string;
}

export type ReadOutput =
  | ReadTextOutput
  | ReadImageOutput
  | ReadVideoOutput
  | ReadAudioOutput
  | ReadNotebookOutput
  | ReadPdfOutput
  | ReadPartsOutput
  | ReadUnchangedOutput;

export const ReadTextOutputSchema = z
  .object({
    type: z.literal("text"),
    filePath: z.string(),
    content: z.string(),
    numLines: contractInteger().nonnegative(),
    startLine: contractInteger().nonnegative(),
    totalLines: contractInteger().nonnegative(),
    sizeBytes: contractInteger().nonnegative().optional(),
    bytesRead: contractInteger().nonnegative().optional(),
    truncated: z.boolean().optional(),
    truncatedByTokenCap: z.boolean().optional(),
    partialViewNotice: z.string().optional(),
    display: z.literal("hashline").optional(),
  })
  .strict();

export const ReadImageDimensionsSchema = z
  .object({
    originalWidth: contractInteger().nonnegative().optional(),
    originalHeight: contractInteger().nonnegative().optional(),
    displayWidth: contractInteger().nonnegative().optional(),
    displayHeight: contractInteger().nonnegative().optional(),
  })
  .strict();

export const ReadImageOutputSchema = z
  .object({
    type: z.literal("image"),
    base64: z.string(),
    mimeType: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]),
    originalSize: contractInteger().nonnegative(),
    transformedSize: contractInteger().nonnegative().optional(),
    resized: z.boolean().optional(),
    compressed: z.boolean().optional(),
    compressionStrategy: z.string().optional(),
    imageProcessor: z.enum(["native-helper", "jimp"]).optional(),
    detail: z.literal("original").optional(),
    detailNote: z.string().optional(),
    dimensions: ReadImageDimensionsSchema.optional(),
  })
  .strict();

export const ReadVideoOutputSchema = z
  .object({
    type: z.literal("video"),
    filePath: z.string().optional(),
    base64: z.string(),
    mimeType: z.enum([
      "video/mp4",
      "video/quicktime",
      "video/webm",
      "video/x-matroska",
      "video/x-m4v",
      "video/x-msvideo",
    ]),
    originalSize: contractInteger().nonnegative(),
  })
  .strict();

export const ReadAudioOutputSchema = z
  .object({
    type: z.literal("audio"),
    base64: z.string(),
    mimeType: z.enum(["audio/wav", "audio/mpeg"]),
    originalSize: contractInteger().nonnegative(),
    convertedFrom: z.enum(["m4a", "aac", "flac"]).optional(),
  })
  .strict();

export const ReadCellOutputSchema = z
  .object({
    type: z.enum(["stream", "execute_result", "error", "display_data"]),
    text: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const ReadNotebookCellSchema = z
  .object({
    cellType: z.enum(["code", "markdown"]),
    source: z.string(),
    outputs: z.array(ReadCellOutputSchema).optional(),
  })
  .strict();

export const ReadNotebookOutputSchema = z
  .object({
    type: z.literal("notebook"),
    notebookPath: z.string(),
    cells: z.array(ReadNotebookCellSchema),
  })
  .strict();

export const ReadPdfOutputSchema = z
  .object({
    type: z.literal("pdf"),
    filePath: z.string(),
    base64: z.string(),
    originalSize: contractInteger().nonnegative(),
    pages: z.string().optional(),
  })
  .strict();

export const ReadPartsOutputSchema = z
  .object({
    type: z.literal("parts"),
    filePath: z.string(),
    numParts: contractInteger().nonnegative(),
    originalSize: contractInteger().nonnegative(),
    pages: z.array(ReadImageOutputSchema.extend({ pageNumber: contractInteger().positive() })),
  })
  .strict();

export const ReadUnchangedOutputSchema = z
  .object({
    type: z.literal("file_unchanged"),
    filePath: z.string(),
  })
  .strict();

export const ReadOutputSchema = z.union([
  ReadTextOutputSchema,
  ReadImageOutputSchema,
  ReadVideoOutputSchema,
  ReadAudioOutputSchema,
  ReadNotebookOutputSchema,
  ReadPdfOutputSchema,
  ReadPartsOutputSchema,
  ReadUnchangedOutputSchema,
]);

export const ReadOutputJsonSchema = lazyToolJsonSchema(ReadOutputSchema);

// -----------------------------------------------
// Tool Call Structure
// -----------------------------------------------

export interface ReadToolCall {
  id: ToolCallId;
  name: "Read";
  input: ReadInput;
  traceId: TraceId;
  startedAt: Date;
}

export interface ReadToolResult {
  toolCallId: ToolCallId;
  output: ReadOutput;
  traceId: TraceId;
  durationMs: number;
}
