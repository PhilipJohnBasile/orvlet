/** Pure contracts and renderers for comparing a small, user-selected set of workspace documents. */
import type { OrvletWorkspaceGenerateTextResult } from "./orvlet-protocol/index.js";
import { modelSelectionSchema, type ModelSelection } from "./model-selection.js";
import { z } from "zod";

export const DOCUMENT_COMPARISON_MIN_FILES = 2;
export const DOCUMENT_COMPARISON_MAX_FILES = 20;
export const DOCUMENT_COMPARISON_MIN_COLUMNS = 1;
export const DOCUMENT_COMPARISON_MAX_COLUMNS = 12;
export const DOCUMENT_COMPARISON_COLUMN_NAME_MAX = 60;
export const DOCUMENT_COMPARISON_CELL_MAX_CHARS = 300;
export const DOCUMENT_COMPARISON_MAX_DOCUMENT_CHARS = 60_000;
export const DOCUMENT_COMPARISON_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const DOCUMENT_COMPARISON_QUERY_SOURCE = "document_comparison";
export const DOCUMENT_COMPARISON_MAX_OUTPUT_TOKENS = 2_000;
export const DOCUMENT_COMPARISON_SUGGEST_MAX_OUTPUT_TOKENS = 800;
export const DOCUMENT_COMPARISON_TABLE_ERROR = "The model did not return a row.";
export const DOCUMENT_COMPARISON_TRUNCATION_NOTICE = "Only the first 60,000 characters were read.";
export const documentComparisonWorkspaceRefSchema = z
  .object({
    workspacePath: z.string().trim().min(1).max(4096),
    workspaceIdentity: z.string().max(4096).optional(),
    remoteSessionId: z.string().max(4096).optional(),
  })
  .strict();
export const documentComparisonSelectionSchema = modelSelectionSchema;
export const documentComparisonPathSchema = z.string().trim().min(1).max(4096);
export const documentComparisonColumnsSchema = z
  .array(z.string().trim().min(1).max(DOCUMENT_COMPARISON_COLUMN_NAME_MAX))
  .min(DOCUMENT_COMPARISON_MIN_COLUMNS)
  .max(DOCUMENT_COMPARISON_MAX_COLUMNS)
  .superRefine((columns, context) => {
    if (new Set(columns.map((column) => column.toLowerCase())).size !== columns.length) {
      context.addIssue({ code: "custom", message: "Comparison columns must be unique." });
    }
  });
export const documentComparisonFileListSchema = z
  .array(documentComparisonPathSchema)
  .min(DOCUMENT_COMPARISON_MIN_FILES)
  .max(DOCUMENT_COMPARISON_MAX_FILES);

export type DocumentComparisonWorkspaceRef = z.infer<typeof documentComparisonWorkspaceRefSchema>;
export type DocumentComparisonSelection = ModelSelection;

export interface DocumentComparisonTool {
  name: "record_row";
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface DocumentComparisonRow {
  filePath: string;
  status: "pending" | "done" | "error";
  values: string[];
  error?: string;
  truncated?: boolean;
}

export function parseDocumentComparisonColumns(input: string | readonly string[]): string[] {
  const parts: readonly string[] = typeof input === "string" ? input.split(/[\n,]/u) : input;
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const name = part.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    columns.push(name);
  }
  return columns;
}

export function validateDocumentComparisonColumns(input: readonly string[]): string[] {
  const columns = parseDocumentComparisonColumns(input);
  return documentComparisonColumnsSchema.parse(columns);
}

export function documentComparisonTool(columns: readonly string[]): DocumentComparisonTool {
  const properties = Object.fromEntries(
    columns.map((column, index) => [
      `c${index + 1}`,
      {
        type: "string",
        description: `${column}. Use at most ${DOCUMENT_COMPARISON_CELL_MAX_CHARS} characters; use an empty string when the document does not say.`,
      },
    ]),
  );
  return {
    name: "record_row",
    description: "Record one comparison row using only facts stated in this document.",
    inputSchema: {
      type: "object",
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
  };
}

function recordRowInput(result: OrvletWorkspaceGenerateTextResult): unknown {
  const toolCall = result.toolCalls?.find((call) => call.name === "record_row");
  if (toolCall) return toolCall.input;
  try {
    return JSON.parse(result.text.trim()) as unknown;
  } catch {
    return undefined;
  }
}

/** Returns the values in column order; malformed or incomplete model output fails only this row. */
export function parseDocumentComparisonAnswer(
  result: OrvletWorkspaceGenerateTextResult,
  columns: readonly string[],
): string[] {
  const input = recordRowInput(result);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(DOCUMENT_COMPARISON_TABLE_ERROR);
  }
  const record = input as Record<string, unknown>;
  const keys = columns.map((_, index) => `c${index + 1}`);
  if (
    keys.some((key) => typeof record[key] !== "string") ||
    Object.keys(record).some((key) => !keys.includes(key))
  ) {
    throw new Error(DOCUMENT_COMPARISON_TABLE_ERROR);
  }
  return keys.map((key) =>
    (record[key] as string).trim().slice(0, DOCUMENT_COMPARISON_CELL_MAX_CHARS),
  );
}

