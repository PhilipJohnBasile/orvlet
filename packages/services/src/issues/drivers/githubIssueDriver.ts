// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GitHub Issues driver (gh api CLI or saved/env token REST API; specs/unified-issues-hub.md).
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueCommentsPage,
  IssueLabel,
  IssueLinkedPullRequest,
  IssueState,
} from "@orvlet/shared/unified-issues";
import { planningStatuses, setPlanningStatus, toPlanningState } from "./githubIssuePlanningStatus.js";
import { runProcess, type ProcessResult } from "../../git/githubService.js";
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
  linkedPullRequests: true,
  search: true,
};

const STANDARD_STATES: IssueState[] = [
  { category: "open", name: "open" },
  { category: "closed", name: "closed", closeReason: "completed" },
  { category: "closed", name: "not planned", closeReason: "not_planned" },
];

const COMMENTS_PER_PAGE = 50;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

interface RawUser {
  login?: string;
  name?: string | null;
  avatar_url?: string | null;
  type?: string;
}
interface RawLabel {
  name?: string;
  color?: string | null;
  description?: string | null;
}
interface RawGitHubIssue {
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  state_reason?: string | null;
  html_url?: string;
  user?: RawUser | null;
  assignees?: RawUser[] | null;
  labels?: Array<RawLabel | string> | null;
  comments?: number;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  pull_request?: unknown;
}
interface RawGitHubComment {
  id: number | string;
  user?: RawUser | null;
  body?: string | null;
  created_at?: string;
  html_url?: string | null;
}

export interface GitHubIssueDriverDeps {
  auth?: Pick<ForgeAuth, "resolve" | "command" | "cliEnv">;
  run?: typeof runProcess;
  fetch?: typeof fetch;
  env?: () => NodeJS.ProcessEnv;
  isOffline?: () => Promise<boolean>;
}

function mapActor(user: RawUser | null | undefined): IssueActor | null {
  if (!user?.login) return null;
  return {
    login: user.login,
    name: user.name ?? null,
    avatarUrl: user.avatar_url ?? null,
    ...(user.type === "Bot" ? { isBot: true } : {}),
  };
}

function mapLabels(labels: RawGitHubIssue["labels"]): IssueLabel[] {
  return (labels ?? []).flatMap((item): IssueLabel[] => {
    if (typeof item === "string") return item ? [{ name: item }] : [];
    if (!item?.name) return [];
    return [{ name: item.name, color: item.color ?? null, description: item.description ?? null }];
  });
}

function mapState(raw: string | undefined, reason?: string | null): IssueState {
  if ((raw ?? "").toLowerCase() === "closed") {
    return {
      category: "closed",
      name: reason === "not_planned" ? "not planned" : "closed",
      ...(reason ? { closeReason: reason } : {}),
    };
  }
  return { category: "open", name: "open" };
}

function mapSummary(raw: RawGitHubIssue, host: string, scope: string): TrackerIssueSummary {
  return {
    key: String(raw.number),
    displayKey: `#${raw.number}`,
    title: raw.title ?? "",
    url: raw.html_url ?? `https://${host}/${scope}/issues/${raw.number}`,
    state: mapState(raw.state, raw.state_reason),
    author: mapActor(raw.user),
    assignees: (raw.assignees ?? []).map(mapActor).filter((a): a is IssueActor => a !== null),
    labels: mapLabels(raw.labels),
    createdAt: raw.created_at ?? "",
    updatedAt: raw.updated_at ?? raw.created_at ?? "",
    closedAt: raw.closed_at ?? null,
    commentCount: typeof raw.comments === "number" ? raw.comments : 0,
  };
}

