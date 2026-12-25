// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Standalone Linear issue tracker driver wrapping Orvlet's Linear key custody, endpoint resolution,
// offline policy, and size limits (specs/linear-issue-tasks.md, specs/unified-issues-hub.md).
import {
  linearAccountCredentialKey,
  parseLinearTeamScope,
  LINEAR_API_KEY_PATTERN,
  LINEAR_IDENTIFIER_PATTERN,
  LINEAR_MAX_BODY_BYTES,
  LINEAR_MAX_COMMENT_BYTES,
  LINEAR_MAX_TITLE_BYTES,
  LINEAR_PAGE_SIZE_MAX,
} from "@orvlet/shared/linear-issues";
import type { IssueCapabilities, IssueCommentsPage } from "@orvlet/shared/unified-issues";
import type { ICredentialService } from "../../credential/credential.js";
import { LINEAR_MAX_RESPONSE_BYTES } from "../../linear/linearIssues.js";
import { resolveLinearEndpoint } from "../../linear/linearService.js";
import {
  IssueServiceError,
  type StandaloneIssueTrackerDriver,
  type TrackerIssueDetail,
} from "../issueTrackerTypes.js";
import {
  CLOSED_TYPES,
  mapAttachments,
  mapComment,
  mapSummary,
  parseLinearIssueUrl,
  sortStates,
  type RawLinearComment,
  type RawLinearIssue,
} from "./linearIssueMapper.js";

export { parseLinearIssueUrl };

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  linkedPullRequests: true,
  search: true,
};

export interface LinearIssueDriverDeps {
  credentials: Pick<ICredentialService, "load">;
  fetch?: typeof fetch;
  isOffline?: () => Promise<boolean>;
  env?: Record<string, string | undefined>;
}