export function documentComparisonSuggestionPrompt(
  documents: readonly { name: string; text: string }[],
): string {
  const excerpts = documents
    .slice(0, 3)
    .map((document) => `## ${document.name}\n${document.text.slice(0, 6_000)}`);
  return [
    "Suggest up to 8 concise column names that would make a useful side-by-side comparison of these documents.",
    "Return only a JSON array of strings. Do not infer facts or include a column unless it is relevant across the documents.",
    ...excerpts,
  ].join("\n\n");
}

export function parseDocumentComparisonSuggestions(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim()) as unknown;
  } catch {
    throw new Error("The model did not suggest valid columns.");
  }
  if (!Array.isArray(parsed)) throw new Error("The model did not suggest valid columns.");
  return parseDocumentComparisonColumns(
    parsed.filter(
      (value): value is string =>
        typeof value === "string" &&
        value.trim().length > 0 &&
        value.trim().length <= DOCUMENT_COMPARISON_COLUMN_NAME_MAX,
    ),
  ).slice(0, 8);
}

function csvField(value: string): string {
  const guarded = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
  return /[",\r\n]/u.test(guarded) ? `"${guarded.replace(/"/gu, '""')}"` : guarded;
}

export function renderDocumentComparisonCsv(
  columns: readonly string[],
  rows: readonly DocumentComparisonRow[],
): string {
  const fields = ["File", ...columns, "Status"];
  const records = [fields, ...rows.map((row) => [row.filePath, ...row.values, rowStatus(row)])];
  return records.map((record) => record.map(csvField).join(",")).join("\r\n");
}

function markdownCell(value: string): string {
  return value
    .replace(/\\/gu, "\\\\")
    .replace(/\|/gu, "\\|")
    .replace(/\r\n?|\n/gu, "\\n");
}

export function renderDocumentComparisonMarkdown(
  columns: readonly string[],
  rows: readonly DocumentComparisonRow[],
): string {
  const header = ["File", ...columns, "Status"].map(markdownCell);
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => {
      const values = row.values.map(markdownCell);
      return `| ${[markdownCell(row.filePath), ...values, markdownCell(rowStatus(row))].join(" | ")} |`;
    }),
  ];
  return `${lines.join("\n")}\n`;
}

function rowStatus(row: DocumentComparisonRow): string {
  if (row.status === "error") return `Error: ${row.error ?? "Comparison failed."}`;
  if (row.status === "pending") return "Pending";
  return row.truncated ? DOCUMENT_COMPARISON_TRUNCATION_NOTICE : "Complete";
}


/** Raw source paths must not be interpreted as absolute paths, traversal or URI escapes. */
export function isSafeDocumentComparisonSourcePath(path: string): boolean {
  return path.length > 0 && path.length <= 4096 && !path.includes("\0") &&
    !path.startsWith("/") && !/^[A-Za-z]:/.test(path) && !path.includes("\\") &&
    !/%[0-9a-f]{2}/i.test(path) && !path.split("/").some(part => part === "." || part === ".." || part === "");
}
const comparisonSourcePathSchema = z.string().refine(isSafeDocumentComparisonSourcePath);
const comparisonSourceProvenanceSchema = z.object({
  schemaVersion: z.literal(1), workspacePath: z.string().min(1).max(4096),
  workspaceIdentity: z.string().max(4096).optional(),
  filePaths: z.array(comparisonSourcePathSchema).max(DOCUMENT_COMPARISON_MAX_FILES),
}).strict();
const COMPARISON_SOURCE_PREFIX = "<!-- orvlet-comparison-sources ";
export type DocumentComparisonSourceProvenance = z.infer<typeof comparisonSourceProvenanceSchema>;

/** Add inert, bounded provenance only to saved artifacts; CSV/copy renderers stay unchanged. */
export function renderDocumentComparisonArtifactMarkdown(
  columns: readonly string[], rows: readonly DocumentComparisonRow[], workspace: DocumentComparisonWorkspaceRef,
): string {
  const provenance = comparisonSourceProvenanceSchema.parse({
    schemaVersion: 1, workspacePath: workspace.workspacePath,
    ...(workspace.workspaceIdentity?.trim() ? { workspaceIdentity: workspace.workspaceIdentity.trim() } : {}),
    filePaths: [...new Set(rows.filter(row => row.status === "done" && comparisonSourcePathSchema.safeParse(row.filePath).success).map(row => row.filePath))],
  });
  const encoded = JSON.stringify(provenance).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  return `${COMPARISON_SOURCE_PREFIX}${encoded} -->\n${renderDocumentComparisonMarkdown(columns, rows)}`;
}

/** Untrusted artifact content cannot supply an owner or lease; malformed metadata has no links. */
export function readDocumentComparisonSources(content: string): DocumentComparisonSourceProvenance | null {
  if (!content.startsWith(COMPARISON_SOURCE_PREFIX)) return null;
  const end = content.indexOf(" -->\n", COMPARISON_SOURCE_PREFIX.length);
  if (end < 0 || end > 100000) return null;
  try { const parsed = comparisonSourceProvenanceSchema.safeParse(JSON.parse(content.slice(COMPARISON_SOURCE_PREFIX.length, end))); return parsed.success ? parsed.data : null; }
  catch { return null; }
}