function mapComment(raw: RawGitHubComment): IssueComment {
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

function parseIssueNumber(key: string, operation: string): number {
  const cleaned = key.trim().replace(/^#/u, "");
  const num = Number(cleaned);
  if (!Number.isInteger(num) || num <= 0) {
    throw new IssueServiceError({ code: "invalid", operation, tracker: "github", message: `Invalid GitHub issue number "${key}".` });
  }
  return num;
}

function classifyHttp(status: number, body: string, operation: string): IssueServiceError {
  if (status === 401 || status === 403) {
    return new IssueServiceError({ code: "unauthenticated", operation, tracker: "github", message: "GitHub rejected the request. Check your token or gh login." });
  }
  if (status === 404) {
    return new IssueServiceError({ code: "not-found", operation, tracker: "github", message: "GitHub issue or repository was not found." });
  }
  if (status === 429) {
    return new IssueServiceError({ code: "rate-limited", operation, tracker: "github", message: "GitHub rate limit reached. Try again later." });
  }
  return new IssueServiceError({ code: "failed", operation, tracker: "github", message: `GitHub answered HTTP ${status}. ${body.slice(0, 200)}` });
}

function classifyCli(result: ProcessResult, operation: string): IssueServiceError {
  if (result.notFound) {
    return new IssueServiceError({ code: "tool-missing", operation, tracker: "github", message: "GitHub CLI (gh) is required or configure a GitHub token." });
  }
  if (result.timedOut) {
    return new IssueServiceError({ code: "failed", operation, tracker: "github", message: "GitHub CLI timed out." });
  }
  const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (combined.includes("401") || combined.includes("not logged in") || combined.includes("authentication")) {
    return new IssueServiceError({ code: "unauthenticated", operation, tracker: "github", message: "GitHub CLI is not signed in for this host." });
  }
  if (combined.includes("404") || combined.includes("not found")) {
    return new IssueServiceError({ code: "not-found", operation, tracker: "github", message: "GitHub issue or repository was not found." });
  }
  if (combined.includes("429") || combined.includes("rate limit")) {
    return new IssueServiceError({ code: "rate-limited", operation, tracker: "github", message: "GitHub rate limit reached." });
  }
  return new IssueServiceError({ code: "failed", operation, tracker: "github", message: result.stderr || `gh exited with code ${result.exitCode}.` });
}

export function parseGitHubIssueUrl(url: URL, allowAnyHost = false): ParsedIssueUrl | null {
  const host = url.hostname.toLowerCase();
  if (!allowAnyHost && host !== "github.com" && !host.includes("github")) return null;
  const match = /^\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u.exec(url.pathname);
  if (!match) return null;
  return {
    tracker: "github",
    host: url.host.toLowerCase(),
    authority: url.host.toLowerCase(),
    scope: match[1]!,
    key: match[2]!,
  };
}

export function createGitHubIssueDriver(deps: GitHubIssueDriverDeps = {}): IssueTrackerDriver {
  const run = deps.run ?? runProcess;
  const doFetch = deps.fetch ?? fetch;
  const readEnv = deps.env ?? (() => process.env);

  async function api<T>(
    ctx: TrackerDriverContext,
    operation: string,
    method: "GET" | "POST" | "PATCH",
    endpoint: string,
    body?: unknown,
  ): Promise<T> {
    if (await deps.isOffline?.()) {
      throw new IssueServiceError({ code: "offline", operation, tracker: "github", message: "Work offline is enabled." });
    }
    const auth = await deps.auth?.resolve("github", ctx.host, {
      authority: ctx.authority ?? ctx.host, scheme: ctx.scheme ?? "https", subPath: "",
    }, false);
    if (auth?.status.enabled === false) {
      throw new IssueServiceError({
        code: "offline", operation, tracker: "github", message: "GitHub access is disabled for this host.",
      });
    }
    if (auth?.token && (auth.status.method === "saved-token" || auth.status.method === "env-token")) {
      const base = ctx.host === "github.com" ? "https://api.github.com" : `${ctx.scheme ?? "https"}://${ctx.authority ?? ctx.host}/api/v3`;
      const url = endpoint === "graphql" && ctx.host !== "github.com"
        ? `${base.replace(/\/v3$/u, "")}/graphql`
        : `${base}/${endpoint.replace(/^\/+/u, "")}`;
      const response = await doFetch(url, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${auth.token}`,
          "User-Agent": "Orvlet",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      if (!response.ok) throw classifyHttp(response.status, text, operation);
      if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
        throw new IssueServiceError({ code: "failed", operation, tracker: "github", message: "GitHub response exceeded the size limit." });
      }
      return (text.trim() ? JSON.parse(text) : undefined) as T;
    }

    const ghCommand = deps.auth?.command("gh") ?? "gh";
    const args = ["api", "--hostname", ctx.host, "--method", method, endpoint];
    if (body !== undefined) args.push("--input", "-");
    const result = await run(ghCommand, args, {
      cwd: ctx.cwd,
      timeoutMs: 30_000,
      maxBytes: MAX_RESPONSE_BYTES,
      ...(body !== undefined ? { input: JSON.stringify(body) } : {}),
      env: {
        ...readEnv(),
        ...deps.auth?.cliEnv(),
        GH_HOST: ctx.host,
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_PAGER: "cat",
        NO_COLOR: "1",
      },
    });
    if (result.notFound || result.timedOut || result.exitCode !== 0) {
      throw classifyCli(result, operation);
    }
    const text = result.stdout.trim();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new IssueServiceError({ code: "failed", operation, tracker: "github", message: "GitHub returned invalid JSON." });
    }
  }

  return {
    kind: "github",
    capabilities: CAPABILITIES,
    parseIssueUrl: (url) => parseGitHubIssueUrl(url, false),

    async listIssues(input) {
      const page = parsePage(input.cursor);
      const limit = Math.min(Math.max(input.limit, 1), 100);
      if (input.query?.trim()) {
        const parts = [`repo:${input.scope}`, "is:issue"];
        if (input.state !== "all") parts.push(`is:${input.state}`);
        if (input.assignee) parts.push(`assignee:${input.assignee}`);
        for (const label of input.labels ?? []) parts.push(`label:${JSON.stringify(label)}`);
        parts.push(input.query.trim());
        const sort = input.sort === "created" ? "created" : "updated";
        const q = encodeURIComponent(parts.join(" "));
        const data = await api<{ items?: RawGitHubIssue[]; total_count?: number }>(
          input,
          "listIssues",
          "GET",
          `search/issues?q=${q}&sort=${sort}&order=desc&per_page=${limit}&page=${page}`,
        );
        const rows = (data.items ?? []).filter((row) => !row.pull_request);
        const hasMore = rows.length === limit && page * limit < Math.min(data.total_count ?? 0, 1000);
        return {
          items: rows.map((row) => mapSummary(row, input.host, input.scope)),
          nextCursor: hasMore ? String(page + 1) : null,
        };
      }

      const params = new URLSearchParams({
        state: input.state,
        sort: input.sort,
        direction: "desc",
        per_page: String(limit),
        page: String(page),
      });
      if (input.labels?.length) params.set("labels", input.labels.join(","));
      if (input.assignee) params.set("assignee", input.assignee);
      const raw = await api<RawGitHubIssue[]>(input, "listIssues", "GET", `repos/${input.scope}/issues?${params.toString()}`);
      const rows = Array.isArray(raw) ? raw : [];
      const issues = rows.filter((row) => !row.pull_request);
      return {
        items: issues.map((row) => mapSummary(row, input.host, input.scope)),
        nextCursor: rows.length === limit && page < 100 ? String(page + 1) : null,
      };
    },

    async getIssue(input): Promise<TrackerIssueDetail> {
      const number = parseIssueNumber(input.key, "getIssue");
      const raw = await api<RawGitHubIssue>(input, "getIssue", "GET", `repos/${input.scope}/issues/${number}`);
      if (raw.pull_request) {
        throw new IssueServiceError({ code: "not-found", operation: "getIssue", tracker: "github", message: `#${number} is a pull request, not an issue.` });
      }
      const rawComments = await api<RawGitHubComment[]>(
        input,
        "getIssue",
        "GET",
        `repos/${input.scope}/issues/${number}/comments?per_page=${COMMENTS_PER_PAGE}&page=1`,
      ).catch(() => []);
      const comments = Array.isArray(rawComments) ? rawComments.map(mapComment) : [];
      const linkedPullRequests: IssueLinkedPullRequest[] = [];
      const summary = mapSummary(raw, input.host, input.scope);
      const planning = await planningStatuses(api, input, number, "getIssue").catch(() => null);
      const status = planning?.status;
      return {
        ...summary,
        ...(status ? { state: toPlanningState(status) } : {}),
        body: raw.body ?? "",
        states: [
          ...STANDARD_STATES,
          ...(planning?.issue?.viewerCanSetStatus === true ? planning.statuses.map(toPlanningState) : []),
        ],
        comments,
        commentsCursor: comments.length >= COMMENTS_PER_PAGE && summary.commentCount > comments.length ? "2" : null,
        linkedPullRequests,
      };
    },

    async getComments(input): Promise<IssueCommentsPage> {
      const number = parseIssueNumber(input.key, "getComments");
      const page = parsePage(input.cursor);
      const raw = await api<RawGitHubComment[]>(
        input,
        "getComments",
        "GET",
        `repos/${input.scope}/issues/${number}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}`,
      );
      const list = Array.isArray(raw) ? raw.map(mapComment) : [];
      return {
        comments: list,
        nextCursor: list.length >= COMMENTS_PER_PAGE ? String(page + 1) : null,
      };
    },

    async create(input) {
      const created = await api<RawGitHubIssue>(input, "create", "POST", `repos/${input.scope}/issues`, {
        title: input.title,
        body: input.body,
        ...(input.labels.length > 0 ? { labels: [...input.labels] } : {}),
        ...(input.assignees.length > 0 ? { assignees: [...input.assignees] } : {}),
      });
      return {
        key: String(created.number),
        displayKey: `#${created.number}`,
        url: created.html_url ?? `https://${input.host}/${input.scope}/issues/${created.number}`,
      };
    },

    async comment(input) {
      const number = parseIssueNumber(input.key, "comment");
      await api(input, "comment", "POST", `repos/${input.scope}/issues/${number}/comments`, { body: input.body });
    },

    async setState(input) {
      const number = parseIssueNumber(input.key, "setState");
      const normalized = input.state.trim().toLowerCase();
      const body =
        normalized === "open" || normalized === "reopen"
          ? { state: "open", state_reason: "reopened" }
          : normalized === "not planned" || normalized === "not_planned"
            ? { state: "closed", state_reason: "not_planned" }
            : normalized === "closed" || normalized === "completed"
              ? { state: "closed", state_reason: "completed" }
              : null;
      if (!body) return setPlanningStatus(api, input, number);
      await api(input, "setState", "PATCH", `repos/${input.scope}/issues/${number}`, body);
    },

    async update(input) {
      const number = parseIssueNumber(input.key, "update");
      const patch: Record<string, unknown> = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.body !== undefined) patch.body = input.body;
      if (input.labels !== undefined) patch.labels = [...input.labels];
      if (input.assignees !== undefined) patch.assignees = [...input.assignees];
      await api(input, "update", "PATCH", `repos/${input.scope}/issues/${number}`, patch);
    },
  };
}
