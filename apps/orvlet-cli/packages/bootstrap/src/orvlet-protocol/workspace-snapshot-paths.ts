import {
  lstat,
  readdir,
  realpath,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  sep,
} from "node:path";
import { SNAPSHOT_MAX_FILE_BYTES, WorkspaceRestoreRefusedError } from "./workspace-snapshot-contracts.js";
import { git, gitOk } from "./workspace-snapshot-git.js";

export function scopePathspec(scope: string): string {
  return scope ? `:(top,literal)${scope}` : ":(top)";
}

export async function resolveScope(root: string, folder: string): Promise<string | null> {
  const [realRoot, realFolder] = await Promise.all([realpath(root), realpath(folder)]);
  const rel = relative(realRoot, realFolder);
  if (rel === "..") return null;
  if (rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

/** The work tree's top folder, or null when the folder is not inside a Git work tree. */

function isInsideOrSame(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The real path of the nearest existing folder above `path` (links resolved). */
async function realParent(path: string): Promise<string | null> {
  let folder = dirname(path);
  for (;;) {
    try {
      return await realpath(folder);
    } catch {
      const up = dirname(folder);
      if (up === folder) return null;
      folder = up;
    }
  }
}

/** Whether the regular file at `path` already has the content the snapshot holds for it. */
export async function sameContent(root: string, commit: string, path: string): Promise<boolean> {
  const info = await lstat(join(root, path)).catch(() => null);
  if (!info?.isFile() || info.size > SNAPSHOT_MAX_FILE_BYTES) return false;
  const [expected, actual] = await Promise.all([
    git(root, ["rev-parse", "--verify", "-q", `${commit}:${path}`], { GIT_LITERAL_PATHSPECS: "1" }),
    git(root, ["hash-object", "--no-filters", "--", path]),
  ]);
  return expected.code === 0 && actual.code === 0 && expected.stdout.trim() === actual.stdout.trim() && expected.stdout.trim() !== "";
}

/** Every path the snapshot holds under the project scope. */
export async function snapshotPaths(root: string, commit: string, scope: string): Promise<Set<string>> {
  const output = await gitOk(root, ["ls-tree", "-r", "-z", "--name-only", commit, ...(scope ? ["--", scope] : [])], {
    GIT_LITERAL_PATHSPECS: "1",
  });
  return new Set(output.split("\0").filter(Boolean));
}

type PathCheck =
  | { kind: "outside" }
  | { kind: "uncaptured"; path: string }
  | { kind: "variant"; path: string }
  | null;

/** Names that a case- or Unicode-normalization-insensitive file system treats as the same. */
export const foldName = (name: string) => name.normalize("NFC").toLowerCase();

/** The exact names in a folder, read once per check. */
type FolderNames = Map<string, Promise<string[] | null>>;
function namesIn(folder: string, cache: FolderNames): Promise<string[] | null> {
  let names = cache.get(folder);
  if (!names) {
    names = readdir(folder).catch(() => null);
    cache.set(folder, names);
  }
  return names;
}

/**
 * Whether writing or deleting `relPath` (relative to the work tree top) is safe: the real path of
 * its nearest existing folder must be inside the project folder; every existing part of the path
 * must exist under exactly that name (not only as a name differing in letter case or Unicode form,
 * which a case- or normalization-insensitive file system would match); and anything Git would
 * replace on the way (an existing file or link where a folder is needed, or the path itself) must be
 * held by the undo snapshot, so Undo can bring it back.
 */
async function checkRestorePath(
  root: string,
  project: string,
  scope: string,
  relPath: string,
  captured: ReadonlySet<string>,
  folders: FolderNames,
): Promise<PathCheck> {
  const parent = await realParent(join(root, relPath));
  if (!parent || !isInsideOrSame(parent, project)) return { kind: "outside" };
  const parts = relPath.split("/");
  const first = scope ? scope.split("/").length : 0;
  for (let index = first; index < parts.length; index += 1) {
    const prefix = parts.slice(0, index + 1).join("/");
    const names = await namesIn(join(root, ...parts.slice(0, index)), folders);
    const name = parts[index]!;
    const exact = names?.includes(name) ?? false;
    const variant = names?.some((other) => other !== name && foldName(other) === foldName(name)) ?? false;
    if (variant) return { kind: "variant", path: prefix };
    if (!exact) return null;
    const info = await lstat(join(root, prefix)).catch(() => null);
    if (!info) return null;
    const last = index === parts.length - 1;
    if (!last && info.isDirectory()) continue;
    if (!captured.has(prefix)) return { kind: "uncaptured", path: prefix };
    return null;
  }
  return null;
}

const listPaths = (paths: readonly string[]) => `${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ", …" : ""}`;

export async function checkAllPaths(
  root: string,
  project: string,
  scope: string,
  paths: readonly string[],
  captured: ReadonlySet<string>,
  known: ReadonlySet<string> = captured,
): Promise<void> {
  const outside: string[] = [];
  const uncaptured = new Set<string>();
  const variants = new Set<string>();
  const folders: FolderNames = new Map();
  // Two paths of the change set that differ only in letter case or Unicode form are one file on
  // this Mac: restoring one would delete or overwrite the other.
  const byFold = new Map<string, string>();
  const foldPath = (path: string) => path.split("/").map(foldName).join("/");
  // Every path either snapshot holds, by folded name: a changed path that is also known under
  // another spelling is the same file on this Mac.
  const knownByFold = new Map<string, Set<string>>();
  for (const path of known) {
    const fold = foldPath(path);
    const set = knownByFold.get(fold) ?? new Set<string>();
    set.add(path);
    knownByFold.set(fold, set);
  }
  for (const path of paths) {
    if ([...(knownByFold.get(foldPath(path)) ?? [])].some((other) => other !== path)) variants.add(path);
    const fold = foldPath(path);
    const seen = byFold.get(fold);
    if (seen !== undefined && seen !== path) {
      variants.add(seen);
      variants.add(path);
    }
    byFold.set(fold, path);
    const check = await checkRestorePath(root, project, scope, path, captured, folders);
    if (check?.kind === "outside") outside.push(path);
    else if (check?.kind === "uncaptured") uncaptured.add(check.path);
    else if (check?.kind === "variant") variants.add(check.path);
  }
  if (outside.length > 0) {
    throw new WorkspaceRestoreRefusedError(
      `Nothing was restored: these paths lead outside the project folder through a link: ${listPaths(outside)}`,
    );
  }
  if (variants.size > 0) {
    throw new WorkspaceRestoreRefusedError(
      `Nothing was restored: these names differ from files on disk only in letter case or Unicode form, so restoring could delete or overwrite the wrong file: ${listPaths([...variants])}`,
    );
  }
  if (uncaptured.size > 0) {
    throw new WorkspaceRestoreRefusedError(
      `Nothing was restored: these files exist now but could not be saved first (too large, ignored or a nested repository), and restoring would replace them: ${listPaths([...uncaptured])}`,
    );
  }
}

/**
 * Plans putting the project folder back to snapshot `target`: the current files are snapshotted
 * (the undo point) and every path that would be written or deleted is checked. Nothing is written.
 * Refused when the repository names programs Git would run, when the project folder moved in the
 * repository, when a path would lead outside the project folder's real path through a link, or when
 * restoring would replace anything the undo point does not hold.
 */
