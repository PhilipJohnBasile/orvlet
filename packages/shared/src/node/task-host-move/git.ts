// Git state of a moved task (specs/task-host-move.md; ledger row 1674): a snapshot commit of the
// checkout (HEAD plus its uncommitted changes, made with a private index so the user's index and
// files are never touched), sent as a bundle, and restored on the other side into a managed
// worktree whose branch points at the same base with the same uncommitted changes. Local Git runs
// hardened (specs/git-hardening.md); runner Git runs in sh scripts with hooks and fsmonitor off.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHardenedGit, type GitTrust } from "../hardened-git/index.js";
import { listGitVisibleFiles, selectHandoffFiles, type HandoffFileSelection } from "../handoffFiles.js";
import { isSecretFilePath } from "../../secret-file-paths.js";
import { shQuote } from "../runner-environments/scripts.js";

export const MOVE_BUNDLE_MAX_BYTES = 512 * 1024 * 1024;
export const MOVE_REF_PREFIX = "refs/orvlet/move/";
const SNAPSHOT_IDENTITY: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "Orvlet move",
  GIT_AUTHOR_EMAIL: "orvlet-move@localhost.invalid",
  GIT_COMMITTER_NAME: "Orvlet move",
  GIT_COMMITTER_EMAIL: "orvlet-move@localhost.invalid",
};
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

export interface GitSnapshot {
  root: string;
  /** The checked-out branch, or null when HEAD is detached. */
  branch: string | null;
  baseCommit: string;
  snapshotCommit: string;
  /** The repository's first commit: the same repository on both sides shares it. */
  rootCommit: string;
  selection: HandoffFileSelection;
  bundle: Buffer;
}