export function createLinearIssueDriver(deps: LinearIssueDriverDeps): StandaloneIssueTrackerDriver {
  const doFetch = deps.fetch ?? fetch;

  async function requireOnline(operation: string): Promise<void> {
    if (await deps.isOffline?.()) {
      throw new IssueServiceError({ code: "offline", operation, tracker: "linear", message: "Work offline is on. Turn it off to reach Linear." });
    }
  }

  async function loadScopeToken(scope: string): Promise<string> {
    const account = parseLinearTeamScope(scope).account;
    return (await deps.credentials.load(linearAccountCredentialKey(account))) ?? "";
  }

  async function graphql<T>(
    operation: string,
    query: string,
    variables: Record<string, unknown>,
    scope: string,
    explicitToken?: string,
  ): Promise<T> {
    await requireOnline(operation);
    const token = (explicitToken ?? await loadScopeToken(scope)).trim();
    if (!LINEAR_API_KEY_PATTERN.test(token)) {
      throw new IssueServiceError({
        code: "unauthenticated",
        operation,
        tracker: "linear",
        message: "Save a Linear API key for this account before accessing its issues.",
      });
    }
    const endpoint = resolveLinearEndpoint(deps.env);
    let response: Response;
    try {
      response = await doFetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: token },
        body: JSON.stringify({ operationName: operation, query, variables }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new IssueServiceError({ code: "failed", operation, tracker: "linear", message: "Could not reach Linear." });
    }
    if (response.status === 401 || response.status === 403) {
      throw new IssueServiceError({ code: "unauthenticated", operation, tracker: "linear", message: "Linear refused the API key." });
    }
    if (response.status === 429) {
      throw new IssueServiceError({ code: "rate-limited", operation, tracker: "linear", message: "Linear rate limit reached. Try again later." });
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > LINEAR_MAX_RESPONSE_BYTES) {
      throw new IssueServiceError({ code: "failed", operation, tracker: "linear", message: "The Linear response exceeded the size limit." });
    }
    const parsed = JSON.parse(text) as { data?: T; errors?: Array<{ extensions?: { code?: string }; message?: string }> };
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const code = parsed.errors[0]?.extensions?.code;
      if (code === "AUTHENTICATION_ERROR") {
        throw new IssueServiceError({ code: "unauthenticated", operation, tracker: "linear", message: "Linear refused the API key." });
      }
      if (code === "RATELIMITED") {
        throw new IssueServiceError({ code: "rate-limited", operation, tracker: "linear", message: "Linear rate limit reached." });
      }
      throw new IssueServiceError({ code: "failed", operation, tracker: "linear", message: "Linear refused the request." });
    }
    if (!response.ok || !parsed.data) {
      throw new IssueServiceError({ code: "failed", operation, tracker: "linear", message: `Linear answered HTTP ${response.status}.` });
    }
    return parsed.data;
  }

  async function requireTeamIssue(operation: string, scope: string, key: string): Promise<{ issue: RawLinearIssue; token: string }> {
    const id = key.trim().toUpperCase();
    if (!LINEAR_IDENTIFIER_PATTERN.test(id)) {
      throw new IssueServiceError({ code: "not-found", operation, tracker: "linear", message: `Invalid Linear identifier "${key}".` });
    }
    await requireOnline(operation);
    const token = await loadScopeToken(scope);
    const data = await graphql<{ issue: RawLinearIssue | null }>(
      "IssueTeamCheck",
      "query IssueTeamCheck($id: String!) { issue(id: $id) { id identifier title url createdAt updatedAt state { id name type } team { id key states { nodes { id name type position } } labels { nodes { id name } } } } }",
      { id },
      scope,
      token,
    );
    if (!data.issue) {
      throw new IssueServiceError({ code: "not-found", operation, tracker: "linear", message: `Linear issue ${id} was not found.` });
    }
    const wantedTeam = parseLinearTeamScope(scope).team;
    if (data.issue.team?.key.toUpperCase() !== wantedTeam) {
      throw new IssueServiceError({
        code: "read-only",
        operation,
        tracker: "linear",
        message: `${id} belongs to Linear team ${data.issue.team?.key ?? "an unknown team"}, not ${wantedTeam}.`,
      });
    }
    return { issue: data.issue, token };
  }

  return {
    kind: "linear",
    capabilities: CAPABILITIES,
    standalone: { tracker: "linear", displayName: "Linear", host: "linear.app", scopeNoun: "team" },
    parseIssueUrl: parseLinearIssueUrl,

    async probeCredential(token) {
      const data = await graphql<{
        viewer: { name: string; displayName?: string };
        organization?: { urlKey?: string };
        teams: { nodes: Array<{ key: string; name: string }> };
      }>(
        "ViewerProbe",
        "query ViewerProbe { viewer { id name displayName } organization { urlKey } teams { nodes { key name } } }",
        {},
        "",
        token,
      );
      return {
        account: data.viewer.displayName || data.viewer.name,
        ...(data.organization?.urlKey ? { workspace: data.organization.urlKey } : {}),
        scopes: data.teams.nodes.map((team) => ({ key: team.key, name: team.name })),
      };
    },

    async listIssues(input) {
      const teamKey = parseLinearTeamScope(input.scope).team;
      const filter: Record<string, unknown> = { team: { key: { eq: teamKey } } };
      if (input.state === "open") filter.state = { type: { nin: [...CLOSED_TYPES] } };
      else if (input.state === "closed") filter.state = { type: { in: [...CLOSED_TYPES] } };
      if (input.query?.trim()) {
        filter.or = [
          { title: { containsIgnoreCase: input.query.trim() } },
          { description: { containsIgnoreCase: input.query.trim() } },
        ];
      }
      if (input.labels?.length) {
        filter.and = input.labels.map((name) => ({ labels: { some: { name: { eq: name } } } }));
      }
      if (input.assignee) filter.assignee = { displayName: { eq: input.assignee } };
      const first = Math.min(Math.max(input.limit, 1), LINEAR_PAGE_SIZE_MAX);
      const data = await graphql<{
        issues: { nodes: RawLinearIssue[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } };
      }>(
        "ListLinearIssues",
        "query ListLinearIssues($first: Int!, $after: String, $filter: IssueFilter, $orderBy: PaginationOrderBy) { issues(first: $first, after: $after, filter: $filter, orderBy: $orderBy) { nodes { id identifier title url createdAt updatedAt completedAt canceledAt state { id name type } creator { id displayName name avatarUrl } assignee { id displayName name avatarUrl } labels { nodes { name color } } } pageInfo { hasNextPage endCursor } } }",
        { first, ...(input.cursor ? { after: input.cursor } : {}), filter, orderBy: input.sort === "created" ? "createdAt" : "updatedAt" },
        input.scope,
      );
      return {
        items: data.issues.nodes.map((node) => mapSummary(node)),
        nextCursor: data.issues.pageInfo.hasNextPage ? (data.issues.pageInfo.endCursor ?? null) : null,
      };
    },

    async getIssue(input): Promise<TrackerIssueDetail> {
      const id = input.key.trim().toUpperCase();
      if (!LINEAR_IDENTIFIER_PATTERN.test(id)) {
        throw new IssueServiceError({ code: "not-found", operation: "getIssue", tracker: "linear", message: `Invalid Linear identifier "${input.key}".` });
      }
      const data = await graphql<{ issue: RawLinearIssue | null }>(
        "GetLinearIssue",
        "query GetLinearIssue($id: String!) { issue(id: $id) { id identifier title description url createdAt updatedAt completedAt canceledAt state { id name type } team { id key states { nodes { id name type position } } } creator { id displayName name avatarUrl } assignee { id displayName name avatarUrl } labels { nodes { name color } } comments(first: 50) { nodes { id body createdAt url user { id displayName name avatarUrl } } pageInfo { hasNextPage endCursor } } attachments { nodes { url title metadata } } } }",
        { id },
        input.scope,
      );
      if (!data.issue) {
        throw new IssueServiceError({ code: "not-found", operation: "getIssue", tracker: "linear", message: `Linear issue ${id} was not found.` });
      }
      const body = data.issue.description ?? "";
      if (Buffer.byteLength(body, "utf8") > LINEAR_MAX_BODY_BYTES) {
        throw new IssueServiceError({ code: "failed", operation: "getIssue", tracker: "linear", message: "The issue description exceeds 128 KiB." });
      }
      const comments = (data.issue.comments?.nodes ?? []).map(mapComment);
      return {
        ...mapSummary(data.issue, comments.length),
        body,
        states: sortStates(data.issue.team?.states?.nodes ?? [data.issue.state]),
        comments,
        commentsCursor: data.issue.comments?.pageInfo?.hasNextPage ? (data.issue.comments.pageInfo.endCursor ?? null) : null,
        linkedPullRequests: mapAttachments(data.issue.attachments?.nodes ?? []),
      };
    },

    async getComments(input): Promise<IssueCommentsPage> {
      const id = input.key.trim().toUpperCase();
      const data = await graphql<{
        issue: { comments: { nodes: RawLinearComment[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } } } | null;
      }>(
        "GetLinearComments",
        "query GetLinearComments($id: String!, $after: String) { issue(id: $id) { comments(first: 50, after: $after) { nodes { id body createdAt url user { id displayName name avatarUrl } } pageInfo { hasNextPage endCursor } } } }",
        { id, ...(input.cursor ? { after: input.cursor } : {}) },
        input.scope,
      );
      if (!data.issue) return { comments: [], nextCursor: null };
      return {
        comments: data.issue.comments.nodes.map(mapComment),
        nextCursor: data.issue.comments.pageInfo.hasNextPage ? (data.issue.comments.pageInfo.endCursor ?? null) : null,
      };
    },

    async create(input) {
      if (Buffer.byteLength(input.title, "utf8") > LINEAR_MAX_TITLE_BYTES) {
        throw new IssueServiceError({ code: "invalid", operation: "create", tracker: "linear", message: "The issue title exceeds 1 KiB." });
      }
      const teamKey = parseLinearTeamScope(input.scope).team;
      await requireOnline("create");
      const token = await loadScopeToken(input.scope);
      const teams = await graphql<{ teams: { nodes: Array<{ id: string; key: string }> } }>(
        "FindLinearTeam",
        "query FindLinearTeam($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id key } } }",
        { key: teamKey },
        input.scope,
        token,
      );
      const team = teams.teams.nodes.find((candidate) => candidate.key.toUpperCase() === teamKey);
      if (!team) {
        throw new IssueServiceError({ code: "not-found", operation: "create", tracker: "linear", message: `No Linear team has key "${teamKey}".` });
      }
      const created = await graphql<{ issueCreate: { success: boolean; issue: { identifier: string; url: string } | null } }>(
        "CreateLinearIssue",
        "mutation CreateLinearIssue($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }",
        { input: { teamId: team.id, title: input.title, description: input.body } },
        input.scope,
        token,
      );
      if (!created.issueCreate.success || !created.issueCreate.issue) {
        throw new IssueServiceError({ code: "failed", operation: "create", tracker: "linear", message: "Linear did not create the issue." });
      }
      return {
        key: created.issueCreate.issue.identifier,
        displayKey: created.issueCreate.issue.identifier,
        url: created.issueCreate.issue.url,
      };
    },

    async comment(input) {
      if (Buffer.byteLength(input.body, "utf8") > LINEAR_MAX_COMMENT_BYTES) {
        throw new IssueServiceError({ code: "invalid", operation: "comment", tracker: "linear", message: "The comment exceeds 16 KiB." });
      }
      const { issue, token } = await requireTeamIssue("comment", input.scope, input.key);
      const res = await graphql<{ commentCreate: { success: boolean } }>(
        "CreateLinearComment",
        "mutation CreateLinearComment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }",
        { input: { issueId: issue.id, body: input.body } },
        input.scope,
        token,
      );
      if (!res.commentCreate.success) {
        throw new IssueServiceError({ code: "failed", operation: "comment", tracker: "linear", message: "Linear did not create the comment." });
      }
    },

    async setState(input) {
      const { issue, token } = await requireTeamIssue("setState", input.scope, input.key);
      const wanted = issue.team?.states?.nodes.find((s) => s.name.toLowerCase() === input.state.trim().toLowerCase());
      if (!wanted) {
        throw new IssueServiceError({
          code: "invalid",
          operation: "setState",
          tracker: "linear",
          message: `This Linear team workflow has no "${input.state}" state.`,
        });
      }
      await graphql(
        "UpdateLinearIssueState",
        "mutation UpdateLinearIssueState($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }",
        { id: issue.id, input: { stateId: wanted.id } },
        input.scope,
        token,
      );
    },

    async update(input) {
      const { issue, token } = await requireTeamIssue("update", input.scope, input.key);
      const patch: Record<string, unknown> = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.body !== undefined) patch.description = input.body;
      await graphql(
        "UpdateLinearIssue",
        "mutation UpdateLinearIssue($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }",
        { id: issue.id, input: patch },
        input.scope,
        token,
      );
    },
  };
}
