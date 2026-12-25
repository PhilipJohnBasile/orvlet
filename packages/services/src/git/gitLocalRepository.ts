import { createHash } from "node:crypto";
import { realpath, stat, type FileHandle } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { isReadOnlyGitCommand, type GitTrust } from "@orvlet/shared/node/hardened-git";
import {
  createGitCommandProvider,
  type GitCommandProvider,
  type GitCommandExecutionResult,
} from "./providers/gitCommandProvider.js";
import type { GitCliRepo } from "./repo/gitCliTypes.js";
import { decodeGitPathOutput } from "./repo/gitPathOutput.js";

export interface GitLocalIdentity {
  repoRoot: string;
  gitDirectory: string;
  repositoryId: string;
}
export type GitLocalRun = (
  args: string[],
  maxOutputBytes?: number,
  env?: NodeJS.ProcessEnv,
  /** Defaults to `read` for reads and `user-action` for changes (specs/git-hardening.md). */
  trust?: GitTrust,
  stdoutFile?: FileHandle,
) => Promise<GitCommandExecutionResult>;
export function gitLocalText(value: string): string {
  // eslint-disable-next-line no-control-regex -- Git metadata and diagnostics are untrusted text.
  return value.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ").slice(0, 2048);
}
export function gitLocalSuccess(result: GitCommandExecutionResult, action: string): void {
  if (result.timedOut)
    throw new Error(`Git timed out while ${action}. Refresh; do not automatically retry.`);
  if (result.outputTruncated)
    throw new Error(`Git output exceeded the limit while ${action}. Refresh before continuing.`);
  if (result.exitCode !== 0)
    throw new Error(`Git could not finish ${action}. ${gitLocalText(result.stderr.trim())}`);
}
async function directoryIdentity(directory: string, label: string): Promise<string> {
  const canonical = await realpath(directory);
  const info = await stat(canonical, { bigint: true });
  if (!info.isDirectory())
    throw new Error(`The repository directory is unavailable. Refresh ${label}.`);
  return `${canonical}\0${info.dev}\0${info.ino}\0${info.birthtimeNs}`;
}

/** One bounded local Git command/identity path; callers own admission and accepted Git state. */
export function createGitLocalRepository(options: {
  repo: GitCliRepo;
  commandProvider?: GitCommandProvider;
  operationName: string;
  refreshLabel: string;
}) {
  const commands = options.commandProvider ?? createGitCommandProvider();
  return async (workspacePath: string) => {
    const repo = await options.repo.resolveRepository(workspacePath);
    if (!repo.isGitAvailable) throw new Error("Git is unavailable on this workspace's Host.");
    if (!repo.isRepository) throw new Error("This workspace is not a Git repository.");
    const deadline = Date.now() + 120_000;
    const run: GitLocalRun = async (args, maxOutputBytes = 32_768, env, trust, stdoutFile) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new Error(
          `The ${options.operationName} operation exceeded its deadline. Refresh before retrying.`,
        );
      // Hardened by the provider (specs/git-hardening.md): reads at `read`, the user's changes at
      // `user-action` (the repository's hooks run only once the user trusts it), Orvlet's own
      // plumbing at `internal-write` when the caller says so.
      const level: GitTrust = trust ?? (isReadOnlyGitCommand(args) ? "read" : "user-action");
      return await commands.run({
        cwd: repo.repoRoot,
        args: ["--no-replace-objects", ...args],
        timeoutMs: Math.min(30_000, remaining),
        maxOutputBytes,
        ...(stdoutFile ? { stdoutFile } : {}),
        ...(env ? { env } : {}),
        trust: level,
        ...(level === "user-action" ? { workspace: { workspacePath } } : {}),
      });
    };
    const readPath = async (flag: string) => {
      const result = await run(["rev-parse", "--path-format=absolute", flag]);
      gitLocalSuccess(result, "identifying the repository");
      return decodeGitPathOutput(result.stdout);
    };
    const gitDirectory = await readPath("--git-dir");
    const commonPath = await readPath("--git-common-dir");
    const commonDirectory = await realpath(resolvePath(repo.repoRoot, commonPath));
    const readIdentity = async () =>
      createHash("sha256")
        .update(await directoryIdentity(gitDirectory, options.refreshLabel))
        .update(await directoryIdentity(commonDirectory, options.refreshLabel))
        .digest("hex");
    const identity: GitLocalIdentity = {
      repoRoot: repo.repoRoot,
      gitDirectory,
      repositoryId: await readIdentity(),
    };
    return {
      ...identity,
      commonDirectory,
      run,
      async assertIdentity(expected: GitLocalIdentity) {
        const latest = await options.repo.resolveRepository(workspacePath);
        const currentGitDirectory = await readPath("--git-dir");
        const currentCommonDirectory = await realpath(resolvePath(repo.repoRoot, await readPath("--git-common-dir")));
        if (
          !latest.isGitAvailable || !latest.isRepository || latest.repoRoot !== identity.repoRoot ||
          expected.repoRoot !== identity.repoRoot ||
          expected.gitDirectory !== gitDirectory || currentGitDirectory !== gitDirectory ||
          currentCommonDirectory !== commonDirectory ||
          expected.repositoryId !== (await readIdentity())
        )
          throw new Error(
            `The workspace repository changed. Refresh ${options.refreshLabel} before continuing.`,
          );
      },
    };
  };
}
export type GitLocalRepository = Awaited<ReturnType<ReturnType<typeof createGitLocalRepository>>>;
