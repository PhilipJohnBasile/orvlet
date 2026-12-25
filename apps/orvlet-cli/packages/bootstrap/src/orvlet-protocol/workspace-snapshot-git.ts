import {
  execGitFile,
  GitConfigurationUnreadableError,
  readRepositoryGitProfile,
  resolveHardenedGitBinary,
  runHardenedGit,
} from "@orvlet/shared/node/hardened-git";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { WorkspaceSnapshotRefusedError } from "./workspace-snapshot-contracts.js";
import { userExcludesFile } from "./workspace-snapshot-credentials.js";

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Configuration every internal Git call runs with, passed through GIT_CONFIG_COUNT (so values with
 * any characters are safe): no hooks, fsmonitor, submodule recursion, signing, automatic
 * maintenance, pager, network protocol or credential helper.
 */
const SAFE_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.quotePath", "false"],
  ["core.pager", "cat"],
  ["core.alternateRefsCommand", ""],
  ["core.sshCommand", "false"],
  ["submodule.recurse", "false"],
  ["protocol.allow", "never"],
  ["credential.helper", ""],
  ["commit.gpgSign", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  // Built-in conversions stay off, together with GIT_ATTR_SOURCE (an empty tree, so no
  // .gitattributes applies): files are stored and restored as their exact bytes.
  ["core.autocrlf", "false"],
  ["core.safecrlf", "false"],
  ["core.attributesFile", "/dev/null"],
];

/**
 * Environment of every snapshot call on top of the hardening (specs/git-hardening.md, level
 * `internal-write`): the user's global configuration (which may name filters such as Git LFS) does
 * not apply either, and LFS never downloads.
 */
const SNAPSHOT_ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_LFS_SKIP_SMUDGE: "1",
};

let gitExecutable: Promise<string> | undefined;

/**
 * The Git program: the hardened helper's absolute Git (`ORVLET_GIT_BINARY` when absolute, else the
 * first `git` on an absolute PATH entry), so a repository's own `git` file never runs.
 */
function resolveGit(): Promise<string> {
  gitExecutable ??= (async () => {
    const found = await resolveHardenedGitBinary();
    if (found) return found;
    throw new WorkspaceSnapshotRefusedError("No snapshot of the files was taken: Git was not found on an absolute PATH entry.");
  })();
  return gitExecutable;
}

/** Test seam: forget the resolved Git program (PATH changed). */
export function resetGitExecutableForTests(): void {
  gitExecutable = undefined;
}

/** Exit code when Git did not finish normally (timeout, output too large, could not start). */
const GIT_ABNORMAL = -1;

/**
 * An abort signal for every snapshot Git call made inside `fn` (a Git step checkpoint's deadline): a
 * running call is ended and no further call starts once it fires.
 */
const callSignal = new AsyncLocalStorage<AbortSignal>();
export function withSnapshotSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return callSignal.run(signal, fn);
}

/** Extra `-c` style configuration for one call (passed through GIT_CONFIG_COUNT like SAFE_GIT_CONFIG). */
export type SnapshotGitConfig = ReadonlyArray<readonly [string, string]>;

