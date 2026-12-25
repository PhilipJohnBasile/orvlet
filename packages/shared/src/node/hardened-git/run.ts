// Resolving Git, deciding the repository trust of a user action, and running hardened Git
// (specs/git-hardening.md). This is the only module in Orvlet that starts Git processes directly.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { planHardenedGit, type ConfigPair, type GitTrust, type GitVersion, type RepositoryGitProfile } from "./policy.js";
import { inspectRepositoryTrust, type GitRepositoryTrustInspection, type GitRepositoryTrustItem } from "./inspection.js";
import { assertProfileCurrent, readRepositoryGitProfile, scanEnvironment, type GitExec, type GitExecResult } from "./profile.js";
import { HardenedGitRefusedError } from "./subcommand.js";
import { movedWorkTree } from "./worktree.js";

export type GitRepositoryTrustDecision = "trusted" | "declined";

export interface GitRepositoryTrustTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** Looks up the stored decision for a repository; `undecided` when none matches the digest. */
export type GitRepositoryTrustResolver = (
  request: GitRepositoryTrustTarget & { digest: string },
) => Promise<GitRepositoryTrustDecision | "undecided">;

export const GIT_REPOSITORY_TRUST_REQUIRED = "GIT_REPOSITORY_TRUST_REQUIRED";

/** A user action would run the repository's own programs and the user has not decided yet. */
export class GitRepositoryTrustRequiredError extends Error {
  readonly code = GIT_REPOSITORY_TRUST_REQUIRED;
  readonly data: GitRepositoryTrustTarget & { digest: string; items: GitRepositoryTrustItem[] };
  constructor(data: GitRepositoryTrustTarget & { digest: string; items: GitRepositoryTrustItem[] }) {
    super("This repository wants to run its own programs (hooks, filters or helpers). Choose whether to allow them, then try again.");
    this.data = data;
  }
}

export interface HardenedGitOptions {
  trust: GitTrust;
  /** Caller variables (an `undefined` value removes the variable). */
  env?: NodeJS.ProcessEnv;
  /** The environment to start from; defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
  extraConfig?: readonly ConfigPair[];
  suppressHooks?: boolean;
  /** `user-action`: whose trust decision applies (defaults to the working directory). */
  workspace?: GitRepositoryTrustTarget;
  /** `user-action`: the Host's decision store. Without one, a repository that needs trust runs with its programs off. */
  trustResolver?: GitRepositoryTrustResolver;
  /** Runs the configuration scan (the desktop wraps it in the private-state guard). */
  exec?: GitExec;
  gitBinary?: string;
  /** Ends the preparation too: no scan step starts once aborted and a running one is ended. */
  signal?: AbortSignal;
}

/** A scan runner that stops at `signal`: it refuses to start once aborted and passes the signal on. */
function abortableExec(exec: GitExec, signal: AbortSignal | undefined): GitExec {
  if (!signal) return exec;
  return async (file, args, options) => {
    signal.throwIfAborted();
    const result = await exec(file, args, { ...options, signal });
    signal.throwIfAborted();
    return result;
  };
}

export interface PreparedHardenedGit {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Re-checks every file the scan depended on; call it right before the process starts. */
  verify: () => Promise<void>;
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

let resolvedBinary: Promise<string | null> | undefined;
let resolvedFor: string | undefined;

function readEnvPath(env: NodeJS.ProcessEnv): string {
  if (typeof env.PATH === "string") return env.PATH;
  if (process.platform === "win32") {
    const entry = Object.entries(env).find(([k, v]) => k.toLowerCase() === "path" && typeof v === "string");
    if (entry?.[1]) return entry[1];
  }
  return "";
}

/**
 * The absolute Git program: `ORVLET_GIT_BINARY` when absolute, else the first `git` on an absolute
 * `PATH` entry. Relative entries (`.`, `node_modules/.bin`) are skipped.
 */
export function resolveHardenedGitBinary(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const pathValue = readEnvPath(env);
  const key = `${env.ORVLET_GIT_BINARY ?? ""}\0${pathValue}`;
  if (resolvedBinary && resolvedFor === key) return resolvedBinary;
  resolvedFor = key;
  resolvedBinary = (async () => {
    const configured = env.ORVLET_GIT_BINARY?.trim();
    if (configured && isAbsolute(configured) && (await executable(configured))) return configured;
    const binaryNames = process.platform === "win32" ? ["git.exe", "git"] : ["git"];
    for (const rawEntry of pathValue.split(delimiter)) {
      const entry = process.platform === "win32" ? rawEntry.trim().replace(/^"(.*)"$/u, "$1") : rawEntry;
      if (!entry || !isAbsolute(entry)) continue;
      for (const binaryName of binaryNames) {
        const candidate = join(entry, binaryName);
        if (await executable(candidate)) return candidate;
      }
    }
    return null;
  })();
  return resolvedBinary;
}

/** Runs a Git process and collects its output (the default `GitExec`). */
export function execGitFile(
  file: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal; input?: Buffer },
): Promise<GitExecResult & { stdoutBytes: Buffer; timedOut: boolean; truncated: boolean; signal: NodeJS.Signals | null }> {
  return new Promise((done) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    const child = spawn(file, [...args], { cwd: options.cwd, env: options.env, stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true, ...(options.signal ? { signal: options.signal } : {}) });
    if (options.input) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      if (truncated) return;
      bytes += chunk.byteLength;
      if (bytes > options.maxOutputBytes) {
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      target.push(chunk);
    };
    child.stdout?.on("data", collect(out));
    child.stderr?.on("data", collect(err));
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdoutBytes = Buffer.concat(out);
      done({
        exitCode: error ? -2 : exitCode,
        stdout: stdoutBytes.toString("utf8"),
        stdoutBytes,
        stderr: error ? error.message : Buffer.concat(err).toString("utf8"),
        abnormal: Boolean(error) || timedOut || truncated || exitCode === null,
        timedOut,
        truncated,
        signal,
      });
    };
    child.once("error", (error) => finish(null, null, error));
    child.once("close", (code, signal) => finish(code, signal));
  });
}

