// ============================================================
// workspace transcript convention dictionary
// ============================================================
// A run of `files.*` / `git.*` / `world.run` calls, returned to the sidebar as tool cards.
// The authority is the `dwf_node` journal (`kind ∈ {world-read, world-run}`): `input_json`
// (Migration 0030) Gives them op and truth; `result_json` gives the original text.
//
// Two v4 artifacts, split according to the user's ①/③:
//   Workspace list (op / args / state / summary / timestamp), **without original text**;
//              Live projection `lastEventSequence` is repeatedly advanced
//   NodeResult text is truncated by maxBytes; the truncated text is cached in the tab cache
//
// Layer: the raw text is never in the list; "how big" on the list / withdrawal from code / some are JSON functions used by SQLite storage
// In the box, same family as workflowRunEvents: read-only, stateless, long-running and safe, deliberately not a v4 command,
// not carrying atSeq / atLogEpoch (reads go through the journal; the new method is naturally idempotent and safe).

import { z } from "zod";

/** The workspace transcript count is the contract. */
export const WORKFLOW_WORKSPACE_LIMITS = {
  /** Maximum number of lines in a list; the over-limit is merged into the gate's `truncated`. */
  maxNodes: 2000,
  /** The maximum length of an `op` name (`git-changed-files` is the longest). */
  maxOpLength: 32,
  /** Number of points (after the engine side cut) ≤ 8; Uninterrupted original value facade Signature ≤ 3). */
  maxArgs: 16,
  /** The exhibition length of failure information; the excess length is cut by the host. */
  maxErrorMessageLength: 2000,
  /** How many bits to read the original text at a time (cutting rather than rejecting) — this is the scripture, not the scripts). */
  resultMaxBytes: 32 * 1024,
} as const;

export const workflowRunWorkspaceNodeKindSchema = z.enum(["world-read", "world-run"]);
export type WorkflowRunWorkspaceNodeKind = z.infer<typeof workflowRunWorkspaceNodeKindSchema>;

/** journal The state (`NodeRecordStatus` The mirror image). */
export const workflowRunWorkspaceNodeStatusSchema = z.enum(["running", "completed", "failed"]);
export type WorkflowRunWorkspaceNodeStatus = z.infer<typeof workflowRunWorkspaceNodeStatusSchema>;

/** Structured failure: journal `error_json` of code + message (The rest of the fields are not agreed). */
export const workflowRunWorkspaceNodeErrorSchema = z
  .object({
    code: z.string().min(1).max(64),
    message: z.string().max(WORKFLOW_WORKSPACE_LIMITS.maxErrorMessageLength),
  })
  .strict();
export type WorkflowRunWorkspaceNodeError = z.infer<typeof workflowRunWorkspaceNodeErrorSchema>;

/**
 * The list is a line-up summary: the number of numbers that the original text can not be disclosed op — number of articles (glob / grep /
 * changedFiles)There is `resultCount`, `world.run` There is `exitCode` With the number of bytes out of the two routes, the line of characters
 * only `resultBytes`.
 */
export const workflowRunWorkspaceNodeSummarySchema = z
  .object({
    resultBytes: z.number().int().nonnegative(),
    resultCount: z.number().int().nonnegative().optional(),
    exitCode: z.number().int().optional(),
    stdoutBytes: z.number().int().nonnegative().optional(),
    stderrBytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WorkflowRunWorkspaceNodeSummary = z.infer<typeof workflowRunWorkspaceNodeSummarySchema>;

/**
 * workspace transcript one line.`op` / `args` from `input_json`, The historical line before the upgrade was absent
 * (UI Returning the step labels on the static chart);`inputTruncated` stated args It is a pre-view of a string of characters rather than the original value.
 */
export const workflowRunWorkspaceNodeSchema = z
  .object({
    siteId: z.string().min(1).max(64),
    ordinal: z.number().int().nonnegative(),
    kind: workflowRunWorkspaceNodeKindSchema,
    op: z.string().min(1).max(WORKFLOW_WORKSPACE_LIMITS.maxOpLength).optional(),
    args: z.array(z.unknown()).max(WORKFLOW_WORKSPACE_LIMITS.maxArgs).optional(),
    inputTruncated: z.literal(true).optional(),
    status: workflowRunWorkspaceNodeStatusSchema,
    error: workflowRunWorkspaceNodeErrorSchema.optional(),
    summary: workflowRunWorkspaceNodeSummarySchema.optional(),
    /** journal The establishment / The latest update ( epoch The difference between the two is that this step takes time. */
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type WorkflowRunWorkspaceNode = z.infer<typeof workflowRunWorkspaceNodeSchema>;

// ── v4 query ①: workflowRunWorkspace (The list)──
export const v4ConversationWorkflowRunWorkspaceParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    runId: z.string().min(1),
  })
  .strict();
export type V4ConversationWorkflowRunWorkspaceParams = z.infer<
  typeof v4ConversationWorkflowRunWorkspaceParamsSchema
>;

export const v4ConversationWorkflowRunWorkspaceResultSchema = z
  .object({
    /** After the shutdown ( journal to id The Order = The engine is in access order). */
    nodes: z.array(workflowRunWorkspaceNodeSchema).max(WORKFLOW_WORKSPACE_LIMITS.maxNodes),
    /** List of more maxNodes was closed. */
    truncated: z.boolean().optional(),
  })
  .strict();
export type V4ConversationWorkflowRunWorkspaceResult = z.infer<
  typeof v4ConversationWorkflowRunWorkspaceResultSchema
>;

// ── v4 query ②: workflowRunNodeResult (raw execution result for a single node) ──
// Authorized by CLI port implementation: sessionId must match the run's parentSessionId.
// Results are bounded by maxBytes to prevent large outputs from overloading memory.
export const v4ConversationWorkflowRunNodeResultParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    siteId: z.string().min(1).max(64),
    ordinal: z.number().int().nonnegative(),
    /** The limit and the limit are resultMaxBytes; The network system. */
    maxBytes: z.number().int().positive().max(WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes).optional(),
  })
  .strict();
export type V4ConversationWorkflowRunNodeResultParams = z.infer<
  typeof v4ConversationWorkflowRunNodeResultParamsSchema
>;

export const v4ConversationWorkflowRunNodeResultResultSchema = z
  .object({
    status: workflowRunWorkspaceNodeStatusSchema,
    /** after the limitation; running Go and failed The absence. */
    result: z.unknown().optional(),
    error: workflowRunWorkspaceNodeErrorSchema.optional(),
    truncated: z.boolean(),
    /** number of bytes prior to cutting. */
    totalBytes: z.number().int().nonnegative(),
  })
  .strict();
export type V4ConversationWorkflowRunNodeResultResult = z.infer<
  typeof v4ConversationWorkflowRunNodeResultResultSchema
>;
