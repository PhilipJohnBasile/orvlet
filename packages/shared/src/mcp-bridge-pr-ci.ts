// Runtime-validated MCP bridge schemas for the 18-tool Agent PR, CI, Stack-Merge & Review-Guide
// toolkit (specs/agent-pr-ci-mcp-tools.md). Split from mcp-bridge.ts for file size and clean diffs.
import { z } from "zod";
import {
  PR_CI_CI_LOG_TAIL_LINES_MAX,
  PR_CI_GUIDE_BATCH_MAX,
  PR_CI_LINK_BATCH_MAX,
  PR_CI_LIST_LIMIT_MAX,
  PR_CI_REVIEW_COMMENTS_MAX,
} from "./pr-ci-mcp.js";
import { mcpBridgePrCiResultSchemas as rawResultSchemas } from "./mcp-bridge-pr-ci-results.js";

const workspaceKey = z.string().trim().min(1).max(4096);
const idSchema = z.string().trim().min(1).max(512);
const shortText = (max: number) => z.string().max(max);
const positiveInt = z.number().int().positive().max(10_000_000);
const nonEmptyShort = (max: number) => z.string().trim().min(1).max(max);
const prStateSchema = z.enum(["open", "closed", "merged"]);
const prListStateSchema = z.enum(["open", "closed", "merged", "all"]);
const prReadSectionSchema = z.enum(["summary", "checks", "conversation", "diff"]);
const prMergeMethodSchema = z.enum(["merge", "squash", "rebase"]);
const prReviewVerdictSchema = z.enum(["comment", "approve", "request-changes"]);
const callerRoleSchema = z.enum(["agent", "subagent"]);

const scopeFields = {
  workspace: workspaceKey.optional(),
  taskId: idSchema.optional(),
};

const prNumberFields = {
  ...scopeFields,
  number: positiveInt.optional(),
  repository: nonEmptyShort(256).optional(),
};

const prTargetFields = {
  url: nonEmptyShort(2048).optional(),
  repository: nonEmptyShort(256).optional(),
  number: positiveInt.optional(),
  host: nonEmptyShort(255).optional(),
};

const labelOrReviewerList = z.array(nonEmptyShort(100)).min(1).max(25);

export const mcpBridgePrReviewLineCommentSchema = z
  .object({
    path: nonEmptyShort(4096),
    line: positiveInt,
    startLine: positiveInt.optional(),
    side: z.enum(["new", "old"]).optional(),
    body: nonEmptyShort(16_000),
  })
  .strict();
export type McpBridgePrReviewLineComment = z.infer<typeof mcpBridgePrReviewLineCommentSchema>;

export const mcpBridgePrGuideTargetSchema = z.object(prTargetFields).strict();
export type McpBridgePrGuideTarget = z.infer<typeof mcpBridgePrGuideTargetSchema>;

