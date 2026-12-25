// Zod input validation schemas and bridge dispatcher for the 18-tool Agent PR/CI MCP toolkit
// (specs/agent-pr-ci-mcp-tools.md). Split from pr-ci-tools.ts to keep modules small and clean.
import {
  mcpBridgeParamsSchemas,
  type McpBridgeClientInfo,
  type McpBridgeMethod,
  type McpBridgeParams,
  type McpBridgeResult,
} from "@orvlet/shared/mcp-bridge";
import {
  PR_CI_CI_LOG_TAIL_LINES_MAX,
  PR_CI_GUIDE_BATCH_MAX,
  PR_CI_LINK_BATCH_MAX,
  PR_CI_LIST_LIMIT_MAX,
  PR_CI_REVIEW_COMMENTS_MAX,
  PR_CI_SUBAGENT_WATCH_REFUSAL,
} from "@orvlet/shared/pr-ci-mcp";
import { z } from "zod";
import type { ProjectToolResult } from "./project-tools.js";

type Bridge = <M extends McpBridgeMethod>(
  method: M,
  params: McpBridgeParams<M>,
  client: McpBridgeClientInfo,
) => Promise<McpBridgeResult<M>>;

export interface PrCiToolContext {
  isSubagent?: boolean;
  defaultWorkspace?: string;
  defaultTaskId?: string;
}

const scopeZod = {
  workspace: z.string().trim().min(1).max(4096).optional(),
  task_id: z.string().trim().min(1).max(512).optional(),
  threadId: z.string().trim().min(1).max(512).optional(),
};
const prNumberZod = {
  ...scopeZod,
  number: z.number().int().positive().max(10_000_000).optional(),
  repository: z.string().trim().min(1).max(256).optional(),
};
const prTargetZod = {
  url: z.string().trim().min(1).max(2048).optional(),
  repository: z.string().trim().min(1).max(256).optional(),
  number: z.number().int().positive().max(10_000_000).optional(),
  host: z.string().trim().min(1).max(255).optional(),
};
const prStateZod = z.enum(["open", "closed", "merged"]);
const shortList = (max: number) => z.array(z.string().trim().min(1).max(100)).min(1).max(max);

export const prCiInputSchemas = {
  pull_request_read: z
    .object({
      ...prNumberZod,
      sections: z.array(z.enum(["summary", "checks", "conversation", "diff"])).max(4).optional(),
      includeResolved: z.boolean().optional(),
      cursor: z.string().trim().min(1).max(4096).optional(),
    })
    .strict(),
  pull_request_list: z
    .object({
      ...scopeZod,
      state: z.enum(["open", "closed", "merged", "all"]).optional(),
      involvement: z.enum(["all", "authored", "reviewing"]).optional(),
      query: z.string().trim().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(PR_CI_LIST_LIMIT_MAX).optional(),
      cursor: z.string().trim().min(1).max(4096).optional(),
    })
    .strict(),
  pull_request_create: z
    .object({
      ...scopeZod,
      title: z.string().trim().min(1).max(256),
      body: z.string().max(32_000),
      base: z.string().trim().min(1).max(256).optional(),
      draft: z.boolean().optional(),
    })
    .strict(),
  pull_request_update: z
    .object({
      ...prNumberZod,
      title: z.string().trim().min(1).max(256).optional(),
      body: z.string().max(32_000).optional(),
      ready: z.boolean().optional(),
      state: z.enum(["open", "closed"]).optional(),
      addLabels: shortList(25).optional(),
      removeLabels: shortList(25).optional(),
      requestReviewers: shortList(15).optional(),
    })
    .strict()
    .refine(
      (v) =>
        v.title !== undefined ||
        v.body !== undefined ||
        v.ready !== undefined ||
        v.state !== undefined ||
        v.addLabels !== undefined ||
        v.removeLabels !== undefined ||
        v.requestReviewers !== undefined,
      { message: "Pass title, body, ready, state, addLabels, removeLabels, or requestReviewers." },
    ),
  pull_request_respond: z
    .object({
      ...prNumberZod,
      reviewThreadId: z.string().trim().min(1).max(256).optional(),
      body: z.string().trim().min(1).max(32_000).optional(),
      resolved: z.boolean().optional(),
    })
    .strict()
    .superRefine((v, ctx) => {
      if (v.body === undefined && (v.reviewThreadId === undefined || v.resolved === undefined)) {
        ctx.addIssue({ code: "custom", message: "Pass body, or reviewThreadId with resolved." });
      }
      if (v.reviewThreadId === undefined && v.resolved !== undefined) {
        ctx.addIssue({ code: "custom", message: "resolved requires reviewThreadId." });
      }
    }),
  pull_request_review: z
    .object({
      ...prNumberZod,
      verdict: z.enum(["comment", "approve", "request-changes"]),
      body: z.string().max(32_000).optional(),
      comments: z
        .array(
          z
            .object({
              path: z.string().trim().min(1).max(4096),
              line: z.number().int().positive().max(10_000_000),
              startLine: z.number().int().positive().max(10_000_000).optional(),
              side: z.enum(["new", "old"]).optional(),
              body: z.string().trim().min(1).max(16_000),
            })
            .strict(),
        )
        .max(PR_CI_REVIEW_COMMENTS_MAX)
        .optional(),
    })
    .strict(),
  pull_request_merge: z
    .object({
      ...prNumberZod,
      expectedHeadSha: z
        .string()
        .trim()
        .regex(/^[0-9a-fA-F]{7,64}$/u, "expectedHeadSha must be a 7-64 character hexadecimal commit SHA."),
      method: z.enum(["merge", "squash", "rebase"]).optional(),
      auto: z.boolean().optional(),
      stack: z.boolean().optional(),
    })
    .strict(),
  ci_logs: z
    .object({
      ...prNumberZod,
      check: z.string().trim().min(1).max(256).optional(),
      tailLines: z.number().int().min(1).max(PR_CI_CI_LOG_TAIL_LINES_MAX).optional(),
    })
    .strict(),
  ci_rerun: z
    .object({
      ...prNumberZod,
      check: z.string().trim().min(1).max(256).optional(),
    })
    .strict(),
  write_pull_request_guides: z
    .object({
      ...scopeZod,
      pullRequests: z.array(z.object(prTargetZod).strict()).min(1).max(PR_CI_GUIDE_BATCH_MAX),
      instructions: z.string().trim().min(1).max(4_000).optional(),
    })
    .strict(),
  read_pull_request_guide: z.object({ ...scopeZod, ...prTargetZod }).strict(),
  link_pull_request: z.object({ ...scopeZod, ...prTargetZod }).strict(),
  link_pull_requests: z
    .object({
      ...scopeZod,
      urls: z.array(z.string().trim().min(1).max(2048)).min(1).max(PR_CI_LINK_BATCH_MAX),
    })
    .strict(),
  unlink_pull_request: z.object({ ...scopeZod, ...prTargetZod }).strict(),
  unlink_pull_requests: z
    .object({
      ...scopeZod,
      states: z.array(prStateZod).min(1).max(3),
    })
    .strict(),
  list_thread_pull_requests: z
    .object({
      ...scopeZod,
      states: z.array(prStateZod).max(3).optional(),
      cursor: z.string().trim().min(1).max(4096).optional(),
    })
    .strict(),
  watch_pull_request: z
    .object({
      ...scopeZod,
      ...prTargetZod,
      until: z.enum(["checks", "merged"]).optional(),
    })
    .strict(),
  unwatch_pull_request: z.object({ ...scopeZod, ...prTargetZod }).strict(),
} as const;

