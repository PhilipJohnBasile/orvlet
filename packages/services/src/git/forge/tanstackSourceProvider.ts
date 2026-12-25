// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opt-in TanStack Source pull-request provider (specs/source-control-forges.md, row 3303).
// Speaks `<origin>/api/v1` with manual same-origin `/api/v1/` redirect validation so bearer
// credentials never follow redirects to another host. Supports private PRs and fail-closed headSha.
import type {
  ForgeAcknowledgement,
  ForgeCapability,
  ForgeCheck,
  ForgeCreateRequest,
  ForgeLineCommentRequest,
  ForgePullRequest,
  ForgeReviewRequest,
} from "@orvlet/shared";
import {
  ForgeFailure,
  classifyHttpStatus,
  requireCli,
  stateOf,
  type ForgeContext,
  type ForgeMergeOptions,
  type ForgeProvider,
} from "./forgeProvider.js";

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const METHOD_PRESERVING_REDIRECTS = new Set([307, 308]);

interface RawSourcePull {
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  draft?: boolean;
  isPrivate?: boolean;
  private?: boolean;
  url?: string;
  htmlUrl?: string;
  headRef?: string;
  headBranch?: string;
  baseRef?: string;
  baseBranch?: string;
  headSha?: string | null;
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
  author?: string | { username?: string; login?: string } | null;
  reviewers?: Array<string | { username?: string; login?: string }>;
  mergeable?: boolean | null;
  merged?: boolean;
  updatedAt?: string | number | null;
  labels?: Array<string | { name?: string; color?: string | null; description?: string | null }>;
}

interface RawSourceRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
  url?: string | null;
  jobs?: Array<{ name?: string; status?: string; conclusion?: string | null; url?: string | null }>;
}

function isoTime(value: string | number | null | undefined): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1_000;
    return new Date(ms).toISOString();
  }
  return null;
}

function loginOf(actor: string | { username?: string; login?: string } | null | undefined): string | null {
  if (typeof actor === "string") return actor.trim() || null;
  return actor?.username?.trim() || actor?.login?.trim() || null;
}

function ownerSegment(owner: string): string {
  return owner.replace(/^(?:@|%40)/iu, "");
}

function repoPath(ctx: ForgeContext): string {
  return `/repos/${encodeURIComponent(ownerSegment(ctx.remote.owner))}/${encodeURIComponent(ctx.remote.repo)}`;
}

function webPullUrl(ctx: ForgeContext, number: number): string {
  return `${ctx.remote.scheme}://${ctx.remote.authority}${ctx.remote.subPath}/@${ownerSegment(ctx.remote.owner)}/${ctx.remote.repo}/pull/${number}`;
}

function mapPull(ctx: ForgeContext, raw: RawSourcePull): ForgePullRequest {
  const labels = (raw.labels ?? [])
    .map((entry) =>
      typeof entry === "string"
        ? { name: entry, color: null, description: null }
        : entry.name
          ? { name: entry.name, color: entry.color ?? null, description: entry.description ?? null }
          : null,
    )
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  const isPrivate = raw.isPrivate === true || raw.private === true;
  return {
    kind: "tanstack-source",
    host: ctx.remote.host,
    number: raw.number,
    title: raw.title ?? "",
    body: raw.body ?? "",
    state: stateOf(raw.state, raw.merged === true),
    draft: raw.draft === true,
    url: raw.url ?? raw.htmlUrl ?? webPullUrl(ctx, raw.number),
    sourceBranch: raw.headRef ?? raw.headBranch ?? raw.head?.ref ?? "",
    targetBranch: raw.baseRef ?? raw.baseBranch ?? raw.base?.ref ?? "",
    author: loginOf(raw.author),
    reviewers: (raw.reviewers ?? []).map((item) => loginOf(item) ?? "").filter(Boolean),
    mergeable: raw.mergeable ?? null,
    headSha: raw.headSha ?? raw.head?.sha ?? null,
    updatedAt: isoTime(raw.updatedAt),
    ...(isPrivate ? { isPrivate: true } : {}),
    ...(labels.length > 0 ? { labels } : {}),
  };
}

function checkState(status: string | undefined, conclusion: string | null | undefined): ForgeCheck["state"] {
  const value = (conclusion ?? status ?? "").toLowerCase();
  if (["success", "passed", "pass"].includes(value)) return "pass";
  if (["failure", "failed", "fail", "error", "timed_out"].includes(value)) return "fail";
  if (["cancelled", "canceled"].includes(value)) return "cancel";
  if (["skipped", "neutral"].includes(value)) return "skipping";
  return "pending";
}

