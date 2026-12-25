import type { WorkspaceFileEntry } from "@orvlet/shared";
import { isSafeDocumentComparisonSourcePath, type DocumentComparisonRow } from "@orvlet/shared/document-comparison";
import type { FileCodeViewerSource } from "@/lib/codeViewer.js";
import { getPathLeaf, joinFilePath } from "@/lib/path.js";

/** Resolve a successful, explicitly selected source without changing preview ownership. */
export function comparisonSourceTarget(
  row: DocumentComparisonRow,
  selectedFiles: readonly WorkspaceFileEntry[],
  target: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string },
): FileCodeViewerSource | null {
  const path = row.filePath;
  if (row.status !== "done" || !selectedFiles.some(file => file.relativePath === path) ||
      !isSafeDocumentComparisonSourcePath(path)) return null;
  return {
    type: "file", title: getPathLeaf(path), path: joinFilePath(target.workspacePath, path),
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity?.trim() ? { workspaceIdentity: target.workspaceIdentity.trim() } : {}),
    ...(target.remoteSessionId ? { workspaceRemoteSessionId: target.remoteSessionId } : {}),
  };
}
