import {
  GIT_TAG_PUSH_TIMEOUT_MS,
  GIT_TAG_TIMEOUT_MS,
  gitHeadCommitResultSchema,
  gitTagCommitIdSchema,
  gitTagCreateRequestSchema,
  gitTagCreateResultSchema,
  gitTagDeleteResultSchema,
  gitTagNameRequestSchema,
  gitTagPushRequestSchema,
  gitTagPushResultSchema,
  gitTagRemotesResultSchema,
  gitTagWorkspaceRequestSchema,
  type GitHeadCommitResult,
  type GitTagCreateRequest,
  type GitTagCreateResult,
  type GitTagDeleteResult,
  type GitTagNameRequest,
  type GitTagPushRequest,
  type GitTagPushResult,
  type GitTagRemotesResult,
  type GitTagWorkspaceRequest,
} from "@orvlet/shared";
import {
  userInitiatedTrust,
  createGitCommandProvider,
  type GitCommandProvider,
  type GitCommandExecutionResult,
} from "./providers/gitCommandProvider.js";
import type { GitCliRepo } from "./repo/gitCliTypes.js";

export interface IGitTagService {
  /** The commit `HEAD` points at, for "Create tag at HEAD" (specs/git-tags.md). */
  getHeadCommit(params: GitTagWorkspaceRequest): Promise<GitHeadCommitResult>;
  /** The repository's configured remote names (`git remote`), the only push targets. */
  listTagRemotes(params: GitTagWorkspaceRequest): Promise<GitTagRemotesResult>;
  /** Lightweight, or annotated when a message is given. Existing names are refused. */
  createTag(params: GitTagCreateRequest): Promise<GitTagCreateResult>;
  /** Deletes the local tag only; remotes are never changed. */
  deleteTag(params: GitTagNameRequest): Promise<GitTagDeleteResult>;
  /** Pushes exactly one tag to one configured remote. */
  pushTag(params: GitTagPushRequest): Promise<GitTagPushResult>;
}

function displayText(value: string): string {
  // eslint-disable-next-line no-control-regex -- Git stderr is untrusted text, never terminal output.
  return value.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ").slice(0, 2048);
}

function requireSuccess(result: GitCommandExecutionResult, action: string): void {
  if (result.timedOut) throw new Error(`Git timed out while ${action}.`);
  if (result.outputTruncated) throw new Error(`Git output exceeded the limit while ${action}.`);
  if (result.exitCode !== 0)
    throw new Error(`Git could not finish ${action}. ${displayText(result.stderr.trim())}`.trim());
}

