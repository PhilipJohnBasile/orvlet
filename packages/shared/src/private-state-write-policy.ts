// Whether a write may land where it resolves (specs/tool-approvals.md, "Orvlet's private state").
// Pure path logic shared by the agent's permission check and the file system adapter's write path,
// which repeats the check right before writing so a folder swapped for a link in between is caught.
import { isOrvletPrivateStatePath, isOrvletWriteProtectedPath } from "./secret-file-paths.js";

/** Subfolders of a storage root that commands and file tools legitimately write (specs/command-sandbox.md). */
// `cli/eval-worktrees` is where `orvlet eval` puts its copies (`<cli storage>/eval-worktrees`);
// `eval-worktrees` covers a storage folder that is itself the CLI storage.
// Isolated subagent copies use the same two layouts; the rest of `agents` stays protected.
export const ORVLET_STORAGE_WRITABLE_SUBFOLDER_NAMES: readonly string[] = [
  "worktrees",
  "workspace",
  "cli/eval-worktrees",
  "eval-worktrees",
  "cli/agents/workspaces",
  "agents/workspaces",
  "git-checkpoint-index",
];

export interface PrivateStateWriteContext {
  /** Storage roots as configured. */
  storageRoots: readonly string[];
  /** Their real paths (a root may itself be a link). */
  realStorageRoots: readonly string[];
  /** Folders whose private and write-protected files are also matched below them (a custom storage folder). */
  roots?: readonly string[];
  home?: string;
  /**
   * The current task's workspace folder (real path), when known. A write that resolves into another
   * task's folder inside a writable subfolder (another task worktree) is refused.
   */
  currentWorkspace?: string;
}

/** How many levels below each writable subfolder make one task's folder (`worktrees/<repo>/<task>`). */
const UNIT_DEPTH: Record<string, number> = {
  worktrees: 2,
  workspace: 1,
  "cli/eval-worktrees": 2,
  "eval-worktrees": 2,
  // One child owns its project and its separate private Git directory in the same container.
  "cli/agents/workspaces": 1,
  "agents/workspaces": 1,
  "git-checkpoint-index": 1,
};

/** The task folder (`<root>/worktrees/<repo>/<task>`) that contains `path`, when it lies in one. */
export function writableUnitOf(path: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    for (const name of ORVLET_STORAGE_WRITABLE_SUBFOLDER_NAMES) {
      const folder = joinPath(root, name);
      if (!isPathInside(path, folder) || path.length === trimSeparators(folder).length) continue;
      const rest = path.slice(trimSeparators(folder).length + 1).split(/[\\/]+/u);
      const depth = UNIT_DEPTH[name] ?? 1;
      if (rest.length < depth) return undefined;
      return joinPath(folder, rest.slice(0, depth).join("/"));
    }
  }
  return undefined;
}

function trimSeparators(path: string): string {
  return path.replace(/[\\/]+$/u, "");
}

export function isPathInside(path: string, root: string): boolean {
  const lowerPath = path.toLowerCase();
  const lowerRoot = trimSeparators(root.toLowerCase());
  return lowerRoot.length > 0 && (lowerPath === lowerRoot || lowerPath.startsWith(`${lowerRoot}/`) || lowerPath.startsWith(`${lowerRoot}\\`));
}

function joinPath(root: string, name: string): string {
  return `${trimSeparators(root)}/${name}`;
}

/** The writable subfolder (of any root in `roots`) that contains `path`, as an index into the names. */
function writableSubfolderOf(path: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    for (const name of ORVLET_STORAGE_WRITABLE_SUBFOLDER_NAMES) {
      if (isPathInside(path, joinPath(root, name))) return name;
    }
  }
  return undefined;
}

/**
 * The reason a write of `written` (absolute, as the tool named it) that resolves to `real` must be
 * refused, or undefined.
 *
 * - The resolved path is private state or a write-protected setting: refused.
 * - `written` names Orvlet's storage directly, outside the writable subfolders: not refused here (the
 *   usual permission flow asks for files outside the project).
 * - `written` lies in a writable subfolder (a task worktree, the default workspace): it must resolve
 *   into that same subfolder when it resolves into Orvlet's storage at all. A task folder swapped for
 *   a link to the storage root is caught this way.
 * - `written` lies outside Orvlet's storage: it may not resolve into the storage except into a
 *   writable subfolder.
 */
export function privateStateWriteRefusal(written: string, real: string, context: PrivateStateWriteContext): string | undefined {
  const roots = [...(context.roots ?? []), ...context.storageRoots, ...context.realStorageRoots];
  if (isOrvletPrivateStatePath(real, roots) || isOrvletWriteProtectedPath(real, roots, context.home)) {
    return `${real} is Orvlet's private state or a protected setting.`;
  }
  const namedRoots = [...context.storageRoots, ...context.realStorageRoots];
  const realStorage = context.realStorageRoots.find((root) => isPathInside(real, root));
  if (!realStorage) return undefined;
  // Another task's folder: a task may write only into its own worktree.
  const unit = writableUnitOf(real, [realStorage]);
  if (unit && context.currentWorkspace && !isPathInside(context.currentWorkspace, unit)) {
    return `${written} resolves to ${real}, in another task's folder (${unit}).`;
  }
  const namedSubfolder = writableSubfolderOf(written, namedRoots);
  if (namedSubfolder !== undefined) {
    return isPathInside(real, joinPath(realStorage, namedSubfolder))
      ? undefined
      : `${written} resolves to ${real}, outside its own ${namedSubfolder} folder, inside Orvlet's storage.`;
  }
  if (namedRoots.some((root) => isPathInside(written, root))) return undefined;
  return writableSubfolderOf(real, [realStorage]) !== undefined
    ? undefined
    : `${written} reaches Orvlet's storage (${real}) only through a link.`;
}
