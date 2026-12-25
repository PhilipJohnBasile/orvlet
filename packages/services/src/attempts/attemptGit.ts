// Git operations of best-of-N attempts (specs/attempts.md, "Snapshot", "Apply"). The attempt's own
// index and working tree are never written; the project's checkout is written only by applyPatch.
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttemptApplyResult, AttemptDiff, AttemptDiffFile } from "@orvlet/shared";
import type { GitCommandExecutionResult, GitCommandProvider } from "../git/providers/gitCommandProvider.js";

const LONG_TIMEOUT_MS = 120_000;
export const ATTEMPT_MAX_PATCH_BYTES = 20 * 1024 * 1024;
const MAX_LIST_BYTES = 4 * 1024 * 1024;

export class AttemptGitError extends Error {
  constructor(message: string, readonly detail?: string) {
    super(message);
    this.name = "AttemptGitError";
  }
}

export interface AttemptPatch {
  diff: AttemptDiff;
  patch: string;
}

function describe(result: GitCommandExecutionResult): string {
  if (result.timedOut) return "Git timed out.";
  return result.stderr.trim() || result.stdout.trim() || `Git exited with code ${result.exitCode ?? "unknown"}.`;
}

/** Parses `git diff --numstat -z` output (renames as `a\tb\t\0old\0new\0`). */
export function parseNumstatZ(stdout: string): AttemptDiffFile[] {
  const tokens = stdout.split("\0");
  const files: AttemptDiffFile[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!token) continue;
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/su.exec(token);
    if (!match) continue;
    const binary = match[1] === "-" || match[2] === "-";
    const added = binary ? 0 : Number(match[1]);
    const removed = binary ? 0 : Number(match[2]);
    let path = match[3]!;
    let oldPath: string | undefined;
    if (path === "") {
      oldPath = tokens[index + 1];
      path = tokens[index + 2] ?? "";
      index += 2;
    }
    if (!path) continue;
    files.push({ path, ...(oldPath && oldPath !== path ? { oldPath } : {}), added, removed, ...(binary ? { binary: true } : {}) });
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

/** Paths of `git status --porcelain=v1 -z` entries (both sides of a rename). */
export function parsePorcelainPathsZ(stdout: string): string[] {
  const tokens = stdout.split("\0");
  const paths: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    paths.push(token.slice(3));
    if (/[RC]/u.test(code)) {
      const original = tokens[index + 1];
      if (original) paths.push(original);
      index += 1;
    }
  }
  return paths;
}

/** Files a `git apply --3way` run reported as conflicted (`U <path>` or "with conflicts"). */
export function parseApplyConflicts(stderr: string): string[] {
  const paths = new Set<string>();
  for (const line of stderr.split("\n")) {
    const unmerged = /^U (.+)$/u.exec(line.trim());
    if (unmerged) paths.add(unmerged[1]!);
    const applied = /^Applied patch to '(.+)' with conflicts\.$/u.exec(line.trim());
    if (applied) paths.add(applied[1]!);
  }
  return [...paths].sort();
}

