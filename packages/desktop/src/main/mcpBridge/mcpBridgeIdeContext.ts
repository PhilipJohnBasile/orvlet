// Main's guard on what an IDE companion shares (specs/ide-companion.md, "What is shared"): shared
// selection text must come from an existing regular file whose real path stays inside the real
// workspace folder, is not a file that may contain secrets, and has a single hard link. Paths without
// content (the active file, open files) are relative by schema and are not read. Electron-free.
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import type { IdeContext } from "@orvlet/shared/ide-context";
import type { McpBridgeResult } from "@orvlet/shared/mcp-bridge";
import { mcpBridgeError } from "@orvlet/shared/mcp-bridge";
import { hardLinkMayExposeSecret, isSecretFilePath } from "@orvlet/shared/secret-file-paths";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

function refuse(message: string): never {
  throw new McpBridgeRequestError(mcpBridgeError("refused", message));
}

function isInside(root: string, candidate: string): boolean {
  if (candidate === root) return false;
  const base = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(base);
}

/** Resolves when the context may be delivered; rejects with `refused` or `not_found` otherwise. */
export async function guardIdeContext(workspace: string, context: IdeContext): Promise<IdeContext> {
  let realWorkspace: string;
  try {
    realWorkspace = await realpath(workspace);
    if (!(await stat(realWorkspace)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new McpBridgeRequestError(mcpBridgeError("not_found", "This folder does not exist on this Mac."));
  }
  const selection = context.selection;
  const sharesDiagnostics = (context.diagnostics?.length ?? 0) > 0;
  const path = selection?.path ?? (sharesDiagnostics ? context.activeFile : undefined);
  if (!path) return context;
  const label = selection ? "selected file" : "diagnostic file";
  if (isSecretFilePath(path)) {
    refuse(`The ${label} may contain secrets. Its content was not shared.`);
  }
  let realFile: string;
  try {
    realFile = await realpath(resolve(realWorkspace, path));
  } catch {
    refuse(`The ${label} is not saved in the workspace folder. Its content was not shared.`);
  }
  if (!isInside(realWorkspace, realFile)) {
    refuse(`The ${label} is outside the workspace folder. Its content was not shared.`);
  }
  if (isSecretFilePath(realFile) || isSecretFilePath(relative(realWorkspace, realFile))) {
    refuse(`The ${label} may contain secrets. Its content was not shared.`);
  }
  const info = await stat(realFile).catch(() => null);
  if (!info?.isFile()) refuse(`The ${label} is not a regular file. Its content was not shared.`);
  if (hardLinkMayExposeSecret(realFile, { isFile: true, linkCount: info.nlink })) {
    refuse(`The ${label} has more than one name (a hard link), so it may contain secrets. Its content was not shared.`);
  }
  return context;
}

/** Rechecks task-diff paths before recorded patch text is returned to an IDE companion. */
export async function guardIdeTaskDiff(
  workspace: string,
  diff: McpBridgeResult<"tasks.diff">,
): Promise<McpBridgeResult<"tasks.diff">> {
  let realWorkspace: string;
  try {
    realWorkspace = await realpath(workspace);
    if (!(await stat(realWorkspace)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new McpBridgeRequestError(mcpBridgeError("not_found", "This folder does not exist on this Mac."));
  }

  for (const file of diff.files) {
    if (isSecretFilePath(file.path)) {
      refuse("The task diff contains a file that may contain secrets. No diff was shared.");
    }
    const candidate = resolve(realWorkspace, file.path);
    let parent = dirname(candidate);
    while (parent !== realWorkspace) {
      const realParent = await realpath(parent).catch(() => null);
      if (realParent) {
        if (!isInside(realWorkspace, realParent)) {
          refuse("The task diff contains a path outside the workspace folder. No diff was shared.");
        }
        break;
      }
      const next = dirname(parent);
      if (next === parent || (next !== realWorkspace && !isInside(realWorkspace, next))) {
        refuse("The task diff contains an unresolved parent path. No diff was shared.");
      }
      parent = next;
    }
    // A deleted file has no current inode; its closest existing parent is still checked above.
    // An existing dangling symlink has an inode but no safe target, so refuse it.
    const entry = await lstat(candidate).catch(() => null);
    if (!entry) continue;
    const realFile = await realpath(candidate).catch(() =>
      refuse("The task diff contains an unresolved file path. No diff was shared."),
    );
    if (!isInside(realWorkspace, realFile)) {
      refuse("The task diff contains a file outside the workspace folder. No diff was shared.");
    }
    if (isSecretFilePath(realFile) || isSecretFilePath(relative(realWorkspace, realFile))) {
      refuse("The task diff contains a file that may contain secrets. No diff was shared.");
    }
    const info = await stat(realFile).catch(() => null);
    if (!info?.isFile()) refuse("The task diff contains a non-file path. No diff was shared.");
    if (hardLinkMayExposeSecret(realFile, { isFile: true, linkCount: info.nlink })) {
      refuse("The task diff contains a file with more than one name. No diff was shared.");
    }
  }
  return diff;
}
