// GitLab merge-request write and review lifecycle through glab (specs/source-control-forges.md, row 3031).
// glab's own login does the authentication; a token the user saved or enabled for this host is handed to glab
// as GITLAB_TOKEN for the single call. Orvlet keeps no GitLab credential store beyond the per-host token of row 3036.
import type {
  ForgeAcknowledgement, ForgeCapability, ForgeCheck, ForgeCreateRequest, ForgeLineCommentRequest,
  ForgePullRequest, ForgeReviewRequest,
} from "@orvlet/shared";
import {
  ForgeFailure, parseJson, requireCli, type ForgeContext, type ForgeMergeOptions, type ForgeProvider,
} from "./forgeProvider.js";
import { forgeRepositoryPath } from "./forgeRemote.js";
import {
  resolveGitLabOverviewDiscussion,
  revertGitLabMergeRequest,
  setGitLabAllowCollaboration,
} from "./gitlabMergeRequestLifecycle.js";

interface RawMr {
  iid: number; title?: string; description?: string | null; state?: string; draft?: boolean; web_url?: string;
  source_branch?: string; target_branch?: string; author?: { username?: string } | null;
  reviewers?: Array<{ username?: string }> | null; sha?: string | null; updated_at?: string | null;
  detailed_merge_status?: string; merge_status?: string;
  allow_collaboration?: boolean | null;
  labels?: Array<string | { name?: string; color?: string | null; description?: string | null }> | null;
  diff_refs?: { base_sha?: string; start_sha?: string; head_sha?: string } | null;
}

function mapMrLabels(raw: RawMr["labels"]): ForgePullRequest["labels"] {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const labels = raw
    .map((entry) =>
      typeof entry === "string"
        ? { name: entry }
        : entry?.name
          ? { name: entry.name, ...(entry.color !== undefined ? { color: entry.color } : {}), ...(entry.description !== undefined ? { description: entry.description } : {}) }
          : null,
    )
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  return labels.length > 0 ? labels : undefined;
}

function mapMr(ctx: ForgeContext, raw: RawMr): ForgePullRequest {
  const state = raw.state === "merged" ? "merged" : raw.state === "closed" || raw.state === "locked" ? "closed" : "open";
  const status = raw.detailed_merge_status ?? raw.merge_status;
  const labels = mapMrLabels(raw.labels);
  return {
    kind: "gitlab", host: ctx.remote.host, number: raw.iid, title: raw.title ?? "", body: raw.description ?? "", state,
    draft: raw.draft === true, url: raw.web_url ?? "", sourceBranch: raw.source_branch ?? "", targetBranch: raw.target_branch ?? "",
    author: raw.author?.username ?? null, reviewers: (raw.reviewers ?? []).map((u) => u.username ?? "").filter(Boolean),
    mergeable: status === undefined ? null : status === "mergeable" || status === "can_be_merged" ? true : status === "checking" || status === "unchecked" ? null : false,
    headSha: raw.sha ?? raw.diff_refs?.head_sha ?? null, updatedAt: raw.updated_at ?? null,
    ...(raw.allow_collaboration !== undefined ? { allowCollaboration: raw.allow_collaboration } : {}),
    ...(labels ? { labels } : {}),
  };
}

function project(ctx: ForgeContext): string {
  return forgeRepositoryPath(ctx.remote);
}

function projectApi(ctx: ForgeContext): string {
  return `projects/${encodeURIComponent(project(ctx))}`;
}

function glabEnv(ctx: ForgeContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...ctx.authService.cliEnv(), GITLAB_HOST: ctx.remote.authority, GLAB_CHECK_UPDATE: "false", GLAB_PAGER: "cat" };
  if (ctx.remote.scheme === "http") env.GITLAB_URL = `http://${ctx.remote.authority}`;
  const method = ctx.auth.status.method;
  const token = ctx.auth.token;
  if (token && (method === "saved-token" || method === "env-token")) env.GITLAB_TOKEN = token;
  return env;
}

async function glab(ctx: ForgeContext, args: string[], input?: string): Promise<string> {
  const result = requireCli(await ctx.run(ctx.authService.command("glab"), args, {
    cwd: ctx.cwd, env: glabEnv(ctx), timeoutMs: 30_000, ...(input === undefined ? {} : { input }),
  }), "glab");
  return result.stdout;
}