export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, config: SnapshotGitConfig = []): Promise<GitResult> {
  const executable = await resolveGit();
  const signal = callSignal.getStore();
  if (signal?.aborted) return { code: GIT_ABNORMAL, stdout: "", stderr: "The checkpoint's time limit was reached." };
  try {
    const result = await runHardenedGit(cwd, args, {
      ...(signal ? { signal } : {}),
      trust: "internal-write",
      gitBinary: executable,
      extraConfig: [...SAFE_GIT_CONFIG, ...config],
      env: { ...SNAPSHOT_ENV, ...env },
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: GIT_MAX_BUFFER,
    });
    // A kill (timeout), an output over the limit or a failure to start is not an exit code.
    const code = result.abnormal || result.exitCode === null || result.exitCode < 0 ? GIT_ABNORMAL : result.exitCode;
    return { code, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    // The hardening could not read the repository's configuration: fail closed, visibly.
    if (error instanceof GitConfigurationUnreadableError) {
      throw new WorkspaceSnapshotRefusedError(
        `No snapshot of the files was taken: this repository's Git configuration could not be checked (${error.message.split("\n")[0]}).`,
      );
    }
    return { code: GIT_ABNORMAL, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

export async function gitOk(cwd: string, args: string[], env?: NodeJS.ProcessEnv, config: SnapshotGitConfig = []): Promise<string> {
  const result = await git(cwd, args, env, config);
  if (result.code !== 0) {
    const command = args.find((arg) => !arg.startsWith("-")) ?? "command";
    throw new Error(`git ${command} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  return result.stdout;
}

const EMPTY_TREE: Record<string, string> = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

/**
 * No attributes apply to these calls (no end-of-line, ident, encoding or filter conversion):
 * GIT_ATTR_SOURCE names the empty tree, so .gitattributes files are not read. The repository's own
 * info/attributes is still read by Git, so a repository with rules there gets no snapshot.
 */
export async function attributeEnv(root: string): Promise<NodeJS.ProcessEnv> {
  const format = (await gitOk(root, ["rev-parse", "--show-object-format"])).trim();
  const emptyTree = EMPTY_TREE[format];
  if (!emptyTree) {
    throw new WorkspaceSnapshotRefusedError(`No snapshot of the files was taken: unknown object format ${format}.`);
  }
  const infoPath = (await gitOk(root, ["rev-parse", "--git-path", "info/attributes"])).trim();
  const info = await readFile(isAbsolute(infoPath) ? infoPath : resolve(root, infoPath), "utf8").catch(() => "");
  if (info.split("\n").some((line) => line.trim() !== "" && !line.trim().startsWith("#"))) {
    throw new WorkspaceSnapshotRefusedError(
      "No snapshot of the files was taken: the repository sets attributes in info/attributes, which would change file contents.",
    );
  }
  return { GIT_ATTR_SOURCE: emptyTree };
}

export async function refuseExecutingConfig(root: string): Promise<void> {
  const keys = await executingConfigKeys(root);
  if (keys.length > 0) {
    throw new WorkspaceSnapshotRefusedError(
      `Git was not run for the snapshot: this repository's Git configuration names programs Git would run (${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", …" : ""}).`,
    );
  }
}

/**
 * Repository configuration that names a program (audited against `git help config` of Git 2.54 and
 * config-based hooks): content filters, diff and merge drivers, hooks defined in configuration
 * (`hook.*`, which `core.hooksPath` does not switch off), fsmonitor, signing programs, pagers and
 * editors, trailer commands, gc and upload-pack hooks, tools, and settings that move the work tree or
 * the attribute source or write trace files. When the repository (or a file it includes) sets any of
 * these, no snapshot is taken: Orvlet does not run a program named by repository configuration
 * without the user. Keys that only matter for network or interactive commands these calls never run
 * (remotes, credential helpers, aliases, `core.hooksPath`) are overridden or unused instead.
 */
const EXECUTING_CONFIG_QUERY = `^(${[
  "hook\\..*",
  "filter\\..*",
  "diff\\..*\\.(textconv|command)",
  "diff\\.external",
  "difftool\\..*",
  "merge\\..*\\.driver",
  "mergetool\\..*",
  "core\\.(fsmonitor|alternaterefscommand|gitproxy|sshcommand|askpass|editor|pager|worktree)",
  "gpg\\..*",
  "gc\\.recentobjectshook",
  "uploadpack\\.packobjectshook",
  "pager\\..*",
  "sequence\\.editor",
  "trailer\\..*\\.(command|cmd)",
  "interactive\\.difffilter",
  "attr\\.tree",
  "trace2\\..*",
  "browser\\..*",
  "man\\..*",
  "guitool\\..*",
  "imap\\.tunnel",
].join("|")})$`;

/**
 * The configuration keys of this repository that would make Git run a program (see above). Fails
 * closed: when the configuration cannot be read completely (an error, a timeout, output too large),
 * it throws, and no snapshot is taken.
 */
export async function executingConfigKeys(root: string): Promise<string[]> {
  // The repository's own configuration (and what it includes): `local` and `worktree` scope only,
  // read by the hardened helper's scan, which runs no program.
  let profile;
  try {
    profile = await readRepositoryGitProfile({ gitBinary: await resolveGit(), cwd: root, env: process.env, explicitEnv: SNAPSHOT_ENV, exec: execGitFile, fresh: true });
  } catch (error) {
    throw new WorkspaceSnapshotRefusedError(
      `No snapshot of the files was taken: this repository's Git configuration could not be checked (${(error instanceof Error ? error.message : String(error)).split("\n")[0] || "the check did not finish"}).`,
    );
  }
  const query = new RegExp(EXECUTING_CONFIG_QUERY, "u");
  const keys = new Set<string>();
  for (const entry of profile.entries) {
    // The snapshot never enters a submodule, so only the repository's own configuration counts.
    if ((entry.scope !== "local" && entry.scope !== "worktree") || entry.submodule) continue;
    const key = entry.key.trim().toLowerCase();
    if (!query.test(key)) continue;
    const value = (entry.value ?? "true").trim().toLowerCase();
    // Boolean switches run nothing by themselves; every command key counts, whatever its value.
    if (/^filter\..+\.required$/u.test(key)) continue;
    if (key === "core.fsmonitor" && ["", "false", "no", "off", "0"].includes(value)) continue;
    keys.add(key);
  }
  return [...keys];
}

/**
 * The user's ignore rules that `GIT_CONFIG_GLOBAL=/dev/null` would hide: their global (or system)
 * `core.excludesFile`, read by the hardened scan of the full configuration (includes and includeIf
 * resolved by Git; no program runs) and passed explicitly to every call that lists untracked files.
 * The default `$XDG_CONFIG_HOME/git/ignore` and the repository's `.gitignore` and `info/exclude`
 * apply without help. Fails closed: when it cannot be read, no snapshot is taken.
 */
export async function userIgnoreConfig(root: string): Promise<SnapshotGitConfig> {
  try {
    const profile = await readRepositoryGitProfile({ gitBinary: await resolveGit(), cwd: root, env: process.env, explicitEnv: {}, exec: execGitFile, fresh: true });
    const path = userExcludesFile(profile.entries, process.env.HOME || undefined);
    return path === undefined ? [] : [["core.excludesFile", path]];
  } catch (error) {
    throw new WorkspaceSnapshotRefusedError(
      `No snapshot of the files was taken: your Git ignore settings could not be read (${(error instanceof Error ? error.message : String(error)).split("\n")[0] || "the check did not finish"}).`,
    );
  }
}


export async function gitWorkTreeRoot(folder: string): Promise<string | null> {
  const inside = await git(folder, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") return null;
  const top = await git(folder, ["rev-parse", "--show-toplevel"]);
  return top.code === 0 && top.stdout.trim() ? top.stdout.trim() : null;
}
