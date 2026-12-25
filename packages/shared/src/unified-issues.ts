// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared contracts, Zod schemas, and canonical identity helpers for the Unified Issues Hub
// (specs/unified-issues-hub.md). Browser-safe: no Node imports or I/O.
import { z } from "zod";
import { resolveWorkspaceKey } from "./workspace-key.js";

export const ISSUE_TRACKER_KINDS = [
  "github",
  "gitlab",
  "forgejo",
  "gitea",
  "azure-devops",
  "linear",
] as const;
export const issueTrackerKindSchema = z.enum(ISSUE_TRACKER_KINDS);
export type IssueTrackerKind = z.infer<typeof issueTrackerKindSchema>;

export const issueListStateSchema = z.enum(["open", "closed", "all"]);
export type IssueListState = z.infer<typeof issueListStateSchema>;

export const issueStateCategorySchema = z.enum(["open", "closed"]);
export type IssueStateCategory = z.infer<typeof issueStateCategorySchema>;

export const issueStateSchema = z
  .object({
    category: issueStateCategorySchema,
    name: z.string().min(1).max(120),
    planningStatusId: z.string().min(1).max(120).optional(),
    closeReason: z.string().max(120).optional(),
  })
  .strict();
export type IssueState = z.infer<typeof issueStateSchema>;

export const issueCapabilitiesSchema = z
  .object({
    create: z.boolean(),
    edit: z.boolean(),
    comment: z.boolean(),
    labels: z.boolean(),
    assignees: z.boolean(),
    linkedPullRequests: z.boolean(),
    search: z.boolean(),
  })
  .strict();
export type IssueCapabilities = z.infer<typeof issueCapabilitiesSchema>;

export const issueActorSchema = z
  .object({
    login: z.string().min(1).max(200),
    name: z.string().max(200).nullable().optional(),
    avatarUrl: z.string().max(2048).nullable().optional(),
    isBot: z.boolean().optional(),
  })
  .strict();
export type IssueActor = z.infer<typeof issueActorSchema>;

export const issueLabelSchema = z
  .object({
    name: z.string().min(1).max(200),
    color: z.string().max(32).nullable().optional(),
    description: z.string().max(500).nullable().optional(),
  })
  .strict();
export type IssueLabel = z.infer<typeof issueLabelSchema>;

export const issueLinkedPullRequestSchema = z
  .object({
    repository: z.string().min(1).max(512),
    number: z.number().int().positive(),
    title: z.string().max(1024),
    url: z.string().url().max(2048),
    state: z.enum(["open", "closed", "merged"]),
    isDraft: z.boolean().optional(),
    closesIssue: z.boolean(),
  })
  .strict();
export type IssueLinkedPullRequest = z.infer<typeof issueLinkedPullRequestSchema>;

export const issueCommentSchema = z
  .object({
    id: z.string().min(1).max(200),
    author: issueActorSchema.nullable(),
    body: z.string().max(131_072),
    createdAt: z.string().max(100),
    url: z.string().max(2048).nullable().optional(),
  })
  .strict();
export type IssueComment = z.infer<typeof issueCommentSchema>;

export const issueScopeRoleSchema = z.enum(["standalone", "origin", "fork", "upstream", "remote", "external"]);
export type IssueScopeRole = z.infer<typeof issueScopeRoleSchema>;

export const issueScopeRefSchema = z
  .object({
    projectId: z.string().trim().min(1).max(4096),
    tracker: issueTrackerKindSchema,
    host: z.string().trim().min(1).max(255).optional(),
    scope: z.string().trim().min(1).max(1024),
  })
  .strict();
export type IssueScopeRef = z.infer<typeof issueScopeRefSchema>;

export const issueRefSchema = issueScopeRefSchema.extend({
  key: z.string().trim().min(1).max(128),
});
export type IssueRef = z.infer<typeof issueRefSchema>;

export const issueProjectRemoteSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    url: z.string().trim().min(1).max(2048),
    kindOverride: issueTrackerKindSchema.optional(),
  })
  .strict();
export type IssueProjectRemote = z.infer<typeof issueProjectRemoteSchema>;

export const issueProjectDescriptorSchema = z
  .object({
    projectId: z.string().trim().min(1).max(4096),
    projectTitle: z.string().trim().min(1).max(300),
    workspacePath: z.string().trim().min(1).max(4096),
    workspaceIdentity: z.string().trim().min(1).max(8192).optional(),
    remotes: z.array(issueProjectRemoteSchema).max(20).optional(),
    /** Optional explicit writable scope allowlist (case-insensitive scope names, e.g. opting an upstream in). */
    writableScopes: z.array(z.string().trim().min(1).max(1024)).max(20).optional(),
  })
  .strict();
export type IssueProjectDescriptor = z.infer<typeof issueProjectDescriptorSchema>;

