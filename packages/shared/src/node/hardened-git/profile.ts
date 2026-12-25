// Reading a repository's Git configuration without running anything (specs/git-hardening.md,
// "The configuration scan"): the repository, the files it includes, and every submodule's own
// configuration. The result is cached and revalidated by every file that could change it,
// including include targets that do not exist yet and HEAD (for `onbranch:` includes).
import { lstat, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { gitConfigEnvironment, NO_AUTO_MAINTENANCE, USER_CONFIG_LOCATION_ENV, type GitConfigEntry, type GitConfigScope, type RepositoryGitProfile, type WatchedFile } from "./policy.js";
import { discoverSubmodules } from "./submodules.js";
import { realWorkTree } from "./worktree.js";

export interface GitExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** The process did not finish on its own (timeout, too much output, could not start). */
  abnormal?: boolean;
}

/** Runs Git (already resolved to an absolute path) with exactly these arguments and environment. */
export type GitExec = (
  file: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
) => Promise<GitExecResult>;

export class GitConfigurationUnreadableError extends Error {
  readonly code = "GIT_CONFIGURATION_UNREADABLE";
}

const SCAN_TIMEOUT_MS = 10_000;
const SCAN_MAX_BYTES = 1024 * 1024;
const CACHE_MAX_AGE_MS = 60_000;
const CACHE_MAX_ENTRIES = 256;
/** Submodule configurations read per repository; beyond this, reads ignore submodules instead. */
const SCOPES = new Set<GitConfigScope>(["system", "global", "local", "worktree", "command", "unknown"]);
/** Variables that locate the repository or the configuration files; they belong to the cache key. */
const LOCATING_ENV = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "HOME", "XDG_CONFIG_HOME"];

/**
 * The environment of the scan and the probes: no inherited Git variable at all (an inherited GIT_DIR
 * would make the scan read another repository than the command), only the app's two auto-maintenance overrides.
 * Only the caller's own explicit variables that locate the repository or configuration files
 * (a private GIT_DIR, GIT_CONFIG_GLOBAL=/dev/null, …) are kept, exactly as the command gets them.
 */
export function scanEnvironment(base: NodeJS.ProcessEnv, explicit: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || (key.startsWith("GIT_") && !USER_CONFIG_LOCATION_ENV.has(key))) continue;
    result[key] = value;
  }
  for (const [key, value] of Object.entries(explicit)) {
    if (value === undefined) continue;
    if (key.startsWith("GIT_") && !LOCATING_ENV.includes(key)) continue;
    result[key] = value;
  }
  return { ...result, ...gitConfigEnvironment(NO_AUTO_MAINTENANCE), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", LC_ALL: "C" };
}

/** Parses `git config -z --show-scope --show-origin --list` (or, with `withScope` false, without scope). */
export function parseConfigList(output: string, withScope = true): GitConfigEntry[] {
  const fields = output.split("\0");
  const entries: GitConfigEntry[] = [];
  const width = withScope ? 3 : 2;
  for (let index = 0; index + width - 1 < fields.length; index += width) {
    const scope = (withScope ? fields[index]! : "local") as GitConfigScope;
    const origin = fields[index + width - 2]!;
    const pair = fields[index + width - 1]!;
    if (!pair && !origin) continue;
    const newline = pair.indexOf("\n");
    const key = newline < 0 ? pair : pair.slice(0, newline);
    const value = newline < 0 ? null : pair.slice(newline + 1);
    entries.push({ scope: SCOPES.has(scope) ? scope : "unknown", origin, key, value });
  }
  return entries;
}

export async function fileStamp(path: string): Promise<string> {
  try {
    // A `.git` folder counts by its identity only: Git changes its contents on every index write.
    if (basename(path) === ".git") {
      const info = await lstat(path, { bigint: true });
      if (info.isDirectory()) return `dir:${info.dev}:${info.ino}`;
    }
    // ctime too: a rewrite of the same size with the modification time set back still changes it.
    const info = await stat(path, { bigint: true });
    return `${info.mtimeNs}:${info.ctimeNs}:${info.size}:${info.ino}`;
  } catch {
    return "missing";
  }
}

function originPath(cwd: string, origin: string): string | null {
  if (!origin.startsWith("file:")) return null;
  const path = origin.slice("file:".length);
  return isAbsolute(path) ? path : resolve(cwd, path);
}

/** Every file an include directive names, whether or not it exists or its condition holds now. */
export function includeTargets(cwd: string, entries: readonly GitConfigEntry[], home: string | undefined): string[] {
  const targets = new Set<string>();
  for (const entry of entries) {
    if (!entry.value || !(entry.key === "include.path" || /^includeif\..+\.path$/u.test(entry.key))) continue;
    const from = originPath(cwd, entry.origin);
    if (entry.value.startsWith("~/")) {
      if (home) targets.add(join(home, entry.value.slice(2)));
    } else if (isAbsolute(entry.value)) {
      targets.add(entry.value);
    } else if (from) {
      targets.add(resolve(dirname(from), entry.value));
    }
  }
  return [...targets];
}

