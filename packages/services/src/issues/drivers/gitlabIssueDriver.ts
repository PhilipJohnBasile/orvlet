// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GitLab Issues driver supporting nested subgroups via glab CLI or PRIVATE-TOKEN REST API
// (specs/unified-issues-hub.md).
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueCommentsPage,
  IssueLinkedPullRequest,
  IssueState,
} from "@orvlet/shared/unified-issues";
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

const GITLAB_STATES: IssueState[] = [
  { category: "open", name: "opened" },
  { category: "closed", name: "closed" },
];

const NOTES_PER_PAGE = 50;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

interface RawGitLabUser {
  username?: string;
  name?: string | null;
  avatar_url?: string | null;
  bot?: boolean;
}
interface RawGitLabIssue {
  iid: number;
  title?: string;
  description?: string | null;
  state?: string;
  web_url?: string;
  author?: RawGitLabUser | null;
  assignees?: RawGitLabUser[] | null;
  labels?: string[] | null;
  user_notes_count?: number;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
}
interface RawGitLabNote {
  id: number | string;
  author?: RawGitLabUser | null;
  body?: string | null;
  created_at?: string;
  system?: boolean;
}
interface RawGitLabMr {
  iid: number;
  title?: string;
  state?: string;
  draft?: boolean;
  web_url?: string;
  references?: { full?: string };
}

export interface GitLabIssueDriverDeps {
  auth?: Pick<ForgeAuth, "resolve" | "command" | "cliEnv">;
  run?: typeof runProcess;
  fetch?: typeof fetch;
  env?: () => NodeJS.ProcessEnv;
  isOffline?: () => Promise<boolean>;
}

function mapActor(user: RawGitLabUser | null | undefined): IssueActor | null {
  if (!user?.username) return null;
  return {
    login: user.username,
    name: user.name ?? null,
    avatarUrl: user.avatar_url ?? null,
    ...(user.bot ? { isBot: true } : {}),
  };
}

function mapState(raw: string | undefined): IssueState {
  return (raw ?? "").toLowerCase() === "closed"
    ? { category: "closed", name: "closed" }
    : { category: "open", name: "opened" };
}

function mapSummary(raw: RawGitLabIssue, host: string, scope: string): TrackerIssueSummary {
  return {
    key: String(raw.iid),
    displayKey: `#${raw.iid}`,
    title: raw.title ?? "",
    url: raw.web_url ?? `https://${host}/${scope}/-/issues/${raw.iid}`,
    state: mapState(raw.state),
    author: mapActor(raw.author),
    assignees: (raw.assignees ?? []).map(mapActor).filter((a): a is IssueActor => a !== null),
    labels: (raw.labels ?? []).filter(Boolean).map((name) => ({ name })),
    createdAt: raw.created_at ?? "",
    updatedAt: raw.updated_at ?? raw.created_at ?? "",
    closedAt: raw.closed_at ?? null,
    commentCount: typeof raw.user_notes_count === "number" ? raw.user_notes_count : 0,
  };
}

function mapNote(raw: RawGitLabNote): IssueComment {
  return {
    id: String(raw.id),
    author: mapActor(raw.author),
    body: raw.body ?? "",
    createdAt: raw.created_at ?? "",
    url: null,
  };
}

function parsePage(cursor: string | undefined): number {
  const num = cursor ? Number(cursor) : 1;
  return Number.isInteger(num) && num >= 1 && num <= 1000 ? num : 1;
}

