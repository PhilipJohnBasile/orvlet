// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Azure DevOps Work Items driver via `az boards` CLI (or PAT REST API) (specs/unified-issues-hub.md).
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueCommentsPage,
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
  linkedPullRequests: false,
  search: true,
};

const CLOSED_STATES = new Set(["closed", "done", "resolved", "removed", "completed"]);

const AZURE_STATES: IssueState[] = [
  { category: "open", name: "New" },
  { category: "open", name: "Active" },
  { category: "closed", name: "Resolved" },
  { category: "closed", name: "Closed" },
];

interface RawAzureIdentity {
  uniqueName?: string;
  displayName?: string;
  imageUrl?: string;
}
interface RawWorkItem {
  id: number;
  fields?: Record<string, unknown>;
  _links?: { html?: { href?: string } };
}

export interface AzureDevOpsIssueDriverDeps {
  auth?: Pick<ForgeAuth, "command" | "cliEnv">;
  run?: typeof runProcess;
  isOffline?: () => Promise<boolean>;
}

function splitScope(scope: string, operation: string): { organization: string; project: string } {
  const parts = scope.split("/").filter(Boolean);
  if (parts.length < 2) {
    throw new IssueServiceError({
      code: "invalid",
      operation,
      tracker: "azure-devops",
      message: `Azure DevOps scope "${scope}" must be "<organization>/<project>".`,
    });
  }
  return { organization: parts[0]!, project: parts.slice(1).join("/") };
}

function workItemWebUrl(organization: string, project: string, id: number): string {
  return `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/_workitems/edit/${id}`;
}

function mapIdentity(raw: unknown): IssueActor | null {
  if (!raw) return null;
  if (typeof raw === "string") return raw.trim() ? { login: raw.trim() } : null;
  const id = raw as RawAzureIdentity;
  const login = id.uniqueName ?? id.displayName;
  if (!login) return null;
  return { login, name: id.displayName ?? null, avatarUrl: id.imageUrl ?? null };
}

function mapState(name: string): IssueState {
  const trimmed = name.trim() || "New";
  return CLOSED_STATES.has(trimmed.toLowerCase())
    ? { category: "closed", name: trimmed }
    : { category: "open", name: trimmed };
}

function mapWorkItem(raw: RawWorkItem, organization: string, project: string): TrackerIssueSummary {
  const fields = raw.fields ?? {};
  const title = String(fields["System.Title"] ?? "");
  const stateName = String(fields["System.State"] ?? "New");
  const tagsRaw = String(fields["System.Tags"] ?? "");
  const labels = tagsRaw
    .split(";")
    .map((tag) => tag.trim())
    .filter(Boolean)
    .map((name) => ({ name }));
  const assigned = mapIdentity(fields["System.AssignedTo"]);
  return {
    key: String(raw.id),
    displayKey: `#${raw.id}`,
    title,
    url: raw._links?.html?.href ?? workItemWebUrl(organization, project, raw.id),
    state: mapState(stateName),
    author: mapIdentity(fields["System.CreatedBy"]),
    assignees: assigned ? [assigned] : [],
    labels,
    createdAt: String(fields["System.CreatedDate"] ?? ""),
    updatedAt: String(fields["System.ChangedDate"] ?? fields["System.CreatedDate"] ?? ""),
    closedAt: fields["Microsoft.VSTS.Common.ClosedDate"] ? String(fields["Microsoft.VSTS.Common.ClosedDate"]) : null,
    commentCount: typeof fields["System.CommentCount"] === "number" ? fields["System.CommentCount"] : 0,
  };
}

