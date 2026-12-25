// ============================================================
// EditDocumentElements Tool Handler (specs/element-feedback.md, "Applying edits")
// ============================================================
// Changes named elements of one document (text ranges, cells, slide shapes, HTML/SVG elements by id,
// PNG regions) with the shared element edit, after checking the file's SHA-256, and proves that
// nothing else changed. The file goes through the workspace's FileSystemPort (a remote workspace
// edits on its own Host) with the same path policy and approval as Write; the write is conditional
// on the revision that was read, so a change made meanwhile is refused at the write. Text files
// report a checkpoint, so the task's checkpoint restore can undo the edit.

import {
  CoreErrorType,
  EDIT_DOCUMENT_ELEMENTS_TOOL_NAME,
  EditDocumentElementsInputJsonSchema,
  EditDocumentElementsInputSchema,
  EditDocumentElementsOutputJsonSchema,
  EditDocumentElementsOutputSchema,
  createCoreError,
  isFileSystemPortError,
  type EditDocumentElementsOutput,
  type ModelMessageContent,
} from "@orvlet/contracts";
import { ELEMENT_FEEDBACK_FILE_MAX_BYTES, elementDocumentKindForPath } from "@orvlet/shared";
import { ElementEditError, applyElementEdits, elementEditSchema } from "@orvlet/shared/element-edit";
import { sha256Hex } from "@orvlet/shared/element-snapshot";
import { normalize, sep } from "node:path";
import { createStructuredPatch } from "../diff.js";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";

const TIMEOUT_MS = 60_000;
const MODEL_BYTES = 6_000;

const DESCRIPTION = [
  "Changes named elements of one document and leaves everything else unchanged: text ranges of .md/.txt/.docx files, cells of .xlsx files, shape text of .pptx slides, the text of HTML/SVG elements by id, or fills a region of a PNG image.",
  "",
  "- Use it for element feedback tasks: pass the file, the SHA-256 checked when the task was created as expected_sha256, and each item's edit target with the new content (new_text, new_value or fill).",
  "- It refuses, and writes nothing, when the file's SHA-256 differs (the file changed since the review), when an element cannot be found without guessing, or when anything other than the named elements would change.",
  "- The result lists each change with its old content (a correction or undo is another call with that content) and the proof of what stayed unchanged.",
  "- Keep each edit scoped to the named element; never rewrite the whole document.",
].join("\n");

function failure(context: ToolExecutionContext, message: string, recoverable = true): Error {
  return createCoreError(CoreErrorType.InvalidInput, message, {
    context: { toolCallId: context.toolCallId, toolName: EDIT_DOCUMENT_ELEMENTS_TOOL_NAME },
    recoverable,
  });
}

async function readBytes(context: ToolExecutionContext, path: string) {
  const fileSystemPort = context.fileSystemPort!;
  try {
    return await fileSystemPort.readBinaryFile({ path, maxBytes: ELEMENT_FEEDBACK_FILE_MAX_BYTES }, { signal: context.abortSignal });
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") throw failure(context, `${path} does not exist.`);
    if (isFileSystemPortError(error) && error.code === "too_large") throw failure(context, `${path} is larger than 20 MiB.`);
    throw error;
  }
}

