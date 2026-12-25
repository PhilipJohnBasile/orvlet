// ============================================================
// HashlineEdit — line edits anchored by "<line>:<hash>" (specs/hashline-edits.md)
// ============================================================

import {
  CoreErrorType,
  createCoreError,
  HASHLINE_EDIT_MAX_CONTENT_BYTES,
  HASHLINE_EDIT_TOOL_NAME,
  HashlineEditInputJsonSchema,
  HashlineEditInputSchema,
  HashlineEditOutputJsonSchema,
  HashlineEditOutputSchema,
  type HashlineEditInput,
  type HashlineEditOutput,
} from "@orvlet/contracts";
import { createStructuredPatch } from "../diff.js";
import {
  createAnchorResolver,
  formatHashline,
  HASHLINE_PREFIX,
  parseAnchor,
  type HashlineSnapshot,
  type ParsedAnchor,
} from "../hashline.js";
import { commitPlannedChanges, findPathOutsideWorkspace, readExistingText, type PlannedFileChange } from "../multi-file-change.js";
import { resolveWorkspacePath } from "../path-policy.js";
import type {
  ReadFileStateEntry,
  ReadFileStateMap,
  ToolEntry,
  ToolExecutionContext,
  ToolHandler,
  ToolHandlerFailure,
  ToolInputValidationResult,
} from "../types.js";

const FAILURE = { INVALID: 1, NOT_FOUND: 2, ANCHOR: 3, OUTSIDE: 4, IO: 5, TOO_LARGE: 6 } as const;
const CONTEXT_LINES = 3;
const REGION_CONTEXT = 2;
const HISTORY_LIMIT = 4;

const DESCRIPTION = [
  "Edits a file by line anchors from Read, which shows each line as <line>:<hash>|<content> (e.g. 12:k3f|  return x;).",
  'Each edit names an anchor "<line>:<hash>" (and end_anchor for a range) and an action: replace, delete, insert_before',
  "or insert_after, with content for the new lines (without the <line>:<hash>| prefixes). Anchors still apply when",
  "other lines moved; an anchor whose line changed is rejected. All edits apply together or not at all; anchors refer",
  "to the file as you read it, so do not renumber them after earlier edits in the same call.",
].join(" ");

const FRESHNESS = "(file state is current in your context — no need to Read it back)";

/** Files as the model saw them before earlier HashlineEdit calls rewrote the read state. */
const snapshotHistory = new WeakMap<ReadFileStateMap, Map<string, HashlineSnapshot[]>>();