/** Follows redirects only within the same origin's `/api/v1/` namespace (never leaking bearer tokens). */
export function resolveTanStackSourceRedirect(
  method: string,
  origin: string,
  currentUrl: string,
  status: number,
  location: string | null,
): string | null {
  if (!REDIRECT_STATUSES.has(status) || !location) return null;
  if (method !== "GET" && !METHOD_PRESERVING_REDIRECTS.has(status)) return null;
  let target: URL;
  try {
    target = new URL(location, currentUrl);
  } catch {
    return null;
  }
  if (
    target.origin !== origin ||
    target.username !== "" ||
    target.password !== "" ||
    !target.pathname.startsWith("/api/v1/")
  ) {
    return null;
  }
  return target.href;
}

async function resolveBearerToken(ctx: ForgeContext): Promise<string> {
  if (ctx.auth.token && (ctx.auth.status.method === "saved-token" || ctx.auth.status.method === "env-token")) {
    return ctx.auth.token;
  }
  if (ctx.auth.status.method !== "cli") {
    throw new ForgeFailure(
      "not-configured",
      "Sign in with `src auth login --web`, enable SRC_TOKEN, or paste a TanStack Source token.",
    );
  }
  const result = requireCli(
    await ctx.run(ctx.authService.command("src"), ["auth", "token", "--host", ctx.remote.host], {
      cwd: ctx.cwd,
      env: ctx.authService.cliEnv(),
    }),
    "src",
  );
  const token = result.stdout.trim();
  if (!token) {
    throw new ForgeFailure("auth", "TanStack Source CLI returned no session token. Run `src auth login --web`.");
  }
  return token;
}

