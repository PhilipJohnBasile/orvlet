// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GitLab merge-request lifecycle actions (specs/forge-files-worktree-dx.md):
// revert merged MR, resolve/unresolve overview discussions, and toggle fork maintainer edits.
import type { ForgeAcknowledgement } from "@orvlet/shared";
import {
  ForgeFailure,
  classifyHttpStatus,
  parseJson,
  redactForgeSecrets,
  requireCli,
  type ForgeContext,
} from "./forgeProvider.js";
import { forgeRepositoryPath } from "./forgeRemote.js";

interface RawGitLabMrLifecycle {
  iid: number;
  title?: string;
  state?: string;
  web_url?: string;
  target_branch?: string;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  allow_collaboration?: boolean | null;
}

interface RawGitLabRevertResponse {
  iid?: number;
  web_url?: string;
  id?: string | number;
  title?: string;
}

interface RawGitLabCommit {
  id?: string;
}

interface RawGitLabDiscussion {
  id?: string;
  notes?: Array<{ resolvable?: boolean; resolved?: boolean }>;
}

const SAFE_DISCUSSION_ID = /^[A-Za-z0-9._-]+$/u;
const SAFE_BRANCH_NAME = /^[A-Za-z0-9._/-]+$/u;

export function gitLabProjectApiPath(ctx: ForgeContext): string {
  return `projects/${encodeURIComponent(forgeRepositoryPath(ctx.remote))}`;
}

export function gitLabApiUrl(ctx: ForgeContext, apiPath: string): string {
  const cleanPath = apiPath.replace(/^\/+/u, "");
  return `${ctx.remote.scheme}://${ctx.remote.authority}${ctx.remote.subPath}/api/v4/${cleanPath}`;
}

function glabEnv(ctx: ForgeContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...ctx.authService.cliEnv(),
    GITLAB_HOST: ctx.remote.authority,
    GLAB_CHECK_UPDATE: "false",
    GLAB_PAGER: "cat",
  };
  if (ctx.remote.scheme === "http") env.GITLAB_URL = `http://${ctx.remote.authority}`;
  const method = ctx.auth.status.method;
  const token = ctx.auth.token;
  if (token && (method === "saved-token" || method === "env-token")) env.GITLAB_TOKEN = token;
  return env;
}

export interface GitLabApiResponse<T> {
  status: number;
  data: T;
  rawText: string;
}

function shouldUseHttpTransport(ctx: ForgeContext): boolean {
  const method = ctx.auth.status.method;
  return Boolean(ctx.auth.token && (method === "saved-token" || method === "env-token"));
}

/**
 * Calls GitLab REST v4 directly over HTTP (`ctx.fetch`) for token sessions, or through `glab api`
 * for CLI sessions. Returns status + decoded JSON for HTTP, or throws `ForgeFailure` on error
 * unless `allowStatuses` includes the HTTP status.
 */
