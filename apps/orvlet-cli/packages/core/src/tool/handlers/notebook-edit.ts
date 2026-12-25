// ============================================================
// NotebookEdit Tool Handler (specs/patch-and-structural-edit-tools.md, "NotebookEdit")
// ============================================================
// Replaces, inserts or deletes one cell of a Jupyter notebook. Everything else in the file (other
// cells and their outputs, cell and notebook metadata, attachments) is kept as it was.

import { randomUUID } from "node:crypto";
import {
  CoreErrorType,
  NOTEBOOK_CELL_TYPES,
  NOTEBOOK_EDIT_MODES,
  NOTEBOOK_EDIT_TOOL_NAME,
  NotebookEditInputSchema,
  NotebookEditOutputJsonSchema,
  NotebookEditOutputSchema,
  createCoreError,
  type NotebookCellType,
  type NotebookEditInput,
  type NotebookEditMode,
  type NotebookEditOutput,
} from "@orvlet/contracts";
import { createStructuredPatch } from "../diff.js";
import {
  commitPlannedChanges,
  findPathOutsideWorkspace,
  readExistingText,
} from "../multi-file-change.js";
import { resolveWorkspacePath } from "../path-policy.js";
import { findLatestReadFileState, normalizeReadFileStateMtimeMs, readFileStateContentMatches } from "../read-file-state.js";
import type { ToolEntry, ToolExecutionContext, ToolHandler, ToolHandlerFailure } from "../types.js";

export const NotebookEditErrorCode = {
  INVALID_PATH: 1,
  NOT_A_NOTEBOOK: 2,
  FILE_NOT_EXIST: 3,
  INVALID_NOTEBOOK: 4,
  CELL_NOT_FOUND: 5,
  MISSING_ARGUMENT: 6,
  FILE_NOT_READ: 7,
  STALE_FILE: 8,
  OUTSIDE_WORKSPACE: 9,
  IO_ERROR: 10,
  FILE_TOO_LARGE: 11,
} as const;

/** Largest notebook the tool edits (outputs with images make notebooks large). */
export const NOTEBOOK_EDIT_MAX_BYTES = 64 * 1024 * 1024;

// The advertised schema is hand-sized (specs/provider-neutral-models.md, "Prompt size"): the
// description below names what each mode takes, and NotebookEditInputSchema stays authoritative
// (it also reads cell_index and clear_outputs written as text).
const NOTEBOOK_EDIT_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["notebook_path"],
  properties: {
    notebook_path: { type: "string" },
    cell_id: { type: "string" },
    cell_index: { anyOf: [{ type: "integer" }, { type: "string" }] },
    new_source: { type: "string" },
    cell_type: { type: "string", enum: [...NOTEBOOK_CELL_TYPES] },
    edit_mode: { type: "string", enum: [...NOTEBOOK_EDIT_MODES] },
    clear_outputs: { anyOf: [{ type: "boolean" }, { type: "string" }] },
  },
} as const;

const NOTEBOOK_EDIT_DESCRIPTION = [
  "Replaces, inserts or deletes one cell of a Jupyter notebook (.ipynb). Use it instead of Edit for notebooks.",
  "",
  "- Read the notebook first. Cells are found by `cell_id` (the cell's \"id\") or by `cell_index` (0-based).",
  "- replace (default): sets the cell's source; `cell_type` changes its type. Outputs are kept unless `clear_outputs` is true.",
  "- insert: adds a new cell of `cell_type` after `cell_id` (or at `cell_index`, or at the start).",
  "- delete: removes the cell.",
  "- Other cells, outputs and metadata are left unchanged.",
].join("\n");

const NOT_READ_MESSAGE = "Notebook has not been read yet. Read it first before editing it.";
const STALE_MESSAGE =
  "Notebook has been modified since read, either by the user or by another program. Read it again before editing it.";
const FRESHNESS_SUFFIX = " (file state is current in your context — no need to Read it back)";

type JsonRecord = Record<string, unknown>;

interface NotebookDocument extends JsonRecord {
  cells: JsonRecord[];
}

