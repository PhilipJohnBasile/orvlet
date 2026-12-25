// Element snapshots for element feedback (specs/element-feedback.md, "Host operations"): reads one
// local file inside the workspace and extracts its elements with the shared snapshot builder. Only
// files inside the workspace are read; nothing is written.
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, sep } from "node:path";
import {
  ELEMENT_FEEDBACK_FILE_MAX_BYTES,
  ELEMENT_FEEDBACK_UNSUPPORTED_MESSAGE,
  elementDocumentKindForPath,
  type ElementSnapshot,
} from "@orvlet/shared";
import { ElementSnapshotError, buildElementSnapshot, imageSize } from "@orvlet/shared/element-snapshot";

export { ElementSnapshotError, imageSize };

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * Resolves `path` to a real file inside `workspacePath`. Throws ElementSnapshotError for a path
 * outside the workspace (also through a symlink), a missing file or one over the size limit.
 */
export async function resolveWorkspaceFile(workspacePath: string, path: string): Promise<string> {
  if (typeof workspacePath !== "string" || !isAbsolute(workspacePath)) throw new ElementSnapshotError("The workspace path must be absolute.");
  if (typeof path !== "string" || !isAbsolute(path)) throw new ElementSnapshotError("The file path must be absolute.");
  const root = await realpath(workspacePath).catch(() => {
    throw new ElementSnapshotError("The workspace folder cannot be found.");
  });
  const real = await realpath(path).catch(() => {
    throw new ElementSnapshotError("The file cannot be found.");
  });
  if (!inside(root, real)) throw new ElementSnapshotError("The file is outside the workspace.");
  const info = await stat(real);
  if (!info.isFile()) throw new ElementSnapshotError("The path is not a file.");
  if (info.size > ELEMENT_FEEDBACK_FILE_MAX_BYTES) throw new ElementSnapshotError("The file is larger than 20 MiB.");
  return real;
}

/** The element snapshot of `path` (which must be inside `workspacePath`). */
export async function readElementSnapshot(workspacePath: string, path: string): Promise<ElementSnapshot> {
  const kind = elementDocumentKindForPath(path);
  if (!kind) throw new ElementSnapshotError(ELEMENT_FEEDBACK_UNSUPPORTED_MESSAGE);
  const real = await resolveWorkspaceFile(workspacePath, path);
  return buildElementSnapshot(path, kind, await readFile(real));
}