export type PrCiToolName = keyof typeof prCiInputSchemas;

export function isPrCiToolName(name: string): name is PrCiToolName {
  return Object.hasOwn(prCiInputSchemas, name);
}

const TOOL_TO_BRIDGE = {
  pull_request_read: "pr.read",
  pull_request_list: "pr.list",
  pull_request_create: "pr.create",
  pull_request_update: "pr.update",
  pull_request_respond: "pr.respond",
  pull_request_review: "pr.review",
  pull_request_merge: "pr.merge",
  ci_logs: "ci.logs",
  ci_rerun: "ci.rerun",
  write_pull_request_guides: "pr.guides.write",
  read_pull_request_guide: "pr.guides.read",
  link_pull_request: "pr.link",
  link_pull_requests: "pr.linkBatch",
  unlink_pull_request: "pr.unlink",
  unlink_pull_requests: "pr.unlinkByState",
  list_thread_pull_requests: "pr.links.list",
  watch_pull_request: "pr.watch",
  unwatch_pull_request: "pr.unwatch",
} as const satisfies Record<PrCiToolName, McpBridgeMethod>;

function normalizeScope(raw: Record<string, unknown>, context: PrCiToolContext): Record<string, unknown> {
  const { task_id, threadId, workspace, ...rest } = raw;
  const resolvedWorkspace = (typeof workspace === "string" ? workspace : undefined) ?? context.defaultWorkspace;
  const resolvedTaskId =
    (typeof task_id === "string" ? task_id : undefined) ??
    (typeof threadId === "string" ? threadId : undefined) ??
    context.defaultTaskId;
  return {
    ...rest,
    ...(resolvedWorkspace !== undefined ? { workspace: resolvedWorkspace } : {}),
    ...(resolvedTaskId !== undefined ? { taskId: resolvedTaskId } : {}),
  };
}

export async function runPrCiTool(
  name: PrCiToolName,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: Bridge,
  context: PrCiToolContext = {},
): Promise<ProjectToolResult> {
  if (context.isSubagent && (name === "watch_pull_request" || name === "unwatch_pull_request")) {
    return { error: PR_CI_SUBAGENT_WATCH_REFUSAL };
  }
  const method = TOOL_TO_BRIDGE[name];
  const payload = normalizeScope((input ?? {}) as Record<string, unknown>, context);
  if (name === "watch_pull_request" || name === "unwatch_pull_request") {
    payload.callerRole = context.isSubagent ? "subagent" : "agent";
  }
  const parsed = mcpBridgeParamsSchemas[method].parse(payload);
  return { value: await bridge(method, parsed as never, client) };
}
