import {
  copyFile,
  lstat,
  mkdtemp,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  isAbsolute,
  join,
  resolve,
} from "node:path";
import {
  SNAPSHOT_MAX_FILE_BYTES,
  SNAPSHOT_MAX_UNTRACKED_FILES,
  SNAPSHOT_MAX_UNTRACKED_BYTES,
  SNAPSHOT_MAX_UNCAPTURED_LISTED,
  UNCAPTURED_TRAILER,
  type WorkspaceSnapshot,
  type WorkspaceSnapshotChange,
  WorkspaceSnapshotRefusedError,
} from "./workspace-snapshot-contracts.js";
import {
  git,
  gitOk,
  attributeEnv,
  refuseExecutingConfig,
  gitWorkTreeRoot,
  userIgnoreConfig,
} from "./workspace-snapshot-git.js";
import { hardLinkMayExposeSecret } from "@orvlet/shared/secret-file-paths";
import { looksLikeCredentialFile } from "./workspace-snapshot-credentials.js";
import { scopePathspec, resolveScope } from "./workspace-snapshot-paths.js";

export async function readUncapturedPaths(root: string, commit: string): Promise<string[] | null> {
  const body = await git(root, ["cat-file", "commit", commit]);
  if (body.code !== 0) return null;
  const line = body.stdout.split("\n").find((text) => text.startsWith(UNCAPTURED_TRAILER));
  if (!line) return null;
  try {
    const record = JSON.parse(Buffer.from(line.slice(UNCAPTURED_TRAILER.length), "base64").toString("utf8")) as {
      complete?: unknown;
      paths?: unknown;
    };
    if (record.complete !== true || !Array.isArray(record.paths)) return null;
    return record.paths.filter((path): path is string => typeof path === "string");
  } catch {
    return null;
  }
}

const SNAPSHOT_IDENTITY: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "Orvlet",
  GIT_AUTHOR_EMAIL: "snapshot@orvlet.invalid",
  GIT_COMMITTER_NAME: "Orvlet",
  GIT_COMMITTER_EMAIL: "snapshot@orvlet.invalid",
};

interface CapturedTree {
  tree: string;
  root: string;
  scope: string;
  skippedFiles: string[];
  /** Untracked files left out because their names say they hold credentials. */
  skippedCredentialFiles: string[];
  /** The trailer body listing what exists but is not in the tree. */
  uncapturedRecord: { complete: boolean; paths: string[] };
}

function megabytes(bytes: number): string {
  const value = bytes / 1048576;
  return value < 10 ? value.toFixed(1) : String(Math.round(value));
}

/**
 * Records the files of `folder` (tracked changes and untracked, not ignored files within the budget)
 * as a tree object through a private temporary index. HEAD, the real index, the reflog and every ref
 * stay untouched. Returns null when the folder is not in a Git work tree.
 */
export interface CaptureOptions {
  /** Where new objects go (Git step checkpoints use Orvlet's own store); the user's repository by default. */
  objectEnv?: (root: string) => Promise<NodeJS.ProcessEnv>;
  /**
   * Refuse (throw `WorkspaceSnapshotRefusedError`) when the changed tracked files plus the untracked files
   * to add exceed this many bytes, before any object is written.
   */
  maxNewBytes?: number;
}

