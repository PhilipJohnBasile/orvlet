/**
 * Document co-editing for MCP Apps (specs/mcp-apps.md, "Document co-editing from a side panel",
 * row 1621). Pure: validates the binding and a proposal, and computes the resulting document
 * text. The bridge handlers ask the user and the ports read/write the file; nothing here does I/O.
 */

export const MCP_APP_DOCUMENT_EXTENSION = "orvlet/document-coedit";
export const MCP_APP_DOCUMENT_METHODS = {
  get: "orvlet/document/get",
  readRange: "orvlet/document/read-range",
  proposeEdit: "orvlet/document/propose-edit",
  undo: "orvlet/document/undo",
  redo: "orvlet/document/redo",
  export: "orvlet/document/export",
} as const;
export const MCP_APP_DOCUMENT_MAX_INLINE_CHARS = 65_536;
export const MCP_APP_DOCUMENT_MAX_RANGE_CHARS = 16_384;
export const MCP_APP_DOCUMENT_MAX_EDIT_CHARS = 16_384;
export const MCP_APP_DOCUMENT_MAX_EDITS = 32;
export const MCP_APP_DOCUMENT_MAX_PATH_CHARS = 512;

const EDIT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** A workspace-relative document path from the opening tool result, or null when unbound. */
export function parseMcpAppDocumentBinding(
  structuredContentJson: string | undefined,
): string | null {
  if (!structuredContentJson) return null;
  let value: unknown;
  try {
    value = JSON.parse(structuredContentJson);
  } catch {
    return null;
  }
  if (!isRecord(value) || !isRecord(value.orvletDocument)) return null;
  return normalizeDocumentPath(value.orvletDocument.path);
}

/** Relative only, inside the workspace; null for absolute, escaping or malformed paths. */
export function normalizeDocumentPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim();
  if (path.length === 0 || path.length > MCP_APP_DOCUMENT_MAX_PATH_CHARS) return null;
  if (path.includes("\0") || path.includes("\\")) return null;
  if (path.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) return null;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return path;
}

export type McpAppDocumentSnapshot =
  | { path: string; revision: string; text: string }
  | { path: string; revision: string; omitted: true; chars: number };

/** Oversized documents are omitted and marked, never truncated (specs/mcp-apps.md). */
export function buildDocumentSnapshot(
  path: string,
  revision: string,
  text: string,
): McpAppDocumentSnapshot {
  return text.length <= MCP_APP_DOCUMENT_MAX_INLINE_CHARS
    ? { path, revision, text }
    : { path, revision, omitted: true, chars: text.length };
}

export function parseDocumentRange(
  params: Record<string, unknown>,
): Parsed<{ offset: number; length: number }> {
  const { offset, length } = params;
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(length) ||
    (offset as number) < 0 ||
    (length as number) < 1
  ) {
    return { ok: false, message: "read-range needs a non-negative offset and a positive length" };
  }
  if ((length as number) > MCP_APP_DOCUMENT_MAX_RANGE_CHARS) {
    return {
      ok: false,
      message: `A range is at most ${MCP_APP_DOCUMENT_MAX_RANGE_CHARS} characters`,
    };
  }
  return { ok: true, value: { offset: offset as number, length: length as number } };
}

export interface McpAppDocumentEdit {
  id: string;
  oldText: string;
  newText: string;
}

export interface McpAppDocumentProposal {
  baseRevision: string;
  edits: McpAppDocumentEdit[];
}

export function parseDocumentProposal(
  params: Record<string, unknown>,
): Parsed<McpAppDocumentProposal> {
  const baseRevision = params.baseRevision;
  if (typeof baseRevision !== "string" || baseRevision.length === 0 || baseRevision.length > 256) {
    return { ok: false, message: "propose-edit needs the baseRevision the edits are based on" };
  }
  const rawEdits = params.edits;
  if (
    !Array.isArray(rawEdits) ||
    rawEdits.length === 0 ||
    rawEdits.length > MCP_APP_DOCUMENT_MAX_EDITS
  ) {
    return { ok: false, message: `propose-edit needs 1 to ${MCP_APP_DOCUMENT_MAX_EDITS} edits` };
  }
  const edits: McpAppDocumentEdit[] = [];
  const ids = new Set<string>();
  for (const raw of rawEdits) {
    if (!isRecord(raw))
      return { ok: false, message: "Each edit is an object with id, oldText and newText" };
    const { id, oldText, newText } = raw;
    if (typeof id !== "string" || !EDIT_ID.test(id)) {
      return {
        ok: false,
        message: "Each edit needs a stable id of letters, digits, dot, dash or underscore",
      };
    }
    if (ids.has(id)) return { ok: false, message: `Edit id "${id}" appears twice in one proposal` };
    ids.add(id);
    if (
      typeof oldText !== "string" ||
      oldText.length === 0 ||
      oldText.length > MCP_APP_DOCUMENT_MAX_EDIT_CHARS
    ) {
      return {
        ok: false,
        message: `Edit "${id}" needs oldText of 1 to ${MCP_APP_DOCUMENT_MAX_EDIT_CHARS} characters`,
      };
    }
    if (typeof newText !== "string" || newText.length > MCP_APP_DOCUMENT_MAX_EDIT_CHARS) {
      return {
        ok: false,
        message: `Edit "${id}" needs newText of at most ${MCP_APP_DOCUMENT_MAX_EDIT_CHARS} characters`,
      };
    }
    edits.push({ id, oldText, newText });
  }
  return { ok: true, value: { baseRevision, edits } };
}

