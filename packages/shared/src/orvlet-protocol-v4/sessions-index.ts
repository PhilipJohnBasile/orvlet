// sessions-index topic: list of active data sources; conflated to the latest, never flowing.
import { z } from "zod";
import { timestampSchema } from "./core.js";
import { mainAgentProfileIdSchema } from "../agent-profiles.js";
import { sessionActivitySummarySchema } from "./sessions-index-activity.js";
import { sessionWorkflowActivitySchema } from "./sessions-index-workflow-activity.js";
import {
  goalStateSchema,
  interactionAutoResolutionSchema,
  sessionMetaStateSchema,
  sessionPhaseSchema,
} from "./snapshot.js";

export const sessionPendingInteractionSummarySchema = z.object({
  interactionId: z.string(),
  kind: z.enum(["permission", "userInput"]),
  // Only send the lightweight tool identity; the sidebar uses this to confirm AskUserQuestion with other blocks; it does not carry questions or answers.
  toolName: z.string().optional(),
  autoResolution: interactionAutoResolutionSchema.optional(),
});
export type SessionPendingInteractionSummary = z.infer<
  typeof sessionPendingInteractionSummarySchema
>;

export const pendingInteractionSummarySchema = z.object({
  permissionCount: z.number().int().nonnegative(),
  userInputCount: z.number().int().nonnegative(),
});
export type PendingInteractionSummary = z.infer<typeof pendingInteractionSummarySchema>;

const sessionAgentProfileSummarySchema = z.object({
  id: mainAgentProfileIdSchema,
  name: z.string().min(1).max(64),
}).strict();

export const sessionSummarySchema = z.object({
  sessionId: z.string(),
  workspaceId: z.string(),
  // fork The tree.
  parentSessionId: z.string().optional(),
  title: z.string(),
  // Bounded identity of the profile this task started with; never carries its instructions.
  agentProfile: sessionAgentProfileSummarySchema.optional(),
  // custom = the user's name; default/generated is not a manual title from a product perspective.
  // optional, for compatibility with old sessions-index frames / old persistence summaries.
  titleSource: sessionMetaStateSchema.shape.titleSource.optional(),
  // How the session was started (specs/composer-resume-session.md). optional: old frames and rows
  // written before the session store recorded an origin mean `app` (the conservative default).
  origin: z.enum(["app", "cli"]).optional(),
  phase: sessionPhaseSchema,
  /** Canonical latest turn boundary for Host-owned action lifetime; absent on older runtimes. */
  actionTurn: z.object({ sourceCommandId: z.string().min(1).optional(), turnId: z.string().min(1), sequence: z.number().int().nonnegative(), settled: z.boolean() }).strict().optional(),
  // A draft whose first input was already submitted and is held in the session's durable queue
  // (worktree setup not ready, specs/worktrees.md). Unlike an unsent draft it is persisted and is a
  // task the user must be able to find. Present only as `true`; optional for older frames.
  hasQueuedInput: z.literal(true).optional(),
  sessionEnded: z.boolean(),
  // List small bullet points for use (keep the bullet, avoid subscribing to the whole sidebar backgroundWorks).
  hasBackgroundWork: z.boolean(),
  // Sidebar workflow run row: bounded run summary,
  // Only the minimal fields needed; a session with no run has no time field. optional: compatible with the old frame / previous CLI.
  workflowActivity: sessionWorkflowActivitySchema.optional(),
  // Agent Manager row (specs/agent-manager.md): model, current tool, tokens, running subagents.
  // Bounded and derived from the same snapshot; optional for older agents and stored summaries.
  activity: sessionActivitySummarySchema.optional(),
  pendingInteraction: sessionPendingInteractionSummarySchema.optional(),
  // The side bar only needs kind/count; it does not touch the question, command, or answer payload.
  // optional: compatible with the old sessions-index frame / stored summary.
  pendingInteractionSummary: pendingInteractionSummarySchema.optional(),
  goalStatus: goalStateSchema.shape.status.optional(),
  /** Provider brand label for session spin-up and badges (row 3305). */
  providerBrand: z.string().optional(),
  /** Startup phase detail text during prewarming (row 3305). */
  startupPhase: z.string().optional(),
  /** True when the parent turn is parked waiting on active subagents (row 3305). */
  parkedOnSubagents: z.boolean().optional(),
  /** Number of active/running subagents when parked on subagents (row 3305). */
  activeSubagentCount: z.number().int().nonnegative().optional(),
  // Not read: client-local notes lastSeenActivityAt (compared, not needed), seq, epoch (it gets restored).
  lastActivityAt: timestampSchema,
  // ≤120 The characters.
  lastAssistantPreview: z.string().optional(),
  createdAt: timestampSchema,
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

/**
 * Whether a summary is a task the user can see in task lists. An unsent draft is memory only and is
 * never listed; a draft that holds already-submitted input is listed (specs/worktrees.md, "Durable
 * readiness before submitted input").
 */
export function isListedSessionSummary(summary: Pick<SessionSummary, "phase" | "hasQueuedInput">): boolean {
  return summary.phase !== "draft" || summary.hasQueuedInput === true;
}

export const sessionsIndexSnapshotSchema = z.object({
  protocolVersion: z.literal(1),
  workspaceId: z.string(),
  // host: list of classes (unrelated to each session's logEpoch).
  logEpoch: z.string(),
  // unordered; sorting is the client's display logic.
  sessions: z.array(sessionSummarySchema),
});
export type SessionsIndexSnapshot = z.infer<typeof sessionsIndexSnapshotSchema>;

export const sessionsIndexDeltaSchema = z.discriminatedUnion("op", [
  // conflation key = sessionId.
  z.object({ op: z.literal("session.upserted"), session: sessionSummarySchema }),
  z.object({ op: z.literal("session.removed"), sessionId: z.string() }),
]);
export type SessionsIndexDelta = z.infer<typeof sessionsIndexDeltaSchema>;

/** Construction of the sessions-index topic key (paired with parseSessionsIndexTopic). */
export function sessionsIndexTopic(workspaceId: string): string {
  return `sessions-index/${workspaceId}`;
}

/** sessions-index topic key The analysis ("sessions-index/<workspaceId>"). */
export function parseSessionsIndexTopic(topic: string): string | null {
  if (!topic.startsWith("sessions-index/")) return null;
  const workspaceId = topic.slice("sessions-index/".length);
  return workspaceId.length > 0 ? workspaceId : null;
}
