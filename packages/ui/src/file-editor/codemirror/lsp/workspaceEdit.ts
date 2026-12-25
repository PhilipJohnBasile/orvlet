// WorkspaceEdit handling for rename and code actions (specs/file-editor.md, "Language
// intelligence"). Pure: turns an LSP WorkspaceEdit into per-file text edits, and applies text edits
// to a string (for files that are not open in an editor).

export interface LspPosition {
  line: number;
  character: number;
}
export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}
export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface WorkspaceEditPlan {
  /** Text edits per document URI, in the order the server gave them. */
  files: Map<string, LspTextEdit[]>;
  /** Create, rename and delete operations: listed to the user, never performed. */
  unsupported: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPosition(value: unknown): value is LspPosition {
  return isRecord(value) && Number.isInteger(value.line) && Number.isInteger(value.character) && (value.line as number) >= 0 && (value.character as number) >= 0;
}

function isTextEdit(value: unknown): value is LspTextEdit {
  return isRecord(value) && typeof value.newText === "string" && isRecord(value.range) && isPosition(value.range.start) && isPosition(value.range.end);
}

export function planWorkspaceEdit(edit: unknown): WorkspaceEditPlan {
  const files = new Map<string, LspTextEdit[]>();
  const unsupported: string[] = [];
  if (!isRecord(edit)) return { files, unsupported };
  const add = (uri: string, edits: unknown[]) => {
    const valid = edits.filter(isTextEdit);
    if (valid.length === 0) return;
    files.set(uri, [...(files.get(uri) ?? []), ...valid]);
  };
  if (Array.isArray(edit.documentChanges)) {
    for (const change of edit.documentChanges) {
      if (!isRecord(change)) continue;
      if (typeof change.kind === "string") {
        const target = typeof change.uri === "string" ? change.uri : typeof change.newUri === "string" ? `${String(change.oldUri)} → ${change.newUri}` : "";
        unsupported.push(`${change.kind} ${target}`.trim());
        continue;
      }
      const document = change.textDocument;
      if (isRecord(document) && typeof document.uri === "string" && Array.isArray(change.edits)) add(document.uri, change.edits);
    }
  } else if (isRecord(edit.changes)) {
    for (const [uri, edits] of Object.entries(edit.changes)) if (Array.isArray(edits)) add(uri, edits);
  }
  return { files, unsupported };
}

/** Offset of an LSP position (UTF-16 code units) in `text`; clamps like editors do. */
export function offsetOfPosition(text: string, position: LspPosition): number {
  let offset = 0;
  for (let line = 0; line < position.line; line += 1) {
    const next = text.indexOf("\n", offset);
    if (next < 0) return text.length;
    offset = next + 1;
  }
  const lineEnd = text.indexOf("\n", offset);
  const end = lineEnd < 0 ? text.length : lineEnd;
  return Math.min(offset + position.character, end);
}

/** Applies text edits (non-overlapping, as LSP requires) to `text`; null when they overlap. */
export function applyTextEdits(text: string, edits: readonly LspTextEdit[]): string | null {
  const resolved = edits
    .map((edit, index) => ({ from: offsetOfPosition(text, edit.range.start), to: offsetOfPosition(text, edit.range.end), insert: edit.newText, index }))
    .sort((left, right) => left.from - right.from || left.index - right.index);
  for (let index = 1; index < resolved.length; index += 1) {
    if (resolved[index]!.from < resolved[index - 1]!.to) return null;
  }
  let result = "";
  let cursor = 0;
  for (const edit of resolved) {
    result += text.slice(cursor, edit.from) + edit.insert;
    cursor = edit.to;
  }
  return result + text.slice(cursor);
}

/** A `file://` URI as an absolute path, or null for anything else. */
export function fileUriToPath(uri: string): string | null {
  try {
    const url = new URL(uri);
    return url.protocol === "file:" ? decodeURIComponent(url.pathname) : null;
  } catch {
    return null;
  }
}

/** Like Node's `pathToFileURL(path).href` for an absolute POSIX path. */
export function pathToFileUri(path: string): string {
  const url = new URL("file:///");
  url.pathname = path.replace(/%/gu, "%25");
  return url.href;
}

/** Whether two file URIs name the same path (servers may encode characters differently). */
export function sameFileUri(left: string, right: string): boolean {
  if (left === right) return true;
  const a = fileUriToPath(left);
  return a !== null && a === fileUriToPath(right);
}
