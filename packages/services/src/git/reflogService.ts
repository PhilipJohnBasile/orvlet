import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import {
  GIT_REFLOG_MAX_ENTRIES,
  GIT_REFLOG_MAX_OUTPUT_BYTES,
  GIT_REFLOG_TIMEOUT_MS,
  gitReflogCommitIdSchema,
  gitReflogRequestSchema,
  gitReflogResultSchema,
  gitReflogRecoveryRequestSchema,
  gitReflogRecoveryResultSchema,
  type GitReflogEntry,
  type GitReflogRequest,
  type GitReflogRecoveryRequest,
} from "@orvlet/shared";
import {
  userInitiatedTrust,
  createGitCommandProvider,
  type GitCommandProvider,
  type GitCommandExecutionResult,
} from "./providers/gitCommandProvider.js";
import type { GitCliRepo } from "./repo/gitCliTypes.js";

function displayText(value: string): string {
  // Reflog metadata is untrusted text, never terminal output or markup.
  // eslint-disable-next-line no-control-regex -- Remove literal terminal controls from untrusted metadata.
  return value.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ").slice(0, 2048);
}

export function parseGitReflog(output: string): GitReflogEntry[] {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 3 !== 0 || (output.length > 0 && !output.endsWith("\0"))) {
    throw new Error("Git returned an incomplete reflog record. Refresh and try again.");
  }
  const entries: GitReflogEntry[] = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const commitId = fields[index]!;
    if (!gitReflogCommitIdSchema.safeParse(commitId).success) {
      throw new Error("Git returned an invalid reflog record. Refresh and try again.");
    }
    entries.push({
      commitId,
      selector: displayText(fields[index + 1]!),
      message: displayText(fields[index + 2]!),
    });
  }
  return entries;
}

function requireSuccess(result: GitCommandExecutionResult, action: string): void {
  if (result.timedOut)
    throw new Error(`Git timed out while ${action}. Refresh before trying again.`);
  if (result.outputTruncated) throw new Error(`Git output exceeded the limit while ${action}.`);
  if (result.exitCode !== 0)
    throw new Error(`Git could not finish ${action}. ${displayText(result.stderr.trim())}`);
}

async function repositoryIdentity(gitDirectory: string): Promise<string> {
  const canonical = await realpath(gitDirectory);
  const info = await stat(canonical, { bigint: true });
  if (!info.isDirectory()) throw new Error("The Git directory is unavailable. Refresh the reflog.");
  return createHash("sha256")
    .update(`${canonical}\0${info.dev}\0${info.ino}\0${info.birthtimeNs}`)
    .digest("hex");
}

/** Reflog state is owned by Git; there is no accepted recovery cache or background queue. */
export function createGitReflogService(options: {
  repo: GitCliRepo;
  commandProvider?: GitCommandProvider;
}) {
  const commands = options.commandProvider ?? createGitCommandProvider();
  async function run(cwd: string, args: string[], maxOutputBytes = 32_768) {
    return await commands.run({
      cwd,
      args: ["--no-replace-objects", ...args],
      // Reflog reads at `read`; recovering a commit onto a branch is the user's action.
      ...userInitiatedTrust(args),
      timeoutMs: GIT_REFLOG_TIMEOUT_MS,
      maxOutputBytes,
    });
  }
  async function resolve(workspacePath: string) {
    const repo = await options.repo.resolveRepository(workspacePath);
    if (!repo.isGitAvailable) throw new Error("Git is unavailable on this workspace's Host.");
    if (!repo.isRepository) throw new Error("This workspace is not a Git repository.");
    const directory = await run(repo.repoRoot, ["rev-parse", "--absolute-git-dir"]);
    requireSuccess(directory, "identifying the repository");
    const gitDirectory = directory.stdout.trim();
    return {
      repoRoot: repo.repoRoot,
      gitDirectory,
      repositoryId: await repositoryIdentity(gitDirectory),
    };
  }
  return {
    async getReflog(input: GitReflogRequest) {
      const { workspacePath } = gitReflogRequestSchema.parse(input);
      const identity = await resolve(workspacePath);
      const result = await run(
        identity.repoRoot,
        [
          "reflog",
          "show",
          "--all",
          "--date=iso-strict",
          "--no-abbrev",
          "--no-color",
          "--no-show-signature",
          "--no-notes",
          "--no-patch",
          "-z",
          "--format=%H%x00%gD%x00%gs",
          `--max-count=${GIT_REFLOG_MAX_ENTRIES + 1}`,
        ],
        GIT_REFLOG_MAX_OUTPUT_BYTES,
      );
      requireSuccess(result, "reading reflog history");
      const entries = parseGitReflog(result.stdout);
      return gitReflogResultSchema.parse({
        ...identity,
        entries: entries.slice(0, GIT_REFLOG_MAX_ENTRIES),
        truncated: entries.length > GIT_REFLOG_MAX_ENTRIES,
      });
    },
    async recoverReflogCommit(input: GitReflogRecoveryRequest) {
      const request = gitReflogRecoveryRequestSchema.parse(input);
      const identity = await resolve(request.workspacePath);
      if (
        identity.repoRoot !== request.repoRoot ||
        identity.gitDirectory !== request.gitDirectory ||
        identity.repositoryId !== request.repositoryId
      ) {
        throw new Error("The workspace repository changed. Refresh the reflog before recovering.");
      }
      const ref = `refs/heads/${request.branchName}`;
      const valid = await run(identity.repoRoot, ["check-ref-format", ref]);
      if (valid.timedOut || valid.outputTruncated)
        requireSuccess(valid, "validating the branch name");
      if (valid.exitCode !== 0)
        throw new Error("Enter a valid new branch name (no spaces, '..', '@{' or trailing slash).");
      const object = await run(identity.repoRoot, ["cat-file", "-t", request.commitId]);
      if (object.timedOut || object.outputTruncated)
        requireSuccess(object, "checking the selected commit");
      if (object.exitCode !== 0 || object.stdout.trim() !== "commit") {
        throw new Error(
          "The selected commit is unavailable or has been pruned. Refresh the reflog; recovery cannot fetch missing objects.",
        );
      }
      // An expected zero id is atomic create-only. --no-deref also refuses an existing symbolic ref.
      if ((await repositoryIdentity(identity.gitDirectory)) !== request.repositoryId) {
        throw new Error("The workspace repository changed. Refresh the reflog before recovering.");
      }
      const created = await run(identity.repoRoot, [
        "update-ref",
        "--no-deref",
        "--create-reflog",
        "-m",
        "Orvlet reflog recovery",
        ref,
        request.commitId,
        "0".repeat(request.commitId.length),
      ]);
      requireSuccess(created, "creating the recovery branch (the name must not already exist)");
      options.repo.invalidate(request.workspacePath);
      return gitReflogRecoveryResultSchema.parse({
        branchName: request.branchName,
        commitId: request.commitId,
      });
    },
  };
}