async function glabApi<T>(ctx: ForgeContext, method: string, path: string, fields: Array<[string, string]> = [], json?: unknown): Promise<T> {
  const args = ["api", "--method", method, path];
  let input: string | undefined;
  if (json !== undefined) {
    // Nested bodies (diff positions) go as one JSON document on stdin: glab refuses bracketed field names there.
    args.push("--header", "Content-Type: application/json", "--input", "-");
    input = JSON.stringify(json);
  } else {
    for (const [name, value] of fields) args.push("--raw-field", `${name}=${value}`);
  }
  const text = (await glab(ctx, args, input)).trim();
  return (text ? parseJson<T>(text, "glab") : undefined) as T;
}

export function createGitLabProvider(): ForgeProvider {
  async function allowedMethods(ctx: ForgeContext): Promise<Array<"merge" | "squash" | "rebase">> {
    const info = await glabApi<{ merge_method?: string; squash_option?: string }>(ctx, "GET", projectApi(ctx));
    const out: Array<"merge" | "squash" | "rebase"> = [];
    const method = info.merge_method ?? "merge";
    if (method === "merge" || method === "rebase_merge") out.push("merge");
    if (method === "rebase_merge" || method === "ff") out.push("rebase");
    if (info.squash_option !== "never") out.push("squash");
    return out;
  }

  return {
    capabilities(ctx): ForgeCapability[] {
      return ctx.auth.status.method === "none" || ctx.auth.status.method === "off"
        ? []
        : [
            "read", "create", "edit", "approve", "request-changes", "line-comment",
            "request-reviewers", "merge", "checks", "reopen",
            "revert", "resolve-discussion", "allow-collaboration",
          ];
    },

    async list(ctx, state) {
      const query = state === "all" ? "all" : state === "open" ? "opened" : state;
      const raw = await glabApi<RawMr[]>(ctx, "GET", `${projectApi(ctx)}/merge_requests?state=${query}&per_page=50&order_by=updated_at`);
      return raw.map((item) => mapMr(ctx, item));
    },

    async get(ctx, number) {
      return mapMr(ctx, await glabApi<RawMr>(ctx, "GET", `${projectApi(ctx)}/merge_requests/${number}`));
    },

    async create(ctx, request: ForgeCreateRequest) {
      const body = typeof request.body === "string" ? request.body : "";
      const args = ["mr", "create", "--repo", project(ctx), "--title", request.title, "--description", body,
        "--source-branch", request.sourceBranch, "--target-branch", request.targetBranch, "--yes", "--no-editor"];
      if (request.draft) args.push("--draft");
      await glab(ctx, args);
      const found = (await glabApi<RawMr[]>(ctx, "GET", `${projectApi(ctx)}/merge_requests?state=opened&source_branch=${encodeURIComponent(request.sourceBranch)}`))
        .find((item) => item.source_branch === request.sourceBranch);
      if (!found) throw new ForgeFailure("failed", "glab created the merge request but it could not be read back.");
      return mapMr(ctx, found);
    },

    async edit(ctx, number, title, body): Promise<ForgeAcknowledgement> {
      await glab(ctx, ["mr", "update", String(number), "--repo", project(ctx), "--title", title, "--description", body]);
      return { url: null, message: `Updated merge request !${number}.` };
    },

    async review(ctx, request: ForgeReviewRequest): Promise<ForgeAcknowledgement> {
      const body = typeof request.body === "string" ? request.body : "";
      const n = String(request.number);
      if (request.decision === "approve") {
        await glab(ctx, ["mr", "approve", n, "--repo", project(ctx)]);
        if (body.trim()) await glab(ctx, ["mr", "note", n, "--repo", project(ctx), "--message", body]);
        return { url: null, message: "Approved." };
      }
      if (!body.trim()) throw new ForgeFailure("invalid", "This review needs a comment.");
      if (request.decision === "request-changes") {
        // GitLab has no blocking "request changes" through glab: revoke any approval and leave the comment.
        await glab(ctx, ["mr", "unapprove", n, "--repo", project(ctx)]).catch(() => "");
        await glab(ctx, ["mr", "note", n, "--repo", project(ctx), "--message", body]);
        return { url: null, message: "Requested changes (approval withdrawn and comment posted)." };
      }
      await glab(ctx, ["mr", "note", n, "--repo", project(ctx), "--message", body]);
      return { url: null, message: "Commented." };
    },

    async lineComment(ctx, request: ForgeLineCommentRequest): Promise<ForgeAcknowledgement> {
      const mr = await glabApi<RawMr>(ctx, "GET", `${projectApi(ctx)}/merge_requests/${request.number}`);
      const refs = mr.diff_refs;
      if (!refs?.base_sha || !refs.start_sha || !refs.head_sha) throw new ForgeFailure("failed", "GitLab did not report the diff versions for this merge request.");
      if (refs.head_sha !== request.headSha) throw new ForgeFailure("invalid", "The merge request changed since you opened it. Refresh and review the new commits.");
      await glabApi(ctx, "POST", `${projectApi(ctx)}/merge_requests/${request.number}/discussions`, [], {
        body: request.body,
        position: {
          position_type: "text", base_sha: refs.base_sha, start_sha: refs.start_sha, head_sha: refs.head_sha,
          new_path: request.path, old_path: request.path, new_line: request.line,
        },
      });
      return { url: null, message: `Commented on ${request.path}:${request.line}.` };
    },

    async requestReviewers(ctx, number, reviewers): Promise<ForgeAcknowledgement> {
      await glab(ctx, ["mr", "update", String(number), "--repo", project(ctx), "--reviewer", reviewers.map((name) => `+${name}`).join(",")]);
      return { url: null, message: `Requested ${reviewers.join(", ")}.` };
    },

    async merge(ctx, options: ForgeMergeOptions): Promise<ForgeAcknowledgement> {
      const allowed = await allowedMethods(ctx);
      const method = options.method ?? allowed[0];
      if (!method || !allowed.includes(method)) {
        throw new ForgeFailure("invalid", `This project does not allow the ${options.method ?? "chosen"} merge method. Allowed: ${allowed.join(", ") || "none"}.`);
      }
      const mr = await glabApi<RawMr>(ctx, "GET", `${projectApi(ctx)}/merge_requests/${options.number}`);
      if (options.headSha && mr.sha !== options.headSha) {
        throw new ForgeFailure("invalid", "The merge request changed since you opened it. Refresh and review the new commits.");
      }
      const args = ["mr", "merge", String(options.number), "--repo", project(ctx), "--yes"];
      if (method === "squash") args.push("--squash");
      if (method === "rebase") args.push("--rebase");
      if (mr.sha) args.push("--sha", mr.sha);
      await glab(ctx, args);
      return { url: mr.web_url ?? null, message: `Merged merge request !${options.number} (${method}).` };
    },

    async reopen(ctx, number): Promise<ForgeAcknowledgement> {
      await glabApi(ctx, "PUT", `${projectApi(ctx)}/merge_requests/${number}`, [["state_event", "reopen"]]);
      return { url: null, message: `Reopened merge request !${number}.` };
    },

    async revert(ctx, number, options): Promise<ForgeAcknowledgement> {
      return revertGitLabMergeRequest(ctx, number, options);
    },

    async resolveDiscussion(ctx, number, discussionId, resolved): Promise<ForgeAcknowledgement> {
      return resolveGitLabOverviewDiscussion(ctx, number, discussionId, resolved);
    },

    async setAllowCollaboration(ctx, number, allowCollaboration): Promise<ForgeAcknowledgement> {
      return setGitLabAllowCollaboration(ctx, number, allowCollaboration);
    },

    async checks(ctx, number): Promise<ForgeCheck[]> {
      const pipelines = await glabApi<Array<{ id: number; status?: string; web_url?: string }>>(ctx, "GET", `${projectApi(ctx)}/merge_requests/${number}/pipelines`);
      const latest = pipelines[0];
      if (!latest) return [];
      const jobs = await glabApi<Array<{ name?: string; status?: string; web_url?: string }>>(ctx, "GET", `${projectApi(ctx)}/pipelines/${latest.id}/jobs`);
      return jobs.map((job) => ({
        name: job.name ?? "job",
        state: job.status === "success" ? "pass" as const : job.status === "failed" ? "fail" as const
          : job.status === "canceled" ? "cancel" as const : job.status === "skipped" || job.status === "manual" ? "skipping" as const : "pending" as const,
        url: job.web_url ?? null,
      }));
    },
  };
}
