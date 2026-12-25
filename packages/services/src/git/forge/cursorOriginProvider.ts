// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opt-in Cursor Origin pull-request provider (specs/source-control-forges.md, row 3303).
// Speaks `https://api.cursor.com/v1/origin` (configurable apiBase for tests) with `redirect: "error"`
// so bearer tokens never leave Cursor Origin's API origin. Supports fail-closed headSha pinning.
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

const DEFAULT_CURSOR_ORIGIN_API_BASE = "https://api.cursor.com";
const CURSOR_ORIGIN_WEB_BASE = "https://cursor.com/codebase";

interface RawOriginPull {
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  draft?: boolean;
  webUrl?: string;
  url?: string;
  head?: { ref?: string; sha?: string | null };
  base?: { ref?: string };
  author?: string | { email?: string; username?: string; displayName?: string } | null;
  mergeable?: boolean | null;
  merged?: boolean;
  mergedAt?: string | null;
  updatedAt?: string | null;
  labels?: Array<{ name: string; color?: string | null; description?: string | null }>;
}

interface RawOriginCheck {
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  url?: string | null;
}

function repoPath(ctx: ForgeContext): string {
  return `/v1/origin/repos/${encodeURIComponent(ctx.remote.owner)}/${encodeURIComponent(ctx.remote.repo)}`;
}

function webPullUrl(ctx: ForgeContext, number: number): string {
  return `${CURSOR_ORIGIN_WEB_BASE}/${ctx.remote.owner}/${ctx.remote.repo}/pull/${number}`;
}

function authorOf(raw: RawOriginPull["author"]): string | null {
  if (typeof raw === "string") return raw.trim() || null;
  return raw?.username?.trim() || raw?.email?.trim() || raw?.displayName?.trim() || null;
}

function mapPull(ctx: ForgeContext, raw: RawOriginPull): ForgePullRequest {
  const merged = raw.merged === true || Boolean(raw.mergedAt);
  const labels = (raw.labels ?? []).map((label) => ({
    name: label.name,
    color: label.color ?? null,
    description: label.description ?? null,
  }));
  return {
    kind: "cursor-origin",
    host: ctx.remote.host,
    number: raw.number,
    title: raw.title ?? "",
    body: raw.body ?? "",
    state: stateOf(raw.state, merged),
    draft: raw.draft === true,
    url: raw.webUrl ?? raw.url ?? webPullUrl(ctx, raw.number),
    sourceBranch: raw.head?.ref ?? "",
    targetBranch: raw.base?.ref ?? "",
    author: authorOf(raw.author),
    reviewers: [],
    mergeable: raw.mergeable ?? null,
    headSha: raw.head?.sha ?? null,
    updatedAt: raw.updatedAt ?? null,
    ...(labels.length > 0 ? { labels } : {}),
  };
}

function checkState(status: string | undefined, conclusion: string | null | undefined): ForgeCheck["state"] {
  const value = (conclusion ?? status ?? "").toLowerCase();
  if (["success", "passed", "pass", "completed_success"].includes(value)) return "pass";
  if (["failure", "failed", "fail", "error", "timed_out"].includes(value)) return "fail";
  if (["cancelled", "canceled"].includes(value)) return "cancel";
  if (["skipped", "neutral"].includes(value)) return "skipping";
  return "pending";
}

async function resolveOriginToken(ctx: ForgeContext): Promise<string> {
  if (ctx.auth.token && (ctx.auth.status.method === "saved-token" || ctx.auth.status.method === "env-token")) {
    return ctx.auth.token;
  }
  if (ctx.auth.status.method !== "cli") {
    throw new ForgeFailure(
      "not-configured",
      "Sign in with `origin auth login`, enable CURSOR_ORIGIN_TOKEN, or paste a Cursor Origin token.",
    );
  }
  const result = requireCli(
    await ctx.run(ctx.authService.command("origin"), ["auth", "token"], {
      cwd: ctx.cwd,
      env: ctx.authService.cliEnv(),
    }),
    "origin",
  );
  const token = result.stdout.trim();
  if (!token) {
    throw new ForgeFailure("auth", "Cursor Origin CLI returned no session token. Run `origin auth login`.");
  }
  return token;
}

