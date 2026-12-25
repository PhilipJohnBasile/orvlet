// Retry from a Git step checkpoint (row 3408, specs/trajectory-time-travel-row3408.md, "Retry from a Git
// checkpoint"). The new worktree starts at the checkpoint's HEAD; this writes the checkpoint's tree into
// the new worktree's files only. The index stays at that HEAD, so the changes show as uncommitted, as
// they were. The source checkout is only read (the checkpoint commit is checked to exist there).
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isSecretFilePath } from "@orvlet/shared/secret-file-paths";
import { readFile, realpath, lstat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { GitWorktreeCheckpointRestoreResult } from "@orvlet/shared";
import { getGitNullDevicePath } from "./config.js";
import type { WorktreeGitRunner } from "./worktreeCarry.js";

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const EMPTY_TREE: Record<string, string> = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

export class WorktreeCheckpointRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeCheckpointRefusal";
  }
}

/**
 * Git's environment for reading a checkpoint kept in Orvlet's own store (row 3408): the store's objects
 * as an alternate, for one call. The store must be one Orvlet made for this very repository (its marker
 * names the repository's common Git folder); anything else is refused. No store means the checkpoint
 * is in the repository itself (first-format records).
 */
export async function checkpointStoreEnv(
  run: WorktreeGitRunner,
  repoRoot: string,
  store: string | undefined,
  root = join(process.env.HOME?.trim() || homedir(), ".orvlet", "cli", "checkpoints"),
): Promise<NodeJS.ProcessEnv> {
  if (!store) return {};
  if (!isAbsolute(store)) throw new WorktreeCheckpointRefusal("The checkpoint store is not an absolute path.");
  const common = await run(repoRoot, ["rev-parse", "--git-common-dir"]);
  const commonDir = common.exitCode === 0 ? await realpath(resolve(repoRoot, common.stdout.trim())).catch(() => null) : null;
  const id = commonDir && createHash("sha256").update(commonDir).digest("hex").slice(0, 24);
  const unavailable = new WorktreeCheckpointRefusal("The Git checkpoint of this step is no longer available.");
  if (!id || store !== join(root, id + ".git") || store.includes(delimiter)) throw unavailable;
  const markerPath = join(store, "orvlet-checkpoint-store.json");
  const objects = join(store, "objects");
  if (!(await lstat(store).catch(() => null))?.isDirectory() ||
      !(await lstat(objects).catch(() => null))?.isDirectory() ||
      !(await lstat(markerPath).catch(() => null))?.isFile()) throw unavailable;
  const marker = await readFile(markerPath, "utf8")
    .then((text) => JSON.parse(text) as { version?: unknown; commonDir?: unknown })
    .catch(() => null);
  if (marker?.version !== 1 || marker.commonDir !== commonDir) throw unavailable;
  return { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
}

/** Checks, before anything is created, that `checkpoint` is a commit the repository (or its store) holds. */
export async function verifyCheckpointCommit(
  run: WorktreeGitRunner,
  repoRoot: string,
  checkpoint: string,
  base: string,
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  if (!OBJECT_ID.test(checkpoint) || !OBJECT_ID.test(base)) throw new WorktreeCheckpointRefusal("The checkpoint is not a Git object id.");
  const type = await run(repoRoot, ["cat-file", "-t", checkpoint], { env });
  if (type.exitCode !== 0 || type.stdout.trim() !== "commit") {
    throw new WorktreeCheckpointRefusal("The Git checkpoint of this step is no longer in the repository.");
  }
  const parent = await run(repoRoot, ["rev-parse", "--verify", checkpoint + "^1"], { env });
  if (parent.exitCode !== 0 || parent.stdout.trim() !== base) {
    throw new WorktreeCheckpointRefusal("The Git checkpoint does not match its base commit.");
  }
}

/** A historical retry must not copy untracked credentials from today's checkout. */
export async function checkRetryCarry(run: WorktreeGitRunner, root: string): Promise<void> {
  const current = await run(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (current.exitCode !== 0 || current.timedOut || current.outputTruncated || current.stdout.split("\0").some(isSecretFilePath)) {
    throw new WorktreeCheckpointRefusal("Could not safely carry this checkout's files. Check for files that may contain credentials.");
  }
}

/**
 * Makes the files of `worktreePath` exactly the checkpoint's tree: changed and added paths are written,
 * paths the checkpoint does not have are deleted. Attributes, filters, end-of-line conversion, hooks and
 * submodule recursion are off, so the files get the checkpoint's exact bytes.
 */
export async function restoreCheckpointTree(
  run: WorktreeGitRunner,
  worktreePath: string,
  checkpoint: string,
  env: NodeJS.ProcessEnv = {},
): Promise<GitWorktreeCheckpointRestoreResult> {
  const format = (await run(worktreePath, ["rev-parse", "--show-object-format"])).stdout.trim() || "sha1";
  const empty = EMPTY_TREE[format] ?? EMPTY_TREE.sha1!;
  const nul = getGitNullDevicePath();
  const restored = await run(
    worktreePath,
    [
      "-c", `core.hooksPath=${nul}`,
      "-c", `core.attributesFile=${nul}`,
      "-c", "core.autocrlf=false",
      "-c", "core.safecrlf=false",
      "-c", "core.fsmonitor=false",
      "-c", "submodule.recurse=false",
      "restore", `--source=${checkpoint}`, "--worktree", "--no-recurse-submodules", "--", ":/",
    ],
    { env: { ...env, GIT_ATTR_SOURCE: empty, GIT_LFS_SKIP_SMUDGE: "1" } },
  );
  if (restored.exitCode !== 0 || restored.timedOut) {
    return { status: "failed", checkpoint, changedPaths: 0, message: restored.stderr.trim().split("\n")[0] || "Git could not restore the checkpoint." };
  }
  const status = await run(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"]);
  const changedPaths = status.exitCode === 0 ? status.stdout.split("\0").filter((entry) => /^.. /u.test(entry)).length : 0;
  return { status: "restored", checkpoint, changedPaths };
}
