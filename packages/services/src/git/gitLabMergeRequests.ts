// GitLab merge request status and task checkout (specs/gitlab-merge-requests.md).
// glab reads the user's existing authentication. This adapter never sends a GitLab write request.
import {
  redactGitHubSecrets,
  runProcess,
} from "./githubService.js";
import { prepareGuardedGit } from "./providers/gitCommandProvider.js";
import {
  buildGitLabMergeRequestDraftText,
  mapGitLabMergeRequest,
  parseGitLabMergeRequestJson,
  parseGitLabMergeRequestUrl,
  parseGitLabProjectRemote,
  sameGitLabProject,
  type GitLabProjectRef,
  type ParsedGitLabMergeRequestUrl,
} from "./gitLabMergeRequestParsing.js";
import {
  gitLabMergeRequestByUrlRequestSchema,
  gitLabMergeRequestCheckoutSchema,
  gitLabMergeRequestRequestSchema,
  gitLabMergeRequestResultSchema,
  gitLabMergeRequestSchema,
  type GitWorktreeCreateResult,
  type GitLabMergeRequest,
  type GitLabMergeRequestByUrlRequest,
  type GitLabMergeRequestCheckout,
  type GitLabMergeRequestError,
  type GitLabMergeRequestErrorCode,
  type GitLabMergeRequestRequest,
  type GitLabMergeRequestResult,
} from "@orvlet/shared";
import { checkoutRefusal, type SharedCheckoutGuard } from "./sharedCheckoutGuard.js";
import type { GitWorktreeService } from "./worktreeService.js";
import {
  createGitCommandProvider,
  type GitCommandProvider,
} from "./providers/gitCommandProvider.js";

const GLAB_TIMEOUT_MS = 30_000;
const GLAB_CHECKOUT_TIMEOUT_MS = 120_000;

function redactCliSecrets(text: string): string {
  return redactGitHubSecrets(text).replace(/\bgl[a-z0-9]*-[A-Za-z0-9_-]{16,}\b/giu, "[redacted]").slice(0, 4000);
}

export interface GitLabMergeRequestService {
  /** Returns the newest open, closed, or merged request whose source branch is the current task branch. */
  getForCurrentBranch(
    request: GitLabMergeRequestRequest,
  ): Promise<GitLabMergeRequestResult<GitLabMergeRequest | null>>;
  /** Reads an MR URL only when it points at this local repository. */
  viewByUrl(
    request: GitLabMergeRequestByUrlRequest,
  ): Promise<GitLabMergeRequestResult<GitLabMergeRequest>>;
  /** Creates a managed worktree and checks out the MR in that new worktree. */
  startFromUrl(
    request: GitLabMergeRequestByUrlRequest,
  ): Promise<GitLabMergeRequestResult<GitLabMergeRequestCheckout>>;
}

export interface GitLabMergeRequestServiceOptions {
  gitCommandProvider?: GitCommandProvider;
  sharedCheckoutGuard?: SharedCheckoutGuard;
  worktrees: Pick<GitWorktreeService, "create" | "remove">;
  glabCommand?: string;
  env?: () => NodeJS.ProcessEnv;
}

interface LocalRepositoryState {
  root: string;
  branch: string | null;
  project: GitLabProjectRef | null;
}

function resultError<T>(code: GitLabMergeRequestErrorCode, message: string): GitLabMergeRequestResult<T> {
  return { ok: false, error: { code, message: redactCliSecrets(message) } };
}