function failure(errorCode: number, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses the notebook text; a message when it is not an nbformat 4 notebook with a cell list. */
export function parseNotebook(text: string): NotebookDocument | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return `The notebook is not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.cells)) {
    return "The file is not a Jupyter notebook: it has no \"cells\" list.";
  }
  if (typeof parsed.nbformat === "number" && parsed.nbformat < 4) {
    return `Notebook format ${parsed.nbformat} is not supported. Only nbformat 4 notebooks can be edited.`;
  }
  if (!parsed.cells.every(isRecord)) return "The notebook has a cell that is not an object.";
  return parsed as NotebookDocument;
}

/** Whether cells carry ids (nbformat 4.5 and later). */
function notebookUsesCellIds(notebook: NotebookDocument): boolean {
  const major = typeof notebook.nbformat === "number" ? notebook.nbformat : 4;
  const minor = typeof notebook.nbformat_minor === "number" ? notebook.nbformat_minor : 0;
  return major > 4 || minor >= 5 || notebook.cells.some((cell) => typeof cell.id === "string");
}

/** The index of the cell named by `cell_id` (an id, or `cell-N` for index N) or `cell_index`. */
function locateCell(
  notebook: NotebookDocument,
  input: Pick<NotebookEditInput, "cell_id" | "cell_index">,
): number | undefined | string {
  if (input.cell_id !== undefined && input.cell_id.trim().length > 0) {
    const id = input.cell_id.trim();
    const byId = notebook.cells.findIndex((cell) => cell.id === id);
    if (byId >= 0) return byId;
    const numbered = /^cell-(\d+)$/.exec(id);
    if (numbered) {
      const index = Number(numbered[1]);
      if (index < notebook.cells.length) return index;
    }
    return `No cell with id "${id}" in the notebook (it has ${notebook.cells.length} cells).`;
  }
  if (input.cell_index !== undefined) return input.cell_index;
  return undefined;
}

/** Jupyter stores source as a list of lines, each but the last ending in a newline. */
function toSourceLines(source: string): string[] {
  if (source.length === 0) return [];
  const lines = source.split("\n");
  return lines.map((line, index) => (index < lines.length - 1 ? `${line}\n` : line)).filter((line) => line.length > 0);
}

function sourceLike(previous: unknown, source: string): string | string[] {
  return typeof previous === "string" ? source : toSourceLines(source);
}

function newCellId(notebook: NotebookDocument): string {
  const existing = new Set(notebook.cells.map((cell) => cell.id));
  for (;;) {
    const id = randomUUID().replace(/-/g, "").slice(0, 8);
    if (!existing.has(id)) return id;
  }
}

function createCell(notebook: NotebookDocument, cellType: NotebookCellType, source: string): JsonRecord {
  const cell: JsonRecord = { cell_type: cellType };
  if (notebookUsesCellIds(notebook)) cell.id = newCellId(notebook);
  cell.metadata = {};
  cell.source = toSourceLines(source);
  if (cellType === "code") {
    cell.execution_count = null;
    cell.outputs = [];
  }
  return cell;
}

/** Changes a cell's type in place, adding or removing the fields only code cells have. */
function retypeCell(cell: JsonRecord, cellType: NotebookCellType): void {
  if (cell.cell_type === cellType) return;
  cell.cell_type = cellType;
  if (cellType === "code") {
    cell.execution_count = null;
    cell.outputs = [];
    delete cell.attachments;
  } else {
    delete cell.execution_count;
    delete cell.outputs;
  }
}

/** The indentation the notebook was written with (Jupyter writes one space). */
function detectIndent(text: string): string | number {
  const match = /^\{\r?\n([ \t]+)"/.exec(text);
  return match ? match[1]! : 1;
}

export function serializeNotebook(notebook: NotebookDocument, originalText: string): string {
  const serialized = JSON.stringify(notebook, null, detectIndent(originalText));
  return originalText.endsWith("\n") ? `${serialized}\n` : serialized;
}

export interface NotebookCellEditResult {
  notebook: NotebookDocument;
  editMode: NotebookEditMode;
  cellIndex: number;
  cellId?: string;
  cellType: NotebookCellType;
}

function cellTypeOf(cell: JsonRecord): NotebookCellType {
  return cell.cell_type === "markdown" || cell.cell_type === "raw" ? cell.cell_type : "code";
}

/** Applies the edit to the parsed notebook (in place); a message when the input does not fit it. */
export function applyNotebookCellEdit(
  notebook: NotebookDocument,
  input: NotebookEditInput,
): NotebookCellEditResult | string {
  const editMode = input.edit_mode ?? "replace";
  const located = locateCell(notebook, input);
  if (typeof located === "string") return located;

  if (editMode === "insert") {
    if (input.cell_type === undefined) return "cell_type is required to insert a cell.";
    // After the named cell; cell_index is the new cell's position.
    const position =
      input.cell_id !== undefined && input.cell_id.trim().length > 0
        ? (located ?? -1) + 1
        : (located ?? 0);
    if (position > notebook.cells.length) {
      return `cell_index ${position} is past the end of the notebook (it has ${notebook.cells.length} cells).`;
    }
    const cell = createCell(notebook, input.cell_type, input.new_source ?? "");
    notebook.cells.splice(position, 0, cell);
    return {
      notebook,
      editMode,
      cellIndex: position,
      ...(typeof cell.id === "string" ? { cellId: cell.id } : {}),
      cellType: input.cell_type,
    };
  }

  if (located === undefined) return `cell_id or cell_index is required to ${editMode} a cell.`;
  if (located >= notebook.cells.length) {
    return `cell_index ${located} is past the end of the notebook (it has ${notebook.cells.length} cells).`;
  }
  const cell = notebook.cells[located]!;
  const cellId = typeof cell.id === "string" ? cell.id : undefined;

  if (editMode === "delete") {
    notebook.cells.splice(located, 1);
    return { notebook, editMode, cellIndex: located, ...(cellId ? { cellId } : {}), cellType: cellTypeOf(cell) };
  }

  if (input.new_source === undefined) return "new_source is required to replace a cell.";
  if (input.cell_type !== undefined) retypeCell(cell, input.cell_type);
  cell.source = sourceLike(cell.source, input.new_source);
  if (input.clear_outputs === true && cellTypeOf(cell) === "code") {
    cell.outputs = [];
    cell.execution_count = null;
  }
  return { notebook, editMode, cellIndex: located, ...(cellId ? { cellId } : {}), cellType: cellTypeOf(cell) };
}

/** Undefined when the notebook was read in this task and is unchanged since; else the refusal. */
function readStateFailure(
  context: ToolExecutionContext,
  path: string,
  current: { revision?: { mtimeMs?: number }; sizeBytes?: number; content: string },
): ToolHandlerFailure | undefined {
  if (!context.readFileState) return undefined;
  const lastRead = findLatestReadFileState(context.readFileState, path);
  // A notebook with image outputs is often read in part; any read of it counts.
  if (!lastRead) return failure(NotebookEditErrorCode.FILE_NOT_READ, NOT_READ_MESSAGE);
  const currentMtime = normalizeReadFileStateMtimeMs(current.revision?.mtimeMs);
  const lastMtime = normalizeReadFileStateMtimeMs(lastRead.mtimeMs);
  const mtimeAdvanced = currentMtime !== undefined && lastMtime !== undefined && currentMtime > lastMtime;
  const fullRead = !lastRead.isPartialView && (lastRead.offset ?? 1) <= 1 && lastRead.limit === undefined;
  const sizeChanged =
    fullRead && lastRead.sizeBytes !== undefined && current.sizeBytes !== undefined && lastRead.sizeBytes !== current.sizeBytes;
  if (!mtimeAdvanced && !sizeChanged) return undefined;
  if (fullRead && readFileStateContentMatches(lastRead, current.content)) return undefined;
  return failure(NotebookEditErrorCode.STALE_FILE, STALE_MESSAGE);
}

const notebookEditHandler: ToolHandler = async (input, context) => {
  const parsedInput = NotebookEditInputSchema.parse(input) as NotebookEditInput;
  if (!context.fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured for NotebookEdit tool", {
      context: { toolCallId: context.toolCallId, toolName: NOTEBOOK_EDIT_TOOL_NAME },
      recoverable: false,
    });
  }
  const displayPath = parsedInput.notebook_path;
  if (!displayPath || displayPath.trim().length === 0) {
    return failure(NotebookEditErrorCode.INVALID_PATH, "notebook_path must not be empty.");
  }
  const path = resolveWorkspacePath({
    inputPath: displayPath,
    operation: "write",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  if (!path.toLowerCase().endsWith(".ipynb")) {
    return failure(
      NotebookEditErrorCode.NOT_A_NOTEBOOK,
      `${displayPath} is not a Jupyter notebook (.ipynb). Use Edit for other files.`,
    );
  }

  const outside = await findPathOutsideWorkspace(context, [{ path, displayPath }]);
  if (outside) return failure(NotebookEditErrorCode.OUTSIDE_WORKSPACE, outside);

  const read = await readExistingText(context, path);
  if (!read) {
    return failure(
      NotebookEditErrorCode.FILE_NOT_EXIST,
      `Notebook does not exist: ${displayPath}. Note: your current working directory is ${context.workingDirectory}.`,
    );
  }
  if ((read.sizeBytes ?? Buffer.byteLength(read.content, "utf8")) > NOTEBOOK_EDIT_MAX_BYTES) {
    return failure(NotebookEditErrorCode.FILE_TOO_LARGE, "The notebook is too large to edit (at most 64 MB).");
  }
  const stale = readStateFailure(context, path, read);
  if (stale) return stale;

  const notebook = parseNotebook(read.content);
  if (typeof notebook === "string") return failure(NotebookEditErrorCode.INVALID_NOTEBOOK, notebook);

  const edited = applyNotebookCellEdit(notebook, parsedInput);
  if (typeof edited === "string") {
    const code = /required/.test(edited) ? NotebookEditErrorCode.MISSING_ARGUMENT : NotebookEditErrorCode.CELL_NOT_FOUND;
    return failure(code, edited);
  }

  const content = serializeNotebook(edited.notebook, read.content);
  const committed = await commitPlannedChanges(context, [
    { path, displayPath, before: read.content, after: content, read },
  ]);
  if (!committed.ok) return failure(NotebookEditErrorCode.IO_ERROR, committed.message);

  const output: NotebookEditOutput = {
    type: "update",
    filePath: displayPath,
    editMode: edited.editMode,
    ...(edited.cellId ? { cellId: edited.cellId } : {}),
    cellIndex: edited.cellIndex,
    cellType: edited.cellType,
    cellCount: edited.notebook.cells.length,
    content,
    originalFile: read.content,
    structuredPatch: createStructuredPatch({ filePath: displayPath, oldContent: read.content, newContent: content }),
  };
  return output;
};

function formatNotebookEditModelContent(output: unknown): string {
  const parsed = NotebookEditOutputSchema.safeParse(output);
  if (!parsed.success) return `The notebook has been updated.${FRESHNESS_SUFFIX}`;
  const { editMode, cellId, cellIndex, cellType, filePath, cellCount } = parsed.data;
  const cellName = cellId ? `cell ${cellId} (index ${cellIndex})` : `cell at index ${cellIndex}`;
  const action =
    editMode === "insert"
      ? `Inserted ${cellType} ${cellName}`
      : editMode === "delete"
        ? `Deleted ${cellName}`
        : `Updated ${cellType} ${cellName}`;
  return `${action} in ${filePath}. The notebook now has ${cellCount} cells.${FRESHNESS_SUFFIX}`;
}

export const notebookEditToolEntry: ToolEntry = {
  capability: "Replace, insert or delete a Jupyter notebook cell through the file-system adapter",
  metadata: {
    name: NOTEBOOK_EDIT_TOOL_NAME,
    description: NOTEBOOK_EDIT_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 30000,
    maxOutputBytes: 1_000_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: notebookEditHandler,
  formatModelContent: formatNotebookEditModelContent,
  inputSchema: NOTEBOOK_EDIT_INPUT_SCHEMA as unknown as ToolEntry["inputSchema"],
  outputSchema: NotebookEditOutputJsonSchema,
  runtimeInputSchema: NotebookEditInputSchema,
  runtimeOutputSchema: NotebookEditOutputSchema,
  permission: {
    permission: "edit",
    reason: "NotebookEdit changes a notebook's cells through the file-system adapter",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 1_000_000,
    maxModelBytes: 100_000,
    strategy: "truncate",
    preview: { maxBytes: 100_000, direction: "head" },
  },
  timeout: { defaultMs: 30000, maxMs: 30000, allowCallOverride: false },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "NotebookEdit was cancelled before the file operation completed",
  },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
