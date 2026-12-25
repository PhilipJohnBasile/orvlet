// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Standalone TanStack Source numeric issue driver (`source.tanstack.com/@owner/repo/issues/<n>`,
// specs/source-control-forges.md, row 3303). Reuses same-origin `/api/v1/` redirect validation.
import type { IssueCapabilities, IssueComment, IssueState } from "@orvlet/shared/unified-issues";
import { resolveTanStackSourceRedirect } from "../../git/forge/tanstackSourceProvider.js";

const TANSTACK_SOURCE_HOST = "source.tanstack.com";
const ISSUE_PATH_RE = /^\/(?:@|%40)?([^/@%]+\/[^/]+)\/issues\/([1-9]\d*)(?:\/|$)/u;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export const TANSTACK_SOURCE_ISSUE_CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  linkedPullRequests: true,
  search: true,
};

export const TANSTACK_SOURCE_ISSUE_STATES: readonly IssueState[] = [
  { category: "open", name: "Open" },
  { category: "closed", name: "Closed" },
];

export interface ParsedTanStackSourceIssueUrl {
  host: string;
  scope: string;
  key: string;
}

export function parseTanStackSourceIssueUrl(input: string): ParsedTanStackSourceIssueUrl | null {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.hostname.toLowerCase() !== TANSTACK_SOURCE_HOST) return null;
  const match = ISSUE_PATH_RE.exec(parsed.pathname);
  if (!match?.[1] || !match[2]) return null;
  return {
    host: parsed.host.toLowerCase(),
    scope: match[1].replace(/\.git$/iu, ""),
    key: match[2],
  };
}

export interface TanStackSourceIssueRecord {
  key: string;
  displayKey: string;
  title: string;
  body: string;
  state: IssueState;
  url: string;
  author: string | null;
  labels: string[];
  assignees: string[];
  comments: IssueComment[];
  createdAt: string;
  updatedAt: string;
}

export interface TanStackSourceIssueClientOptions {
  origin: string;
  token: string;
  fetchImpl?: typeof fetch;
  isOffline?: () => Promise<boolean>;
}

interface RawSourceIssue {
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  author?: string | null;
  labels?: string[];
  assignees?: Array<string | { username?: string }>;
  createdAt?: number | string;
  timeline?: Array<{ id?: number; comment?: string | null; author?: string | null; at?: number | string }>;
}

function toIso(value: number | string | undefined): string {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1_000;
    return new Date(ms).toISOString();
  }
  return new Date(0).toISOString();
}

function normalizeScope(scope: string): string {
  const cleaned = scope.trim().replace(/^(?:@|%40)/iu, "").replace(/\.git$/iu, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new Error("TanStack Source issue scopes must be owner/repo.");
  }
  return `${parts[0]!}/${parts[1]!}`;
}

