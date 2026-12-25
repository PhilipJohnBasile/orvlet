import { z } from "zod";

export const MCP_EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const MCP_EVENTS_VERSION = "2026-07-28";
export const MCP_EVENTS_SUBSCRIPTION_META = "io.modelcontextprotocol/subscriptionId";

const key = z.string().trim().min(1).max(512);
const base = {
  id: key,
  projectId: key,
  occurredAt: z.iso.datetime(),
  child: z.boolean(),
};
const task = { ...base, taskId: key, runId: key, workflowName: key.optional(), workflowRunId: key.optional() };
const guestRequest = { ...base, taskId: key, requestId: key };
const watchWakeReason = z.enum(["ci", "conflict", "review", "snooze", "merged", "closed", "error"]);
export type MilestoneWatchWakeReason = z.infer<typeof watchWakeReason>;
const workflow = { ...base, workflowName: key.optional(), workflowRunId: key, runId: key, taskId: key };
export const milestonePayloads = {
  "task.run_settled": z.strictObject({
    ...task, outcome: z.enum(["completed", "failed", "interrupted", "cancelled"]),
  }),
  "task.needs_input": z.strictObject({
    ...task, requestId: key, kind: z.enum(["approval", "user_input"]),
  }),
  "task.input_resolved": z.strictObject({
    ...task, requestId: key, resolution: z.enum(["resolved", "expired", "cancelled", "cleared"]),
  }),
  "task.guest_request": z.strictObject(guestRequest),
  "task.guest_request_resolved": z.strictObject({
    ...guestRequest, resolution: z.enum(["sent", "dismissed", "closed"]),
  }),
  "pr.watch_wake": z.strictObject({
    ...base, taskId: key, watchId: key, pullRequestNumber: z.number().int().positive(), reason: watchWakeReason,
  }),
  "workflow.run_started": z.strictObject(workflow),
  "workflow.run_paused": z.strictObject(workflow),
  "workflow.run_resumed": z.strictObject(workflow),
  "workflow.run_ended": z.strictObject({
    ...workflow, outcome: z.enum(["completed", "failed", "interrupted", "cancelled", "skipped"]),
  }),
};
export type MilestoneName = keyof typeof milestonePayloads;
export const milestoneNameSchema = z.enum(Object.keys(milestonePayloads) as MilestoneName[]);
export type MilestonePayload = z.infer<(typeof milestonePayloads)[MilestoneName]>;

const keys = z.array(key).min(1).max(50);
export const milestoneFilterSchema = z.strictObject({
  projectIds: keys.optional(),
  taskIds: keys.optional(),
  workflows: keys.optional(),
  workspaceKey: z.string().trim().min(1).max(4096).optional(),
  workflowRunIds: keys.optional(),
  runIds: keys.optional(),
  includeChildren: z.boolean().optional(),
});
export type MilestoneFilter = z.infer<typeof milestoneFilterSchema>;

const metadata = z.record(z.string(), z.unknown()).optional();
export const milestoneSelectionSchema = z.strictObject({
  name: milestoneNameSchema,
  arguments: milestoneFilterSchema.optional(),
  _meta: metadata,
});
export type MilestoneSelection = z.infer<typeof milestoneSelectionSchema>;
export const milestoneReadSchema = milestoneSelectionSchema.extend({
  cursor: z.string().min(1).max(256).nullable(),
  maxAgeMs: z.number().int().nonnegative().optional(),
});
export type MilestoneRead = z.infer<typeof milestoneReadSchema>;
export const milestonePollSchema = milestoneReadSchema.extend({
  maxEvents: z.number().int().min(1).max(1000).optional(),
});
export type MilestonePoll = z.infer<typeof milestonePollSchema>;
export const milestoneStreamSchema = milestoneReadSchema.extend({
  heartbeatMs: z.number().int().positive().optional(),
});
const delivery = z.strictObject({
  mode: z.literal("webhook").optional(),
  url: z.string().min(1).max(2048),
});
export const milestoneSubscribeSchema = milestoneReadSchema.extend({
  ttlMs: z.number().int().nonnegative().nullable().optional(),
  delivery: delivery.extend({ secret: z.string().max(96) }),
});
export type MilestoneSubscribe = z.infer<typeof milestoneSubscribeSchema>;
export const milestoneUnsubscribeSchema = milestoneSelectionSchema.extend({ delivery });
export type MilestoneUnsubscribe = z.infer<typeof milestoneUnsubscribeSchema>;

