// Bitbucket Cloud pull requests over REST 2.0 (specs/source-control-forges.md, row 3033).
// Credentials: a scoped access token (Bearer) or an Atlassian email plus API token (Basic). The access token wins when
// both exist. Bitbucket has no CLI, so there is no CLI method.
import type {
  ForgeAcknowledgement, ForgeCapability, ForgeCheck, ForgeCreateRequest, ForgeLineCommentRequest,
  ForgePullRequest, ForgeReviewRequest,
} from "@orvlet/shared";
import { ForgeFailure, forgeJson, stateOf, type ForgeContext, type ForgeMergeOptions, type ForgeProvider } from "./forgeProvider.js";

const DEFAULT_API = "https://api.bitbucket.org/2.0";

interface RawPr {
  id: number; title?: string; description?: string; state?: string; draft?: boolean;
  links?: { html?: { href?: string } }; source?: { branch?: { name?: string }; commit?: { hash?: string } };
  destination?: { branch?: { name?: string } }; author?: { nickname?: string; display_name?: string };
  reviewers?: Array<{ nickname?: string; display_name?: string; uuid?: string }>; updated_on?: string;
}

function authHeader(ctx: ForgeContext): Record<string, string> {
  const { token, email } = ctx.auth;
  if (!token) throw new ForgeFailure("not-configured", "Add a Bitbucket access token, or an Atlassian email and API token, in Source control settings.");
  if (email) return { Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}` };
  return { Authorization: `Bearer ${token}` };
}

function repoPath(ctx: ForgeContext, api = DEFAULT_API): string {
  return `${api}/repositories/${encodeURIComponent(ctx.remote.owner)}/${encodeURIComponent(ctx.remote.repo)}`;
}

function mapPr(ctx: ForgeContext, raw: RawPr): ForgePullRequest {
  return {
    kind: "bitbucket", host: ctx.remote.host, number: raw.id, title: raw.title ?? "", body: raw.description ?? "",
    state: stateOf(raw.state === "SUPERSEDED" ? "closed" : raw.state, false), draft: raw.draft === true,
    url: raw.links?.html?.href ?? "", sourceBranch: raw.source?.branch?.name ?? "", targetBranch: raw.destination?.branch?.name ?? "",
    author: raw.author?.nickname ?? raw.author?.display_name ?? null,
    reviewers: (raw.reviewers ?? []).map((r) => r.nickname ?? r.display_name ?? r.uuid ?? "").filter(Boolean),
    mergeable: null, headSha: raw.source?.commit?.hash ?? null, updatedAt: raw.updated_on ?? null,
  };
}

export function createBitbucketProvider(options: { apiBase?: string } = {}): ForgeProvider {
  const api = options.apiBase ?? DEFAULT_API;
  const repo = (ctx: ForgeContext) => repoPath(ctx, api);
  const call = <T>(ctx: ForgeContext, method: string, url: string, body?: unknown) =>
    forgeJson<T>(ctx, url, { method, headers: authHeader(ctx), ...(body === undefined ? {} : { body }) });

  return {
    capabilities(ctx): ForgeCapability[] {
      return ctx.auth.token ? ["read", "create", "edit", "approve", "request-changes", "line-comment", "request-reviewers", "merge", "checks"] : [];
    },

    async list(ctx, state) {
      const states = state === "all" ? ["OPEN", "MERGED", "DECLINED"] : [state === "open" ? "OPEN" : state === "merged" ? "MERGED" : "DECLINED"];
      const query = states.map((s) => `state=${s}`).join("&");
      const page = await call<{ values?: RawPr[] }>(ctx, "GET", `${repo(ctx)}/pullrequests?${query}&pagelen=50&sort=-updated_on`);
      return (page.values ?? []).map((item) => mapPr(ctx, item));
    },

    async get(ctx, number) {
      return mapPr(ctx, await call<RawPr>(ctx, "GET", `${repo(ctx)}/pullrequests/${number}`));
    },

    async create(ctx, request: ForgeCreateRequest) {
      return mapPr(ctx, await call<RawPr>(ctx, "POST", `${repo(ctx)}/pullrequests`, {
        title: request.title, description: typeof request.body === "string" ? request.body : "", draft: request.draft === true,
        source: { branch: { name: request.sourceBranch } }, destination: { branch: { name: request.targetBranch } },
      }));
    },

    async edit(ctx, number, title, body): Promise<ForgeAcknowledgement> {
      const updated = await call<RawPr>(ctx, "PUT", `${repo(ctx)}/pullrequests/${number}`, { title, description: body });
      return { url: updated.links?.html?.href ?? null, message: `Updated pull request #${number}.` };
    },

    async review(ctx, request: ForgeReviewRequest): Promise<ForgeAcknowledgement> {
      const body = typeof request.body === "string" ? request.body : "";
      const base = `${repo(ctx)}/pullrequests/${request.number}`;
      if (request.decision === "approve") {
        await call(ctx, "POST", `${base}/approve`);
        if (body.trim()) await call(ctx, "POST", `${base}/comments`, { content: { raw: body } });
        return { url: null, message: "Approved." };
      }
      if (!body.trim()) throw new ForgeFailure("invalid", "This review needs a comment.");
      if (request.decision === "request-changes") await call(ctx, "POST", `${base}/request-changes`);
      await call(ctx, "POST", `${base}/comments`, { content: { raw: body } });
      return { url: null, message: request.decision === "request-changes" ? "Requested changes." : "Commented." };
    },

    async lineComment(ctx, request: ForgeLineCommentRequest): Promise<ForgeAcknowledgement> {
      await call(ctx, "POST", `${repo(ctx)}/pullrequests/${request.number}/comments`, {
        content: { raw: request.body }, inline: { path: request.path, to: request.line },
      });
      return { url: null, message: `Commented on ${request.path}:${request.line}.` };
    },

    async requestReviewers(ctx, number, reviewers): Promise<ForgeAcknowledgement> {
      // Bitbucket identifies reviewers by account id or uuid. The PUT replaces the list, so keep the existing ones.
      const current = await call<RawPr>(ctx, "GET", `${repo(ctx)}/pullrequests/${number}`);
      const existing = (current.reviewers ?? []).flatMap((r) => (r.uuid ? [{ uuid: r.uuid }] : []));
      const added = reviewers.map((entry) => (entry.startsWith("{") ? { uuid: entry } : { account_id: entry }));
      await call(ctx, "PUT", `${repo(ctx)}/pullrequests/${number}`, { title: current.title, reviewers: [...existing, ...added] });
      return { url: null, message: `Requested ${reviewers.join(", ")}.` };
    },

    async merge(ctx, options: ForgeMergeOptions): Promise<ForgeAcknowledgement> {
      const strategy = options.method === "squash" ? "squash" : options.method === "rebase" ? "fast_forward" : "merge_commit";
      const pull = await call<RawPr>(ctx, "GET", `${repo(ctx)}/pullrequests/${options.number}`);
      if (pull.state !== "OPEN") throw new ForgeFailure("invalid", "Only an open pull request can be merged.");
      if (options.headSha && pull.source?.commit?.hash && !pull.source.commit.hash.startsWith(options.headSha.slice(0, 12))) {
        throw new ForgeFailure("invalid", "The pull request changed since you opened it. Refresh and review the new commits.");
      }
      await call(ctx, "POST", `${repo(ctx)}/pullrequests/${options.number}/merge`, { merge_strategy: strategy });
      return { url: pull.links?.html?.href ?? null, message: `Merged pull request #${options.number} (${options.method ?? "merge"}).` };
    },

    async checks(ctx, number): Promise<ForgeCheck[]> {
      const statuses = await call<{ values?: Array<{ name?: string; key?: string; state?: string; url?: string }> }>(
        ctx, "GET", `${repo(ctx)}/pullrequests/${number}/statuses`);
      return (statuses.values ?? []).map((item) => ({
        name: item.name ?? item.key ?? "check",
        state: item.state === "SUCCESSFUL" ? "pass" as const : item.state === "INPROGRESS" ? "pending" as const
          : item.state === "STOPPED" ? "cancel" as const : "fail" as const,
        url: item.url ?? null,
      }));
    },
  };
}