export function createCursorOriginProvider(options: { apiBase?: string } = {}): ForgeProvider {
  const apiBase = (options.apiBase ?? DEFAULT_CURSOR_ORIGIN_API_BASE).replace(/\/+$/u, "");

  async function api<T>(
    ctx: ForgeContext,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const token = await resolveOriginToken(ctx);
    let response: Response;
    try {
      response = await ctx.fetch(`${apiBase}${path}`, {
        method,
        redirect: "error",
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
    const text = await response.text();
    if (!response.ok) throw classifyHttpStatus(response.status, text);
    if (!text.trim()) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ForgeFailure("failed", "Cursor Origin returned an unreadable response.");
    }
  }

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
        "merge",
        "checks",
        "reopen",
        "resolve-discussion",
      ];
    },

    async list(ctx, state) {
      const query = new URLSearchParams({ state, pageSize: "100", sortBy: "updated" });
      const raw = await api<{ pullRequests?: RawOriginPull[] } | RawOriginPull[]>(
        ctx,
        "GET",
        `${repoPath(ctx)}/pulls?${query.toString()}`,
      );
      const items = Array.isArray(raw) ? raw : (raw?.pullRequests ?? []);
      return items.map((item) => mapPull(ctx, item));
    },

    async get(ctx, number) {
      const raw = await api<RawOriginPull>(ctx, "GET", `${repoPath(ctx)}/pulls/${number}`);
      return mapPull(ctx, raw);
    },

    async create(ctx, request: ForgeCreateRequest) {
      const raw = await api<RawOriginPull>(ctx, "POST", `${repoPath(ctx)}/pulls`, {
        title: request.title,
        body: request.body ?? "",
        head: request.sourceBranch,
        base: request.targetBranch,
        ...(request.draft ? { draft: true } : {}),
      });
      return mapPull(ctx, raw);
    },

    async edit(ctx, number, title, body): Promise<ForgeAcknowledgement> {
      await api(ctx, "PATCH", `${repoPath(ctx)}/pulls/${number}`, { title, body });
      return { url: webPullUrl(ctx, number), message: `Updated pull request #${number}.` };
    },

    async review(ctx, request: ForgeReviewRequest): Promise<ForgeAcknowledgement> {
      const event =
        request.decision === "approve"
          ? "APPROVE"
          : request.decision === "request-changes"
            ? "REQUEST_CHANGES"
            : "COMMENT";
      await api(ctx, "POST", `${repoPath(ctx)}/pulls/${request.number}/reviews`, {
        event,
        body: request.body ?? "",
      });
      return { url: webPullUrl(ctx, request.number), message: `Submitted review on pull request #${request.number}.` };
    },

    async lineComment(ctx, request: ForgeLineCommentRequest): Promise<ForgeAcknowledgement> {
      await api(ctx, "POST", `${repoPath(ctx)}/pulls/${request.number}/comments`, {
        path: request.path,
        line: request.line,
        side: "right",
        body: request.body,
        headSha: request.headSha,
      });
      return { url: webPullUrl(ctx, request.number), message: `Posted line comment on pull request #${request.number}.` };
    },

    async requestReviewers(): Promise<ForgeAcknowledgement> {
      throw new ForgeFailure("unsupported", "Cursor Origin does not list reviewer candidates here.");
    },

    async merge(ctx, options: ForgeMergeOptions): Promise<ForgeAcknowledgement> {
      if (options.method === "rebase") {
        throw new ForgeFailure("unsupported", "Cursor Origin supports merge and squash commits only.");
      }
      if (options.headSha) {
        const current = await this.get(ctx, options.number);
        if (!current.headSha) {
          throw new ForgeFailure(
            "failed",
            "Cursor Origin did not report the pull request's current head commit. Refresh and try again.",
          );
        }
        if (current.headSha !== options.headSha) {
          throw new ForgeFailure(
            "failed",
            "The pull request received new commits since you last loaded it. Refresh and try again.",
          );
        }
      }
      await api(ctx, "POST", `${repoPath(ctx)}/pulls/${options.number}/merge`, {
        method: options.method === "squash" ? "squash" : "merge",
        ...(options.headSha ? { expectedHeadSha: options.headSha } : {}),
      });
      return { url: webPullUrl(ctx, options.number), message: `Merged pull request #${options.number}.` };
    },

    async checks(ctx, number): Promise<ForgeCheck[]> {
      const pull = await this.get(ctx, number);
      const path = pull.headSha
        ? `${repoPath(ctx)}/commits/${encodeURIComponent(pull.headSha)}/check-runs`
        : `${repoPath(ctx)}/pulls/${number}/check-runs`;
      const raw = await api<{ checkRuns?: RawOriginCheck[] } | RawOriginCheck[]>(ctx, "GET", path);
      const runs = Array.isArray(raw) ? raw : (raw?.checkRuns ?? []);
      return runs.map((run) => ({
        name: run.name ?? "Check",
        state: checkState(run.status, run.conclusion),
        url: run.detailsUrl ?? run.url ?? null,
      }));
    },

    async reopen(ctx, number): Promise<ForgeAcknowledgement> {
      await api(ctx, "PATCH", `${repoPath(ctx)}/pulls/${number}`, { state: "open" });
      return { url: webPullUrl(ctx, number), message: `Reopened pull request #${number}.` };
    },

    async resolveDiscussion(ctx, number, discussionId, resolved): Promise<ForgeAcknowledgement> {
      await api(
        ctx,
        "POST",
        `${repoPath(ctx)}/pulls/${number}/threads/${encodeURIComponent(discussionId)}/${resolved ? "resolve" : "unresolve"}`,
        {},
      );
      return {
        url: webPullUrl(ctx, number),
        message: resolved ? "Resolved discussion thread." : "Reopened discussion thread.",
      };
    },
  };
}