export const milestoneDescriptors = Object.entries(milestonePayloads).map(([name, payload]) => ({
  name,
  delivery: ["poll", "push", "webhook"],
  inputSchema: z.toJSONSchema(milestoneFilterSchema),
  payloadSchema: z.toJSONSchema(payload),
}));

export interface MilestoneOccurrence {
  eventId: string;
  name: MilestoneName;
  timestamp: string;
  data: MilestonePayload;
  cursor: string;
}

export interface MilestonePage {
  /** Recovery position before the first occurrence in this page. */
  startCursor: string;
  cursor: string;
  events: readonly MilestoneOccurrence[];
  truncated: boolean;
  hasMore: boolean;
}

const milestoneOccurrenceSchema = z.object({
  eventId: key, name: milestoneNameSchema, timestamp: z.iso.datetime(),
  data: z.unknown(), cursor: key,
}).strict().transform((event, ctx) => {
  const payload = milestonePayloads[event.name].safeParse(event.data);
  if (payload.success) return { ...event, data: payload.data };
  ctx.addIssue({ code: "custom", message: "Invalid milestone payload." });
  return z.NEVER;
});
export const milestonePageSchema = z.strictObject({
  startCursor: key, cursor: key, events: z.array(milestoneOccurrenceSchema).max(1000),
  truncated: z.boolean(), hasMore: z.boolean(),
});
export const MCP_MILESTONE_PORT = "mcp-milestone-port";
export const milestonePortOpenSchema = z.strictObject({
  type: z.literal(MCP_MILESTONE_PORT),
  operation: z.enum(["poll", "follow"]),
  query: milestonePollSchema,
  workspaces: z.array(z.string().min(1).max(4096)).max(50),
});
export type MilestonePortOpen = z.infer<typeof milestonePortOpenSchema>;
export const milestonePortReplySchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("page"), page: milestonePageSchema }),
  z.strictObject({ type: z.literal("closed") }),
]);

export interface MilestoneSource {
  poll(read: MilestonePoll, workspaces: readonly string[], signal: AbortSignal): Promise<MilestonePage>;
  follow(
    read: MilestoneRead,
    workspaces: readonly string[],
    signal: AbortSignal,
    ownerClosed?: () => void,
  ): AsyncIterable<MilestonePage>;
}

export interface MilestoneGrant {
  id: string;
  clientName: string;
  workspaces: readonly string[];
  signal: AbortSignal;
  expiresAt: number;
}

export interface MilestoneWebhookApproval {
  id: string;
  clientName: string;
  url: string;
  name: MilestoneName;
  arguments: MilestoneFilter;
  workspaces: readonly string[];
}

export type MilestoneSubscribeResult =
  | { kind: "approval"; requestId: string }
  | { kind: "active"; id: string; refreshBefore: string; cursor: string; truncated: boolean; start(): void; discard(): void };

export class MilestoneRequestError extends Error {
  constructor(readonly code: number, message: string, readonly data?: Record<string, unknown>) {
    super(message);
  }
}

export interface MilestoneWebhookSinks {
  subscribe(read: MilestoneSubscribe, grant: MilestoneGrant, signal: AbortSignal): Promise<MilestoneSubscribeResult>;
  unsubscribe(read: MilestoneUnsubscribe, grant: MilestoneGrant): void;
  approval(id: string): MilestoneWebhookApproval | undefined;
  decide(id: string, approved: boolean): boolean;
}

export interface McpEventsPublisher {
  source: MilestoneSource;
  webhooks: MilestoneWebhookSinks;
}