function classifyGlabFailure(stderr: string, exitCode: number | null): GitLabMergeRequestError {
  const text = redactCliSecrets(stderr.trim());
  const lower = text.toLowerCase();
  if (lower.includes("rate limit") || lower.includes("429")) {
    return { code: "rate-limited", message: "GitLab rate limit reached. Try again later." };
  }
  if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("glab auth login") || lower.includes("not logged in")) {
    return { code: "auth", message: "GitLab CLI is not signed in for this host. Sign in with your existing glab configuration." };
  }
  if (lower.includes("404") || lower.includes("not found") || lower.includes("could not find merge request")) {
    return { code: "not-found", message: "The GitLab merge request could not be found." };
  }
  if (lower.includes("could not resolve host") || lower.includes("no such host") || lower.includes("timeout") || lower.includes("dial tcp")) {
    return { code: "network", message: "Could not reach GitLab. Check your network connection." };
  }
  return { code: "failed", message: text || `GitLab CLI exited with code ${String(exitCode)}.` };
}

function glabEnvironment(base: NodeJS.ProcessEnv, host: string): NodeJS.ProcessEnv {
  return {
    ...base,
    GITLAB_HOST: host,
    GLAB_NO_PROMPT: "1",
    NO_PROMPT: "1",
    GLAB_CHECK_UPDATE: "false",
    NO_COLOR: "1",
    CLICOLOR: "0",
    DO_NOT_TRACK: "1",
    GLAB_PAGER: "cat",
    PAGER: "cat",
  };
}

function formatGlabError(result: Awaited<ReturnType<typeof runProcess>>): GitLabMergeRequestError {
  if (result.notFound) return { code: "glab-not-installed", message: "This action needs GitLab CLI (glab)." };
  if (result.timedOut) return { code: "network", message: "GitLab CLI did not finish in time." };
  return classifyGlabFailure(result.stderr, result.exitCode);
}