export async function tanStackSourceRequest<T>(
  ctx: ForgeContext,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const token = await resolveBearerToken(ctx);
  const origin = `${ctx.remote.scheme}://${ctx.remote.authority}${ctx.remote.subPath}`;
  let url = `${origin}/api/v1${path}`;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let response: Response;
    try {
      response = await ctx.fetch(url, {
        method,
        redirect: "manual",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "Orvlet",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new ForgeFailure(
        "network",
        `Could not reach ${ctx.remote.host}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      const next = resolveTanStackSourceRedirect(
        method,
        new URL(origin).origin,
        url,
        response.status,
        response.headers.get("location"),
      );
      if (!next || hop === MAX_REDIRECTS) {
        throw new ForgeFailure("failed", "TanStack Source returned an unsafe or excessive redirect.");
      }
      url = next;
      continue;
    }
    const text = await response.text();
    if (!response.ok) throw classifyHttpStatus(response.status, text);
    if (!text.trim()) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ForgeFailure("failed", "TanStack Source returned an unreadable response.");
    }
  }
  throw new ForgeFailure("failed", "TanStack Source redirect limit exceeded.");
}

export function createTanStackSourceProvider(): ForgeProvider {
  return {
    capabilities(ctx): ForgeCapability[] {
      if (ctx.auth.status.method === "none" || ctx.auth.status.method === "off") return [];
      return [
        "read",
        "create",
        "edit",
        "approve",
        "request-changes",
        "line-comment",
        "request-reviewers",
        "merge",
        "checks",
        "reopen",
        "revert",
        "resolve-discussion",
      ];
    },

    async list(ctx, state) {
      const query = state === "all" ? "" : `?state=${encodeURIComponent(state)}`;
      const raw = await tanStackSourceRequest<RawSourcePull[] | { items?: RawSourcePull[] }>(
        ctx,
        "GET",
        `${repoPath(ctx)}/pulls${query}`,
      );
      const items = Array.isArray(raw) ? raw : (raw?.items ?? []);
      return items.map((item) => mapPull(ctx, item));
    },

    async get(ctx, number) {
      const raw = await tanStackSourceRequest<RawSourcePull>(ctx, "GET", `${repoPath(ctx)}/pulls/${number}`);
      return mapPull(ctx, raw);
    },

    async create(ctx, request: ForgeCreateRequest) {
      const raw = await tanStackSourceRequest<RawSourcePull>(ctx, "POST", `${repoPath(ctx)}/pulls`, {
        title: request.title,
        body: request.body ?? "",
        head: request.sourceBranch,
        base: request.targetBranch,
        ...(request.draft ? { draft: true } : {}),
        ...(request.private ? { private: true } : {}),
      });
      return mapPull(ctx, raw);
    },

    async edit(ctx, number, title, body): Promise<ForgeAcknowledgement> {
      await tanStackSourceRequest(ctx, "PATCH", `${repoPath(ctx)}/pulls/${number}`, { title, body });
      return { url: webPullUrl(ctx, number), message: `Updated pull request #${number}.` };
    },

    async review(ctx, request: ForgeReviewRequest): Promise<ForgeAcknowledgement> {
      const verdict =
        request.decision === "approve"
          ? "approved"
          : request.decision === "request-changes"
            ? "changes_requested"
            : "commented";
      await tanStackSourceRequest(ctx, "POST", `${repoPath(ctx)}/pulls/${request.number}/reviews`, {
        verdict,
        ...(request.body ? { body: request.body } : {}),
      });
      return { url: webPullUrl(ctx, request.number), message: `Submitted review on pull request #${request.number}.` };
    },

    async lineComment(ctx, request: ForgeLineCommentRequest): Promise<ForgeAcknowledgement> {
      await tanStackSourceRequest(ctx, "POST", `${repoPath(ctx)}/pulls/${request.number}/reviews`, {
        verdict: "commented",
        comments: [
          {
            path: request.path,
            line: request.line,
            side: "new",
            body: request.body,
            commit_id: request.headSha,
          },
        ],
      });
      return { url: webPullUrl(ctx, request.number), message: `Posted line comment on pull request #${request.number}.` };
    },

    async requestReviewers(ctx, number, reviewers): Promise<ForgeAcknowledgement> {
      await tanStackSourceRequest(ctx, "POST", `${repoPath(ctx)}/pulls/${number}/reviewers`, {
        add: reviewers,
      });
      return { url: webPullUrl(ctx, number), message: `Requested reviewers on pull request #${number}.` };
    },

    async merge(ctx, options: ForgeMergeOptions): Promise<ForgeAcknowledgement> {
      if (options.method === "rebase") {
        throw new ForgeFailure("unsupported", "TanStack Source supports merge and squash commits only.");
      }
      if (options.headSha) {
        const current = await this.get(ctx, options.number);
        if (!current.headSha) {
          throw new ForgeFailure(
            "failed",
            "TanStack Source did not report the pull request's current head commit. Refresh and try again.",
          );
        }
        if (current.headSha !== options.headSha) {
          throw new ForgeFailure(
            "failed",
            "The pull request received new commits since you last loaded it. Refresh and try again.",
          );
        }
      }
      await tanStackSourceRequest(ctx, "PUT", `${repoPath(ctx)}/pulls/${options.number}/merge`, {
        merge_method: options.method === "squash" ? "squash" : "merge",
        ...(options.headSha ? { sha: options.headSha } : {}),
      });
      return { url: webPullUrl(ctx, options.number), message: `Merged pull request #${options.number}.` };
    },

    async checks(ctx, number): Promise<ForgeCheck[]> {
      const raw = await tanStackSourceRequest<RawSourceRun[] | { items?: RawSourceRun[]; runs?: RawSourceRun[] }>(
        ctx,
        "GET",
        `${repoPath(ctx)}/pulls/${number}/checks`,
      );
      const runs = Array.isArray(raw) ? raw : (raw?.items ?? raw?.runs ?? []);
      const out: ForgeCheck[] = [];
      for (const run of runs) {
        if (Array.isArray(run.jobs) && run.jobs.length > 0) {
          for (const job of run.jobs) {
            out.push({
              name: job.name ?? run.name ?? "CI job",
              state: checkState(job.status, job.conclusion),
              url: job.url ?? run.url ?? null,
            });
          }
        } else {
          out.push({
            name: run.name ?? "CI check",
            state: checkState(run.status, run.conclusion),
            url: run.url ?? null,
          });
        }
      }
      return out;
    },

    async reopen(ctx, number): Promise<ForgeAcknowledgement> {
      await tanStackSourceRequest(ctx, "PATCH", `${repoPath(ctx)}/pulls/${number}`, { state: "open" });
      return { url: webPullUrl(ctx, number), message: `Reopened pull request #${number}.` };
    },

    async revert(ctx, number, options): Promise<ForgeAcknowledgement> {
      const created = await tanStackSourceRequest<{ number?: number; url?: string } | undefined>(
        ctx,
        "POST",
        `${repoPath(ctx)}/pulls/${number}/revert`,
        options?.branch ? { branch: options.branch } : {},
      );
      return {
        url: created?.url ?? (created?.number ? webPullUrl(ctx, created.number) : webPullUrl(ctx, number)),
        message: `Created revert for pull request #${number}.`,
      };
    },

    async resolveDiscussion(ctx, number, discussionId, resolved): Promise<ForgeAcknowledgement> {
      await tanStackSourceRequest(
        ctx,
        "PATCH",
        `${repoPath(ctx)}/pulls/${number}/threads/${encodeURIComponent(discussionId)}`,
        { resolved },
      );
      return {
        url: webPullUrl(ctx, number),
        message: resolved ? "Resolved discussion thread." : "Reopened discussion thread.",
      };
    },
  };
}