function failure(errorCode: number, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

function splitLines(content: string): { lines: string[]; trailingNewline: boolean } {
  if (content.length === 0) return { lines: [], trailingNewline: false };
  const trailingNewline = content.endsWith("\n");
  return { lines: (trailingNewline ? content.slice(0, -1) : content).split("\n"), trailingNewline };
}

/** Snapshots of the file the model read in this task, newest first. */
function snapshotsOf(context: ToolExecutionContext, path: string): HashlineSnapshot[] {
  const state = context.readFileState;
  if (!state) return [];
  const entries = [...state.values()]
    .filter((entry): entry is ReadFileStateEntry & { content: string } => entry.path === path && typeof entry.content === "string")
    .sort((left, right) => right.readAt.getTime() - left.readAt.getTime())
    .map((entry) => ({ lines: splitLines(entry.content).lines, startLine: Math.max(1, entry.offset ?? 1) }));
  return [...entries, ...(snapshotHistory.get(state)?.get(path) ?? [])];
}

function rememberSnapshot(context: ToolExecutionContext, path: string, snapshot: HashlineSnapshot): void {
  const state = context.readFileState;
  if (!state) return;
  const byPath = snapshotHistory.get(state) ?? new Map<string, HashlineSnapshot[]>();
  snapshotHistory.set(state, byPath);
  byPath.set(path, [snapshot, ...(byPath.get(path) ?? [])].slice(0, HISTORY_LIMIT));
}

function hashlineWindow(lines: readonly string[], center: number, radius: number): string {
  const from = Math.max(1, center - radius);
  const to = Math.min(lines.length, center + radius);
  const out: string[] = [];
  for (let line = from; line <= to; line += 1) out.push(formatHashline(line, lines[line - 1]!));
  return out.join("\n");
}

interface PlannedEdit {
  /** 0-based first line replaced (or insertion point). */
  start: number;
  /** Number of lines removed. */
  removeCount: number;
  insert: string[];
  order: number;
}

function contentLines(content: string | undefined): string[] {
  if (content === undefined) return [];
  const normalized = content.replace(/\r\n/gu, "\n");
  return normalized.length === 0 ? [""] : normalized.split("\n");
}

/** Checks the input shape that the schema cannot: content rules and size. */
export function validateHashlineEditInput(input: unknown): ToolInputValidationResult {
  const parsed = HashlineEditInputSchema.safeParse(input);
  if (!parsed.success) return { result: true };
  let bytes = 0;
  for (const [index, edit] of parsed.data.edits.entries()) {
    const label = `Edit ${index + 1}`;
    if ((edit.action === "replace" || edit.action.startsWith("insert")) && edit.content === undefined) {
      return failure(FAILURE.INVALID, `${label}: ${edit.action} needs content.`);
    }
    if (edit.action.startsWith("insert") && edit.end_anchor !== undefined) {
      return failure(FAILURE.INVALID, `${label}: ${edit.action} takes only anchor, not end_anchor.`);
    }
    if (edit.action === "delete" && edit.content !== undefined) {
      return failure(FAILURE.INVALID, `${label}: delete takes no content.`);
    }
    const copied = contentLines(edit.content).find((line) => HASHLINE_PREFIX.test(line));
    if (copied !== undefined) {
      return failure(FAILURE.INVALID, `${label}: content repeats a "<line>:<hash>|" prefix ("${copied.slice(0, 40)}"). Write only the new text.`);
    }
    bytes += Buffer.byteLength(edit.content ?? "", "utf8");
  }
  if (bytes > HASHLINE_EDIT_MAX_CONTENT_BYTES) {
    return failure(FAILURE.TOO_LARGE, `The edits carry ${bytes} bytes of content; at most ${HASHLINE_EDIT_MAX_CONTENT_BYTES}. Split the change.`);
  }
  return { result: true };
}

function planEdits(
  input: HashlineEditInput,
  lines: readonly string[],
  snapshots: readonly HashlineSnapshot[],
): { edits: PlannedEdit[]; moved: string[] } | { errors: string[] } {
  const resolve = createAnchorResolver(lines, snapshots);
  const errors: string[] = [];
  const moved: string[] = [];
  const edits: PlannedEdit[] = [];
  const resolveOne = (text: string, label: string): number | undefined => {
    const anchor: ParsedAnchor | null = parseAnchor(text);
    if (!anchor) {
      errors.push(`${label}: "${text}" is not an anchor like "12:k3f".`);
      return undefined;
    }
    const result = resolve(anchor);
    if (!result.ok) {
      const around = anchor.line <= lines.length + CONTEXT_LINES ? hashlineWindow(lines, Math.min(anchor.line, lines.length), CONTEXT_LINES) : "";
      errors.push(`${label}: ${result.message}${around ? `\nCurrent lines near ${anchor.line}:\n${around}` : ""}`);
      return undefined;
    }
    if (result.moved) moved.push(`${anchor.text} → ${result.line}`);
    return result.line;
  };
  for (const [index, edit] of input.edits.entries()) {
    const label = `Edit ${index + 1}`;
    const start = resolveOne(edit.anchor, label);
    const end = edit.end_anchor !== undefined ? resolveOne(edit.end_anchor, `${label} (end_anchor)`) : start;
    if (start === undefined || end === undefined) continue;
    if (end < start) {
      errors.push(`${label}: end_anchor (line ${end}) is before anchor (line ${start}).`);
      continue;
    }
    const insert = contentLines(edit.content);
    if (edit.action === "insert_before") edits.push({ start: start - 1, removeCount: 0, insert, order: index });
    else if (edit.action === "insert_after") edits.push({ start, removeCount: 0, insert, order: index });
    else edits.push({ start: start - 1, removeCount: end - start + 1, insert: edit.action === "delete" ? [] : insert, order: index });
  }
  if (errors.length > 0) return { errors };
  // Ranges must not overlap; two inserts at one point keep their order.
  const sorted = [...edits].sort((left, right) => left.start - right.start || left.order - right.order);
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1]!;
    const next = sorted[index]!;
    const previousEnd = previous.start + previous.removeCount;
    if (next.start < previousEnd) {
      errors.push(`Edits ${previous.order + 1} and ${next.order + 1} overlap. Combine them into one edit.`);
    }
  }
  return errors.length > 0 ? { errors } : { edits: sorted, moved };
}

function applyEdits(lines: readonly string[], edits: readonly PlannedEdit[]): { lines: string[]; regions: { start: number; length: number }[] } {
  const result = [...lines];
  // Bottom-up so earlier positions stay valid; equal starts apply in reverse order to keep order.
  for (const edit of [...edits].reverse()) result.splice(edit.start, edit.removeCount, ...edit.insert);
  const regions: { start: number; length: number }[] = [];
  let shift = 0;
  for (const edit of edits) {
    regions.push({ start: edit.start + shift, length: edit.insert.length });
    shift += edit.insert.length - edit.removeCount;
  }
  return { lines: result, regions };
}