export const mcpBridgePrCiParamsSchemas = {
  "pr.read": z
    .object({
      ...prNumberFields,
      sections: z.array(prReadSectionSchema).max(4).optional(),
      includeResolved: z.boolean().optional(),
      cursor: nonEmptyShort(4096).optional(),
    })
    .strict(),
  "pr.list": z
    .object({
      ...scopeFields,
      state: prListStateSchema.optional(),
      involvement: z.enum(["all", "authored", "reviewing"]).optional(),
      query: nonEmptyShort(200).optional(),
      limit: z.number().int().min(1).max(PR_CI_LIST_LIMIT_MAX).optional(),
      cursor: nonEmptyShort(4096).optional(),
    })
    .strict(),
  "pr.create": z
    .object({
      ...scopeFields,
      title: nonEmptyShort(256),
      body: shortText(32_000),
      base: nonEmptyShort(256).optional(),
      draft: z.boolean().optional(),
    })
    .strict(),
  "pr.update": z
    .object({
      ...prNumberFields,
      title: nonEmptyShort(256).optional(),
      body: shortText(32_000).optional(),
      ready: z.boolean().optional(),
      state: z.enum(["open", "closed"]).optional(),
      addLabels: labelOrReviewerList.optional(),
      removeLabels: labelOrReviewerList.optional(),
      requestReviewers: z.array(nonEmptyShort(100)).min(1).max(15).optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.title !== undefined ||
        value.body !== undefined ||
        value.ready !== undefined ||
        value.state !== undefined ||
        value.addLabels !== undefined ||
        value.removeLabels !== undefined ||
        value.requestReviewers !== undefined,
      { message: "Pass title, body, ready, state, addLabels, removeLabels, or requestReviewers." },
    ),
  "pr.respond": z
    .object({
      ...prNumberFields,
      reviewThreadId: nonEmptyShort(256).optional(),
      body: nonEmptyShort(32_000).optional(),
      resolved: z.boolean().optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.body === undefined && (value.reviewThreadId === undefined || value.resolved === undefined)) {
        ctx.addIssue({ code: "custom", message: "Pass body, or reviewThreadId with resolved." });
      }
      if (value.reviewThreadId === undefined && value.resolved !== undefined) {
        ctx.addIssue({ code: "custom", message: "resolved requires reviewThreadId." });
      }
    }),
  "pr.review": z
    .object({
      ...prNumberFields,
      verdict: prReviewVerdictSchema,
      body: shortText(32_000).optional(),
      comments: z.array(mcpBridgePrReviewLineCommentSchema).max(PR_CI_REVIEW_COMMENTS_MAX).optional(),
    })
    .strict(),
  "pr.merge": z
    .object({
      ...prNumberFields,
      expectedHeadSha: nonEmptyShort(64),
      method: prMergeMethodSchema.optional(),
      auto: z.boolean().optional(),
      stack: z.boolean().optional(),
    })
    .strict(),
  "ci.logs": z
    .object({
      ...prNumberFields,
      check: nonEmptyShort(256).optional(),
      tailLines: z.number().int().min(1).max(PR_CI_CI_LOG_TAIL_LINES_MAX).optional(),
    })
    .strict(),
  "ci.rerun": z
    .object({
      ...prNumberFields,
      check: nonEmptyShort(256).optional(),
    })
    .strict(),
  "pr.guides.write": z
    .object({
      ...scopeFields,
      pullRequests: z.array(mcpBridgePrGuideTargetSchema).min(1).max(PR_CI_GUIDE_BATCH_MAX),
      instructions: nonEmptyShort(4_000).optional(),
    })
    .strict(),
  "pr.guides.read": z.object({ ...scopeFields, ...prTargetFields }).strict(),
  "pr.link": z.object({ ...scopeFields, ...prTargetFields }).strict(),
  "pr.linkBatch": z
    .object({
      ...scopeFields,
      urls: z.array(nonEmptyShort(2048)).min(1).max(PR_CI_LINK_BATCH_MAX),
    })
    .strict(),
  "pr.unlink": z.object({ ...scopeFields, ...prTargetFields }).strict(),
  "pr.unlinkByState": z
    .object({
      ...scopeFields,
      states: z.array(prStateSchema).min(1).max(3),
    })
    .strict(),
  "pr.links.list": z
    .object({
      ...scopeFields,
      states: z.array(prStateSchema).max(3).optional(),
      cursor: nonEmptyShort(4096).optional(),
    })
    .strict(),
  "pr.watch": z
    .object({
      ...scopeFields,
      ...prTargetFields,
      until: z.enum(["checks", "merged"]).optional(),
      callerRole: callerRoleSchema.optional(),
    })
    .strict(),
  "pr.unwatch": z
    .object({
      ...scopeFields,
      ...prTargetFields,
      callerRole: callerRoleSchema.optional(),
    })
    .strict(),
} as const;

export type McpBridgePrCiMethod = keyof typeof mcpBridgePrCiParamsSchemas;

export const MCP_BRIDGE_PR_CI_METHODS = Object.keys(mcpBridgePrCiParamsSchemas) as McpBridgePrCiMethod[];

/** Mutating PR, review, CI rerun, merge/stack-merge, and watch-start methods gated by Main confirmation. */
export const MCP_BRIDGE_PR_CI_APPROVAL_METHODS = new Set<McpBridgePrCiMethod>([
  "pr.create",
  "pr.update",
  "pr.respond",
  "pr.review",
  "pr.merge",
  "ci.rerun",
  "pr.watch",
]);

export function isMcpBridgePrCiMethod(method: string): method is McpBridgePrCiMethod {
  return Object.hasOwn(mcpBridgePrCiParamsSchemas, method);
}

export const mcpBridgePrCiResultSchemas = rawResultSchemas satisfies Record<McpBridgePrCiMethod, z.ZodType>;