const versions = new Map<string, Promise<GitVersion | null>>();

export function parseGitVersion(output: string): GitVersion | null {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/u.exec(output);
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) } : null;
}

function gitVersion(gitBinary: string, exec: GitExec): Promise<GitVersion | null> {
  let version = versions.get(gitBinary);
  if (!version) {
    version = exec(gitBinary, ["--version"], { cwd: "/", env: scanEnvironment(process.env), timeoutMs: 5_000, maxOutputBytes: 4096 })
      .then((result) => (result.exitCode === 0 ? parseGitVersion(result.stdout) : null))
      .catch(() => null);
    versions.set(gitBinary, version);
  }
  return version;
}

async function repositoryLocations(gitBinary: string, cwd: string, env: NodeJS.ProcessEnv, explicitEnv: NodeJS.ProcessEnv, exec: GitExec) {
  const read = async (flag: string) => {
    const result = await exec(gitBinary, ["rev-parse", "--path-format=absolute", flag], { cwd, env: scanEnvironment(env, explicitEnv), timeoutMs: 10_000, maxOutputBytes: 64 * 1024 });
    const raw = result.exitCode === 0 ? result.stdout.replace(/\r?\n$/u, "") : null;
    return raw ? (process.platform === "win32" ? resolve(raw) : raw) : null;
  };
  const commonDirectory = await read("--git-common-dir");
  return commonDirectory ? { commonDirectory, topLevel: await read("--show-toplevel") } : null;
}

/** What a user action in `cwd` would run: the repository's program keys and hook files. */
export async function inspectHardenedGitRepository(
  cwd: string,
  options: {
    env?: NodeJS.ProcessEnv;
    explicitEnv?: NodeJS.ProcessEnv;
    exec?: GitExec;
    gitBinary?: string;
    profile?: RepositoryGitProfile;
    /** The real working tree when the configuration moved it (worktree.ts). */
    realTopLevel?: string;
  } = {},
): Promise<GitRepositoryTrustInspection> {
  const exec = options.exec ?? execGitFile;
  const gitBinary = options.gitBinary ?? (await resolveHardenedGitBinary());
  if (!gitBinary) throw new Error("Git is not available on this computer.");
  const env = options.env ?? process.env;
  const explicitEnv = options.explicitEnv ?? {};
  const profile = options.profile ?? (await readRepositoryGitProfile({ gitBinary, cwd, env, explicitEnv, exec, fresh: true }));
  const locations = await repositoryLocations(gitBinary, cwd, env, explicitEnv, exec);
  // Outside a repository there is no repository configuration and no hooks folder.
  if (!locations) return { items: [], digest: "", repositoryRoot: null };
  const realTopLevel = options.realTopLevel ?? (await movedWorkTree(profile, cwd, explicitEnv));
  return inspectRepositoryTrust(profile, realTopLevel ? { ...locations, topLevel: realTopLevel } : locations);
}

/** The directory Git works in: the last leading `-C <dir>` of `args`, resolved against `cwd`. */
function effectiveDirectory(cwd: string, args: readonly string[]): string {
  let directory = cwd;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if ((arg === "-C" || arg === "-c") && index + 1 < args.length) {
      if (arg === "-C") directory = resolve(directory, args[index + 1]!);
      index += 1;
      continue;
    }
    if (!arg.startsWith("-")) break;
  }
  return directory;
}

