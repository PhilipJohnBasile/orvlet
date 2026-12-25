import { sessionAiSchema } from "../ai-participants.js";
import { externalAgentCommandSchema, externalAgentOptionSchema } from "../external-agents.js";
import { turnBriefPreferencesSchema } from "../turn-briefs.js";
import { z } from "zod";
export const taskServiceTierSelectionSchema = z.enum(["inherit", "priority", "default", "flex"]);
export type TaskServiceTierSelection = z.infer<typeof taskServiceTierSelectionSchema>;
import { modelSelectionSchema } from "../model-selection.js";
import { taskRoutingStateSchema } from "../task-routing.js";
import { sessionAgentProfileStateSchema } from "../agent-profiles.js";
import { sessionPermissionProfileStateSchema } from "../permission-profiles.js";

// ── config──
export const sessionConfigStateSchema = z.object({
  turnBriefs: turnBriefPreferencesSchema.optional(),
  /** Legacy alias for a per-task priority request (specs/session-fast-mode.md). */
  fastMode: z.boolean().optional(),
  /** Explicit per-task request tier choice; absent means inherit the provider's saved option. */
  serviceTierSelection: taskServiceTierSelectionSchema.optional(),
  /** Thin selection intent for session accept and persistence; provider/model/thought only apply to the UI projection. */
  modelSelection: modelSelectionSchema.optional(),
  provider: z.string(),
  model: z.string(),
  thought: z.string(),
  // Thinking archive is a capability of the current model, not a workspace/UI preference.
  // default is only for backward compatibility; new agents must project a real collection from the runtime.
  thoughtLevels: z.array(z.string()).default([]),
  followupMode: z.enum(["queue", "guide"]),
  // additive (layered on top), judged together with meta: the agent model's collaboration mode (core CollaborationMode).
  // must carry default so as not to break the old graph/parsing on the old shipping end; the SessionModeChanged event is updated by projection.
  mode: z.string().default("build"),
  planEnabled: z.boolean().optional(),
  /** Clear approval results; the draft for an interactionId is consumed once, and normally a mode update does not restore it. */
  permissionGrant: z.object({ interactionId: z.string().min(1) }).optional(),
  /** Recent tool conversion relations, used for draft-oriented synchronization; no new visible historical events are produced. */
  planTransition: z
    .object({
      toolCallId: z.string(),
      planEnabled: z.boolean(),
    })
    .optional(),
  /**
   * MCP servers turned off for this task from the composer (specs/composer-controls.md,
   * "Connectors for this task"); additive, absent when none is off.
   */
  disabledMcpServers: z.array(z.string()).optional(),
  /** The context limit the user set for this task in tokens (row 2624); additive, absent when the model's own window applies. */
  contextLimit: z.number().int().positive().optional(),
  /** The task's advisor model (specs/advisor-model.md); additive, absent when off. */
  advisorModel: z.object({ providerId: z.string(), modelId: z.string() }).optional(),
  /** Whether the task may start subagents (specs/subagent-delegation-controls.md); additive, absent until reported. */
  subagentDelegation: z.enum(["off", "on_request", "proactive"]).optional(),
  /** Model routing and review loops (specs/model-routing-and-review-loops.md); additive, absent when off. */
  taskRouting: taskRoutingStateSchema.optional(),
  /** Main-agent profile of the task (specs/agent-profiles.md); additive, absent without a profile. */
  agentProfile: sessionAgentProfileStateSchema.optional(),
  /** Permission profile of the task (specs/permission-profiles.md); additive, absent without one. */
  permissionProfile: sessionPermissionProfileStateSchema.optional(),
  /**
   * Per-task memory switch (specs/instruction-controls.md); additive, present only while project
   * memory is available to the task.
   */
  taskMemory: z.object({ enabled: z.boolean() }).optional(),
  /** The external ACP agent that carries out this task (specs/external-agents.md). Additive. */
  externalAgent: z
    .object({
      id: z.string(),
      title: z.string(),
      executionRole: z.enum(["text-only", "read-only"]).optional(),
      worktree: z.object({ path: z.string(), branch: z.string() }).optional(),
      idleCompactionMode: z.enum(["when-you-return", "before-cache-expires", "never"]).optional(),
      lastPromptAt: z.number().finite().positive().optional(),
      lastTurnEndedAt: z.number().finite().positive().optional(),
      compactionHandledForPromptAt: z.number().finite().positive().optional(),
      /** Runtime binding generation (row 3096); absent on a binding that never started a session. */
      bindingGeneration: z.number().int().nonnegative().optional(),
      /** The agent's current announced commands; absent or empty shows no external commands. */
      commands: z.array(externalAgentCommandSchema).optional(),
      /** The agent's reported models, modes and options (row 3095); absent until its session reports them. */
      options: z.array(externalAgentOptionSchema).max(64).optional(),
      /** The user's saved choices (option id to value), restored with the binding on resume. */
      selectedOptions: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  /** The task's current AI and what it can do (specs/multi-ai-chat.md). Read through resolveSessionAi. */
  ai: sessionAiSchema.optional(),
});
export type SessionConfigState = z.infer<typeof sessionConfigStateSchema>;

export const sessionModelTransitionSchema = z.object({
  eventId: z.string().min(1),
  origin: z.literal("registryFallback"),
  from: z.object({
    provider: z.string(),
    model: z.string(),
  }),
  to: z.object({
    provider: z.string(),
    model: z.string(),
  }),
});
export type SessionModelTransition = z.infer<typeof sessionModelTransitionSchema>;
