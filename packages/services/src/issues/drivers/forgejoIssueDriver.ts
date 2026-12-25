// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Forgejo and Gitea Issues driver (REST /api/v1 via saved/env token or tea api CLI;
// specs/unified-issues-hub.md).
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueCommentsPage,
  IssueState,
} from "@orvlet/shared/unified-issues";
import { runProcess } from "../../git/githubService.js";
import type { ForgeAuth } from "../../git/forge/forgeAuth.js";
import {
  IssueServiceError,
  type IssueTrackerDriver,
  type ParsedIssueUrl,
  type TrackerDriverContext,
  type TrackerIssueDetail,
  type TrackerIssueSummary,
} from "../issueTrackerTypes.js";

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  linkedPullRequests: false,
  search: true,
};

const FORGEJO_STATES: IssueState[] = [
  { category: "open", name: "open" },
  { category: "closed", name: "closed" },
];

const COMMENTS_PER_PAGE = 50;

interface RawUser {
  login?: string;
  full_name?: string | null;
  avatar_url?: string | null;
}
interface RawIssue {
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  html_url?: string;
  url?: string;
  user?: RawUser | null;
  assignees?: RawUser[] | null;
  labels?: Array<{ name?: string; color?: string | null; description?: string | null }> | null;
  comments?: number;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  pull_request?: unknown;
}
interface RawComment {
  id: number | string;
  user?: RawUser | null;
  body?: string | null;
  created_at?: string;
  html_url?: string | null;
}

export interface ForgejoIssueDriverDeps {
  auth?: Pick<ForgeAuth, "resolve" | "command" | "cliEnv">;
  run?: typeof runProcess;
  fetch?: typeof fetch;
  isOffline?: () => Promise<boolean>;
}

function mapActor(user: RawUser | null | undefined): IssueActor | null {
  if (!user?.login) return null;
  return { login: user.login, name: user.full_name ?? null, avatarUrl: user.avatar_url ?? null };
}

function mapState(raw: string | undefined): IssueState {
  return (raw ?? "").toLowerCase() === "closed"
    ? { category: "closed", name: "closed" }
    : { category: "open", name: "open" };
}

function mapSummary(raw: RawIssue, ctx: TrackerDriverContext): TrackerIssueSummary {
  const baseUrl = `${ctx.scheme ?? "https"}://${ctx.authority ?? ctx.host}${ctx.subPath ?? ""}`;
  return {
    key: String(raw.number),
    displayKey: `#${raw.number}`,
    title: raw.title ?? "",
    url: raw.html_url ?? `${baseUrl}/${ctx.scope}/issues/${raw.number}`,
    state: mapState(raw.state),
    author: mapActor(raw.user),
    assignees: (raw.assignees ?? []).map(mapActor).filter((a): a is IssueActor => a !== null),
    labels: (raw.labels ?? [])
      .filter((label): label is { name: string; color?: string | null; description?: string | null } => Boolean(label?.name))
      .map((label) => ({ name: label.name, color: label.color ?? null, description: label.description ?? null })),
    createdAt: raw.created_at ?? "",
    updatedAt: raw.updated_at ?? raw.created_at ?? "",
    closedAt: raw.closed_at ?? null,
    commentCount: typeof raw.comments === "number" ? raw.comments : 0,
  };
}

function mapComment(raw: RawComment): IssueComment {
  return {
    id: String(raw.id),
    author: mapActor(raw.user),
    body: raw.body ?? "",
    createdAt: raw.created_at ?? "",
    url: raw.html_url ?? null,
  };
}

function parsePage(cursor: string | undefined): number {
  const num = cursor ? Number(cursor) : 1;
  return Number.isInteger(num) && num >= 1 && num <= 1000 ? num : 1;
}