/** The file, arguments and environment of one hardened Git call. Refuses when trust is required. */
export async function prepareHardenedGit(cwd: string, args: readonly string[], options: HardenedGitOptions): Promise<PreparedHardenedGit> {
  options.signal?.throwIfAborted();
  const exec = abortableExec(options.exec ?? execGitFile, options.signal);
  const gitBinary = options.gitBinary ?? (await resolveHardenedGitBinary());
  if (!gitBinary) throw new Error("Git is not available on this computer.");
  const scanEnv = options.baseEnv ?? process.env;
  let explicitEnv: NodeJS.ProcessEnv = options.env ?? {};
  const userAction = options.trust === "user-action";
  const directory = effectiveDirectory(cwd, args);
  const profile = await readRepositoryGitProfile({ gitBinary, cwd: directory, env: scanEnv, explicitEnv, exec, fresh: userAction });
  const moved = await movedWorkTree(profile, directory, explicitEnv);
  let repositoryTrusted = false;
  if (userAction) {
    const inspection = await inspectHardenedGitRepository(directory, {
      env: scanEnv,
      explicitEnv,
      exec,
      gitBinary,
      profile,
      ...(moved ? { realTopLevel: moved } : {}),
    });
    if (inspection.items.length === 0 && !moved) {
      repositoryTrusted = true;
    } else if (options.trustResolver) {
      const target = trustTarget(options.workspace, cwd, inspection.repositoryRoot);
      const decision = await options.trustResolver({ ...target, digest: inspection.digest });
      if (decision === "undecided") {
        throw new GitRepositoryTrustRequiredError({ ...target, digest: inspection.digest, items: inspection.items });
      }
      repositoryTrusted = decision === "trusted";
    }
    // An incomplete list of nested repositories is never trusted: what was not read was not reviewed.
    if (profile.submodulesComplete === false) repositoryTrusted = false;
    if (moved && !repositoryTrusted) {
      throw new HardenedGitRefusedError(
        "Git was not run: this repository's configuration (core.worktree) points Git at another folder. Trust the repository to use it.",
      );
    }
  } else if (moved) {
    // Reads and Orvlet's own writes stay in the folder that holds `.git`.
    explicitEnv = { ...explicitEnv, GIT_WORK_TREE: moved };
  }
  const plan = planHardenedGit({
    args,
    trust: options.trust,
    profile,
    repositoryTrusted,
    ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
    env: explicitEnv,
    ...(options.suppressHooks ? { suppressHooks: true } : {}),
    ...(options.extraConfig ? { extraConfig: options.extraConfig } : {}),
    // The cached version read is shared by every caller, so it is not tied to this caller's signal.
    gitVersion: await gitVersion(gitBinary, options.exec ?? execGitFile),
  });
  options.signal?.throwIfAborted();
  await assertProfileCurrent(profile);
  // Callers run `verify()` as the very last step before the process starts (after any wrapping): a
  // configuration file, include target, `.git` or HEAD that changed since the scan refuses the call.
  return { file: gitBinary, args: plan.args, env: plan.env, verify: () => assertProfileCurrent(profile) };
}

/** Whether an identity names a remote workspace (a local identity is just its path). */
function isRemoteIdentity(identity: string | undefined): identity is string {
  return Boolean(identity?.trim().startsWith("remote:"));
}

/**
 * The decision key of a user action: `workspaceIdentity?.trim() || workspacePath`, where a local
 * workspace path (and any folder inside the repository) is normalised to the repository's top folder.
 */
export function trustTarget(
  workspace: GitRepositoryTrustTarget | undefined,
  cwd: string,
  repositoryRoot: string | null,
): GitRepositoryTrustTarget {
  const identity = workspace?.workspaceIdentity?.trim();
  const workspacePath = repositoryRoot ?? workspace?.workspacePath ?? cwd;
  return isRemoteIdentity(identity) ? { workspacePath, workspaceIdentity: identity } : { workspacePath };
}

export interface HardenedGitRunOptions extends HardenedGitOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** Standard input for the process (for example a patch for `apply -`). */
  input?: Buffer;
  /** Wraps the final command (the desktop's private-state guard); receives the absolute Git and its arguments. */
  wrap?: (file: string, args: string[]) => Promise<{ file: string; args: string[] }>;
}

/** Runs one hardened Git call and collects its output. */
export async function runHardenedGit(cwd: string, args: readonly string[], options: HardenedGitRunOptions) {
  const prepared = await prepareHardenedGit(cwd, args, options);
  const launch = options.wrap ? await options.wrap(prepared.file, prepared.args) : prepared;
  await prepared.verify();
  options.signal?.throwIfAborted();
  return await execGitFile(launch.file, launch.args, {
    cwd,
    env: prepared.env,
    timeoutMs: options.timeoutMs ?? 30_000,
    maxOutputBytes: options.maxOutputBytes ?? 16 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.input ? { input: options.input } : {}),
  });
}

const OVERLAY_ALWAYS_UNSET = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_EXTERNAL_DIFF", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS",
  "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_ATTR_SOURCE", "GIT_NAMESPACE", "GIT_REPLACE_REF_BASE", "GIT_SHALLOW_FILE",
];

/** The prepared environment as an overlay on the inherited one (for the command execution port). */
export function hardenedEnvOverlay(prepared: PreparedHardenedGit, inherited: NodeJS.ProcessEnv = process.env): { set: Record<string, string>; unset: string[] } {
  const set: Record<string, string> = {};
  for (const [key, value] of Object.entries(prepared.env)) {
    if (value !== undefined && inherited[key] !== value) set[key] = value;
  }
  const unset = new Set(Object.keys(inherited).filter((key) => prepared.env[key] === undefined));
  // The port may add variables of its own (a shell environment policy); these never reach Git.
  for (const key of OVERLAY_ALWAYS_UNSET) if (prepared.env[key] === undefined) unset.add(key);
  return { set, unset: [...unset] };
}