export async function gitLabApiCall<T>(
  ctx: ForgeContext,
  method: "GET" | "POST" | "PUT" | "DELETE",
  apiPath: string,
  options?: { body?: unknown; allowStatuses?: readonly number[] },
): Promise<GitLabApiResponse<T>> {
  const allow = options?.allowStatuses ?? [];
  if (shouldUseHttpTransport(ctx)) {
    let response: Response;
    try {
      response = await ctx.fetch(gitLabApiUrl(ctx, apiPath), {
        method,
        headers: {
          Accept: "application/json",
          "User-Agent": "Orvlet",
          "PRIVATE-TOKEN": ctx.auth.token!,
          ...(options?.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(options?.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (error) {
      throw new ForgeFailure(
        "network",
        `Could not reach ${ctx.remote.host}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const rawText = await response.text();
    if (!response.ok && !allow.includes(response.status)) {
      throw classifyGitLabError(response.status, rawText);
    }
    const trimmed = rawText.trim();
    if (!trimmed) return { status: response.status, data: undefined as T, rawText };
    try {
      return { status: response.status, data: JSON.parse(trimmed) as T, rawText };
    } catch {
      if (allow.includes(response.status)) return { status: response.status, data: undefined as T, rawText };
      throw new ForgeFailure("failed", "GitLab returned data in an unsupported format.");
    }
  }

  const args = ["api", "--method", method, apiPath];
  let input: string | undefined;
  if (options?.body !== undefined) {
    args.push("--header", "Content-Type: application/json", "--input", "-");
    input = JSON.stringify(options.body);
  }
  const result = await ctx.run(ctx.authService.command("glab"), args, {
    cwd: ctx.cwd,
    env: glabEnv(ctx),
    timeoutMs: 30_000,
    ...(input === undefined ? {} : { input }),
  });
  if (result.exitCode !== 0 && allow.length > 0) {
    const combined = `${result.stderr}\n${result.stdout}`;
    const statusMatch = /\b(404|405|409|422)\b/u.exec(combined);
    const status = statusMatch ? Number(statusMatch[1]) : 500;
    if (allow.includes(status)) {
      return { status, data: undefined as T, rawText: combined };
    }
  }
  requireCli(result, "glab");
  const trimmed = result.stdout.trim();
  return {
    status: 200,
    data: (trimmed ? parseJson<T>(trimmed, "glab") : undefined) as T,
    rawText: result.stdout,
  };
}

function extractGitLabErrorMessage(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown; error?: unknown };
    if (typeof parsed.message === "string") return redactForgeSecrets(parsed.message);
    if (Array.isArray(parsed.message)) return redactForgeSecrets(parsed.message.map(String).join("; "));
    if (typeof parsed.error === "string") return redactForgeSecrets(parsed.error);
  } catch {
    // Plain text response.
  }
  return redactForgeSecrets(trimmed).slice(0, 300);
}

function classifyGitLabError(status: number, rawText: string): ForgeFailure {
  const detail = extractGitLabErrorMessage(rawText);
  if (status === 409) {
    return new ForgeFailure("failed", detail ? `GitLab conflict: ${detail}` : "GitLab reported a conflict.");
  }
  if (status === 400 || status === 422) {
    return new ForgeFailure("invalid", detail || `GitLab rejected this request (${status}).`);
  }
  return classifyHttpStatus(status, detail || rawText);
}

function validateBranchOption(branch: string | undefined): string | undefined {
  if (branch === undefined) return undefined;
  const trimmed = branch.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("..") || !SAFE_BRANCH_NAME.test(trimmed)) {
    throw new ForgeFailure("invalid", "Enter a valid branch name without spaces, '..', or a leading '-'.");
  }
  return trimmed;
}

async function resolveRevertCommitSha(ctx: ForgeContext, number: number, mr: RawGitLabMrLifecycle): Promise<string | null> {
  const direct = mr.merge_commit_sha?.trim() || mr.squash_commit_sha?.trim();
  if (direct) return direct;
  const commits = await gitLabApiCall<RawGitLabCommit[]>(
    ctx,
    "GET",
    `${gitLabProjectApiPath(ctx)}/merge_requests/${number}/commits?per_page=2`,
  );
  if (!Array.isArray(commits.data) || commits.data.length !== 1) return null;
  return commits.data[0]?.id?.trim() || null;
}

/**
 * Reverts a merged GitLab merge request. Prefers `POST /projects/:id/merge_requests/:iid/revert`;
 * if the server responds 404/405, falls back to creating a revert branch, reverting the merge/squash
 * commit, and opening a revert merge request (cleaning up the temporary branch on any failure/conflict).
 */
export async function revertGitLabMergeRequest(
  ctx: ForgeContext,
  number: number,
  options?: { branch?: string },
): Promise<ForgeAcknowledgement> {
  const requestedBranch = validateBranchOption(options?.branch);
  const projectPath = gitLabProjectApiPath(ctx);
  const { data: mr } = await gitLabApiCall<RawGitLabMrLifecycle>(
    ctx,
    "GET",
    `${projectPath}/merge_requests/${number}`,
  );
  if (mr.state !== "merged") {
    throw new ForgeFailure("invalid", `Merge request !${number} is ${mr.state ?? "not merged"}; only a merged merge request can be reverted.`);
  }

  const directBody = requestedBranch ? { branch: requestedBranch } : {};
  const direct = await gitLabApiCall<RawGitLabRevertResponse>(
    ctx,
    "POST",
    `${projectPath}/merge_requests/${number}/revert`,
    { body: directBody, allowStatuses: [404, 405] },
  );
  if (direct.status >= 200 && direct.status < 300) {
    const revertedIid = direct.data?.iid;
    return {
      url: direct.data?.web_url ?? null,
      message: revertedIid
        ? `Opened revert merge request !${revertedIid} for !${number}.`
        : `Reverted merge request !${number}.`,
    };
  }

  const commitSha = await resolveRevertCommitSha(ctx, number, mr);
  if (!commitSha) {
    throw new ForgeFailure(
      "invalid",
      `Merge request !${number} landed as several commits without a merge or squash commit, so there is no single commit to revert.`,
    );
  }
  const targetBranch = mr.target_branch?.trim();
  if (!targetBranch) {
    throw new ForgeFailure("failed", `GitLab did not report a target branch for merge request !${number}.`);
  }
  const branch = requestedBranch ?? `revert-${commitSha.slice(0, 8)}`;
  await gitLabApiCall(ctx, "POST", `${projectPath}/repository/branches`, {
    body: { branch, ref: targetBranch },
  });
  try {
    await gitLabApiCall(ctx, "POST", `${projectPath}/repository/commits/${encodeURIComponent(commitSha)}/revert`, {
      body: { branch },
    });
    const created = await gitLabApiCall<RawGitLabRevertResponse>(ctx, "POST", `${projectPath}/merge_requests`, {
      body: {
        source_branch: branch,
        target_branch: targetBranch,
        title: `Revert "${mr.title ?? `!${number}`}"`,
        description: `This reverts merge request !${number}.`,
        remove_source_branch: true,
      },
    });
    const createdIid = created.data?.iid;
    return {
      url: created.data?.web_url ?? null,
      message: createdIid
        ? `Opened revert merge request !${createdIid} for !${number}.`
        : `Created revert branch ${branch} for merge request !${number}.`,
    };
  } catch (error) {
    await gitLabApiCall(ctx, "DELETE", `${projectPath}/repository/branches/${encodeURIComponent(branch)}`, {
      allowStatuses: [404],
    }).catch(() => undefined);
    throw error;
  }
}

/** Resolves or unresolves an overview or diff discussion via GitLab's Discussions API. */
export async function resolveGitLabOverviewDiscussion(
  ctx: ForgeContext,
  number: number,
  discussionId: string,
  resolved: boolean,
): Promise<ForgeAcknowledgement> {
  const id = discussionId.trim();
  if (!id || id.startsWith("-") || !SAFE_DISCUSSION_ID.test(id)) {
    throw new ForgeFailure("invalid", "Enter a valid GitLab discussion identifier.");
  }
  const projectPath = gitLabProjectApiPath(ctx);
  await gitLabApiCall<RawGitLabDiscussion>(
    ctx,
    "PUT",
    `${projectPath}/merge_requests/${number}/discussions/${encodeURIComponent(id)}`,
    { body: { resolved } },
  );
  return {
    url: null,
    message: resolved
      ? `Resolved discussion ${id} on merge request !${number}.`
      : `Reopened discussion ${id} on merge request !${number}.`,
  };
}

/** Toggles fork maintainer edits (`allow_collaboration`) on an open GitLab merge request. */
export async function setGitLabAllowCollaboration(
  ctx: ForgeContext,
  number: number,
  allowCollaboration: boolean,
): Promise<ForgeAcknowledgement> {
  const projectPath = gitLabProjectApiPath(ctx);
  const { data: mr } = await gitLabApiCall<RawGitLabMrLifecycle>(
    ctx,
    "GET",
    `${projectPath}/merge_requests/${number}`,
  );
  if (mr.state !== "opened") {
    throw new ForgeFailure(
      "invalid",
      `Merge request !${number} is ${mr.state ?? "closed"}; maintainer edit access can only be changed on an open merge request.`,
    );
  }
  const { data: updated } = await gitLabApiCall<RawGitLabMrLifecycle>(
    ctx,
    "PUT",
    `${projectPath}/merge_requests/${number}`,
    { body: { allow_collaboration: allowCollaboration } },
  );
  return {
    url: updated?.web_url ?? mr.web_url ?? null,
    message: allowCollaboration
      ? `Allowed edits from maintainers on merge request !${number}.`
      : `Disallowed edits from maintainers on merge request !${number}.`,
  };
}