function parseNumber(kind: "forgejo" | "gitea", key: string, operation: string): number {
  const num = Number(key.trim().replace(/^#/u, ""));
  if (!Number.isInteger(num) || num <= 0) {
    throw new IssueServiceError({ code: "invalid", operation, tracker: kind, message: `Invalid issue number "${key}".` });
  }
  return num;
}

export function parseForgejoIssueUrl(
  url: URL,
  kind: "forgejo" | "gitea",
  allowAnyHost = false,
): ParsedIssueUrl | null {
  const host = url.hostname.toLowerCase();
  const known =
    kind === "forgejo"
      ? host === "codeberg.org" || host.includes("forgejo")
      : host.includes("gitea");
  if (!allowAnyHost && !known) return null;
  const match = /^(?:\/(.+?))?\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u.exec(url.pathname);
  if (!match) return null;
  const scope = match[1] ? `${match[1]}/${match[2]!}` : match[2]!;
  return {
    tracker: kind,
    host: url.host.toLowerCase(),
    authority: url.host.toLowerCase(),
    scope,
    key: match[3]!,
  };
}

export function createForgejoIssueDriver(
  kind: "forgejo" | "gitea" = "forgejo",
  deps: ForgejoIssueDriverDeps = {},
): IssueTrackerDriver {
  const run = deps.run ?? runProcess;
  const doFetch = deps.fetch ?? fetch;

  async function api<T>(
    ctx: TrackerDriverContext,
    operation: string,
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<T> {
    if (await deps.isOffline?.()) {
      throw new IssueServiceError({ code: "offline", operation, tracker: kind, message: "Work offline is enabled." });
    }
    const auth = deps.auth
      ? await deps.auth.resolve(kind, ctx.host, {
          authority: ctx.authority ?? ctx.host,
          scheme: ctx.scheme ?? "https",
          subPath: ctx.subPath ?? "",
        }).catch(() => null)
      : null;

    if (auth?.token && (auth.status.method === "saved-token" || auth.status.method === "env-token")) {
      const origin = `${ctx.scheme ?? "https"}://${ctx.authority ?? ctx.host}${ctx.subPath ?? ""}`;
      const response = await doFetch(`${origin}/api/v1${path}`, {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `token ${auth.token}`,
          "User-Agent": "Orvlet",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      if (!response.ok) {
        const code = response.status === 401 || response.status === 403 ? "unauthenticated" : response.status === 404 ? "not-found" : response.status === 429 ? "rate-limited" : "failed";
        throw new IssueServiceError({ code, operation, tracker: kind, message: `Server answered HTTP ${response.status}.` });
      }
      return (text.trim() ? JSON.parse(text) : undefined) as T;
    }

    const teaCommand = deps.auth?.command("tea") ?? "tea";
    const args = ["api", "-X", method];
    if (body !== undefined) args.push("-d", "@-");
    args.push(`/api/v1${path}`);
    const result = await run(teaCommand, args, {
      cwd: ctx.cwd,
      timeoutMs: 30_000,
      ...(body !== undefined ? { input: JSON.stringify(body) } : {}),
      env: { ...(deps.auth?.cliEnv() ?? process.env), NO_COLOR: "1" },
    });
    if (result.notFound) {
      throw new IssueServiceError({ code: "tool-missing", operation, tracker: kind, message: "Configure a token or install tea CLI to browse Forgejo/Gitea issues." });
    }
    if (result.timedOut || result.exitCode !== 0) {
      throw new IssueServiceError({ code: "failed", operation, tracker: kind, message: result.stderr || `tea exited with code ${result.exitCode}.` });
    }
    const text = result.stdout.trim();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  const repoPath = (scope: string) => `/repos/${scope}`;

  return {
    kind,
    capabilities: CAPABILITIES,
    parseIssueUrl: (url) => parseForgejoIssueUrl(url, kind, false),

    async listIssues(input) {
      const page = parsePage(input.cursor);
      const limit = Math.min(Math.max(input.limit, 1), 100);
      const params = new URLSearchParams({
        type: "issues",
        state: input.state,
        limit: String(limit),
        page: String(page),
      });
      if (input.query?.trim()) params.set("q", input.query.trim());
      if (input.labels?.length) params.set("labels", input.labels.join(","));
      if (input.assignee) params.set("assigned_by", input.assignee);
      const raw = await api<RawIssue[]>(input, "listIssues", "GET", `${repoPath(input.scope)}/issues?${params.toString()}`);
      const rows = (Array.isArray(raw) ? raw : []).filter((row) => !row.pull_request);
      return {
        items: rows.map((row) => mapSummary(row, input)),
        nextCursor: Array.isArray(raw) && raw.length === limit && page < 100 ? String(page + 1) : null,
      };
    },

    async getIssue(input): Promise<TrackerIssueDetail> {
      const number = parseNumber(kind, input.key, "getIssue");
      const [raw, commentsRaw] = await Promise.all([
        api<RawIssue>(input, "getIssue", "GET", `${repoPath(input.scope)}/issues/${number}`),
        api<RawComment[]>(input, "getIssue", "GET", `${repoPath(input.scope)}/issues/${number}/comments?limit=${COMMENTS_PER_PAGE}&page=1`).catch(() => []),
      ]);
      if (raw.pull_request) {
        throw new IssueServiceError({ code: "not-found", operation: "getIssue", tracker: kind, message: `#${number} is a pull request, not an issue.` });
      }
      const comments = Array.isArray(commentsRaw) ? commentsRaw.map(mapComment) : [];
      return {
        ...mapSummary(raw, input),
        body: raw.body ?? "",
        states: FORGEJO_STATES,
        comments,
        commentsCursor: comments.length >= COMMENTS_PER_PAGE ? "2" : null,
        linkedPullRequests: [],
      };
    },

    async getComments(input): Promise<IssueCommentsPage> {
      const number = parseNumber(kind, input.key, "getComments");
      const page = parsePage(input.cursor);
      const raw = await api<RawComment[]>(
        input,
        "getComments",
        "GET",
        `${repoPath(input.scope)}/issues/${number}/comments?limit=${COMMENTS_PER_PAGE}&page=${page}`,
      );
      const list = Array.isArray(raw) ? raw.map(mapComment) : [];
      return { comments: list, nextCursor: list.length >= COMMENTS_PER_PAGE ? String(page + 1) : null };
    },

    async create(input) {
      const created = await api<RawIssue>(input, "create", "POST", `${repoPath(input.scope)}/issues`, {
        title: input.title,
        body: input.body,
        ...(input.assignees.length > 0 ? { assignees: [...input.assignees] } : {}),
      });
      const baseUrl = `${input.scheme ?? "https"}://${input.authority ?? input.host}${input.subPath ?? ""}`;
      return {
        key: String(created.number),
        displayKey: `#${created.number}`,
        url: created.html_url ?? `${baseUrl}/${input.scope}/issues/${created.number}`,
      };
    },

    async comment(input) {
      const number = parseNumber(kind, input.key, "comment");
      await api(input, "comment", "POST", `${repoPath(input.scope)}/issues/${number}/comments`, { body: input.body });
    },

    async setState(input) {
      const number = parseNumber(kind, input.key, "setState");
      const normalized = input.state.trim().toLowerCase();
      if (normalized !== "open" && normalized !== "closed") {
        throw new IssueServiceError({
          code: "invalid",
          operation: "setState",
          tracker: kind,
          message: `Unsupported issue state "${input.state}". Use open or closed.`,
        });
      }
      await api(input, "setState", "PATCH", `${repoPath(input.scope)}/issues/${number}`, { state: normalized });
    },

    async update(input) {
      const number = parseNumber(kind, input.key, "update");
      const patch: Record<string, unknown> = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.body !== undefined) patch.body = input.body;
      if (input.assignees !== undefined) patch.assignees = [...input.assignees];
      await api(input, "update", "PATCH", `${repoPath(input.scope)}/issues/${number}`, patch);
    },
  };
}