/** Tags are owned by Git; this service keeps no tag cache or queue (specs/git-tags.md). */
export function createGitTagService(options: {
  repo: GitCliRepo;
  commandProvider?: GitCommandProvider;
}): IGitTagService {
  const commands = options.commandProvider ?? createGitCommandProvider();

  async function run(cwd: string, workspacePath: string, args: string[], timeoutMs = GIT_TAG_TIMEOUT_MS) {
    return await commands.run({
      cwd,
      args,
      ...userInitiatedTrust(args, workspacePath),
      timeoutMs,
      maxOutputBytes: 65_536,
    });
  }

  async function repoRoot(workspacePath: string): Promise<string> {
    const repo = await options.repo.resolveRepository(workspacePath);
    if (!repo.isGitAvailable) throw new Error("Git is unavailable on this workspace's Host.");
    if (!repo.isRepository) throw new Error("This workspace is not a Git repository.");
    return repo.repoRoot;
  }

  async function validTagRef(root: string, workspacePath: string, name: string): Promise<string> {
    const ref = `refs/tags/${name}`;
    const valid = await run(root, workspacePath, ["check-ref-format", ref]);
    if (valid.timedOut || valid.outputTruncated) requireSuccess(valid, "validating the tag name");
    if (valid.exitCode !== 0) {
      throw new Error(`"${displayText(name)}" is not a valid tag name.`);
    }
    return ref;
  }

  /** The commit a tag ref resolves to, or undefined when the tag does not exist. */
  async function tagCommit(root: string, workspacePath: string, ref: string): Promise<string | undefined> {
    const result = await run(root, workspacePath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (result.timedOut || result.outputTruncated) requireSuccess(result, "reading the tag");
    if (result.exitCode !== 0) return undefined;
    return result.stdout.trim();
  }

  async function remotes(root: string, workspacePath: string): Promise<string[]> {
    const result = await run(root, workspacePath, ["remote"]);
    requireSuccess(result, "listing remotes");
    return result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .slice(0, 100);
  }

  return {
    async getHeadCommit(input) {
      const { workspacePath } = gitTagWorkspaceRequestSchema.parse(input);
      const root = await repoRoot(workspacePath);
      const head = await run(root, workspacePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      if (head.timedOut || head.outputTruncated) requireSuccess(head, "reading HEAD");
      if (head.exitCode !== 0) throw new Error("This repository has no commit at HEAD yet.");
      return gitHeadCommitResultSchema.parse({ commitId: head.stdout.trim() });
    },

    async listTagRemotes(input) {
      const { workspacePath } = gitTagWorkspaceRequestSchema.parse(input);
      const root = await repoRoot(workspacePath);
      return gitTagRemotesResultSchema.parse({ remotes: await remotes(root, workspacePath) });
    },

    async createTag(input) {
      const request = gitTagCreateRequestSchema.parse(input);
      const root = await repoRoot(request.workspacePath);
      const ref = await validTagRef(root, request.workspacePath, request.name);
      const object = await run(root, request.workspacePath, ["cat-file", "-t", request.commitId]);
      if (object.timedOut || object.outputTruncated) requireSuccess(object, "checking the commit");
      if (object.exitCode !== 0 || object.stdout.trim() !== "commit") {
        throw new Error("The selected commit is not in this repository. Refresh and try again.");
      }
      if ((await tagCommit(root, request.workspacePath, ref)) !== undefined) {
        throw new Error(`A tag named ${request.name} already exists.`);
      }
      const message = request.message?.trim() ? request.message : undefined;
      // Never `-f`: Git refuses a name created concurrently instead of moving it.
      const args = message
        ? ["tag", "-a", "-m", message, "--", request.name, request.commitId]
        : ["tag", "--", request.name, request.commitId];
      const created = await run(root, request.workspacePath, args);
      if (created.exitCode !== 0 && /already exists/u.test(created.stderr)) {
        throw new Error(`A tag named ${request.name} already exists.`);
      }
      requireSuccess(created, "creating the tag");
      options.repo.invalidate(request.workspacePath);
      return gitTagCreateResultSchema.parse({
        name: request.name,
        commitId: request.commitId,
        annotated: Boolean(message),
      });
    },

    async deleteTag(input) {
      const request = gitTagNameRequestSchema.parse(input);
      const root = await repoRoot(request.workspacePath);
      const ref = await validTagRef(root, request.workspacePath, request.name);
      const commitId = await tagCommit(root, request.workspacePath, ref);
      if (commitId === undefined) throw new Error(`There is no tag named ${request.name}.`);
      const deleted = await run(root, request.workspacePath, ["tag", "-d", "--", request.name]);
      requireSuccess(deleted, "deleting the tag");
      options.repo.invalidate(request.workspacePath);
      return gitTagDeleteResultSchema.parse({
        name: request.name,
        commitId: gitTagCommitIdSchema.parse(commitId),
      });
    },

    async pushTag(input) {
      const request = gitTagPushRequestSchema.parse(input);
      const root = await repoRoot(request.workspacePath);
      const ref = await validTagRef(root, request.workspacePath, request.name);
      if ((await tagCommit(root, request.workspacePath, ref)) === undefined) {
        throw new Error(`There is no tag named ${request.name}.`);
      }
      if (!(await remotes(root, request.workspacePath)).includes(request.remote)) {
        throw new Error(`${request.remote} is not a configured remote of this repository.`);
      }
      // Exactly this tag: no --tags, no --follow-tags, no force.
      const pushed = await run(
        root,
        request.workspacePath,
        ["push", "--no-follow-tags", "--", request.remote, `${ref}:${ref}`],
        GIT_TAG_PUSH_TIMEOUT_MS,
      );
      requireSuccess(pushed, `pushing the tag to ${request.remote}`);
      options.repo.invalidate(request.workspacePath);
      return gitTagPushResultSchema.parse({ name: request.name, remote: request.remote });
    },
  };
}