export const standaloneTrackerProjectBindingSchema = z
  .object({
    projectId: z.string().trim().min(1).max(4096),
    tracker: z.literal("linear"),
    scope: z.string().trim().min(1).max(128),
    additionalScopes: z.array(z.string().trim().min(1).max(128)).max(49).optional(),
    workspaceKey: z.string().min(1).max(8192).optional(),
    updatedAt: z.string().max(100),
  })
  .strict();
export type StandaloneTrackerProjectBinding = z.infer<typeof standaloneTrackerProjectBindingSchema>;

export const issueTrackerBindingSchema = z
  .object({
    tracker: issueTrackerKindSchema,
    host: z.string().min(1).max(255),
    scope: z.string().min(1).max(1024),
    writable: z.boolean(),
    role: issueScopeRoleSchema,
    authority: z.string().min(1).max(255).optional(),
    scheme: z.enum(["http", "https"]).optional(),
    subPath: z.string().max(512).optional(),
    azure: z.object({ organization: z.string().min(1), project: z.string().min(1) }).strict().nullable().optional(),
  })
  .strict();
export type IssueTrackerBinding = z.infer<typeof issueTrackerBindingSchema>;

export const issueSummarySchema = z
  .object({
    projectId: z.string().min(1).max(4096),
    projectTitle: z.string().max(300),
    tracker: issueTrackerKindSchema,
    host: z.string().min(1).max(255),
    scope: z.string().min(1).max(1024),
    key: z.string().min(1).max(128),
    displayKey: z.string().min(1).max(128),
    title: z.string().max(1024),
    url: z.string().url().max(2048),
    state: issueStateSchema,
    author: issueActorSchema.nullable(),
    assignees: z.array(issueActorSchema),
    labels: z.array(issueLabelSchema),
    createdAt: z.string().max(100),
    updatedAt: z.string().max(100),
    closedAt: z.string().max(100).nullable(),
    commentCount: z.number().int().nonnegative(),
    writable: z.boolean(),
    scopeRole: issueScopeRoleSchema.optional(),
  })
  .strict();
export type IssueSummary = z.infer<typeof issueSummarySchema>;

export const issueDetailSchema = issueSummarySchema.extend({
  body: z.string().max(262_144),
  capabilities: issueCapabilitiesSchema,
  states: z.array(issueStateSchema),
  comments: z.array(issueCommentSchema),
  commentsCursor: z.string().max(1024).nullable(),
  commentsTruncated: z.boolean(),
  linkedPullRequests: z.array(issueLinkedPullRequestSchema),
});
export type IssueDetail = z.infer<typeof issueDetailSchema>;

export const issueTrackerSummarySchema = z
  .object({
    tracker: issueTrackerKindSchema,
    host: z.string().min(1).max(255),
    projectCount: z.number().int().nonnegative(),
    capabilities: issueCapabilitiesSchema.nullable(),
    configured: z.boolean(),
    detail: z.string().max(1000).nullable(),
  })
  .strict();
export type IssueTrackerSummary = z.infer<typeof issueTrackerSummarySchema>;

export const issueListErrorSchema = z
  .object({
    projectId: z.string().min(1).max(4096),
    projectTitle: z.string().max(400),
    scope: z.string().max(1024).optional(),
    message: z.string().max(1000),
  })
  .strict();
export type IssueListError = z.infer<typeof issueListErrorSchema>;

export const issueListScopeSchema = z
  .object({
    projectId: z.string().min(1).max(4096),
    tracker: issueTrackerKindSchema,
    host: z.string().min(1).max(255),
    scope: z.string().min(1).max(1024),
    writable: z.boolean(),
    role: issueScopeRoleSchema.optional(),
  })
  .strict();
export type IssueListScope = z.infer<typeof issueListScopeSchema>;

export const issueListInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(4096).optional(),
    projects: z.array(issueProjectDescriptorSchema).max(200).optional(),
    tracker: issueTrackerKindSchema.optional(),
    host: z.string().trim().min(1).max(255).optional(),
    state: issueListStateSchema.default("open"),
    query: z.string().trim().max(200).optional(),
    labels: z.array(z.string().trim().min(1).max(200)).max(25).optional(),
    assignee: z.string().trim().min(1).max(200).optional(),
    sort: z.enum(["updated", "created"]).default("updated"),
    limit: z.number().int().min(1).max(100).default(50),
    cursors: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type IssueListInput = z.input<typeof issueListInputSchema>;

export const issueListResultSchema = z
  .object({
    trackers: z.array(issueTrackerSummarySchema),
    entries: z.array(issueSummarySchema),
    errors: z.array(issueListErrorSchema),
    nextCursors: z.record(z.string(), z.string()),
    scopes: z.array(issueListScopeSchema),
  })
  .strict();
export type IssueListResult = z.infer<typeof issueListResultSchema>;