/**
 * Applies a validated proposal to its base text. Every `oldText` must occur exactly once, so an
 * edit never lands on a guessed occurrence; one bad edit refuses the whole proposal (atomic).
 */
export function applyDocumentProposal(
  baseText: string,
  edits: readonly McpAppDocumentEdit[],
): Parsed<string> {
  let text = baseText;
  for (const edit of edits) {
    const first = text.indexOf(edit.oldText);
    if (first === -1) {
      return { ok: false, message: `Edit "${edit.id}": its oldText is not in the document` };
    }
    if (text.indexOf(edit.oldText, first + edit.oldText.length) !== -1) {
      return {
        ok: false,
        message: `Edit "${edit.id}": its oldText appears more than once, so the target is ambiguous`,
      };
    }
    text = text.slice(0, first) + edit.newText + text.slice(first + edit.oldText.length);
  }
  return { ok: true, value: text };
}

/** Undo and redo are based on the revision the app read, like a proposal. */
export function parseDocumentStep(
  params: Record<string, unknown>,
  method: "undo" | "redo",
): Parsed<{ baseRevision: string }> {
  const baseRevision = params.baseRevision;
  if (typeof baseRevision !== "string" || baseRevision.length === 0 || baseRevision.length > 256) {
    return { ok: false, message: `${method} needs the baseRevision of the current document` };
  }
  return { ok: true, value: { baseRevision } };
}

/** An export names a workspace-relative target different from the bound document itself. */
export function parseDocumentExport(
  params: Record<string, unknown>,
  boundPath: string,
): Parsed<{ baseRevision: string; targetPath: string }> {
  const step = parseDocumentStep(params, "undo");
  if (!step.ok) return { ok: false, message: "export needs the baseRevision of the current document" };
  const targetPath = normalizeDocumentPath(params.targetPath);
  if (!targetPath) {
    return { ok: false, message: "export needs a workspace-relative targetPath inside the project" };
  }
  if (targetPath === boundPath) {
    return { ok: false, message: "The export target is the document itself" };
  }
  return { ok: true, value: { baseRevision: step.value.baseRevision, targetPath } };
}

/** The approval question for one shared undo or redo step. */
export function summarizeDocumentStep(input: {
  serverName: string;
  path: string;
  direction: "undo" | "redo";
}): { title: string; description: string } {
  const verb = input.direction === "undo" ? "Undo" : "Redo";
  return {
    title: `${verb} the last change to ${input.path}?`,
    description:
      `${input.serverName} asks to ${input.direction} the last saved change to ${input.path}, ` +
      "whoever made it. The file is written only if it has not changed since the app read it.",
  };
}

/** The approval question for exporting the bound document to another workspace file. */
export function summarizeDocumentExport(input: {
  serverName: string;
  path: string;
  targetPath: string;
  replaces: boolean;
}): { title: string; description: string } {
  return {
    title: `Export ${input.path} to ${input.targetPath}?`,
    description:
      `${input.serverName} asks to copy ${input.path} to ${input.targetPath}` +
      (input.replaces ? ", replacing the file that is there now" : ", a new file") +
      ". Nothing is written if either file changes on disk first. The app cannot read or edit the copy.",
  };
}

/** The before/after facts the approval question shows (ids, path and line counts). */
export function summarizeDocumentProposal(input: {
  serverName: string;
  path: string;
  edits: readonly McpAppDocumentEdit[];
  before: string;
  after: string;
}): { title: string; description: string } {
  const countLines = (text: string) => (text.length === 0 ? 0 : text.split("\n").length);
  const delta = countLines(input.after) - countLines(input.before);
  const lineNote =
    delta === 0
      ? "The line count does not change."
      : delta > 0
        ? `It adds ${delta} line${delta === 1 ? "" : "s"}.`
        : `It removes ${-delta} line${delta === -1 ? "" : "s"}.`;
  return {
    title: `Apply edits from ${input.serverName} to ${input.path}?`,
    description:
      `The app proposes ${input.edits.length} targeted edit${input.edits.length === 1 ? "" : "s"} ` +
      `(${input.edits.map((edit) => edit.id).join(", ")}) to ${input.path}. ${lineNote} ` +
      "Nothing else in the document changes. The file is written only if it has not changed since the app read it.",
  };
}
