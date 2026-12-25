// What the companion shares, computed from a plain description of the editor (specs/ide-companion.md,
// "What is shared"). Pure and VS Code-free, so it is tested with plain objects: only `file:`
// documents inside a `file:` workspace folder of a trusted workspace, paths relative to that
// folder, no selection text from a file that may contain secrets, text cut at the limit.
import { posix } from "node:path";
import {
  IDE_CONTEXT_MAX_OPEN_FILES,
  IDE_CONTEXT_MAX_SELECTION_CHARS,
  ideContextSchema,
  isIdeRelativePath,
  type IdeContext,
} from "@orvlet/shared/ide-context";
import { isSecretFilePath } from "@orvlet/shared/secret-file-paths";
import { snapshotEditorDiagnostics, type EditorDiagnosticInput } from "./editorDiagnostics.js";

export interface EditorDocument {
  scheme: string;
  /** Absolute file system path (`Uri.fsPath`). */
  fsPath: string;
  untitled?: boolean;
}

export interface EditorState {
  trusted: boolean;
  active?: EditorDocument & {
    /** The workspace folder that contains the document, if any. */
    folder?: { scheme: string; fsPath: string };
    /** The primary selection, 1-based inclusive lines; absent when empty. */
    selection?: { startLine: number; endLine: number; text: string };
    /** Diagnostics from the active document only. */
    diagnostics?: readonly EditorDiagnosticInput[];
  };
  /** Documents of the open text tabs, in tab order. */
  openTabs: EditorDocument[];
}

export type EditorContextResult =
  | { ok: true; workspace: string; context: IdeContext; secretSkipped: boolean }
  | { ok: false; reason: "untrusted" | "no_editor" | "not_in_folder" };

function normalizeFolder(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/** The document's path relative to the folder, or null when it is not a safe path inside it. */
export function relativeToFolder(folder: string, file: string): string | null {
  const relative = posix.relative(folder, file);
  if (!relative || relative.startsWith("../") || relative === ".." || posix.isAbsolute(relative)) return null;
  return isIdeRelativePath(relative) ? relative : null;
}

export function buildEditorContext(state: EditorState, app: string): EditorContextResult {
  if (!state.trusted) return { ok: false, reason: "untrusted" };
  const active = state.active;
  if (!active || active.untitled || active.scheme !== "file") return { ok: false, reason: "no_editor" };
  if (!active.folder || active.folder.scheme !== "file") return { ok: false, reason: "not_in_folder" };
  const workspace = normalizeFolder(active.folder.fsPath);
  const activeFile = relativeToFolder(workspace, active.fsPath);
  if (!workspace.startsWith("/") || !activeFile) return { ok: false, reason: "not_in_folder" };

  const openFiles: string[] = [];
  for (const tab of state.openTabs) {
    if (openFiles.length >= IDE_CONTEXT_MAX_OPEN_FILES) break;
    if (tab.scheme !== "file" || tab.untitled) continue;
    const path = relativeToFolder(workspace, tab.fsPath);
    if (path && !openFiles.includes(path)) openFiles.push(path);
  }

  let secretSkipped = false;
  let selection: IdeContext["selection"];
  const secretFile = isSecretFilePath(activeFile) || isSecretFilePath(active.fsPath);
  if (active.selection && active.selection.text.length > 0) {
    if (secretFile) {
      secretSkipped = true;
    } else {
      const truncated = active.selection.text.length > IDE_CONTEXT_MAX_SELECTION_CHARS;
      selection = {
        path: activeFile,
        startLine: active.selection.startLine,
        endLine: Math.max(active.selection.startLine, active.selection.endLine),
        text: truncated ? active.selection.text.slice(0, IDE_CONTEXT_MAX_SELECTION_CHARS) : active.selection.text,
        ...(truncated ? { truncated: true } : {}),
      };
    }
  }

  let diagnostics: IdeContext["diagnostics"];
  let diagnosticsOmitted: number | undefined;
  if (active.diagnostics?.length && secretFile) {
    secretSkipped = true;
  } else if (active.diagnostics?.length) {
    const snapshot = snapshotEditorDiagnostics(active.diagnostics);
    if (snapshot.diagnostics.length) diagnostics = snapshot.diagnostics;
    if (snapshot.omitted > 0) diagnosticsOmitted = snapshot.omitted;
  }

  const context = ideContextSchema.parse({
    app: app.trim().slice(0, 60) || "VS Code",
    activeFile,
    ...(selection ? { selection } : {}),
    openFiles,
    ...(diagnostics ? { diagnostics } : {}),
    ...(diagnosticsOmitted ? { diagnosticsOmitted } : {}),
  });
  return { ok: true, workspace, context, secretSkipped };
}
