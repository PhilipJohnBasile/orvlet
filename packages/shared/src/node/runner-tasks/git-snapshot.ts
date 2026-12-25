// Local Git operations for runner tasks (specs/cloud-runner-sessions.md). The snapshot goes through
// a temporary index, so the user's index, branch and files are never changed; the repository's filter
// and diff drivers are overridden (hardened-git.ts). Shared by `orvlet env` and the desktop Local Host.

import { runHardenedGit } from "../hardened-git/index.js";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driverOverrides, hardenedGitEnv, SAFE_GIT_CONFIG, REPO_DRIVER_KEYS, type GitConfigEntries } from "./hardened-git.js";
import { RunnerTaskError } from "./errors.js";
import { snapshotSecretReason } from "./snapshot-secrets.js";

/** Files a snapshot may record, and the largest bundle sent or copied back. */
export const SNAPSHOT_MAX_FILES = 50_000;
export const BUNDLE_MAX_BYTES = 512 * 1024 * 1024;

export interface GitRunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  /** Extra configuration after the safe one (the repository's driver overrides). */
  config?: GitConfigEntries;
  /** Standard input of the Git process (a patch for `git apply -`). */
  input?: Buffer;
  /** Defaults to 64 MiB. */
  maxOutputBytes?: number;
}

export interface GitCallResult {
  exitCode: number | null;
  stdout: string;
  /** Standard output as Git wrote it (a patch is applied from these bytes, not from `stdout`). */
  stdoutBytes: Buffer;
  stderr: string;
  /** Failed to start, timed out, was killed or passed `maxOutputBytes`. */
  abnormal: boolean;
  /** Standard output passed `maxOutputBytes`; `stdout` holds what came before. */
  truncated: boolean;
}