const editDocumentElementsHandler: ToolHandler = async (rawInput, context) => {
  const input = EditDocumentElementsInputSchema.parse(rawInput);
  const fileSystemPort = context.fileSystemPort;
  if (!fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured for EditDocumentElements", {
      context: { toolCallId: context.toolCallId, toolName: EDIT_DOCUMENT_ELEMENTS_TOOL_NAME },
      recoverable: false,
    });
  }
  const resolvePath = (inputPath: string, operation: "read" | "write") =>
    resolveWorkspacePath({ inputPath, operation, workingDirectory: context.workingDirectory, workspaceRoot: context.workspaceRoot });
  const filePath = resolvePath(input.file_path, "write");
  const kind = elementDocumentKindForPath(filePath);
  if (!kind || kind === "media") {
    throw failure(context, "EditDocumentElements edits .md, .txt, .docx, .xlsx, .pptx, .html, .htm, .svg and .png files.");
  }
  const edits = input.edits.map((edit) => {
    const parsed = elementEditSchema.safeParse(edit);
    if (!parsed.success) throw failure(context, `An edit is not valid: ${parsed.error.issues[0]?.message ?? "invalid edit"}.`);
    return parsed.data;
  });

  // Cited sources must exist; their identity (SHA-256) is recorded with the change.
  const sources: Array<{ path: string; sha256: string }> = [];
  for (const source of input.sources ?? []) {
    const path = resolvePath(source, "read");
    const root = context.workspaceRoot.endsWith(sep) ? context.workspaceRoot : `${context.workspaceRoot}${sep}`;
    if (!normalize(path).startsWith(root)) throw failure(context, `The cited source ${source} is outside the workspace.`);
    const read = await readBytes(context, path).catch((error: unknown) => {
      if (error instanceof Error && /does not exist/u.test(error.message)) throw failure(context, `The cited source ${source} does not exist.`);
      throw error;
    });
    sources.push({ path, sha256: sha256Hex(read.content) });
  }

  const read = await readBytes(context, filePath);
  let result;
  try {
    result = applyElementEdits(filePath, kind, read.content, input.expected_sha256, edits);
  } catch (error) {
    if (error instanceof ElementEditError) throw failure(context, error.message);
    throw error;
  }

  // Write-time check: the file is read again and compared right before writing, and the write is
  // conditional on the revision that was read when the file system supports it.
  const conditional = fileSystemPort.supportsConditionalMutations === true && read.revision !== undefined;
  const again = await readBytes(context, filePath);
  if (sha256Hex(again.content) !== result.previousSha256) {
    throw failure(context, "The file changed while the edit was prepared. Nothing was written; re-read the file and check each element again.");
  }
  try {
    await fileSystemPort.writeTextFile(
      {
        path: filePath,
        content: Buffer.from(result.bytes).toString("base64"),
        encoding: "base64",
        atomic: true,
        ...(conditional ? { expectedRevision: again.revision ?? read.revision } : {}),
      },
      { signal: context.abortSignal },
    );
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "stale_write") {
      throw failure(context, "The file changed while the edit was prepared. Nothing was written; re-read the file and check each element again.");
    }
    throw error;
  }

  const textual = kind === "text" || kind === "markup";
  const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const before = textual ? decode(read.content) : undefined;
  const after = textual ? decode(result.bytes) : undefined;
  return {
    filePath,
    kind,
    previousSha256: result.previousSha256,
    sha256: result.sha256,
    changes: result.changes,
    proof: result.proof,
    ...(sources.length ? { sources } : {}),
    ...(textual
      ? {
          originalFile: before!,
          content: after!,
          structuredPatch: createStructuredPatch({ filePath: input.file_path, oldContent: before!, newContent: after! }),
        }
      : {}),
  } satisfies EditDocumentElementsOutput;
};

export function formatEditDocumentElementsModelContent(output: unknown): ModelMessageContent {
  const parsed = EditDocumentElementsOutputSchema.safeParse(output);
  if (!parsed.success) return "EditDocumentElements returned an invalid result.";
  const result = parsed.data;
  const proof = result.proof;
  const kept = [
    proof.unchangedElements ? `${proof.unchangedElements} other element(s) unchanged` : "",
    proof.unchangedCharacters !== undefined ? `${proof.unchangedCharacters} character(s) outside the edits unchanged` : "",
    proof.unchangedPixels !== undefined ? `${proof.unchangedPixels} pixel(s) outside the region unchanged` : "",
    proof.unchangedParts !== undefined ? `${proof.unchangedParts} package part(s) copied byte for byte (rewritten: ${(proof.editedParts ?? []).join(", ") || "none"})` : "",
  ].filter(Boolean);
  const changes = result.changes.map((change) => `- ${change.label}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}`);
  const sources = (result.sources ?? []).map((source) => `- cited ${source.path} (SHA-256 ${source.sha256})`);
  return [
    `Edited ${result.filePath}: SHA-256 ${result.previousSha256} → ${result.sha256}.`,
    ...changes,
    kept.length ? `Proof: ${kept.join("; ")}.` : "",
    ...sources,
  ]
    .filter(Boolean)
    .join("\n");
}

export const editDocumentElementsToolEntry: ToolEntry = {
  capability: "Change named elements of a document (text range, cell, slide shape, HTML/SVG element, PNG region) through the file-system adapter",
  metadata: {
    name: EDIT_DOCUMENT_ELEMENTS_TOOL_NAME,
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
  handler: editDocumentElementsHandler,
  formatModelContent: formatEditDocumentElementsModelContent,
  inputSchema: EditDocumentElementsInputJsonSchema,
  outputSchema: EditDocumentElementsOutputJsonSchema,
  runtimeInputSchema: EditDocumentElementsInputSchema,
  runtimeOutputSchema: EditDocumentElementsOutputSchema,
  permission: {
    permission: "edit",
    reason: "EditDocumentElements changes elements of a document file through the file-system adapter",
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
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "EditDocumentElements was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
