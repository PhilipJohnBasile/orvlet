// "Open with > New tab" on a diff line (specs/native-desktop-edges.md, "Diff viewer"; ledger row 1786):
// the app tab that shows the whole file at the line. Pure.
import type { FileCodeViewerSource } from "@/lib/codeViewer.js";

export function buildDiffLineTabSource(input: {
  /** The file's absolute path. */
  path: string;
  /** The path shown to the user, relative to the project. */
  relativePath: string;
  line: number;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  now?: number;
}): FileCodeViewerSource {
  const line = Math.max(1, Math.trunc(input.line));
  return {
    type: "file",
    title: input.relativePath.split("/").pop() ?? input.relativePath,
    path: input.path,
    line,
    // Each request has its own id, so choosing the same line again scrolls again.
    lineRequestId: `${input.path}:${line}:${input.now ?? Date.now()}`,
    workspacePath: input.workspacePath,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
    ...(input.workspaceRemoteSessionId ? { workspaceRemoteSessionId: input.workspaceRemoteSessionId } : {}),
  };
}