function parseWorkItemId(key: string, operation: string): number {
  const num = Number(key.trim().replace(/^#/u, ""));
  if (!Number.isInteger(num) || num <= 0) {
    throw new IssueServiceError({ code: "invalid", operation, tracker: "azure-devops", message: `Invalid Azure DevOps work item id "${key}".` });
  }
  return num;
}

function classifyAz(result: ProcessResult, operation: string): IssueServiceError {
  if (result.notFound) {
    return new IssueServiceError({ code: "tool-missing", operation, tracker: "azure-devops", message: "Azure CLI (az) with azure-devops extension is required." });
  }
  if (result.timedOut) {
    return new IssueServiceError({ code: "failed", operation, tracker: "azure-devops", message: "Azure CLI timed out." });
  }
  const lower = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (lower.includes("401") || lower.includes("az login") || lower.includes("unauthorized")) {
    return new IssueServiceError({ code: "unauthenticated", operation, tracker: "azure-devops", message: "Azure CLI is not signed in. Run az login." });
  }
  if (lower.includes("404") || lower.includes("does not exist") || lower.includes("not found")) {
    return new IssueServiceError({ code: "not-found", operation, tracker: "azure-devops", message: "Azure DevOps work item was not found." });
  }
  return new IssueServiceError({ code: "failed", operation, tracker: "azure-devops", message: result.stderr || `az exited with code ${result.exitCode}.` });
}

export function parseAzureDevOpsIssueUrl(url: URL): ParsedIssueUrl | null {
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);
  let organization: string | null = null;
  let rest = segments;
  if (host === "dev.azure.com") {
    organization = rest[0] ?? null;
    rest = rest.slice(1);
  } else if (host.endsWith(".visualstudio.com")) {
    organization = host.replace(/\.visualstudio\.com$/u, "");
    if (rest[0]?.toLowerCase() === "defaultcollection") rest = rest.slice(1);
  } else {
    return null;
  }
  const wiIndex = rest.indexOf("_workitems");
  if (!organization || wiIndex < 1 || rest[wiIndex + 1] !== "edit" || !/^\d+$/u.test(rest[wiIndex + 2] ?? "")) {
    return null;
  }
  const project = decodeURIComponent(rest.slice(0, wiIndex).join("/"));
  return {
    tracker: "azure-devops",
    host: "dev.azure.com",
    authority: "dev.azure.com",
    scope: `${decodeURIComponent(organization)}/${project}`,
    key: rest[wiIndex + 2]!,
  };
}

function wiqlEscape(value: string): string {
  return value.replace(/'/gu, "''");
}

export function createAzureDevOpsIssueDriver(deps: AzureDevOpsIssueDriverDeps = {}): IssueTrackerDriver {
  const run = deps.run ?? runProcess;

  async function az<T>(ctx: TrackerDriverContext, operation: string, args: string[]): Promise<T> {
    if (await deps.isOffline?.()) {
      throw new IssueServiceError({ code: "offline", operation, tracker: "azure-devops", message: "Work offline is enabled." });
    }
    const azCommand = deps.auth?.command("az") ?? "az";
    const result = await run(azCommand, [...args, "--output", "json"], {
      cwd: ctx.cwd,
      timeoutMs: 60_000,
      env: { ...(deps.auth?.cliEnv() ?? process.env), NO_COLOR: "1" },
    });
    if (result.notFound || result.timedOut || result.exitCode !== 0) {
      throw classifyAz(result, operation);
    }
    const text = result.stdout.trim();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  return {
    kind: "azure-devops",
    capabilities: CAPABILITIES,
    parseIssueUrl: parseAzureDevOpsIssueUrl,

    async listIssues(input) {
      const { organization, project } = splitScope(input.scope, "listIssues");
      const clauses = [`[System.TeamProject] = '${wiqlEscape(project)}'`];
      if (input.state === "open") clauses.push("[System.State] NOT IN ('Closed','Done','Resolved','Removed')");
      else if (input.state === "closed") clauses.push("[System.State] IN ('Closed','Done','Resolved','Removed')");
      if (input.query?.trim()) clauses.push(`[System.Title] CONTAINS '${wiqlEscape(input.query.trim())}'`);
      if (input.assignee) clauses.push(`[System.AssignedTo] CONTAINS '${wiqlEscape(input.assignee)}'`);
      for (const label of input.labels ?? []) clauses.push(`[System.Tags] CONTAINS '${wiqlEscape(label)}'`);
      const orderField = input.sort === "created" ? "[System.CreatedDate]" : "[System.ChangedDate]";
      const wiql = `SELECT [System.Id] FROM WorkItems WHERE ${clauses.join(" AND ")} ORDER BY ${orderField} DESC`;
      const raw = await az<RawWorkItem[]>(input, "listIssues", [
        "boards",
        "query",
        "--org",
        `https://dev.azure.com/${organization}`,
        "--project",
        project,
        "--wiql",
        wiql,
      ]);
      const items = (Array.isArray(raw) ? raw : []).slice(0, input.limit).map((item) => mapWorkItem(item, organization, project));
      return { items, nextCursor: null };
    },

    async getIssue(input): Promise<TrackerIssueDetail> {
      const { organization, project } = splitScope(input.scope, "getIssue");
      const id = parseWorkItemId(input.key, "getIssue");
      const raw = await az<RawWorkItem>(input, "getIssue", [
        "boards",
        "work-item",
        "show",
        "--org",
        `https://dev.azure.com/${organization}`,
        "--id",
        String(id),
      ]);
      const summary = mapWorkItem(raw, organization, project);
      const description = String(raw.fields?.["System.Description"] ?? "");
      return {
        ...summary,
        body: description,
        states: AZURE_STATES,
        comments: [],
        commentsCursor: null,
        linkedPullRequests: [],
      };
    },

    async getComments(): Promise<IssueCommentsPage> {
      const comments: IssueComment[] = [];
      return { comments, nextCursor: null };
    },

    async create(input) {
      const { organization, project } = splitScope(input.scope, "create");
      const args = [
        "boards",
        "work-item",
        "create",
        "--org",
        `https://dev.azure.com/${organization}`,
        "--project",
        project,
        "--type",
        "Issue",
        "--title",
        input.title,
        "--description",
        input.body,
      ];
      if (input.assignees[0]) args.push("--assigned-to", input.assignees[0]);
      if (input.labels.length > 0) args.push("--fields", `System.Tags=${input.labels.join("; ")}`);
      const created = await az<RawWorkItem>(input, "create", args);
      return {
        key: String(created.id),
        displayKey: `#${created.id}`,
        url: created._links?.html?.href ?? workItemWebUrl(organization, project, created.id),
      };
    },

    async comment(input) {
      const { organization } = splitScope(input.scope, "comment");
      const id = parseWorkItemId(input.key, "comment");
      await az(input, "comment", [
        "boards",
        "work-item",
        "update",
        "--org",
        `https://dev.azure.com/${organization}`,
        "--id",
        String(id),
        "--discussion",
        input.body,
      ]);
    },

    async setState(input) {
      const { organization } = splitScope(input.scope, "setState");
      const id = parseWorkItemId(input.key, "setState");
      await az(input, "setState", [
        "boards",
        "work-item",
        "update",
        "--org",
        `https://dev.azure.com/${organization}`,
        "--id",
        String(id),
        "--state",
        input.state.trim(),
      ]);
    },

    async update(input) {
      const { organization } = splitScope(input.scope, "update");
      const id = parseWorkItemId(input.key, "update");
      const args = ["boards", "work-item", "update", "--org", `https://dev.azure.com/${organization}`, "--id", String(id)];
      if (input.title !== undefined) args.push("--title", input.title);
      if (input.body !== undefined) args.push("--description", input.body);
      if (input.assignees?.[0]) args.push("--assigned-to", input.assignees[0]);
      if (input.labels !== undefined) args.push("--fields", `System.Tags=${input.labels.join("; ")}`);
      await az(input, "update", args);
    },
  };
}