export function createAttemptGit(git: GitCommandProvider) {
  async function run(cwd: string, args: string[], extra?: { env?: NodeJS.ProcessEnv; maxOutputBytes?: number }) {
    // Orvlet-owned plumbing (specs/git-hardening.md): no repository hook, filter, driver or signing.
    return await git.run({ cwd, args, timeoutMs: LONG_TIMEOUT_MS, trust: "internal-write", ...extra });
  }

  async function runOk(cwd: string, args: string[], label: string, extra?: { env?: NodeJS.ProcessEnv; maxOutputBytes?: number }) {
    const result = await run(cwd, args, extra);
    if (result.exitCode !== 0 || result.timedOut) throw new AttemptGitError(label, describe(result));
    if (result.outputTruncated) throw new AttemptGitError(`${label}: the output is too large.`);
    return result.stdout;
  }

  async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-attempt-"));
    try {
      return await work(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function repoRoot(workspacePath: string): Promise<string> {
    const result = await run(workspacePath, ["rev-parse", "--show-toplevel"]);
    if (result.exitCode !== 0) throw new AttemptGitError("This project is not a Git repository.");
    return result.stdout.trim();
  }

  /** Snapshot tree of everything in the worktree (commits, staged, unstaged, untracked) via a private index. */
  async function snapshotTree(worktreePath: string): Promise<string> {
    if (!(await stat(worktreePath).catch(() => null))?.isDirectory()) {
      throw new AttemptGitError("The attempt's worktree folder no longer exists.");
    }
    return await withTempDir(async (dir) => {
      const env = { GIT_INDEX_FILE: join(dir, "index") };
      await runOk(worktreePath, ["read-tree", "HEAD"], "Could not read the attempt's commit", { env });
      await runOk(worktreePath, ["add", "-A", "--", "."], "Could not read the attempt's files", { env });
      return (await runOk(worktreePath, ["write-tree"], "Could not snapshot the attempt", { env })).trim();
    });
  }

  async function readPatch(worktreePath: string, baseCommit: string): Promise<AttemptPatch> {
    const tree = await snapshotTree(worktreePath);
    const numstat = await runOk(
      worktreePath,
      ["diff", "--numstat", "-z", "--find-renames", baseCommit, tree],
      "Could not compute the attempt's changes",
      { maxOutputBytes: MAX_LIST_BYTES },
    );
    const patch = await runOk(
      worktreePath,
      ["diff", "--binary", "--full-index", "--find-renames", baseCommit, tree],
      "Could not compute the attempt's patch",
      { maxOutputBytes: ATTEMPT_MAX_PATCH_BYTES },
    );
    const files = parseNumstatZ(numstat);
    return {
      patch,
      diff: {
        baseCommit,
        files,
        added: files.reduce((sum, file) => sum + file.added, 0),
        removed: files.reduce((sum, file) => sum + file.removed, 0),
        patchHash: createHash("sha256").update(patch).digest("hex"),
      },
    };
  }

  async function operationInProgress(root: string): Promise<"merge" | "cherry-pick" | "rebase" | null> {
    const checks: Array<["merge" | "cherry-pick" | "rebase", string]> = [
      ["merge", "MERGE_HEAD"],
      ["cherry-pick", "CHERRY_PICK_HEAD"],
      ["cherry-pick", "sequencer"],
      ["rebase", "rebase-merge"],
      ["rebase", "rebase-apply"],
    ];
    for (const [operation, name] of checks) {
      const result = await run(root, ["rev-parse", "--path-format=absolute", "--git-path", name]);
      if (result.exitCode === 0 && (await stat(result.stdout.trim()).catch(() => null))) return operation;
    }
    return null;
  }

  function touchedPaths(files: readonly AttemptDiffFile[]): string[] {
    return [...new Set(files.flatMap((file) => (file.oldPath ? [file.path, file.oldPath] : [file.path])))];
  }

  async function blockedPaths(root: string, files: readonly AttemptDiffFile[]): Promise<string[]> {
    const paths = touchedPaths(files);
    if (paths.length === 0) return [];
    const status = await runOk(
      root,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...paths.map((path) => `:(literal)${path}`)],
      "Could not read the project's status",
      { maxOutputBytes: MAX_LIST_BYTES },
    );
    return [...new Set(parsePorcelainPathsZ(status))].sort();
  }

  async function headCommit(root: string): Promise<string> {
    return (await runOk(root, ["rev-parse", "--verify", "HEAD^{commit}"], "Could not read the project's HEAD")).trim();
  }

  async function expectedConflicts(root: string, patch: string): Promise<{ conflicts: string[]; error?: string }> {
    return await withTempDir(async (dir) => {
      const env = { GIT_INDEX_FILE: join(dir, "index") };
      const patchFile = join(dir, "attempt.patch");
      await writeFile(patchFile, patch, { mode: 0o600 });
      await runOk(root, ["read-tree", "HEAD"], "Could not read the project's commit", { env });
      const result = await run(root, ["apply", "--cached", "--3way", "--whitespace=nowarn", patchFile], { env });
      if (result.exitCode === 0) return { conflicts: [] };
      const conflicts = parseApplyConflicts(`${result.stderr}\n${result.stdout}`);
      return conflicts.length > 0 ? { conflicts } : { conflicts: [], error: describe(result) };
    });
  }

  async function applyPatch(root: string, patch: string): Promise<Omit<AttemptApplyResult, "set">> {
    return await withTempDir(async (dir) => {
      const patchFile = join(dir, "attempt.patch");
      await writeFile(patchFile, patch, { mode: 0o600 });
      const result = await run(root, ["apply", "--3way", "--index", "--whitespace=nowarn", patchFile]);
      if (result.exitCode === 0) {
        return { status: "applied", message: "Applied. The changes are staged in the project's checkout.", conflictedPaths: [] };
      }
      const unmerged = await run(root, ["diff", "--name-only", "--diff-filter=U", "-z"]);
      const conflictedPaths = unmerged.stdout.split("\0").filter(Boolean).sort();
      if (conflictedPaths.length > 0) {
        return {
          status: "conflict",
          message: `Applied with conflicts in ${conflictedPaths.length} ${conflictedPaths.length === 1 ? "file" : "files"}. Resolve the conflict markers; nothing was committed.`,
          conflictedPaths,
          detail: describe(result),
        };
      }
      return { status: "refused", message: "Git could not apply the attempt's changes.", conflictedPaths: [], detail: describe(result) };
    });
  }

  return { repoRoot, readPatch, operationInProgress, blockedPaths, headCommit, expectedConflicts, applyPatch };
}

export type AttemptGit = ReturnType<typeof createAttemptGit>;