export interface Locations {
  gitDirectory: string;
  commonDirectory: string;
  topLevel: string | null;
}

async function locate(gitBinary: string, cwd: string, env: NodeJS.ProcessEnv, exec: GitExec): Promise<Locations | null> {
  const run = (args: string[]) => exec(gitBinary, ["rev-parse", "--path-format=absolute", ...args], { cwd, env, timeoutMs: SCAN_TIMEOUT_MS, maxOutputBytes: 64 * 1024 });
  const both = await run(["--git-dir", "--git-common-dir"]);
  if (both.exitCode !== 0) return null;
  const [gitDirectory, commonDirectory] = both.stdout.split("\n");
  if (!gitDirectory || !commonDirectory) return null;
  const top = await run(["--show-toplevel"]);
  return { gitDirectory, commonDirectory, topLevel: top.exitCode === 0 ? top.stdout.replace(/\n$/u, "") || null : null };
}

function unreadable(result: GitExecResult): GitConfigurationUnreadableError {
  return new GitConfigurationUnreadableError(
    `Git was not run: the repository's configuration could not be read. ${result.stderr.trim().slice(0, 300)}`.trim(),
  );
}

async function scanFile(gitBinary: string, file: string, env: NodeJS.ProcessEnv, exec: GitExec): Promise<GitConfigEntry[]> {
  if (!(await stat(file).catch(() => null))?.isFile()) return [];
  const result = await exec(gitBinary, ["config", "-z", "--show-origin", "--includes", "--file", file, "--list"], {
    cwd: dirname(file),
    env,
    timeoutMs: SCAN_TIMEOUT_MS,
    maxOutputBytes: SCAN_MAX_BYTES,
  });
  if (result.abnormal || (result.exitCode !== 0 && !(result.exitCode === 1 && result.stdout === ""))) throw unreadable(result);
  // A submodule's configuration belongs to the repository: its entries count as `local`.
  return parseConfigList(result.stdout, false).map((entry) => ({ ...entry, scope: "local" as const, submodule: true }));
}

/**
 * `submodule.<name>.update = !command` lines of `.gitmodules`. Git refuses them itself; they are still
 * listed (as the repository's own) so the prompt shows them and the per-name override covers them.
 */
async function gitmodulesUpdateCommands(gitBinary: string, topLevel: string, env: NodeJS.ProcessEnv, exec: GitExec): Promise<GitConfigEntry[]> {
  const file = join(topLevel, ".gitmodules");
  if (!(await stat(file).catch(() => null))?.isFile()) return [];
  const result = await exec(gitBinary, ["config", "-z", "--show-origin", "--file", file, "--get-regexp", "^submodule\\..*\\.update$"], {
    cwd: topLevel,
    env,
    timeoutMs: SCAN_TIMEOUT_MS,
    maxOutputBytes: SCAN_MAX_BYTES,
  });
  if (result.exitCode === 1 && result.stdout === "") return [];
  if (result.abnormal || result.exitCode !== 0) throw unreadable(result);
  return parseConfigList(result.stdout, false)
    .map((entry) => ({ ...entry, origin: `file:${file}`, scope: "local" as const }))
    .filter((entry) => (entry.value ?? "").trimStart().startsWith("!"));
}

async function stampAll(paths: Iterable<string>): Promise<WatchedFile[]> {
  return await Promise.all([...new Set(paths)].map(async (path) => ({ path, stamp: await fileStamp(path) })));
}

/** True when none of the files the profile came from changed since it was read. */
export async function profileIsCurrent(profile: RepositoryGitProfile): Promise<boolean> {
  const watched = profile.watched ?? [];
  const stamps = await Promise.all(watched.map((file) => fileStamp(file.path)));
  return stamps.every((stamp, index) => stamp === watched[index]!.stamp);
}

/** Fails closed when a file the profile came from changed after the scan (checked just before the run). */
export async function assertProfileCurrent(profile: RepositoryGitProfile): Promise<void> {
  if (!(await profileIsCurrent(profile))) {
    throw new GitConfigurationUnreadableError("Git was not run: the repository's configuration changed while the call was prepared. Try again.");
  }
}

const cache = new Map<string, { profile: RepositoryGitProfile; readAt: number }>();

/** Forget cached profiles (tests, or after Orvlet itself wrote repository configuration). */
export function clearRepositoryGitProfileCache(): void {
  cache.clear();
}