/** One hardened Git call whose exit code the caller interprets (it never throws for a failed command). */
export async function gitCall(args: readonly string[], options: GitRunOptions): Promise<GitCallResult> {
  const result = await runHardenedGit(options.cwd, args, {
    trust: "internal-write",
    baseEnv: options.env,
    env: hardenedGitEnv(options.env, options.extraEnv),
    extraConfig: [...SAFE_GIT_CONFIG, ...(options.config ?? [])],
    timeoutMs: 60_000,
    maxOutputBytes: options.maxOutputBytes ?? 64 * 1024 * 1024,
    ...(options.input ? { input: options.input } : {}),
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stdoutBytes: result.stdoutBytes,
    stderr: result.stderr,
    abnormal: result.abnormal === true,
    truncated: result.truncated === true,
  };
}

export async function git(args: readonly string[], options: GitRunOptions): Promise<string> {
  const result = await gitCall(args, options);
  if (result.exitCode !== 0 || result.abnormal) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || "command failed, timed out or exceeded its output limit"}`);
  }
  return result.stdout;
}

/**
 * Overrides for the filter and diff drivers the repository's own configuration names (read with the
 * hardened environment, includes followed), so `git add` and `git diff` run none of them.
 */
export async function repoDriverConfig(options: GitRunOptions): Promise<GitConfigEntries> {
  let listed = "";
  try {
    listed = await git(["config", "--name-only", "--get-regexp", REPO_DRIVER_KEYS], options);
  } catch {
    return []; // None configured (exit code 1).
  }
  return driverOverrides(listed.split("\n").filter(Boolean));
}

/** Author for a technical snapshot commit when the repository has no identity configured. */
export async function snapshotIdentityEnv(options: GitRunOptions): Promise<Record<string, string>> {
  try {
    if ((await git(["config", "user.email"], options)).trim()) return {};
  } catch {
    // Not configured.
  }
  return {
    GIT_AUTHOR_NAME: "Orvlet runner snapshot",
    GIT_AUTHOR_EMAIL: "orvlet-runner@localhost",
    GIT_COMMITTER_NAME: "Orvlet runner snapshot",
    GIT_COMMITTER_EMAIL: "orvlet-runner@localhost",
  };
}

export interface WorkingTreeSnapshot {
  root: string;
  baseCommit: string;
  commit: string;
  ref: string;
  /** Whether the snapshot's parent is the base commit (its history is sent). */
  history: boolean;
  /** Files left out because they may contain secrets. */
  leftOut: string[];
}

/**
 * Records the working tree (tracked files with their changes and untracked files `.gitignore` does
 * not exclude) as a commit kept as `ref`: without a parent by default, with HEAD as the parent when
 * `history` is set. Files that may contain secrets are left out: without history every file is
 * checked and a left-out one is absent; with history the paths that differ from HEAD are checked,
 * and a left-out tracked one keeps its last committed content.
 */
export async function snapshotWorkingTree(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  ref: string;
  message: string;
  history?: boolean;
  /** Defaults to SNAPSHOT_MAX_FILES. */
  maxFiles?: number;
}): Promise<WorkingTreeSnapshot> {
  const maxFiles = options.maxFiles ?? SNAPSHOT_MAX_FILES;
  const history = options.history === true;
  let root: string;
  let baseCommit: string;
  try {
    root = (await git(["rev-parse", "--show-toplevel"], options)).trim();
    baseCommit = (await git(["rev-parse", "--verify", "HEAD^{commit}"], { ...options, cwd: root })).trim();
  } catch {
    throw new RunnerTaskError("A runner task needs a Git repository with at least one commit.");
  }
  const config = await repoDriverConfig({ cwd: root, env: options.env });
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-runner-index-"));
  const plain = { cwd: root, env: options.env, config };
  const base = { ...plain, extraEnv: { GIT_INDEX_FILE: join(scratch, "index") } };
  try {
    const tracked = (await git(["ls-files", "-z"], plain)).split("\0").filter(Boolean).length;
    const untracked = (await git(["ls-files", "--others", "--exclude-standard", "-z"], plain)).split("\0").filter(Boolean).length;
    if (tracked + untracked > maxFiles) {
      throw new Error(
        `The project has ${tracked + untracked} files to send; the limit is ${maxFiles}. Add build output to .gitignore.`,
      );
    }
    await git(["read-tree", "HEAD"], base);
    await git(["add", "-A", "--", "."], base);
    const candidates = history
      ? await git(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "HEAD"], base)
      : await git(["ls-files", "--cached", "-z"], base);
    const leftOut: string[] = [];
    for (const path of candidates.split("\0").filter(Boolean)) {
      if (await snapshotSecretReason(root, path)) leftOut.push(path);
    }
    for (const path of leftOut) {
      let keepCommitted = history;
      if (keepCommitted) {
        try {
          await git(["cat-file", "-e", `HEAD:${path}`], base);
        } catch {
          keepCommitted = false;
        }
      }
      await git(keepCommitted ? ["reset", "-q", "HEAD", "--", path] : ["rm", "-q", "--cached", "--", path], base);
    }
    const tree = (await git(["write-tree"], base)).trim();
    const identity = await snapshotIdentityEnv(plain);
    const parents = history ? ["-p", baseCommit] : [];
    const commit = (await git(["commit-tree", tree, ...parents, "-m", options.message], { ...plain, extraEnv: identity })).trim();
    await git(["update-ref", options.ref, commit], plain);
    return { root, baseCommit, commit, ref: options.ref, history, leftOut };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Replays a result fetched from a snapshot without history as one commit on `parent` (the base
 * commit, or the previous fetch): the result's files, with `leftOut` paths restored to their
 * version in `baseCommit` (absent when it has none). Returns the new commit.
 */
export async function replayResult(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  result: string;
  baseCommit: string;
  parent: string;
  leftOut: readonly string[];
  message: string;
}): Promise<string> {
  const config = await repoDriverConfig({ cwd: options.cwd, env: options.env });
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-runner-replay-"));
  const plain = { cwd: options.cwd, env: options.env, config };
  const base = { ...plain, extraEnv: { GIT_INDEX_FILE: join(scratch, "index") } };
  try {
    await git(["read-tree", `${options.result}^{tree}`], base);
    for (const path of options.leftOut) {
      await git(["rm", "-q", "--cached", "--ignore-unmatch", "--", path], base);
      let inBase = true;
      try {
        await git(["cat-file", "-e", `${options.baseCommit}:${path}`], base);
      } catch {
        inBase = false;
      }
      if (inBase) await git(["reset", "-q", options.baseCommit, "--", path], base);
    }
    const tree = (await git(["write-tree"], base)).trim();
    const identity = await snapshotIdentityEnv(plain);
    return (await git(["commit-tree", tree, "-p", options.parent, "-m", options.message], { ...plain, extraEnv: identity })).trim();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** A bundle of `ref` and what it reaches (only the snapshot itself when it has no parent). */
export async function createBundle(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  ref: string;
  file: string;
}): Promise<void> {
  await git(["bundle", "create", options.file, options.ref], options);
  const { size } = await stat(options.file);
  if (size > BUNDLE_MAX_BYTES) {
    throw new Error(`The snapshot is ${Math.ceil(size / 1024 / 1024)} MiB; the limit is ${BUNDLE_MAX_BYTES / 1024 / 1024} MiB.`);
  }
}