function parseIid(key: string, operation: string): number {
  const num = Number(key.trim().replace(/^#/u, ""));
  if (!Number.isInteger(num) || num <= 0) {
    throw new IssueServiceError({ code: "invalid", operation, tracker: "gitlab", message: `Invalid GitLab issue number "${key}".` });
  }
  return num;
}

function classifyCli(result: ProcessResult, operation: string): IssueServiceError {
  if (result.notFound) {
    return new IssueServiceError({ code: "tool-missing", operation, tracker: "gitlab", message: "GitLab CLI (glab) is required or configure a GitLab token." });
  }
  if (result.timedOut) {
    return new IssueServiceError({ code: "failed", operation, tracker: "gitlab", message: "GitLab CLI timed out." });
  }
  const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (combined.includes("401") || combined.includes("not logged in") || combined.includes("unauthorized")) {
    return new IssueServiceError({ code: "unauthenticated", operation, tracker: "gitlab", message: "GitLab CLI is not signed in for this host." });
  }
  if (combined.includes("404") || combined.includes("not found")) {
    return new IssueServiceError({ code: "not-found", operation, tracker: "gitlab", message: "GitLab issue or project was not found." });
  }
  if (combined.includes("429")) {
    return new IssueServiceError({ code: "rate-limited", operation, tracker: "gitlab", message: "GitLab rate limit reached." });
  }
  return new IssueServiceError({ code: "failed", operation, tracker: "gitlab", message: result.stderr || `glab exited with code ${result.exitCode}.` });
}

export function parseGitLabIssueUrl(url: URL, allowAnyHost = false): ParsedIssueUrl | null {
  const host = url.hostname.toLowerCase();
  if (!allowAnyHost && host !== "gitlab.com" && !host.includes("gitlab")) return null;
  const match = /^\/(.+?)(?:\/-)?\/issues\/(\d+)(?:\/|$)/u.exec(url.pathname);
  if (!match || !match[1]!.includes("/")) return null;
  return {
    tracker: "gitlab",
    host: url.host.toLowerCase(),
    authority: url.host.toLowerCase(),
    scope: match[1]!,
    key: match[2]!,
  };
}

export function createGitLabIssueDriver(deps: GitLabIssueDriverDeps = {}): IssueTrackerDriver {
  const run = deps.run ?? runProcess;
  const doFetch = deps.fetch ?? fetch;
  const readEnv = deps.env ?? (() => process.env);

  async function api<T>(
    ctx: TrackerDriverContext,
    operation: string,
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
  ): Promise<T> {
    if (await deps.isOffline?.()) {
      throw new IssueServiceError({ code: "offline", operation, tracker: "gitlab", message: "Work offline is enabled." });
    }
    const auth = deps.auth
      ? await deps.auth.resolve("gitlab", ctx.host, { authority: ctx.authority ?? ctx.host, scheme: ctx.scheme ?? "https", subPath: "" }).catch(() => null)
      : null;
    if (auth?.token && (auth.status.method === "saved-token" || auth.status.method === "env-token")) {
      const origin = `${ctx.scheme ?? "https"}://${ctx.authority ?? ctx.host}`;
      const response = await doFetch(`${origin}/api/v4/${path.replace(/^\/+/u, "")}`, {
        method,
        headers: {
          Accept: "application/json",
          "PRIVATE-TOKEN": auth.token,
          "User-Agent": "Orvlet",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      if (!response.ok) {
        const code = response.status === 401 || response.status === 403 ? "unauthenticated" : response.status === 404 ? "not-found" : response.status === 429 ? "rate-limited" : "failed";
        throw new IssueServiceError({ code, operation, tracker: "gitlab", message: `GitLab answered HTTP ${response.status}.` });
      }
      return (text.trim() ? JSON.parse(text) : undefined) as T;
    }

    const glabCommand = deps.auth?.command("glab") ?? "glab";
    const args = ["api", "--method", method, path];
    if (body !== undefined) {
      args.push("--header", "Content-Type: application/json", "--input", "-");
    }
    const result = await run(glabCommand, args, {
      cwd: ctx.cwd,
      timeoutMs: 30_000,
      maxBytes: MAX_RESPONSE_BYTES,
      ...(body !== undefined ? { input: JSON.stringify(body) } : {}),
      env: {
        ...readEnv(),
        ...deps.auth?.cliEnv(),
        GITLAB_HOST: ctx.authority ?? ctx.host,
        ...(ctx.scheme === "http" ? { GITLAB_URL: `http://${ctx.authority ?? ctx.host}` } : {}),
        GLAB_NO_PROMPT: "1",
        GLAB_CHECK_UPDATE: "false",
        GLAB_PAGER: "cat",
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
      throw new IssueServiceError({ code: "failed", operation, tracker: "gitlab", message: "GitLab returned invalid JSON." });
    }
  }

  const projectApi = (scope: string) => `projects/${encodeURIComponent(scope)}`;

  return {
    kind: "gitlab",
    capabilities: CAPABILITIES,
    parseIssueUrl: (url) => parseGitLabIssueUrl(url, false),

    async listIssues(input) {
      const page = parsePage(input.cursor);
      const limit = Math.min(Math.max(input.limit, 1), 100);
      const params = new URLSearchParams({
        state: input.state === "open" ? "opened" : input.state,
        order_by: input.sort === "created" ? "created_at" : "updated_at",
        sort: "desc",
        per_page: String(limit),
        page: String(page),
      });
      if (input.query?.trim()) params.set("search", input.query.trim());
      if (input.labels?.length) params.set("labels", input.labels.join(","));
      if (input.assignee) params.set("assignee_username", input.assignee);
      const raw = await api<RawGitLabIssue[]>(input, "listIssues", "GET", `${projectApi(input.scope)}/issues?${params.toString()}`);
      const rows = Array.isArray(raw) ? raw : [];
      return {
        items: rows.map((row) => mapSummary(row, input.host, input.scope)),
        nextCursor: rows.length === limit && page < 100 ? String(page + 1) : null,
      };
    },

    async getIssue(input): Promise<TrackerIssueDetail> {
      const iid = parseIid(input.key, "getIssue");
      const [raw, notesRaw, mrsRaw] = await Promise.all([
        api<RawGitLabIssue>(input, "getIssue", "GET", `${projectApi(input.scope)}/issues/${iid}`),
        api<RawGitLabNote[]>(input, "getIssue", "GET", `${projectApi(input.scope)}/issues/${iid}/notes?per_page=${NOTES_PER_PAGE}&page=1`).catch(() => []),
        api<RawGitLabMr[]>(input, "getIssue", "GET", `${projectApi(input.scope)}/issues/${iid}/related_merge_requests`).catch(() => []),
      ]);
      const notes = (Array.isArray(notesRaw) ? notesRaw : []).filter((n) => !n.system).map(mapNote);
      const linkedPullRequests: IssueLinkedPullRequest[] = (Array.isArray(mrsRaw) ? mrsRaw : []).map((mr) => ({
        repository: input.scope,
        number: mr.iid,
        title: mr.title ?? `!${mr.iid}`,
        url: mr.web_url ?? `https://${input.host}/${input.scope}/-/merge_requests/${mr.iid}`,
        state: mr.state === "merged" ? "merged" : mr.state === "closed" ? "closed" : "open",
        isDraft: mr.draft === true,
        closesIssue: false,
      }));
      const summary = mapSummary(raw, input.host, input.scope);
      return {
        ...summary,
        body: raw.description ?? "",
        states: GITLAB_STATES,
        comments: notes,
        commentsCursor: Array.isArray(notesRaw) && notesRaw.length >= NOTES_PER_PAGE ? "2" : null,
        linkedPullRequests,
      };
    },

    async getComments(input): Promise<IssueCommentsPage> {
      const iid = parseIid(input.key, "getComments");
      const page = parsePage(input.cursor);
      const raw = await api<RawGitLabNote[]>(
        input,
        "getComments",
        "GET",
        `${projectApi(input.scope)}/issues/${iid}/notes?per_page=${NOTES_PER_PAGE}&page=${page}`,
      );
      const list = Array.isArray(raw) ? raw : [];
      return {
        comments: list.filter((n) => !n.system).map(mapNote),
        nextCursor: list.length >= NOTES_PER_PAGE ? String(page + 1) : null,
      };
    },

    async create(input) {
      const created = await api<RawGitLabIssue>(input, "create", "POST", `${projectApi(input.scope)}/issues`, {
        title: input.title,
        description: input.body,
        ...(input.labels.length > 0 ? { labels: input.labels.join(",") } : {}),
      });
      return {
        key: String(created.iid),
        displayKey: `#${created.iid}`,
        url: created.web_url ?? `https://${input.host}/${input.scope}/-/issues/${created.iid}`,
      };
    },

    async comment(input) {
      const iid = parseIid(input.key, "comment");
      await api(input, "comment", "POST", `${projectApi(input.scope)}/issues/${iid}/notes`, { body: input.body });
    },

    async setState(input) {
      const iid = parseIid(input.key, "setState");
      const normalized = input.state.trim().toLowerCase();
      const stateEvent =
        normalized === "closed" || normalized === "close"
          ? "close"
          : normalized === "opened" || normalized === "open" || normalized === "reopen"
            ? "reopen"
            : null;
      if (!stateEvent) {
        throw new IssueServiceError({
          code: "invalid",
          operation: "setState",
          tracker: "gitlab",
          message: `Unsupported GitLab issue state "${input.state}". Use opened or closed.`,
        });
      }
      await api(input, "setState", "PUT", `${projectApi(input.scope)}/issues/${iid}`, { state_event: stateEvent });
    },

    async update(input) {
      const iid = parseIid(input.key, "update");
      const patch: Record<string, unknown> = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.body !== undefined) patch.description = input.body;
      if (input.labels !== undefined) patch.labels = input.labels.join(",");
      await api(input, "update", "PUT", `${projectApi(input.scope)}/issues/${iid}`, patch);
    },
  };
}