async function scan(options: { gitBinary: string; cwd: string; exec: GitExec }, env: NodeJS.ProcessEnv): Promise<RepositoryGitProfile> {
  const result = await options.exec(options.gitBinary, ["config", "-z", "--show-scope", "--show-origin", "--list"], {
    cwd: options.cwd,
    env,
    timeoutMs: SCAN_TIMEOUT_MS,
    maxOutputBytes: SCAN_MAX_BYTES,
  });
  // A GIT_DIR that does not exist yet (`git init` of Orvlet-owned storage) has no configuration.
  if (result.exitCode === 128 && /not a git repository/iu.test(result.stderr)) return { entries: [], watched: [], submodulesComplete: true, repository: false };
  // Exit 1 with no output: no configuration at all. Anything else abnormal refuses the call.
  if (result.abnormal || (result.exitCode !== 0 && !(result.exitCode === 1 && result.stdout === ""))) throw unreadable(result);
  // Git lists the probe's own command-scope overrides. Keep actual settings at every file scope.
  const entries = parseConfigList(result.stdout).filter((entry) =>
    entry.scope !== "command" || !NO_AUTO_MAINTENANCE.some(([key, value]) => entry.key === key && entry.value === value),
  );
  const locations = await locate(options.gitBinary, options.cwd, env, options.exec);
  const watch: string[] = [];
  let submodulesComplete = true;
  if (locations) {
    watch.push(
      join(locations.gitDirectory, "HEAD"),
      join(locations.gitDirectory, "config.worktree"),
      join(locations.gitDirectory, "commondir"),
      join(locations.gitDirectory, "gitdir"),
      join(locations.commonDirectory, "config"),
    );
    // Every `.git` from the working directory up to the file-system root: a new one in a folder
    // between them, or a retargeted one, changes which repository Git uses.
    for (let folder = resolve(options.cwd); ; folder = dirname(folder)) {
      watch.push(join(folder, ".git"));
      if (dirname(folder) === folder) break;
    }
    if (locations.topLevel) watch.push(join(locations.topLevel, ".git"), join(locations.topLevel, ".gitmodules"));
    // With core.worktree elsewhere, reads run in the real folder (worktree.ts): scan its nested
    // repositories as well as those of the folder Git reports.
    const real = await realWorkTree(options.cwd, env);
    const submodules = await discoverSubmodules(options.gitBinary, { ...locations, ...(real ? { otherTopLevels: [real] } : {}) }, env, options.exec);
    submodulesComplete = submodules.complete;
    watch.push(...submodules.watched);
    for (const file of submodules.configFiles) {
      const found = await scanFile(options.gitBinary, file, env, options.exec);
      entries.push(...found);
      // Read without the submodule's repository, conditional includes are not evaluated: every file
      // they name is read too, so a condition that holds inside the submodule hides nothing.
      for (const target of includeTargets(dirname(file), found, env.HOME)) entries.push(...(await scanFile(options.gitBinary, target, env, options.exec)));
    }
  }
  if (locations?.topLevel) entries.push(...(await gitmodulesUpdateCommands(options.gitBinary, locations.topLevel, env, options.exec)));
  for (const entry of entries) {
    const from = originPath(options.cwd, entry.origin);
    if (from) watch.push(from);
  }
  watch.push(...includeTargets(options.cwd, entries, env.HOME));
  return { entries, watched: await stampAll(watch), submodulesComplete, repository: locations !== null, ...(locations ? { locations } : {}) };
}

/**
 * Every configuration entry Git sees in `cwd` and in its submodules, read with `git config` (which
 * runs no program). Cached and revalidated by every file that could change it. Fails closed.
 */
export async function readRepositoryGitProfile(options: {
  gitBinary: string;
  cwd: string;
  /** The environment the command starts from (inherited Git variables are ignored). */
  env?: NodeJS.ProcessEnv;
  /** The caller's explicit variables; only those that locate the repository are used. */
  explicitEnv?: NodeJS.ProcessEnv;
  exec: GitExec;
  /** Read again even when the cached profile looks current (trust decisions). */
  fresh?: boolean;
}): Promise<RepositoryGitProfile> {
  const env = scanEnvironment(options.env ?? process.env, options.explicitEnv);
  const key = [options.gitBinary, resolve(options.cwd), ...LOCATING_ENV.map((name) => env[name] ?? "")].join("\0");
  const cached = cache.get(key);
  if (cached && !options.fresh && Date.now() - cached.readAt <= CACHE_MAX_AGE_MS && (await profileIsCurrent(cached.profile))) return cached.profile;
  const profile = await scan(options, env);
  // A folder outside any repository is read again next time: a `.git` may appear in it or above it.
  if (!profile.repository) {
    cache.delete(key);
    return profile;
  }
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(key, { profile, readAt: Date.now() });
  return profile;
}
