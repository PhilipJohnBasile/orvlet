// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// MCP bridge schemas for the 8-tool agent Issue toolkit (specs/unified-issues-hub.md).
// Split from mcp-bridge.ts to keep files compact and avoid parallel-worktree merge conflicts.
import { z } from "zod";
import {
  issueCapabilitiesSchema,
  issueListStateSchema,
  issueStateSchema,
  issueTrackerKindSchema,
  threadIssueLinkSourceSchema,
} from "./unified-issues.js";

const idText = z.string().trim().min(1).max(512);
const projectIdText = z.string().trim().min(1).max(4096);
const shortText = (max: number) => z.string().trim().min(1).max(max);

/** `viaAgent`: external agent MCP call; Main shows an approval sheet before mutating. */
const viaAgent = z.boolean().optional();

const issueTargetFields = {
  url: shortText(2048).optional(),
  key: shortText(128).optional(),
  scope: shortText(1024).optional(),
  projectId: projectIdText.optional(),
} as const;

const issueTargetBaseSchema = z.object(issueTargetFields).strict();

function requireUrlOrKey(value: { url?: string; key?: string; scope?: string }, ctx: z.RefinementCtx): void {
  if (value.url && value.scope) {
    ctx.addIssue({ code: "custom", message: "Use scope with an issue key." });
  }
  if (!value.url && !value.key) {
    ctx.addIssue({
      code: "custom",
      message: "Pass either url, or key (with projectId when not scoped to one project).",
    });
  }
}

export const mcpBridgeIssueParamsSchemas = {
  "issues.list": z
    .object({
      projectId: projectIdText.optional(),
      state: issueListStateSchema.optional(),
      query: shortText(200).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursors: z.record(z.string(), z.string()).optional(),
    })
    .strict(),
  "issues.read": issueTargetBaseSchema.superRefine(requireUrlOrKey),
  "issues.create": z
    .object({
      projectId: projectIdText.optional(),
      scope: shortText(1024).optional(),
      title: shortText(1024),
      body: z.string().max(65_536).optional(),
      labels: z.array(shortText(200)).max(50).optional(),
      assignees: z.array(shortText(200)).max(25).optional(),
      viaAgent,
    })
    .strict(),
  "issues.comment": issueTargetBaseSchema
    .extend({ body: z.string().trim().min(1).max(65_536), viaAgent })
    .strict()
    .superRefine(requireUrlOrKey),
  "issues.setState": issueTargetBaseSchema
    .extend({ state: shortText(120), viaAgent })
    .strict()
    .superRefine(requireUrlOrKey),
  "issues.link": issueTargetBaseSchema
    .extend({ threadId: idText.optional(), viaAgent })
    .strict()
    .superRefine(requireUrlOrKey),
  "issues.unlink": issueTargetBaseSchema
    .extend({ threadId: idText.optional(), viaAgent })
    .strict()
    .superRefine(requireUrlOrKey),
  "issues.listThread": z.object({ threadId: idText.optional() }).strict(),
} as const;

const issueKeyIdentityFields = {
  projectId: projectIdText,
  tracker: issueTrackerKindSchema,
  host: z.string().min(1).max(255),
  scope: z.string().min(1).max(1024),
  key: z.string().min(1).max(128),
} as const;

const issueIdentitySchema = z.object({
  ...issueKeyIdentityFields,
  url: z.string().url().max(2048),
}).strict();

const issueIdentityAfterWriteSchema = z.object({
  ...issueKeyIdentityFields,
  url: z.string().url().max(2048).optional(),
}).strict();

export const mcpBridgeIssueListEntrySchema = issueIdentitySchema.extend({
  displayKey: z.string().min(1).max(128),
  title: z.string().max(1024),
  state: issueStateSchema,
  author: z.string().max(200).nullable(),
  assignees: z.array(z.string().max(200)),
  labels: z.array(z.string().max(200)),
  updatedAt: z.string().max(100),
  commentCount: z.number().int().nonnegative(),
  writable: z.boolean().optional(),
});

export const mcpBridgeReadIssueResultSchema = issueIdentitySchema.extend({
  displayKey: z.string().min(1).max(128),
  title: z.string().max(1024),
  state: issueStateSchema,
  writable: z.boolean(),
  capabilities: issueCapabilitiesSchema,
  states: z.array(issueStateSchema),
  author: z.string().max(200).nullable(),
  assignees: z.array(z.string().max(200)),
  labels: z.array(z.string().max(200)),
  createdAt: z.string().max(100),
  updatedAt: z.string().max(100),
  closedAt: z.string().max(100).nullable(),
  body: z.string().max(262_144),
  comments: z.array(
    z
      .object({
        id: z.string().min(1).max(200),
        author: z.string().max(200).nullable(),
        body: z.string().max(131_072),
        createdAt: z.string().max(100),
      })
      .strict(),
  ),
  commentsTruncated: z.boolean(),
  linkedPullRequests: z.array(
    z
      .object({
        url: z.string().url().max(2048),
        title: z.string().max(1024),
        state: z.string().max(40),
        closesIssue: z.boolean(),
      })
      .strict(),
  ),
});

export const mcpBridgeThreadIssueEntrySchema = issueIdentitySchema.extend({
  source: threadIssueLinkSourceSchema,
  displayKey: z.string().min(1).max(128),
  title: z.string().max(1024),
});

export const mcpBridgeIssueResultSchemas = {
  "issues.list": z
    .object({
      issues: z.array(mcpBridgeIssueListEntrySchema),
      nextCursors: z.record(z.string(), z.string()),
      errors: z.array(z.object({ projectId: projectIdText, message: z.string().max(1000) }).strict()),
    })
    .strict(),
  "issues.read": mcpBridgeReadIssueResultSchema,
  "issues.create": issueIdentitySchema.extend({ displayKey: z.string().min(1).max(128) }),
  "issues.comment": issueIdentityAfterWriteSchema,
  "issues.setState": issueIdentityAfterWriteSchema,
  "issues.link": issueIdentitySchema.extend({ alreadyLinked: z.boolean() }),
  "issues.unlink": issueIdentityAfterWriteSchema.extend({ wasLinked: z.boolean() }),
  "issues.listThread": z.object({ issues: z.array(mcpBridgeThreadIssueEntrySchema) }).strict(),
} as const;

export type McpBridgeIssueMethod = keyof typeof mcpBridgeIssueParamsSchemas;
export type McpBridgeIssueReadResult = z.infer<typeof mcpBridgeReadIssueResultSchema>;
export type McpBridgeIssueListResult = z.infer<(typeof mcpBridgeIssueResultSchemas)["issues.list"]>;
export type McpBridgeThreadIssueEntry = z.infer<typeof mcpBridgeThreadIssueEntrySchema>;