const hashlineEditHandler: ToolHandler = async (input, context) => {
  const parsed = HashlineEditInputSchema.parse(input);
  if (!context.fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured for HashlineEdit", {
      context: { toolCallId: context.toolCallId, toolName: HASHLINE_EDIT_TOOL_NAME },
      recoverable: false,
    });
  }
  const invalid = validateHashlineEditInput(parsed);
  if (invalid.result === false) return invalid;
  const path = resolveWorkspacePath({
    inputPath: parsed.file_path,
    operation: "write",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  const outside = await findPathOutsideWorkspace(context, [{ path, displayPath: parsed.file_path }]);
  if (outside) return failure(FAILURE.OUTSIDE, outside);
  if (path.endsWith(".ipynb")) return failure(FAILURE.INVALID, `${parsed.file_path} is a Jupyter Notebook. Use NotebookEdit to change it.`);
  const read = await readExistingText(context, path);
  if (!read) return failure(FAILURE.NOT_FOUND, `${parsed.file_path} does not exist. Use Write to create it.`);
  if (read.truncated) return failure(FAILURE.TOO_LARGE, `${parsed.file_path} is too large to edit with HashlineEdit.`);

  const { lines, trailingNewline } = splitLines(read.content);
  const snapshots = snapshotsOf(context, path);
  const planned = planEdits(parsed, lines, snapshots);
  if ("errors" in planned) {
    return failure(FAILURE.ANCHOR, `No change was made to ${parsed.file_path}.\n${planned.errors.join("\n\n")}`);
  }
  const applied = applyEdits(lines, planned.edits);
  const after = applied.lines.length === 0 ? "" : `${applied.lines.join("\n")}${trailingNewline ? "\n" : ""}`;
  // Keep the view the model read: its anchors stay usable after this call rewrites the read state.
  if (snapshots[0]) rememberSnapshot(context, path, snapshots[0]);
  rememberSnapshot(context, path, { lines, startLine: 1 });
  const change: PlannedFileChange = { path, displayPath: parsed.file_path, before: read.content, after, read };
  const committed = await commitPlannedChanges(context, [change]);
  if (!committed.ok) return failure(FAILURE.IO, committed.message);

  const regions = applied.regions.map((region) => {
    const center = region.start + 1;
    const from = Math.max(1, center - REGION_CONTEXT);
    const to = Math.min(applied.lines.length, region.start + Math.max(region.length, 1) + REGION_CONTEXT);
    const out: string[] = [];
    for (let line = from; line <= to; line += 1) out.push(formatHashline(line, applied.lines[line - 1]!));
    return out.join("\n");
  });
  const output: HashlineEditOutput = {
    filePath: parsed.file_path,
    originalFile: read.content,
    content: after,
    structuredPatch: createStructuredPatch({ filePath: parsed.file_path, oldContent: read.content, newContent: after }),
    appliedEdits: planned.edits.length,
    movedAnchors: planned.moved,
    regions,
  };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = HashlineEditOutputSchema.safeParse(output);
  if (!parsed.success) return "The edits were applied.";
  const { filePath, appliedEdits, movedAnchors, regions } = parsed.data;
  const lines = [`Applied ${appliedEdits} edit(s) to ${filePath}. ${FRESHNESS}`];
  if (movedAnchors.length > 0) lines.push(`Anchors that had moved: ${movedAnchors.join(", ")}.`);
  if (regions.length > 0) lines.push("Edited regions now:", ...regions.flatMap((region, index) => (index > 0 ? ["…", region] : [region])));
  return lines.join("\n");
}

export const hashlineEditToolEntry: ToolEntry = {
  capability: "Edit a file by hash-anchored lines through the file-system adapter",
  metadata: {
    name: HASHLINE_EDIT_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 30_000,
    maxOutputBytes: 1_000_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: hashlineEditHandler,
  validateInput: validateHashlineEditInput,
  formatModelContent,
  inputSchema: HashlineEditInputJsonSchema,
  outputSchema: HashlineEditOutputJsonSchema,
  runtimeInputSchema: HashlineEditInputSchema,
  runtimeOutputSchema: HashlineEditOutputSchema,
  permission: {
    permission: "edit",
    reason: "HashlineEdit modifies file contents through the file-system adapter",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
    // Project rules written for Edit also cover hashline edits.
    ruleKey: "Edit",
  },
  resultBudget: { maxInlineBytes: 1_000_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
  timeout: { defaultMs: 30_000, maxMs: 30_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "bestEffort", userVisibleMessage: "HashlineEdit was cancelled before the file operation completed" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
