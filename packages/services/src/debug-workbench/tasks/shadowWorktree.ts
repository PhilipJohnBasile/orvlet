// The hidden worktree of a shadow check (specs/workspace-tasks.md, "Shadow checks"): HEAD of the
// repository that contains the workspace plus its uncommitted changes and untracked files, without
// touching the workspace. Internal git commands never depend on the user's git configuration and
// run hardened at `internal-write` (specs/git-hardening.md): no repository hook, filter or driver.
import { cp, lstat, mkdir, rm, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { isSecretFilePath } from "@orvlet/shared/secret-file-paths";
import { runGuardedGit } from "../../git/providers/gitCommandProvider.js";

const MAX_UNTRACKED_FILES = 500;
const MAX_UNTRACKED_BYTES = 20 * 1024 * 1024;
const GIT_TIMEOUT_MS = 60_000;
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

export interface ShadowWorktree {
  /** The worktree root (the repository root's copy). */
  path: string;
  /** Where checks run: the workspace's subfolder inside the worktree. */
  checkPath: string;
  head: string;
  changedFiles: number;
  /** Untracked files left out of the copy, for the run result. */
  notCopied?: string;
  remove(): Promise<void>;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "Not copied into the shadow copy: …" (specs/workspace-tasks.md, "Shadow checks"). */
export function describeSkipped(skipped: { secret: number; links: number; special: number; overLimit: number }): string | undefined {
  const parts = [
    skipped.secret > 0 ? plural(skipped.secret, "file that may contain secrets", "files that may contain secrets") : "",
    skipped.links > 0 ? plural(skipped.links, "symbolic link", "symbolic links") : "",
    skipped.special > 0 ? plural(skipped.special, "special file", "special files") : "",
    skipped.overLimit > 0
      ? `${plural(skipped.overLimit, "file", "files")} over the ${MAX_UNTRACKED_FILES}-file / ${MAX_UNTRACKED_BYTES / 1024 / 1024} MiB limit`
      : "",
  ].filter(Boolean);
  return parts.length > 0 ? `Not copied into the shadow copy: ${parts.join(", ")}.` : undefined;
}

/**
 * The user's `core.excludesFile` (global, system or repository setting), read on its own so the
 * shadow copy honours it while the rest of the user's configuration stays out. Reading
 * configuration runs no program.
 */
export async function userExcludesFile(repoRoot: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const result = await runGuardedGit(repoRoot, ["config", "--path", "--get", "core.excludesFile"], {
    trust: "read",
    baseEnv: env,
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
  }).catch(() => null);
  const value = result && result.exitCode === 0 ? result.stdout.trim() : "";
  return value ? (isAbsolute(value) ? value : join(repoRoot, value)) : null;
}

/** The environment of internal git commands: no global or system configuration. */
export function internalGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_GLOBAL: NULL_DEVICE, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS"]) {
    delete result[name];
  }
  return result;
}

async function git(args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: Buffer): Promise<Buffer> {
  const result = await runGuardedGit(cwd, ["-c", "core.quotepath=off", ...args], {
    trust: "internal-write",
    baseEnv: internalGitEnv(env),
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputBytes: 64 * 1024 * 1024,
    ...(input ? { input } : {}),
  });
  if (result.exitCode !== 0 || result.abnormal) {
    const subcommand = args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? "command";
    throw new Error(`git ${subcommand} failed: ${result.stderr.trim().split("\n").slice(-3).join(" ") || `exit ${String(result.exitCode)}`}`);
  }
  return result.stdoutBytes;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** The diff flags that make the patch independent of repository and user settings. */
export const PLAIN_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/"] as const;

/**
 * Creates the worktree at `path` (which must not exist) for the repository containing
 * `workspacePath`. On failure anything created is removed before the error is thrown.
 */
export async function createShadowWorktree(input: { workspacePath: string; path: string; env: NodeJS.ProcessEnv; hooksPath: string }): Promise<ShadowWorktree> {
  const { workspacePath, path, env, hooksPath } = input;
  await mkdir(hooksPath, { recursive: true });
  await mkdir(dirname(path), { recursive: true });
  const run = (args: string[], cwd: string, stdin?: Buffer) => git(args, cwd, env, stdin);
  const repoRoot = (await run(["rev-parse", "--show-toplevel"], workspacePath)).toString("utf8").trim();
  // The workspace's place in the repository (empty at the root, "packages/app/" in a monorepo).
  const prefix = (await run(["rev-parse", "--show-prefix"], workspacePath)).toString("utf8").trim();
  let added = false;
  const remove = async () => {
    if (added) await run(["worktree", "remove", "--force", path], repoRoot).catch(() => undefined);
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
    await run(["worktree", "prune"], repoRoot).catch(() => undefined);
  };
  try {
    const head = (await run(["rev-parse", "HEAD"], repoRoot)).toString("utf8").trim();
    await run(["worktree", "add", "--detach", path, "HEAD"], repoRoot);
    added = true;
    const diff = await run(["diff", ...PLAIN_DIFF_FLAGS, "--binary", "HEAD"], repoRoot);
    const changed = (await run(["diff", ...PLAIN_DIFF_FLAGS, "--name-only", "-z", "HEAD"], repoRoot)).toString("utf8").split("\0").filter(Boolean);
    if (changed.length > 0 && diff.length === 0) throw new Error("git produced an empty patch for changed files.");
    if (diff.length > 0) await run(["apply", "--whitespace=nowarn", "-p1", "-"], path, diff);
    // The user's global excludes file is read on its own (the rest of their config stays out).
    const excludesFile = await userExcludesFile(repoRoot, env);
    const untracked = (
      await run([...(excludesFile ? ["-c", `core.excludesFile=${excludesFile}`] : []), "ls-files", "--others", "--exclude-standard", "-z"], repoRoot)
    )
      .toString("utf8")
      .split("\0")
      .filter(Boolean);
    let bytes = 0;
    let copied = 0;
    const skipped = { secret: 0, links: 0, special: 0, overLimit: 0 };
    for (const file of untracked) {
      if (isSecretFilePath(file)) {
        skipped.secret += 1;
        continue;
      }
      const source = join(repoRoot, file);
      const info = await lstat(source).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink()) {
        skipped.links += 1;
        continue;
      }
      if (!info.isFile()) {
        skipped.special += 1;
        continue;
      }
      if (copied >= MAX_UNTRACKED_FILES || bytes + info.size > MAX_UNTRACKED_BYTES) {
        skipped.overLimit += 1;
        continue;
      }
      bytes += info.size;
      await mkdir(dirname(join(path, file)), { recursive: true });
      await cp(source, join(path, file));
      copied += 1;
    }
    const notCopied = describeSkipped(skipped);
    const checkPath = prefix ? join(path, prefix) : path;
    await mkdir(checkPath, { recursive: true });
    for (const [source, target] of [
      [join(workspacePath, "node_modules"), join(checkPath, "node_modules")],
      [join(repoRoot, "node_modules"), join(path, "node_modules")],
    ] as const) {
      if ((await exists(source)) && !(await exists(target))) await symlink(source, target);
    }
    return { path, checkPath, head, changedFiles: changed.length + copied, ...(notCopied ? { notCopied } : {}), remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