export async function captureWorkspaceTree(folder: string, options: CaptureOptions = {}): Promise<CapturedTree | null> {
  const root = await gitWorkTreeRoot(folder);
  if (!root) return null;
  const scope = await resolveScope(root, folder);
  if (scope === null) return null;
  await refuseExecutingConfig(root);
  const attributes = await attributeEnv(root);
  // The user's global ignore file: these calls do not read global configuration themselves.
  const ignoreConfig = await userIgnoreConfig(root);
  const objectEnv = options.objectEnv ? await options.objectEnv(root) : {};
  const pathspec = scopePathspec(scope);
  const temp = await mkdtemp(join(tmpdir(), "orvlet-snapshot-"));
  try {
    const index = join(temp, "index");
    const indexPath = (await gitOk(root, ["rev-parse", "--git-path", "index"])).trim();
    const realIndex = isAbsolute(indexPath) ? indexPath : resolve(root, indexPath);
    // The copy keeps the index's timestamps: Git's racy-entry check compares file times with the
    // index's own time, and a fresh time would hide a same-size edit made in the same second.
    const copied = await copyFile(realIndex, index).then(
      () => true,
      () => false,
    );
    if (copied) {
      const times = await stat(realIndex);
      await utimes(index, times.atime, times.mtime);
    }
    const env = { GIT_INDEX_FILE: index, ...SNAPSHOT_IDENTITY, ...attributes, ...objectEnv };
    // `add -u` fails when nothing in the project is tracked (a fresh repository, only untracked
    // files, everything removed from the index): then there is nothing to update.
    const tracked = await gitOk(root, ["ls-files", "-z", "--", pathspec], env);
    // Changed tracked files (stat-based, so an upper bound of what `add -u` hashes).
    const changedTracked = options.maxNewBytes === undefined || tracked === ""
      ? []
      : (await gitOk(root, ["diff-files", "--name-only", "-z", "--", pathspec], env)).split("\0").filter(Boolean);

    const untracked = (await gitOk(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", pathspec], undefined, ignoreConfig))
      .split("\0")
      .filter(Boolean);
    const included: string[] = [];
    const skippedFiles: string[] = [];
    const skippedCredentialFiles: string[] = [];
    let total = 0;
    for (const path of untracked) {
      // A second line of defence behind the ignore rules: never store a credential-looking file.
      if (looksLikeCredentialFile(path)) {
        skippedCredentialFiles.push(path);
        continue;
      }
      // A folder listed with a trailing slash is a nested repository; Git does not add it either.
      if (path.endsWith("/")) {
        skippedFiles.push(path);
        continue;
      }
      const info = await lstat(join(root, path)).catch(() => null);
      if (info && hardLinkMayExposeSecret(path, { isFile: info.isFile(), linkCount: info.nlink })) {
        skippedCredentialFiles.push(path);
        continue;
      }
      const size = info?.isFile() ? info.size : 0;
      if (
        !info ||
        size > SNAPSHOT_MAX_FILE_BYTES ||
        included.length >= SNAPSHOT_MAX_UNTRACKED_FILES ||
        total + size > SNAPSHOT_MAX_UNTRACKED_BYTES
      ) {
        skippedFiles.push(path);
        continue;
      }
      total += size;
      included.push(path);
    }
    if (options.objectEnv && tracked.split("\0").some(looksLikeCredentialFile)) {
      throw new WorkspaceSnapshotRefusedError("A tracked file may contain credentials. No Git checkpoint was taken.");
    }
    if (options.maxNewBytes !== undefined) {
      let pending = total;
      for (const path of changedTracked) {
        const info = await lstat(join(root, path)).catch(() => null);
        if (info && hardLinkMayExposeSecret(path, { isFile: info.isFile(), linkCount: info.nlink })) {
          throw new WorkspaceSnapshotRefusedError("A tracked file has multiple hard links. No Git checkpoint was taken.");
        }
        pending += info?.isFile() ? info.size : 0;
      }
      if (pending > options.maxNewBytes) {
        throw new WorkspaceSnapshotRefusedError(
          `No checkpoint was taken: ${megabytes(pending)} MB of changed and untracked files, over the ${megabytes(options.maxNewBytes)} MB limit.`,
        );
      }
    }
    if (tracked !== "") await gitOk(root, ["add", "-u", "--", pathspec], env);
    if (included.length > 0) {
      const list = join(temp, "paths");
      await writeFile(list, `${included.join("\0")}\0`);
      await gitOk(root, ["add", "--pathspec-from-file", list, "--pathspec-file-nul"], { ...env, GIT_LITERAL_PATHSPECS: "1" }, ignoreConfig);
    }
    // What exists but is not in the snapshot (ignored, or skipped above): a later restore must not
    // delete these as if they had been absent. Folders of ignored files are listed as one entry.
    const ignored = (
      await gitOk(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", pathspec], undefined, ignoreConfig)
    )
      .split("\0")
      .filter(Boolean);
    const uncaptured = [...ignored, ...skippedCredentialFiles, ...skippedFiles];
    const record = {
      complete: uncaptured.length <= SNAPSHOT_MAX_UNCAPTURED_LISTED,
      paths: uncaptured.slice(0, SNAPSHOT_MAX_UNCAPTURED_LISTED),
    };
    const tree = (await gitOk(root, ["write-tree"], env)).trim();
    return { tree, root, scope, skippedFiles, skippedCredentialFiles, uncapturedRecord: record };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/**
 * Records the files of `folder` as a commit object (a tree plus the uncaptured-paths trailer).
 * Paths outside `folder` keep their state from the user's index and are never compared or
 * restored. Returns null when the folder is not in a Git work tree.
 */
export async function captureWorkspaceSnapshot(
  folder: string,
  label = "Orvlet snapshot",
  options: CaptureOptions = {},
): Promise<WorkspaceSnapshot | null> {
  const captured = await captureWorkspaceTree(folder, options);
  if (!captured) return null;
  const { tree, root, scope, skippedFiles, skippedCredentialFiles, uncapturedRecord: record } = captured;
  const message = `${label}\n\n${UNCAPTURED_TRAILER}${Buffer.from(JSON.stringify(record)).toString("base64")}\n`;
  const head = await git(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  const parent = head.code === 0 && head.stdout.trim() ? ["-p", head.stdout.trim()] : [];
  const objectEnv = options.objectEnv ? await options.objectEnv(root) : {};
  const commit = (await gitOk(root, ["commit-tree", tree, ...parent, "-m", message], { ...SNAPSHOT_IDENTITY, ...objectEnv })).trim();
  return { commit, root, scope, skippedFiles, skippedCredentialFiles };
}

/** What changed from snapshot `from` to snapshot `to`, under the project scope only. */
export async function diffWorkspaceSnapshots(
  root: string,
  from: string,
  to: string,
  scope: string,
  env?: NodeJS.ProcessEnv,
): Promise<WorkspaceSnapshotChange[]> {
  const output = await gitOk(root, [
    "diff",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--ignore-submodules=none",
    "-z",
    from,
    to,
    "--",
    scopePathspec(scope),
  ], env);
  const parts = output.split("\0").filter((part) => part !== "");
  const changes: WorkspaceSnapshotChange[] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    // ":<old mode> <new mode> <old id> <new id> <status>"
    const [oldMode, newMode, , , status] = parts[index]!.replace(/^:/u, "").split(" ");
    const path = parts[index + 1]!;
    // Submodules (mode 160000) are not snapshotted or restored: their changes are not reported.
    if (oldMode === "160000" || newMode === "160000") continue;
    const code = (status ?? "M").charAt(0);
    changes.push({ path, status: code === "A" ? "added" : code === "D" ? "deleted" : "modified" });
  }
  return changes;
}

export interface WorkspaceTreeLineChange extends WorkspaceSnapshotChange {
  additions: number;
  deletions: number;
  binary: boolean;
}

/** `diffWorkspaceSnapshots` for two trees (or commits), with the added and removed line counts. */
export async function diffWorkspaceTreesWithCounts(
  root: string,
  from: string,
  to: string,
  scope: string,
): Promise<WorkspaceTreeLineChange[]> {
  const changes = await diffWorkspaceSnapshots(root, from, to, scope);
  if (changes.length === 0) return [];
  const numstat = await gitOk(root, [
    "diff",
    "--numstat",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    "-z",
    from,
    to,
    "--",
    scopePathspec(scope),
  ]);
  const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  for (const record of numstat.split("\0").filter((part) => part !== "")) {
    const [added = "", removed = "", ...rest] = record.split("\t");
    const binary = added === "-" || removed === "-";
    counts.set(rest.join("\t"), { additions: binary ? 0 : Number(added) || 0, deletions: binary ? 0 : Number(removed) || 0, binary });
  }
  return changes.map((change) => ({ ...change, ...(counts.get(change.path) ?? { additions: 0, deletions: 0, binary: false }) }));
}

/** The worktree's HEAD commit, or null when there is none (row 3046). */
export async function readHeadCommit(root: string): Promise<string | null> {
  const result = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const commit = result.stdout.trim();
  return result.code === 0 && /^[0-9a-f]{40,64}$/u.test(commit) ? commit : null;
}

async function readTreeEntries(root: string, treeish: string, scope: string): Promise<Map<string, string>> {
  const output = await gitOk(root, ["ls-tree", "-r", "-z", treeish, "--", scopePathspec(scope)]);
  const entries = new Map<string, string>();
  for (const record of output.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    // "<mode> <type> <object>" then the path.
    entries.set(record.slice(tab + 1), record.slice(0, tab));
  }
  return entries;
}

/**
 * Drops changes that only came from HEAD moving during the turn (row 3046): the path was clean
 * against the old HEAD in the start tree and is clean against the new HEAD in the end tree.
 */
export async function excludeHeadMovementChanges<T extends { path: string }>(
  root: string,
  scope: string,
  input: { startTree: string; endTree: string; startHead: string; endHead: string; changes: readonly T[] },
): Promise<T[]> {
  if (input.changes.length === 0) return [...input.changes];
  const [startTree, endTree, startHead, endHead] = await Promise.all([
    readTreeEntries(root, input.startTree, scope),
    readTreeEntries(root, input.endTree, scope),
    readTreeEntries(root, `${input.startHead}^{tree}`, scope),
    readTreeEntries(root, `${input.endHead}^{tree}`, scope),
  ]);
  return input.changes.filter(
    (change) =>
      !(startTree.get(change.path) === startHead.get(change.path) && endTree.get(change.path) === endHead.get(change.path)),
  );
}

/** The unified diff hunks of one path between two trees (no context lines beyond 3). Empty for binary files. */
export async function diffWorkspaceTreePatch(root: string, from: string, to: string, path: string): Promise<string> {
  return gitOk(root, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "-U3",
    from,
    to,
    "--",
    `:(top,literal)${path}`,
  ]);
}
