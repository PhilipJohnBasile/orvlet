// Applies a server's WorkspaceEdit (rename, code action) the way specs/file-editor.md describes:
// the open file (and other files open in an editor with a language server) change in their drafts
// as one undoable change each; files that are not open are written through the Host only after the
// user confirmed, each with the content hash read just before.
import type { LSPClient, WorkspaceMapping } from "@codemirror/lsp-client";
import type { EditorView } from "@codemirror/view";
import { languageFeatureDeps } from "./languageFeatureDeps.js";
import { applyTextEdits, fileUriToPath, planWorkspaceEdit, type LspTextEdit } from "./workspaceEdit.js";

export interface ApplyWorkspaceEditResult {
  changedOpenFiles: number;
  writtenFiles: string[];
  skipped: Array<{ path: string; reason: string }>;
  unsupported: string[];
}

function isInside(root: string, path: string): boolean {
  const normalizedRoot = root.replace(/\/+$/u, "");
  return path.startsWith(`${normalizedRoot}/`) && !path.slice(normalizedRoot.length).split("/").includes("..");
}

function applyToView(target: EditorView, uri: string, edits: readonly LspTextEdit[], mapping: WorkspaceMapping, userEvent: string): boolean {
  const changes = [];
  for (const edit of edits) {
    const from = mapping.mapPosition(uri, edit.range.start);
    const to = mapping.mapPosition(uri, edit.range.end);
    changes.push({ from, to, insert: edit.newText });
  }
  try {
    target.dispatch({ changes, userEvent, scrollIntoView: true });
    return true;
  } catch {
    return false;
  }
}

export async function applyWorkspaceEdit(
  view: EditorView,
  client: LSPClient,
  mapping: WorkspaceMapping,
  edit: unknown,
  options: { title: string; userEvent: string },
): Promise<ApplyWorkspaceEditResult> {
  const deps = view.state.facet(languageFeatureDeps);
  const plan = planWorkspaceEdit(edit);
  const result: ApplyWorkspaceEditResult = { changedOpenFiles: 0, writtenFiles: [], skipped: [], unsupported: plan.unsupported };
  const onDisk: Array<{ path: string; edits: LspTextEdit[] }> = [];
  for (const [uri, edits] of plan.files) {
    const open = client.workspace.getFile(uri);
    const target = open?.getView(view) ?? null;
    if (open && target) {
      if (applyToView(target, open.uri, edits, mapping, options.userEvent)) result.changedOpenFiles += 1;
      else result.skipped.push({ path: fileUriToPath(uri) ?? uri, reason: "the edit no longer fits the file" });
      continue;
    }
    const path = fileUriToPath(uri);
    if (!path || !deps || !isInside(deps.workspacePath, path)) {
      result.skipped.push({ path: path ?? uri, reason: "outside the project" });
      continue;
    }
    if (deps.hasUnsavedDraft(path)) {
      result.skipped.push({ path, reason: "it has unsaved changes in another editor" });
      continue;
    }
    onDisk.push({ path, edits });
  }
  if ((onDisk.length > 0 || plan.unsupported.length > 0) && deps) {
    const confirmed =
      onDisk.length === 0 ||
      (await deps.confirmOtherFiles({ title: options.title, files: onDisk.map((entry) => entry.path), unsupported: plan.unsupported }));
    if (!confirmed) {
      for (const entry of onDisk) result.skipped.push({ path: entry.path, reason: "not applied" });
      return result;
    }
    for (const entry of onDisk) {
      const read = await deps.readFile(entry.path);
      if ("error" in read) {
        result.skipped.push({ path: entry.path, reason: read.error });
        continue;
      }
      const next = applyTextEdits(read.content, entry.edits);
      if (next === null) {
        result.skipped.push({ path: entry.path, reason: "the server's edits overlap" });
        continue;
      }
      const outcome = await deps.writeFile(entry.path, next, read.sha256);
      if (outcome === "saved") result.writtenFiles.push(entry.path);
      else result.skipped.push({ path: entry.path, reason: outcome === "conflict" ? "it changed on disk meanwhile" : "it could not be written" });
    }
  }
  return result;
}

/** One status line for the editor after an edit was applied. */
export function describeWorkspaceEditResult(label: string, result: ApplyWorkspaceEditResult, workspacePath: string): string {
  const relative = (path: string) => (path.startsWith(`${workspacePath}/`) ? path.slice(workspacePath.length + 1) : path);
  const parts: string[] = [];
  if (result.writtenFiles.length > 0) {
    parts.push(`${label} also changed ${result.writtenFiles.length} other ${result.writtenFiles.length === 1 ? "file" : "files"}`);
  }
  if (result.skipped.length > 0) {
    parts.push(`skipped ${result.skipped.map((entry) => `${relative(entry.path)} (${entry.reason})`).join(", ")}`);
  }
  if (result.unsupported.length > 0) parts.push(`not performed: ${result.unsupported.join(", ")}`);
  return parts.length > 0 ? `${parts.join("; ")}.` : "";
}