export function createTanStackSourceIssueClient(options: TanStackSourceIssueClientOptions) {
  const doFetch = options.fetchImpl ?? fetch;
  const baseOrigin = options.origin.replace(/\/+$/u, "");
  const allowedOrigin = new URL(baseOrigin).origin;

  async function request<T>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<T> {
    if (await options.isOffline?.()) {
      throw new Error("Work offline is on. Turn it off to reach TanStack Source.");
    }
    let url = `${baseOrigin}/api/v1${path}`;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await doFetch(url, {
        method,
        redirect: "manual",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${options.token}`,
          "User-Agent": "Orvlet",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(20_000),
      });
      if (REDIRECT_STATUSES.has(response.status)) {
        const next = resolveTanStackSourceRedirect(
          method,
          allowedOrigin,
          url,
          response.status,
          response.headers.get("location"),
        );
        if (!next || hop === MAX_REDIRECTS) {
          throw new Error("TanStack Source returned an unsafe or excessive redirect.");
        }
        url = next;
        continue;
      }
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`TanStack Source answered HTTP ${response.status}.`);
      }
      return (text.trim() ? JSON.parse(text) : undefined) as T;
    }
    throw new Error("TanStack Source redirect limit exceeded.");
  }

  function mapIssue(scope: string, raw: RawSourceIssue): TanStackSourceIssueRecord {
    const [owner, repo] = normalizeScope(scope).split("/");
    const createdAt = toIso(raw.createdAt);
    const comments: IssueComment[] = (raw.timeline ?? [])
      .filter((entry) => typeof entry.comment === "string" && entry.comment.length > 0)
      .map((entry, idx) => ({
        id: String(entry.id ?? idx + 1),
        author: entry.author ? { login: entry.author, displayName: entry.author } : null,
        body: entry.comment ?? "",
        createdAt: toIso(entry.at),
        updatedAt: null,
        url: null,
      }));
    const lastCommentAt = comments[comments.length - 1]?.createdAt;
    return {
      key: String(raw.number),
      displayKey: `#${raw.number}`,
      title: raw.title?.trim() || `#${raw.number}`,
      body: raw.body ?? "",
      state:
        raw.state === "closed"
          ? TANSTACK_SOURCE_ISSUE_STATES[1]!
          : TANSTACK_SOURCE_ISSUE_STATES[0]!,
      url: `${baseOrigin}/@${owner}/${repo}/issues/${raw.number}`,
      author: raw.author ?? null,
      labels: raw.labels ?? [],
      assignees: (raw.assignees ?? [])
        .map((a) => (typeof a === "string" ? a : (a.username ?? "")))
        .filter(Boolean),
      comments,
      createdAt,
      updatedAt: lastCommentAt && lastCommentAt > createdAt ? lastCommentAt : createdAt,
    };
  }

  return {
    capabilities: TANSTACK_SOURCE_ISSUE_CAPABILITIES,
    states: TANSTACK_SOURCE_ISSUE_STATES,

    async list(scope: string, state: "open" | "closed" | "all" = "open"): Promise<TanStackSourceIssueRecord[]> {
      const normalized = normalizeScope(scope);
      const [owner, repo] = normalized.split("/");
      const query = state === "all" ? "" : `?state=${encodeURIComponent(state)}`;
      const raw = await request<{ items?: RawSourceIssue[] } | RawSourceIssue[]>(
        "GET",
        `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/issues${query}`,
      );
      const items = Array.isArray(raw) ? raw : (raw?.items ?? []);
      return items.map((item) => mapIssue(normalized, item));
    },

    async read(scope: string, key: string): Promise<TanStackSourceIssueRecord> {
      if (!/^[1-9]\d*$/u.test(key.trim())) {
        throw new Error("TanStack Source issue keys must be positive integers.");
      }
      const normalized = normalizeScope(scope);
      const [owner, repo] = normalized.split("/");
      const raw = await request<RawSourceIssue>(
        "GET",
        `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/issues/${key.trim()}`,
      );
      return mapIssue(normalized, raw);
    },

    async create(scope: string, input: { title: string; body?: string; labels?: string[]; assignees?: string[] }): Promise<{ key: string; url: string }> {
      const normalized = normalizeScope(scope);
      const [owner, repo] = normalized.split("/");
      const created = await request<{ number: number }>(
        "POST",
        `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/issues`,
        input,
      );
      return {
        key: String(created.number),
        url: `${baseOrigin}/@${owner}/${repo}/issues/${created.number}`,
      };
    },

    async comment(scope: string, key: string, body: string): Promise<void> {
      if (!/^[1-9]\d*$/u.test(key.trim())) {
        throw new Error("TanStack Source issue keys must be positive integers.");
      }
      const normalized = normalizeScope(scope);
      const [owner, repo] = normalized.split("/");
      await request(
        "POST",
        `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/issues/${key.trim()}/comments`,
        { body },
      );
    },

    async setState(scope: string, key: string, state: "open" | "closed"): Promise<void> {
      if (!/^[1-9]\d*$/u.test(key.trim())) {
        throw new Error("TanStack Source issue keys must be positive integers.");
      }
      const normalized = normalizeScope(scope);
      const [owner, repo] = normalized.split("/");
      await request(
        "PATCH",
        `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/issues/${key.trim()}`,
        { state },
      );
    },
  };
}