export const issueCommentsPageSchema = z
  .object({
    comments: z.array(issueCommentSchema),
    nextCursor: z.string().max(1024).nullable(),
  })
  .strict();
export type IssueCommentsPage = z.infer<typeof issueCommentsPageSchema>;

export const issueCreateInputSchema = issueScopeRefSchema.extend({
  title: z.string().trim().min(1).max(1024),
  body: z.string().max(65_536).default(""),
  labels: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  assignees: z.array(z.string().trim().min(1).max(200)).max(25).default([]),
});
export type IssueCreateInput = z.input<typeof issueCreateInputSchema>;

export const issueCreateResultSchema = z
  .object({
    projectId: z.string().min(1).max(4096),
    tracker: issueTrackerKindSchema,
    host: z.string().min(1).max(255),
    scope: z.string().min(1).max(1024),
    key: z.string().min(1).max(128),
    displayKey: z.string().min(1).max(128),
    url: z.string().url().max(2048),
  })
  .strict();
export type IssueCreateResult = z.infer<typeof issueCreateResultSchema>;

export const issueCommentInputSchema = issueRefSchema.extend({
  body: z.string().trim().min(1).max(65_536),
});
export type IssueCommentInput = z.input<typeof issueCommentInputSchema>;

export const issueSetStateInputSchema = issueRefSchema.extend({
  state: z.string().trim().min(1).max(120),
});
export type IssueSetStateInput = z.input<typeof issueSetStateInputSchema>;

export const issueUpdateInputSchema = issueRefSchema.extend({
  title: z.string().trim().min(1).max(1024).optional(),
  body: z.string().max(65_536).optional(),
  labels: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  assignees: z.array(z.string().trim().min(1).max(200)).max(25).optional(),
});
export type IssueUpdateInput = z.input<typeof issueUpdateInputSchema>;

export const threadIssueLinkKeySchema = z
  .object({
    tracker: issueTrackerKindSchema,
    host: z.string().trim().min(1).max(255),
    scope: z.string().trim().min(1).max(1024),
    key: z.string().trim().min(1).max(128),
  })
  .strict();
export type ThreadIssueLinkKey = z.infer<typeof threadIssueLinkKeySchema>;

export const threadIssueLinkSourceSchema = z.enum(["manual", "agent", "created"]);
export type ThreadIssueLinkSource = z.infer<typeof threadIssueLinkSourceSchema>;

export const threadIssueLinkSchema = threadIssueLinkKeySchema.extend({
  projectId: z.string().trim().min(1).max(4096),
  workspacePath: z.string().trim().min(1).max(4096),
  workspaceIdentity: z.string().trim().min(1).max(8192).optional(),
  taskId: z.string().trim().min(1).max(512),
  taskTitle: z.string().max(300).optional(),
  url: z.string().url().max(2048),
  displayKey: z.string().min(1).max(128),
  title: z.string().max(1024),
  source: threadIssueLinkSourceSchema,
  linkedAt: z.number().int().nonnegative(),
});
export type ThreadIssueLink = z.infer<typeof threadIssueLinkSchema>;

export const issueLinkedThreadSchema = z
  .object({
    taskId: z.string().min(1).max(512),
    taskTitle: z.string().max(300),
    projectId: z.string().min(1).max(4096),
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().min(1).max(8192).optional(),
    source: threadIssueLinkSourceSchema,
    linkedAt: z.number().int().nonnegative(),
  })
  .strict();
export type IssueLinkedThread = z.infer<typeof issueLinkedThreadSchema>;

export const ISSUE_ERROR_CODES = [
  "read-only",
  "unsupported",
  "not-found",
  "unauthenticated",
  "tool-missing",
  "rate-limited",
  "offline",
  "invalid",
  "failed",
] as const;
export type IssueErrorCode = (typeof ISSUE_ERROR_CODES)[number];

export const THREAD_ISSUES_MAX_PER_TASK = 50;

/** Lower-case cursor key so a scope keeps its cursor across worktrees or case spellings. */
export function issueCursorKey(host: string, scope: string): string {
  return `${host.trim().toLowerCase()} ${scope.trim().toLowerCase()}`;
}

/** Canonical case-insensitive identity string for bidirectional indexing and equality checks. */
export function canonicalIssueKey(key: ThreadIssueLinkKey): string {
  return [
    key.tracker,
    key.host.trim().toLowerCase(),
    key.scope.trim().toLowerCase(),
    key.key.trim().toLowerCase(),
  ].join("\0");
}

export function threadIssueKeysEqual(a: ThreadIssueLinkKey, b: ThreadIssueLinkKey): boolean {
  return canonicalIssueKey(a) === canonicalIssueKey(b);
}

/** Canonical workspace identity key for project descriptors and thread-issue storage partitions. */
export function issueProjectWorkspaceKey(target: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return resolveWorkspaceKey(target);
}
