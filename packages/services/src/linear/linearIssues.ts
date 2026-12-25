// Linear issues as a task source (specs/linear-issue-tasks.md, ledger row 1675). The user's own
// Linear API key talks to Linear's public GraphQL API; there is no hosted webhook or relay.
// Issue text is untrusted data. Watching labelled issues is a poll the user schedules, and a
// status comment is posted only with a confirmation that matches the exact drafted text.
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  LINEAR_API_KEY_PATTERN,
  linearBranchSlug,
  linearIssueTaskPrompt,
  linearStatusCommentBody,
  type LinearIssuePreview,
  type LinearIssueSummary,
  type LinearStatusDraft,
  type LinearTaskOutcome,
} from "@orvlet/shared/linear-issues";

export { linearBranchSlug, linearIssueTaskPrompt } from "@orvlet/shared/linear-issues";
export type { LinearIssuePreview, LinearIssueSummary, LinearStatusDraft } from "@orvlet/shared/linear-issues";

export const LINEAR_GRAPHQL_ENDPOINT = "https://api.linear.app/graphql";
export const LINEAR_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const LINEAR_REQUEST_TIMEOUT_MS = 30_000;
export const LINEAR_MAX_TITLE_BYTES = 1024;
export const LINEAR_MAX_BODY_BYTES = 128 * 1024;
export const LINEAR_MAX_COMMENT_BYTES = 16 * 1024;
export const LINEAR_PAGE_SIZE_MAX = 50;

export class LinearApiError extends Error {
  constructor(
    readonly code: "unauthorized" | "rate_limited" | "http" | "graphql" | "malformed" | "too_large" | "timeout",
    message: string,
  ) {
    super(message);
    this.name = "LinearApiError";
  }
}

const issueNodeSchema = z.object({
  id: z.string().min(1).max(64),
  identifier: z.string().regex(/^[A-Z0-9]{1,10}-\d{1,9}$/u),
  title: z.string(),
  url: z.string().url(),
  createdAt: z.string(),
  updatedAt: z.string(),
  state: z.object({ name: z.string().max(200) }).nullable().optional(),
  labels: z.object({ nodes: z.array(z.object({ name: z.string().max(200) })) }).optional(),
});
const issueDetailSchema = issueNodeSchema.extend({
  description: z.string().nullable().optional(),
  team: z.object({ key: z.string().max(10) }).nullable().optional(),
});

const ISSUE_FIELDS = "id identifier title url createdAt updatedAt state { name } labels { nodes { name } }";

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function checkTitle(title: string): void {
  if (bytes(title) > LINEAR_MAX_TITLE_BYTES) throw new LinearApiError("too_large", "The issue title is longer than 1 KiB.");
}