export function createGitLabMergeRequestService(options: GitLabMergeRequestServiceOptions): GitLabMergeRequestService {
  const git = options.gitCommandProvider ?? createGitCommandProvider();
  const glabCommand = options.glabCommand ?? "glab";
  const readEnv = options.env ?? (() => process.env);

  async function gitOutput(cwd: string, args: string[]): Promise<{ exitCode: number | null; output: string }> {
    const result = await git.run({ cwd, args });
    return { exitCode: result.exitCode, output: result.stdout.trim() };
  }

  async function localRepository(
    request: GitLabMergeRequestRequest,
    allowDetachedWithoutRemote = false,
  ): Promise<GitLabMergeRequestResult<LocalRepositoryState>> {
    if (request.workspaceIdentity?.trim() && request.workspaceIdentity.trim() !== request.workspacePath) {
      return resultError("failed", "GitLab merge request tasks are available for local projects only.");
    }
    const root = await gitOutput(request.workspacePath, ["rev-parse", "--show-toplevel"]);
    if (root.exitCode !== 0 || !root.output) return resultError("not-repository", "This folder is not inside a Git repository.");
    const branchResult = await gitOutput(root.output, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const remoteNameResult = branchResult.exitCode === 0 && branchResult.output
      ? await gitOutput(root.output, ["config", "--get", `branch.${branchResult.output}.remote`])
      : { exitCode: 1, output: "" };
    const remoteName = remoteNameResult.exitCode === 0 && remoteNameResult.output && remoteNameResult.output !== "."
      ? remoteNameResult.output
      : "origin";
    const remote = await gitOutput(root.output, ["remote", "get-url", "--", remoteName]);
    const project = remote.exitCode === 0 ? parseGitLabProjectRemote(remote.output) : null;
    if (!project && !(allowDetachedWithoutRemote && !branchResult.output)) {
      return resultError("no-remote", "This repository has no supported GitLab remote for its current branch.");
    }
    return {
      ok: true,
      value: {
        root: root.output,
        branch: branchResult.exitCode === 0 ? branchResult.output || null : null,
        project,
      },
    };
  }

  async function runGlab(
    cwd: string,
    project: GitLabProjectRef,
    args: string[],
    timeoutMs = GLAB_TIMEOUT_MS,
    env = readEnv(),
  ): Promise<Awaited<ReturnType<typeof runProcess>>> {
    return runProcess(glabCommand, args, {
      cwd,
      env: glabEnvironment(env, project.host),
      timeoutMs,
    });
  }

  async function viewInRepository(
    state: LocalRepositoryState,
    parsedUrl: ParsedGitLabMergeRequestUrl,
  ): Promise<GitLabMergeRequestResult<GitLabMergeRequest>> {
    if (!state.project) return resultError("no-remote", "This repository has no supported GitLab remote.");
    if (!sameGitLabProject(state.project, parsedUrl)) {
      return resultError("failed", "Use a merge request URL from this local GitLab project.");
    }
    const command = await runGlab(state.root, state.project, [
      "mr", "view", String(parsedUrl.iid), "--output", "json", "--repo", state.project.path,
    ]);
    if (command.notFound || command.exitCode !== 0) return { ok: false, error: formatGlabError(command) };
    const raw = parseGitLabMergeRequestJson(command.stdout);
    const request = mapGitLabMergeRequest(raw, state.project, parsedUrl.url);
    if (!request || request.iid !== parsedUrl.iid) {
      return resultError("failed", "GitLab CLI returned merge request data in an unsupported format.");
    }
    return gitLabMergeRequestResultSchema(gitLabMergeRequestSchema).parse({ ok: true, value: request }) as GitLabMergeRequestResult<GitLabMergeRequest>;
  }

  async function viewByUrl(
    input: GitLabMergeRequestByUrlRequest,
  ): Promise<GitLabMergeRequestResult<GitLabMergeRequest>> {
    const request = gitLabMergeRequestByUrlRequestSchema.parse(input);
    const parsedUrl = parseGitLabMergeRequestUrl(request.url);
    if (!parsedUrl) return resultError("failed", "Enter a valid GitLab merge request URL.");
    const repository = await localRepository(request);
    if (!repository.ok) return repository;
    return viewInRepository(repository.value, parsedUrl);
  }

  return {
    async getForCurrentBranch(input) {
      const request = gitLabMergeRequestRequestSchema.parse(input);
      const repository = await localRepository(request, true);
      if (!repository.ok) return repository;
      const { value: state } = repository;
      if (!state.branch) {
        return gitLabMergeRequestResultSchema(gitLabMergeRequestSchema.nullable()).parse({ ok: true, value: null }) as GitLabMergeRequestResult<GitLabMergeRequest | null>;
      }
      if (!state.project) return resultError("no-remote", "This repository has no supported GitLab remote for its current branch.");
      const command = await runGlab(state.root, state.project, [
        "mr", "list", "--all", "--source-branch", state.branch, "--per-page", "100", "--output", "json", "--repo", state.project.path,
      ]);
      if (command.notFound || command.exitCode !== 0) return { ok: false, error: formatGlabError(command) };
      const raw = parseGitLabMergeRequestJson(command.stdout);
      if (!Array.isArray(raw)) return resultError("failed", "GitLab CLI returned merge request data in an unsupported format.");
      const requests = raw
        .map((item) => mapGitLabMergeRequest(item, state.project!))
        .filter((item): item is GitLabMergeRequest => item !== null && item.sourceBranch === state.branch)
        .sort((left, right) => (Date.parse(right.updatedAt ?? "") || 0) - (Date.parse(left.updatedAt ?? "") || 0));
      return gitLabMergeRequestResultSchema(gitLabMergeRequestSchema.nullable()).parse({
        ok: true,
        value: requests[0] ?? null,
      }) as GitLabMergeRequestResult<GitLabMergeRequest | null>;
    },

    viewByUrl,

    async startFromUrl(input) {
      const request = gitLabMergeRequestByUrlRequestSchema.parse(input);
      const parsedUrl = parseGitLabMergeRequestUrl(request.url);
      if (!parsedUrl) return resultError("failed", "Enter a valid GitLab merge request URL.");
      const viewed = await viewByUrl(request);
      if (!viewed.ok) return viewed;
      const mergeRequest = viewed.value;
      const repository = await localRepository(request);
      if (!repository.ok) return repository;
      if (!repository.value.project) return resultError("no-remote", "This repository has no supported GitLab remote.");
      if (!sameGitLabProject(repository.value.project, parsedUrl)) {
        return resultError("failed", "The local GitLab remote changed after merge request preview. Check the URL and try again.");
      }
      let created: GitWorktreeCreateResult;
      try {
        created = await options.worktrees.create({
          workspacePath: repository.value.root,
          title: `mr-${mergeRequest.iid} ${mergeRequest.sourceBranch}`,
          baseRef: "HEAD",
          createdBy: "user",
        });
      } catch (error) {
        return resultError("failed", `Could not create a worktree: ${error instanceof Error ? error.message : String(error)}`);
      }

      const busy = async () => {
        const message = await checkoutRefusal(options.sharedCheckoutGuard, created.worktreePath);
        return message ? resultError<never>("failed", message) : null;
      };
      const rollback = async (): Promise<void> => {
        if (await busy()) return;
        await options.worktrees
          .remove({ workspacePath: repository.value.root, worktreePath: created.worktreePath, deleteBranch: true })
          .catch(() => undefined);
      };
      const beforeDetach = await busy();
      if (beforeDetach) return beforeDetach;
      const detached = await git.run({ cwd: created.worktreePath, args: ["checkout", "--detach"], trust: "user-action" });
      if (detached.exitCode !== 0) {
        await rollback();
        return resultError("failed", `Could not prepare the new worktree: ${redactCliSecrets(detached.stderr.trim())}`);
      }
      const beforeDelete = await busy();
      if (beforeDelete) return beforeDelete;
      const deleteBaseBranch = await git.run({
        cwd: created.worktreePath,
        args: ["branch", "-D", "--", created.branch],
        trust: "user-action",
      });
      if (deleteBaseBranch.exitCode !== 0) {
        await rollback();
        return resultError("failed", `Could not prepare the new worktree branch: ${redactCliSecrets(deleteBaseBranch.stderr.trim())}`);
      }

      let hardened: Awaited<ReturnType<typeof prepareGuardedGit>>;
      try {
        hardened = await prepareGuardedGit(created.worktreePath, ["checkout", "--detach"], {
          trust: "user-action",
          baseEnv: readEnv(),
        });
        const beforeCheckout = await busy();
        if (beforeCheckout) return beforeCheckout;
        await hardened.verify();
      } catch (error) {
        await rollback();
        return resultError("failed", `Could not authorize the new worktree checkout: ${redactCliSecrets(error instanceof Error ? error.message : String(error))}`);
      }
      const command = await runGlab(
        created.worktreePath,
        repository.value.project,
        ["mr", "checkout", String(mergeRequest.iid), "--branch", created.branch, "--repo", repository.value.project.path],
        GLAB_CHECKOUT_TIMEOUT_MS,
        hardened.env,
      );
      if (command.notFound || command.exitCode !== 0) {
        await rollback();
        return { ok: false, error: formatGlabError(command) };
      }
      const branch = await gitOutput(created.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      const head = await gitOutput(created.worktreePath, ["rev-parse", "HEAD"]);
      if (branch.exitCode !== 0 || branch.output !== created.branch || head.exitCode !== 0 || !head.output) {
        await rollback();
        return resultError("failed", "GitLab CLI did not leave the merge request on the new managed branch.");
      }
      return gitLabMergeRequestResultSchema(gitLabMergeRequestCheckoutSchema).parse({
        ok: true,
        value: {
          ...mergeRequest,
          worktreePath: created.worktreePath,
          branch: created.branch,
          checkedOutHeadSha: head.output,
          headMatches: !mergeRequest.headSha || mergeRequest.headSha === head.output,
          draftText: buildGitLabMergeRequestDraftText(mergeRequest),
          ...(created.folderTrust ? { folderTrust: created.folderTrust } : {}),
        },
      }) as GitLabMergeRequestResult<GitLabMergeRequestCheckout>;
    },
  };
}