async function git(cwd: string, args: readonly string[], options: { trust?: GitTrust; env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<string> {
  const result = await runHardenedGit(cwd, args, {
    trust: options.trust ?? "internal-write",
    maxOutputBytes: 64 * 1024 * 1024,
    timeoutMs: 10 * 60_000,
    ...(options.env ? { env: options.env } : {}),
    ...(options.input !== undefined ? { input: Buffer.from(options.input, "utf8") } : {}),
  });
  if (result.exitCode !== 0 || result.abnormal) {
    throw new Error(`git ${args[0]} failed${result.stderr ? `: ${result.stderr.trim().split("\n").at(-1)}` : ""}`);
  }
  return result.stdout;
}

/** A ref name segment for a move id (lowercase hex and dashes only). */
export function moveRef(moveId: string): string {
  if (!/^[0-9a-f-]{8,40}$/u.test(moveId)) throw new Error(`Not a move id: ${moveId}`);
  return `${MOVE_REF_PREFIX}${moveId}`;
}

/** HEAD and the uncommitted changes of `cwd`'s repository as one bundle; nothing visible changes. */
export async function snapshotLocalCheckout(cwd: string, moveId: string, options: { includeSecrets: boolean }): Promise<GitSnapshot> {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"], { trust: "read" })).trim();
  let baseCommit: string;
  try {
    baseCommit = (await git(root, ["rev-parse", "--verify", "HEAD^{commit}"], { trust: "read" })).trim();
  } catch {
    throw new Error("This repository has no commit yet. Commit once, then move the task.");
  }
  const branch = (await runHardenedGit(root, ["symbolic-ref", "--short", "-q", "HEAD"], { trust: "read" })).stdout.toString().trim() || null;
  const rootCommit = (await git(root, ["rev-list", "--max-parents=0", "HEAD"], { trust: "read" })).trim().split("\n").at(-1)!;
  const listed = await listGitVisibleFiles(root, `${root} is not a Git repository; a move carries its Git state.`);
  const selection = await selectHandoffFiles(root, listed, options.includeSecrets);
  // Relative to HEAD (not the user index): a new file the user staged is carried like an untracked one.
  const tracked = new Set((await git(root, ["ls-tree", "-r", "-z", "--name-only", "HEAD"], { trust: "read" })).split("\0").filter(Boolean));
  const untracked = selection.files.filter((file) => !tracked.has(file));
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-move-"));
  const ref = moveRef(moveId);
  try {
    const indexEnv = { GIT_INDEX_FILE: join(scratch, "index") };
    await git(root, ["read-tree", "HEAD"], { env: indexEnv });
    await git(root, ["add", "-u"], { env: indexEnv });
    if (untracked.length > 0) await git(root, ["add", "--pathspec-from-file=-", "--pathspec-file-nul", "--"], { env: indexEnv, input: `${untracked.join("\0")}\0` });
    const tree = (await git(root, ["write-tree"], { env: indexEnv })).trim();
    const snapshotCommit = (await git(root, ["commit-tree", tree, "-p", baseCommit, "-m", `Orvlet move ${moveId}`], { env: SNAPSHOT_IDENTITY })).trim();
    await git(root, ["update-ref", ref, snapshotCommit]);
    const bundlePath = join(scratch, "move.bundle");
    try {
      await git(root, ["bundle", "create", "--", bundlePath, ref]);
    } finally {
      await git(root, ["update-ref", "-d", ref]).catch(() => undefined);
    }
    const bundle = await readFile(bundlePath);
    if (bundle.byteLength > MOVE_BUNDLE_MAX_BYTES) throw new Error("The repository is larger than 512 MiB; a move carries at most that much.");
    return { root, branch, baseCommit, snapshotCommit, rootCommit, selection, bundle };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** A branch name for the destination: the source branch name when it is a plain one, else a move name. */
export function destinationBranch(branch: string | null, moveId: string): string {
  const safe = branch && /^[A-Za-z0-9._/-]{1,100}$/u.test(branch) && !branch.includes("..") ? branch : "moved";
  return `${safe}-${moveId.slice(0, 8)}`;
}

const SAFE_GIT = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false";

/**
 * The runner side of a move: the bundle goes into a bare repository kept per source repository
 * (`<root>/.orvlet-repos/<first commit>.git`, so a later move of the same repository reuses it),
 * and a worktree of it at `worktree` gets the branch at the base commit with the uncommitted changes.
 */
export function runnerWorktreeScript(input: { root: string; repoKey: string; bundle: string; ref: string; worktree: string; branch: string; baseCommit: string; snapshotCommit: string }): string {
  if (!SHA.test(input.baseCommit) || !SHA.test(input.snapshotCommit) || !/^[0-9a-f]{8,64}$/u.test(input.repoKey)) throw new Error("Invalid commit.");
  const repo = `${input.root}/.orvlet-repos/${input.repoKey}.git`;
  return [
    "set -e",
    `if [ -e ${input.worktree} ]; then echo "The runner already has that folder." >&2; exit 3; fi`,
    `mkdir -p ${input.root}/.orvlet-repos`,
    `[ -d ${repo} ] || git init -q --bare ${repo}`,
    `${SAFE_GIT} -C ${repo} fetch -q ${input.bundle} ${shQuote(`${input.ref}:${input.ref}`)}`,
    `${SAFE_GIT} -C ${repo} worktree add -q --detach ${input.worktree} ${input.snapshotCommit}`,
    `cd ${input.worktree}`,
    `${SAFE_GIT} checkout -q -b ${shQuote(input.branch)} ${input.snapshotCommit}`,
    `${SAFE_GIT} reset -q --mixed ${input.baseCommit}`,
    `${SAFE_GIT} -C ${repo} update-ref -d ${shQuote(input.ref)}`,
    `rm -f ${input.bundle}`,
    "pwd -P",
  ].join("\n");
}

/** Lists what the runner checkout holds: base commit, branch and untracked files (NUL separated). */
export function runnerStateScript(cwd: string): string {
  return [
    "set -e",
    `cd ${cwd}`,
    `${SAFE_GIT} rev-parse --verify 'HEAD^{commit}'`,
    `${SAFE_GIT} symbolic-ref --short -q HEAD || echo`,
    `${SAFE_GIT} ls-files -z --others --exclude-standard`,
  ].join("\n");
}

export function parseRunnerState(stdout: string): { baseCommit: string; branch: string | null; untracked: string[] } {
  const [base = "", branch = "", ...rest] = stdout.split("\n");
  if (!SHA.test(base.trim())) throw new Error("The runner checkout has no commit.");
  return { baseCommit: base.trim(), branch: branch.trim() || null, untracked: rest.join("\n").split("\0").filter(Boolean) };
}

/** Untracked runner files that come back: not files that may contain secrets, not nested repositories. */
export function selectReturnFiles(untracked: readonly string[], includeSecrets: boolean): { files: string[]; skippedSecrets: string[]; skippedFolders: string[] } {
  const files: string[] = [];
  const skippedSecrets: string[] = [];
  const skippedFolders: string[] = [];
  for (const file of untracked) {
    if (file.endsWith("/")) skippedFolders.push(file);
    else if (!includeSecrets && isSecretFilePath(file)) skippedSecrets.push(file);
    else files.push(file);
  }
  return { files, skippedSecrets, skippedFolders };
}

/** The runner snapshot: a private index, a snapshot commit, its bundle as base64 after the commit id. */
export function runnerSnapshotScript(cwd: string, ref: string, moveId: string): string {
  const identity = Object.entries(SNAPSHOT_IDENTITY).map(([key, value]) => `${key}=${shQuote(value!)}`).join(" ");
  return [
    "set -e",
    `cd ${cwd}`,
    'tmp=$(mktemp -d)',
    "trap 'rm -rf \"$tmp\"' EXIT",
    'cat > "$tmp/list"',
    `GIT_INDEX_FILE="$tmp/index" ${SAFE_GIT} read-tree HEAD`,
    `GIT_INDEX_FILE="$tmp/index" ${SAFE_GIT} add -u`,
    `if [ -s "$tmp/list" ]; then GIT_INDEX_FILE="$tmp/index" ${SAFE_GIT} add --pathspec-from-file="$tmp/list" --pathspec-file-nul --; fi`,
    `tree=$(GIT_INDEX_FILE="$tmp/index" ${SAFE_GIT} write-tree)`,
    `snap=$(${identity} ${SAFE_GIT} commit-tree "$tree" -p HEAD -m ${shQuote(`Orvlet move ${moveId}`)})`,
    `${SAFE_GIT} update-ref ${shQuote(ref)} "$snap"`,
    `${SAFE_GIT} bundle create -q "$tmp/move.bundle" ${shQuote(ref)} 2>/dev/null || ${SAFE_GIT} bundle create "$tmp/move.bundle" ${shQuote(ref)} >/dev/null 2>&1`,
    `${SAFE_GIT} update-ref -d ${shQuote(ref)}`,
    'echo "$snap"',
    'base64 < "$tmp/move.bundle"',
  ].join("\n");
}

export function parseRunnerSnapshot(stdout: string): { snapshotCommit: string; bundle: Buffer } {
  const newline = stdout.indexOf("\n");
  const snapshotCommit = stdout.slice(0, newline).trim();
  if (!SHA.test(snapshotCommit)) throw new Error("The runner did not report a snapshot.");
  const bundle = Buffer.from(stdout.slice(newline + 1).replace(/\s+/gu, ""), "base64");
  if (!bundle.subarray(0, 20).toString("utf8").startsWith("# v")) throw new Error("The runner did not send a Git bundle.");
  return { snapshotCommit, bundle };
}

export interface LocalWorktree {
  worktreePath: string;
  branch: string;
  repoHash: string;
  taskId: string;
}

/**
 * Restores a snapshot into a new Orvlet-managed worktree of the local repository
 * (`<dataBaseDir>/.orvlet/worktrees/<repoHash>/<taskId>`, specs/worktrees.md). The user's own
 * checkout, branch and index are never changed; the snapshot commit comes in under a move ref that
 * is removed afterwards.
 */
export async function restoreIntoLocalWorktree(input: {
  repoRoot: string;
  dataBaseDir: string;
  /** The managed worktrees root; default `<dataBaseDir>/.orvlet/worktrees`. */
  managedRoot?: string;
  bundle: Buffer;
  moveId: string;
  baseCommit: string;
  snapshotCommit: string;
  branch: string;
}): Promise<LocalWorktree> {
  const ref = moveRef(input.moveId);
  const commonDir = await realpath((await git(input.repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { trust: "read" })).trim());
  const repoHash = createHash("sha256").update(commonDir).digest("hex").slice(0, 16);
  const taskId = `move-${input.moveId.slice(0, 12)}`;
  const managedRoot = input.managedRoot ?? join(input.dataBaseDir, ".orvlet", "worktrees");
  const worktreePath = join(managedRoot, repoHash, taskId);
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-move-back-"));
  try {
    const bundlePath = join(scratch, "move.bundle");
    await writeFile(bundlePath, input.bundle);
    // The user asked for this fetch from a file this command just wrote: a user action.
    await git(input.repoRoot, ["fetch", "-q", "--", bundlePath, `${ref}:${ref}`], { trust: "user-action" });
    await mkdir(join(managedRoot, repoHash), { recursive: true });
    try {
      await git(input.repoRoot, ["worktree", "add", "-q", "--detach", "--", worktreePath, input.snapshotCommit], { trust: "user-action" });
      await git(worktreePath, ["checkout", "-q", "-b", input.branch, input.snapshotCommit], { trust: "user-action" });
      await git(worktreePath, ["reset", "-q", "--mixed", input.baseCommit], { trust: "user-action" });
    } finally {
      await git(input.repoRoot, ["update-ref", "-d", ref]).catch(() => undefined);
    }
    return { worktreePath: await realpath(worktreePath), branch: input.branch, repoHash, taskId };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * The managed worktree's metadata (`<managedRoot>/<repoHash>/.meta/<taskId>.json`, specs/worktrees.md):
 * a user worktree with carried changes whose `continuedFrom` names the task it continues (never a
 * merge key).
 */
export async function writeMoveWorktreeMetadata(
  managedRoot: string,
  worktree: LocalWorktree,
  input: { repoRoot: string; baseCommit: string; createdAt: string; continuedFrom: { sessionId: string; title: string; workspacePath: string; workspaceIdentity: string } },
): Promise<void> {
  const metaDir = join(managedRoot, worktree.repoHash, ".meta");
  await mkdir(metaDir, { recursive: true });
  await writeFile(
    join(metaDir, `${worktree.taskId}.json`),
    `${JSON.stringify(
      {
        version: 1,
        taskId: worktree.taskId,
        worktreePath: worktree.worktreePath,
        branch: worktree.branch,
        baseRef: input.baseCommit,
        baseCommit: input.baseCommit,
        parentRepoRoot: input.repoRoot,
        parentWorkspacePath: input.repoRoot,
        parentProjectIdentity: input.repoRoot,
        createdAt: input.createdAt,
        createdBy: "user",
        carriedChanges: true,
        continuedFrom: input.continuedFrom,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}

/** The branch a task gets when it moves back: `<source branch>-back-<move id 8>`. */
export function moveBackBranch(sourceBranch: string, moveId: string): string {
  return destinationBranch(sourceBranch === "HEAD" ? null : sourceBranch, moveId).replace(/-([0-9a-f]{8})$/u, "-back-$1");
}