function summary(node: z.infer<typeof issueNodeSchema>, endpointOrigin: string): LinearIssueSummary {
  checkTitle(node.title);
  if (!node.url.startsWith("https://linear.app/") && new URL(node.url).origin !== endpointOrigin) {
    throw new LinearApiError("malformed", "The issue URL is not a Linear URL.");
  }
  return {
    id: node.id,
    identifier: node.identifier,
    title: node.title,
    url: node.url,
    state: node.state?.name ?? "",
    labels: (node.labels?.nodes ?? []).map((label) => label.name),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

export function linearIssueDigest(issue: Omit<LinearIssuePreview, "digest">): string {
  return createHash("sha256")
    .update(JSON.stringify([issue.id, issue.identifier, issue.title, issue.body, issue.url, issue.updatedAt]))
    .digest("hex");
}

export function linearStatusDraftDigest(issueId: string, body: string): string {
  return createHash("sha256").update(`${issueId}\0${body}`).digest("hex");
}

export interface LinearClient {
  viewer(): Promise<{ id: string; name: string }>;
  listIssues(params: { label?: string; teamKey?: string; first?: number; after?: string }): Promise<{
    issues: LinearIssueSummary[];
    hasMore: boolean;
    endCursor?: string;
  }>;
  previewIssue(idOrIdentifier: string): Promise<LinearIssuePreview>;
  createComment(params: { issueId: string; body: string }): Promise<{ id: string; url?: string }>;
}

/** A client bound to the user's own API key. The key is sent only to `endpoint`, never logged. */
export function createLinearClient(options: {
  apiKey: string;
  endpoint?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): LinearClient {
  const apiKey = options.apiKey.trim();
  if (!LINEAR_API_KEY_PATTERN.test(apiKey)) {
    throw new LinearApiError("unauthorized", "Enter a Linear personal API key (it starts with lin_api_).");
  }
  const endpoint = options.endpoint ?? LINEAR_GRAPHQL_ENDPOINT;
  const doFetch = options.fetch ?? fetch;
  // Issue links must be Linear links, or come from the same origin as a configured endpoint.
  const endpointOrigin = new URL(endpoint).origin;

  async function request(operationName: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? LINEAR_REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await doFetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: apiKey },
        body: JSON.stringify({ operationName, query, variables }),
        signal: controller.signal,
        redirect: "error",
      });
    } catch (error) {
      clearTimeout(timer);
      if (controller.signal.aborted) throw new LinearApiError("timeout", "Linear did not answer within 30 seconds.");
      throw new LinearApiError("http", `Could not reach Linear: ${error instanceof Error ? error.name : "network error"}`);
    }
    try {
      if (response.status === 401 || response.status === 403) throw new LinearApiError("unauthorized", "Linear refused the API key.");
      if (response.status === 429) throw new LinearApiError("rate_limited", "Linear's rate limit was reached. Try again later.");
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > LINEAR_MAX_RESPONSE_BYTES) throw new LinearApiError("too_large", "The Linear response is too large.");
      const text = await response.text();
      if (bytes(text) > LINEAR_MAX_RESPONSE_BYTES) throw new LinearApiError("too_large", "The Linear response is too large.");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new LinearApiError("malformed", "Linear returned a response that is not JSON.");
      }
      const body = parsed as { data?: unknown; errors?: Array<{ message?: unknown; extensions?: { code?: unknown } }> };
      if (Array.isArray(body.errors) && body.errors.length > 0) {
        const code = body.errors[0]?.extensions?.code;
        if (code === "AUTHENTICATION_ERROR") throw new LinearApiError("unauthorized", "Linear refused the API key.");
        if (code === "RATELIMITED") throw new LinearApiError("rate_limited", "Linear's rate limit was reached. Try again later.");
        throw new LinearApiError("graphql", "Linear refused the request.");
      }
      if (!response.ok) throw new LinearApiError("http", `Linear answered HTTP ${response.status}.`);
      if (!body.data || typeof body.data !== "object") throw new LinearApiError("malformed", "Linear returned no data.");
      return body.data as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async viewer() {
      const data = await request("Viewer", "query Viewer { viewer { id name } }", {});
      const parsed = z.object({ viewer: z.object({ id: z.string(), name: z.string() }) }).safeParse(data);
      if (!parsed.success) throw new LinearApiError("malformed", "Linear returned an unexpected viewer.");
      return parsed.data.viewer;
    },
    async listIssues(params) {
      const first = Math.min(Math.max(params.first ?? 25, 1), LINEAR_PAGE_SIZE_MAX);
      const filter: Record<string, unknown> = {};
      if (params.label) filter.labels = { name: { eq: params.label } };
      if (params.teamKey) filter.team = { key: { eq: params.teamKey } };
      const data = await request(
        "Issues",
        `query Issues($first: Int!, $after: String, $filter: IssueFilter) { issues(first: $first, after: $after, filter: $filter, orderBy: createdAt) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
        { first, ...(params.after ? { after: params.after } : {}), filter },
      );
      const parsed = z
        .object({
          issues: z.object({
            nodes: z.array(issueNodeSchema).max(LINEAR_PAGE_SIZE_MAX),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable().optional() }),
          }),
        })
        .safeParse(data);
      if (!parsed.success) throw new LinearApiError("malformed", "Linear returned an unexpected issue list.");
      return {
        issues: parsed.data.issues.nodes.map((node) => summary(node, endpointOrigin)),
        hasMore: parsed.data.issues.pageInfo.hasNextPage,
        ...(parsed.data.issues.pageInfo.endCursor ? { endCursor: parsed.data.issues.pageInfo.endCursor } : {}),
      };
    },
    async previewIssue(idOrIdentifier) {
      const id = idOrIdentifier.trim();
      if (!/^(?:[A-Z0-9]{1,10}-\d{1,9}|[0-9a-f-]{36})$/u.test(id)) throw new LinearApiError("malformed", "Not a Linear issue identifier.");
      const data = await request(
        "Issue",
        `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} description team { key } } }`,
        { id },
      );
      const parsed = z.object({ issue: issueDetailSchema }).safeParse(data);
      if (!parsed.success) throw new LinearApiError("malformed", "Linear returned an unexpected issue.");
      const body = parsed.data.issue.description ?? "";
      if (bytes(body) > LINEAR_MAX_BODY_BYTES) throw new LinearApiError("too_large", "The issue description is longer than 128 KiB.");
      const base = {
        ...summary(parsed.data.issue, endpointOrigin),
        body,
        ...(parsed.data.issue.team?.key ? { teamKey: parsed.data.issue.team.key } : {}),
      };
      return { ...base, digest: linearIssueDigest(base) };
    },
    async createComment(params) {
      if (!params.body.trim() || bytes(params.body) > LINEAR_MAX_COMMENT_BYTES) {
        throw new LinearApiError("too_large", "The comment is empty or longer than 16 KiB.");
      }
      const data = await request(
        "CommentCreate",
        "mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }",
        { input: { issueId: params.issueId, body: params.body } },
      );
      const parsed = z
        .object({ commentCreate: z.object({ success: z.boolean(), comment: z.object({ id: z.string(), url: z.string().optional() }).nullable() }) })
        .safeParse(data);
      if (!parsed.success || !parsed.data.commentCreate.success || !parsed.data.commentCreate.comment) {
        throw new LinearApiError("graphql", "Linear did not create the comment.");
      }
      return parsed.data.commentCreate.comment;
    },
  };
}

/**
 * Reads a reviewed issue again and refuses it when it changed; returns the task prompt. Nothing is
 * created here: the Local Host's `prepareTask` and `prepareLinearIssueTask` share this step.
 */
export async function verifyLinearIssueForTask(
  linear: Pick<LinearClient, "previewIssue">,
  reviewed: Pick<LinearIssuePreview, "identifier" | "digest">,
  instruction: string,
): Promise<{ issue: LinearIssuePreview; prompt: string }> {
  if (!instruction.trim()) throw new Error("Enter your instruction before starting.");
  const fresh = await linear.previewIssue(reviewed.identifier);
  if (fresh.digest !== reviewed.digest) {
    throw new Error("The issue changed after your preview. Review it again before starting.");
  }
  return { issue: fresh, prompt: linearIssueTaskPrompt(fresh, instruction) };
}

export interface LinearIssueTaskDeps {
  linear: Pick<LinearClient, "previewIssue">;
  createWorktree(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    title: string;
    baseRef: string;
    copyIncludedFiles: false;
    carryUncommittedChanges: false;
    createdBy: "user";
  }): Promise<{ worktreePath: string; branch?: string }>;
}

/**
 * Starts from a reviewed issue: reads it again, refuses a changed issue, then creates a managed
 * worktree and returns the task launch request for the existing task-start path.
 */
export async function prepareLinearIssueTask(
  deps: LinearIssueTaskDeps,
  selection: {
    workspacePath: string;
    workspaceIdentity?: string;
    reviewed: LinearIssuePreview;
    instruction: string;
    branchSlug?: string;
    baseRef?: string;
  },
): Promise<{ worktreePath: string; branch?: string; prompt: string; issue: LinearIssuePreview }> {
  const { issue: fresh, prompt } = await verifyLinearIssueForTask(deps.linear, selection.reviewed, selection.instruction);
  const created = await deps.createWorktree({
    workspacePath: selection.workspacePath,
    ...(selection.workspaceIdentity?.trim() ? { workspaceIdentity: selection.workspaceIdentity.trim() } : {}),
    title: selection.branchSlug?.trim() || linearBranchSlug(fresh),
    baseRef: selection.baseRef?.trim() || "HEAD",
    copyIncludedFiles: false,
    carryUncommittedChanges: false,
    createdBy: "user",
  });
  return { ...created, prompt, issue: fresh };
}

/**
 * Watching a label: each `poll()` (run when the user's schedule fires, never in the background on
 * its own) returns issues with the label that were created after the watch started and were not
 * returned before. The first poll records a baseline and returns nothing.
 */
export function createLinearLabelWatch(options: {
  client: Pick<LinearClient, "listIssues">;
  label: string;
  teamKey?: string;
  state?: { since?: string; seen?: string[] };
}) {
  let since = options.state?.since;
  const seen = new Set(options.state?.seen ?? []);
  return {
    async poll(now: Date): Promise<LinearIssueSummary[]> {
      const page = await options.client.listIssues({
        label: options.label,
        ...(options.teamKey ? { teamKey: options.teamKey } : {}),
        first: LINEAR_PAGE_SIZE_MAX,
      });
      if (since === undefined) {
        since = now.toISOString();
        for (const issue of page.issues) seen.add(issue.id);
        return [];
      }
      const fresh = page.issues.filter((issue) => !seen.has(issue.id) && issue.createdAt > since!);
      for (const issue of page.issues) seen.add(issue.id);
      return fresh.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    /** Forgets ids the last poll returned that started no task, so the next poll offers them again. */
    release(ids: readonly string[]) {
      for (const id of ids) seen.delete(id);
    },
    state: () => ({ ...(since ? { since } : {}), seen: [...seen].slice(-1000) }),
  };
}

/** Drafts the completion comment; nothing is sent. */
export function draftLinearStatusComment(input: {
  issue: Pick<LinearIssuePreview, "id" | "identifier">;
  outcome: LinearTaskOutcome;
  summary: string;
  branch?: string;
  /** The user's edited text, used as it is (a new draft with its own digest). */
  body?: string;
}): LinearStatusDraft {
  const body = input.body?.trim() ? input.body.trim() : linearStatusCommentBody(input);
  return {
    issueId: input.issue.id,
    identifier: input.issue.identifier,
    body,
    digest: linearStatusDraftDigest(input.issue.id, body),
  };
}

/** Posts a drafted comment only when the user confirmed exactly this draft. */
export async function postConfirmedLinearComment(
  client: Pick<LinearClient, "createComment">,
  draft: LinearStatusDraft,
  confirmation: { confirmedDigest: string } | null,
): Promise<{ id: string; url?: string }> {
  const expected = linearStatusDraftDigest(draft.issueId, draft.body);
  if (!confirmation || confirmation.confirmedDigest !== draft.digest || draft.digest !== expected) {
    throw new Error("Confirm this comment before it is posted to Linear.");
  }
  return client.createComment({ issueId: draft.issueId, body: draft.body });
}
