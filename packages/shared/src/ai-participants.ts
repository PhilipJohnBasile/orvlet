// One description of every AI a task can use (specs/multi-ai-chat.md): who answered a turn, what an
// AI can do, what a run was and which provider session it used. A provider's session id is a
// reference kept beside a run, never the identity of a task.
import { z } from "zod";

export const AI_RUN_SESSION_ENTRY_TYPE = "ai_run";
/** What was handed to an AI that took over a task (specs/multi-ai-chat.md, row 3178). */
export const AI_HANDOFF_SESSION_ENTRY_TYPE = "ai_handoff";
export const AI_SESSION_REF_ENTRY_TYPE = "ai_session";
/** The built-in agent's id in attribution, run records and `config.ai`. */
export const ORVLET_AI_ID = "orvlet";

/** What a switch carried to the AI that answers this turn (specs/multi-ai-chat.md, "Handoff selection"). */
export const aiHandoffNoticeSchema = z.object({
  strategy: z.enum(["selection", "none"]),
  carried: z.number().int().nonnegative(),
  omitted: z.number().int().nonnegative(),
  budgetChars: z.number().int().nonnegative(),
  commandOutcomes: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  reason: z.enum(["window-too-small", "nothing-to-carry"]).optional(),
  /** Who received the conversation and where it runs (row 3230); from `evaluateAiEgress`. */
  egress: z.string().max(400).optional(),
  /** The receiving agent was offered a read-only tool for the left-out messages (row 3178). */
  readTool: z.literal(true).optional(),
});
export type AiHandoffNotice = z.infer<typeof aiHandoffNoticeSchema>;

/** One sentence for the timeline: what the new AI received and what stayed behind. */
export function aiHandoffNoticeText(notice: AiHandoffNotice): string {
  if (notice.strategy === "none") {
    return notice.reason === "window-too-small"
      ? "Started fresh: this AI's context window is too small for earlier messages."
      : "Started fresh: there was no earlier conversation to carry.";
  }
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const parts = [`Carried ${plural(notice.carried, "earlier message")}`];
  if (notice.commandOutcomes > 0) parts.push(plural(notice.commandOutcomes, "command outcome"));
  if (notice.failedTurns > 0) parts.push(plural(notice.failedTurns, "partial failed turn"));
  const left = notice.omitted > 0 ? `; ${plural(notice.omitted, "older message")} left out${notice.readTool ? " (the AI can read them with its read_transcript tool)" : ""}` : "";
  return `${parts.join(", ")}${left}.`;
}

export const aiAttributionSchema = z.object({
  /** How the turn is carried out: the built-in agent's model loop, or an external agent. */
  runner: z.enum(["orvlet", "external"]),
  /** The instance: everything routes by it. A default instance has its integration's id. */
  id: z.string().min(1).max(64),
  /** The integration this instance configures; display and grouping only, never routing. */
  integration: z.string().min(1).max(64),
  title: z.string().min(1).max(160),
  providerId: z.string().min(1).max(160).optional(),
  modelId: z.string().min(1).max(160).optional(),
  /** `agent`: an external agent picks its own model and endpoint; Orvlet does not know them. */
  location: z.enum(["local", "cloud", "agent", "unknown"]),
  /** Set only on the first turn after a switch: what the handoff carried. */
  handoff: aiHandoffNoticeSchema.optional(),
});
export type AiAttribution = z.infer<typeof aiAttributionSchema>;

export const aiCapabilitiesSchema = z.object({
  version: z.literal(1),
  /** `reported`: the AI or its resolved model said so. `assumed`: nothing has answered yet. */
  source: z.enum(["reported", "assumed"]),
  session: z.object({
    resume: z.boolean(),
    /** The AI forks its own session; without it a fork is a portable handoff. */
    fork: z.boolean(),
    modelSwitch: z.boolean(),
    modeSwitch: z.boolean(),
    /** Permission modes the AI itself enforces. Orvlet never imitates one by answering approvals. */
    permissionModes: z.array(z.string().min(1)),
    /** `advertised`: models and options arrive from the live session and are written only after that. */
    options: z.enum(["fixed", "advertised"]),
  }),
  turn: z.object({
    interrupt: z.boolean(),
    steer: z.boolean(),
    images: z.boolean(),
    /** Quota failures are reported as usage limits, with a reset time when the AI gives one. */
    usageLimits: z.boolean(),
  }),
  streaming: z.object({ text: z.boolean(), reasoning: z.boolean(), toolProgress: z.boolean() }),
  tools: z.object({
    calling: z.enum(["native", "text", "off", "agent"]),
    orvletTools: z.boolean(),
    orvletMcp: z.boolean(),
    /** The AI accepts Orvlet's MCP server for one session. */
    acceptsMcpServer: z.boolean(),
  }),
  approvals: z.object({
    kind: z.enum(["orvlet", "relayed", "none"]),
    /** Option ids go back to the AI unchanged; a display label is not a valid reply. */
    nativeOptions: z.boolean(),
    /** Task modes mapped by this adapter; absent leaves the existing opt-in task controls unchanged. */
    taskModes: z.array(z.string().min(1)).optional(),
  }),
  planning: z.object({
    structuredPlan: z.boolean(),
    /** Plan mode is offered only when the AI's plan output becomes a plan card. */
    planMode: z.boolean(),
    questions: z.boolean(),
  }),
  subagents: z.object({
    orvletChildren: z.boolean(),
    reportsOwnChildren: z.boolean(),
    /** The AI starts work on its own that can finish after Orvlet's turn settled. */
    backgroundWork: z.boolean(),
  }),
  contextTransfer: z.object({
    input: z.enum(["history", "prompt"]),
    compaction: z.enum(["orvlet", "agent", "none"]),
    maxHandoffChars: z.number().int().positive().nullable(),
  }),
  checkpoints: z.object({ files: z.boolean(), conversationRewind: z.boolean() }),
  contextWindow: z.object({
    tokens: z.number().int().positive().nullable(),
    source: z.enum(["model", "agent", "unknown"]),
  }),
});
export type AiCapabilities = z.infer<typeof aiCapabilitiesSchema>;

/** The task's current AI as the conversation snapshot carries it. */
export const sessionAiSchema = z.object({
  ai: aiAttributionSchema,
  capabilities: aiCapabilitiesSchema,
});
export type SessionAi = z.infer<typeof sessionAiSchema>;

/** The permission modes of the built-in agent, which Orvlet's own engine enforces. */
const ORVLET_PERMISSION_MODES = ["build", "edit", "plan", "yolo", "turbo"] as const;

/** The default hand-over budget, for an AI that states none. */
export const DEFAULT_HANDOFF_CHARS = 12_000;

export interface OrvletModelFacts {
  toolCalling?: "native" | "text" | "off";
  supportsImages?: boolean;
  supportsReasoning?: boolean;
  contextWindow?: number;
}

const NON_REASONING_LEVEL_VALUES = new Set(["default", "disabled", "off", "none"]);

/** True when a model's `optionSpecs.reasoningLevel` offers at least one active reasoning level. */
export function hasActiveReasoningLevels(
  reasoningLevel: { readonly values?: readonly string[] | null } | null | undefined,
): boolean {
  if (!reasoningLevel) return false;
  if (!Array.isArray(reasoningLevel.values)) return false;
  return reasoningLevel.values.some((value) => !NON_REASONING_LEVEL_VALUES.has(value.trim().toLowerCase()));
}

/** Any model the built-in agent runs: cloud, Orvlet Engine or Apple Foundation Models. */
export function orvletModelCapabilities(model: OrvletModelFacts | undefined): AiCapabilities {
  const calling = model?.toolCalling ?? "native";
  const hasTools = calling !== "off";
  const tokens = model?.contextWindow && model.contextWindow > 0 ? Math.floor(model.contextWindow) : null;
  return {
    version: 1,
    source: model ? "reported" : "assumed",
    session: {
      resume: true,
      fork: true,
      modelSwitch: true,
      modeSwitch: true,
      permissionModes: [...ORVLET_PERMISSION_MODES],
      options: "fixed",
    },
    turn: { interrupt: true, steer: true, images: model?.supportsImages ?? false, usageLimits: true },
    streaming: { text: true, reasoning: model?.supportsReasoning ?? false, toolProgress: hasTools },
    tools: { calling, orvletTools: hasTools, orvletMcp: hasTools, acceptsMcpServer: hasTools },
    approvals: { kind: hasTools ? "orvlet" : "none", nativeOptions: false },
    planning: { structuredPlan: hasTools, planMode: true, questions: hasTools },
    subagents: { orvletChildren: hasTools, reportsOwnChildren: false, backgroundWork: hasTools },
    contextTransfer: { input: "history", compaction: "orvlet", maxHandoffChars: null },
    checkpoints: { files: true, conversationRewind: true },
    contextWindow: { tokens, source: tokens === null ? "unknown" : "model" },
  };
}

/**
 * What an external agent does. Every flag starts off: a driver sets only what the agent really does,
 * because a capability left on that fails at runtime is a bug.
 */
export interface ExternalAgentFacts {
  resume?: boolean;
  fork?: boolean;
  images?: boolean;
  steer?: boolean;
  interrupt?: boolean;
  modelSwitch?: boolean;
  permissionModes?: readonly string[];
  advertisedOptions?: boolean;
  usageLimits?: boolean;
  reasoning?: boolean;
  toolProgress?: boolean;
  acceptsMcpServer?: boolean;
  approvals?: "relayed" | "none";
  nativeApprovalOptions?: boolean;
  taskPermissionModes?: readonly string[];
  structuredPlan?: boolean;
  planMode?: boolean;
  questions?: boolean;
  reportsOwnChildren?: boolean;
  backgroundWork?: boolean;
  compaction?: boolean;
  conversationRewind?: boolean;
  contextTokens?: number;
  maxHandoffChars?: number;
}

/** The one builder for agents outside the model loop: ACP, AG-UI and native provider drivers. */
export function externalAgentCapabilities(
  source: AiCapabilities["source"],
  facts: ExternalAgentFacts,
): AiCapabilities {
  const tokens = facts.contextTokens && facts.contextTokens > 0 ? Math.floor(facts.contextTokens) : null;
  const permissionModes = [...(facts.permissionModes ?? [])];
  return {
    version: 1,
    source,
    session: {
      resume: facts.resume ?? false,
      fork: facts.fork ?? false,
      modelSwitch: facts.modelSwitch ?? false,
      modeSwitch: permissionModes.length > 1,
      permissionModes,
      options: facts.advertisedOptions ? "advertised" : "fixed",
    },
    turn: {
      interrupt: facts.interrupt ?? false,
      steer: facts.steer ?? false,
      images: facts.images ?? false,
      usageLimits: facts.usageLimits ?? false,
    },
    streaming: { text: true, reasoning: facts.reasoning ?? false, toolProgress: facts.toolProgress ?? false },
    tools: { calling: "agent", orvletTools: false, orvletMcp: false, acceptsMcpServer: facts.acceptsMcpServer ?? false },
    approvals: { kind: facts.approvals ?? "none", nativeOptions: facts.nativeApprovalOptions ?? false, ...(facts.taskPermissionModes ? { taskModes: [...facts.taskPermissionModes] } : {}) },
    planning: {
      structuredPlan: facts.structuredPlan ?? false,
      planMode: facts.planMode ?? false,
      questions: facts.questions ?? false,
    },
    subagents: {
      orvletChildren: false,
      reportsOwnChildren: facts.reportsOwnChildren ?? false,
      backgroundWork: facts.backgroundWork ?? false,
    },
    contextTransfer: {
      input: "prompt",
      compaction: facts.compaction ? "agent" : "none",
      maxHandoffChars: facts.maxHandoffChars ?? DEFAULT_HANDOFF_CHARS,
    },
    checkpoints: { files: true, conversationRewind: facts.conversationRewind ?? false },
    contextWindow: { tokens, source: tokens === null ? "unknown" : "agent" },
  };
}

export interface AcpAgentFacts {
  taskPermissionModes?: readonly string[];
  steer?: boolean;
  loadSession: boolean;
  image: boolean;
  /** Size of the agent's context window, from its latest usage update. */
  contextTokens?: number;
  /** True when the agent answered Orvlet's context compaction request. */
  compaction?: boolean;
}

/** An ACP agent; without facts nothing has answered `initialize` yet. A flavor adds what it proves. */
export function acpAgentCapabilities(facts?: AcpAgentFacts, flavor: ExternalAgentFacts = {}): AiCapabilities {
  return externalAgentCapabilities(facts ? "reported" : "assumed", {
    interrupt: true,
    reasoning: true,
    toolProgress: true,
    structuredPlan: true,
    approvals: "relayed",
    resume: facts?.loadSession ?? false,
    images: facts?.image ?? false,
    steer: facts?.steer ?? false,
    ...(facts?.taskPermissionModes ? { taskPermissionModes: facts.taskPermissionModes } : {}),
    ...(facts?.contextTokens ? { contextTokens: facts.contextTokens } : {}),
    ...(facts?.compaction ? { compaction: true } : {}),
    ...flavor,
  });
}

/** An AG-UI endpoint: it keeps its thread, takes text, and Orvlet answers none of its interrupts. */
export function aguiAgentCapabilities(): AiCapabilities {
  return externalAgentCapabilities("reported", {
    interrupt: true,
    reasoning: true,
    toolProgress: true,
    structuredPlan: true,
    resume: true,
  });
}

/** The part of a snapshot's config that says who carries out the task. */
export interface SessionAiConfig {
  ai?: SessionAi | undefined;
  externalAgent?: { id: string; title: string } | undefined;
}

/**
 * The interface's one entry point for the task's AI. A snapshot from an older Host has no
 * `config.ai`: an external agent is then described as assumed, and the built-in agent likewise.
 */
export function resolveSessionAi(config: SessionAiConfig | undefined): SessionAi {
  if (config?.ai) return config.ai;
  const agent = config?.externalAgent;
  if (agent) {
    return {
      ai: { runner: "external", id: agent.id, integration: agent.id, title: agent.title, location: "agent" },
      capabilities: acpAgentCapabilities(),
    };
  }
  return {
    ai: { runner: "orvlet", id: ORVLET_AI_ID, integration: ORVLET_AI_ID, title: "Orvlet", location: "unknown" },
    capabilities: orvletModelCapabilities(undefined),
  };
}

const LOCAL_PATH_PATTERN = /^(~|\/|[A-Za-z]:[\\/])|(^|\/)(Users|home|private|var|tmp|Volumes)\//;

/** A model id for display and records; a local file path is dropped, as in the task archive. */
export function aiModelLabel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 160 || LOCAL_PATH_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

/** The short line a turn shows: the AI, then its model when it is not the same text. */
export function aiAttributionLabel(ai: AiAttribution): string {
  const model = aiModelLabel(ai.modelId);
  return model && model !== ai.title ? `${ai.title} · ${model}` : ai.title;
}

export const aiRunStatusSchema = z.enum(["running", "completed", "failed", "cancelled"]);
export type AiRunStatus = z.infer<typeof aiRunStatusSchema>;

/** How a native id is resumed. `native` is a provider driver's own session or thread id. */
export const aiSessionKindSchema = z.enum(["acp", "agui", "native"]);

export const aiRunRecordSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  turnNumber: z.number().int().nonnegative(),
  userMessageId: z.string().min(1).optional(),
  ai: aiAttributionSchema,
  options: z.object({ mode: z.string().optional(), reasoningLevel: z.string().optional() }).optional(),
  session: z.object({ kind: aiSessionKindSchema, id: z.string().min(1) }).optional(),
  modelsUsed: z.array(z.string().min(1)).optional(),
  workspaceKey: z.string().min(1),
  /** The remote Host route this run belongs to; absent for a local workspace (row 3232). */
  remoteSessionId: z.string().min(1).max(200).optional(),
  cwd: z.string().min(1),
  status: aiRunStatusSchema,
  startedAt: z.number(),
  endedAt: z.number().optional(),
  usage: z
    .object({ inputTokens: z.number(), outputTokens: z.number(), totalTokens: z.number() })
    .optional(),
  /** What kind of request the run was (the local classifier's class), for suggesting an AI later (row 3233). */
  taskClass: z.string().min(1).max(40).optional(),
  /** Caller-supplied JSON Schema attached to this turn (specs/typed-turn-outputs.md). */
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  /** Validated structured JSON payload submitted via `submit_output` during this turn. */
  output: z.unknown().optional(),
  /** Concise failure reason when the run ended in `failed` status. */
  failureReason: z.string().min(1).max(1_000).optional(),
});
export type AiRunRecord = z.infer<typeof aiRunRecordSchema>;

export const aiSessionRefSchema = z.object({
  version: z.literal(1),
  aiId: z.string().min(1),
  integration: z.string().min(1),
  title: z.string().min(1),
  kind: aiSessionKindSchema,
  nativeId: z.string().min(1),
  cwd: z.string().optional(),
  worktree: z.object({ path: z.string(), branch: z.string(), baseCommit: z.string() }).optional(),
  lastRunId: z.string().optional(),
  coveredThroughMessageId: z.string().optional(),
  updatedAt: z.number(),
});
export type AiSessionRef = z.infer<typeof aiSessionRefSchema>;

export interface AiStoredEntry {
  data?: unknown;
  time: { updated: number };
}

/** Run records oldest first; a record that does not validate is skipped, never repaired. */
export function parseAiRuns(entries: readonly AiStoredEntry[]): AiRunRecord[] {
  const runs: AiRunRecord[] = [];
  for (const entry of entries) {
    const parsed = aiRunRecordSchema.safeParse(entry.data);
    if (parsed.success) runs.push(parsed.data);
  }
  return runs.sort((left, right) => left.startedAt - right.startedAt || left.turnNumber - right.turnNumber);
}

/** A run left `running` when the task is opened was cut off; the stored record is not rewritten. */
export function aiRunDisplayStatus(
  run: AiRunRecord,
  activeRunId: string | undefined,
): AiRunStatus | "interrupted" {
  return run.status === "running" && run.runId !== activeRunId ? "interrupted" : run.status;
}

/**
 * Session references by AI. A task from before these records has only its `external_agent` entry:
 * a native id there counts as that agent's reference unless a newer record exists.
 */
export function foldAiSessionRefs(
  refs: readonly AiStoredEntry[],
  legacyBindings: readonly AiStoredEntry[],
): Map<string, AiSessionRef> {
  const byAi = new Map<string, AiSessionRef>();
  for (const entry of refs) {
    const parsed = aiSessionRefSchema.safeParse(entry.data);
    if (parsed.success) byAi.set(parsed.data.aiId, parsed.data);
  }
  for (const entry of legacyBindings) {
    const legacy = legacyAiSessionRef(entry);
    if (legacy && !byAi.has(legacy.aiId)) byAi.set(legacy.aiId, legacy);
  }
  return byAi;
}

function legacyAiSessionRef(entry: AiStoredEntry): AiSessionRef | undefined {
  const record = entry.data as Record<string, unknown> | null | undefined;
  if (typeof record !== "object" || record === null) return undefined;
  const { agentId, title, acpSessionId, aguiThreadId, cwd, integration } = record;
  if (typeof agentId !== "string" || !agentId || typeof title !== "string" || !title) return undefined;
  const acp = typeof acpSessionId === "string" ? acpSessionId.trim() : "";
  const agui = typeof aguiThreadId === "string" ? aguiThreadId.trim() : "";
  if (!acp && !agui) return undefined;
  const parsed = aiSessionRefSchema.safeParse({
    version: 1,
    aiId: agentId,
    integration: typeof integration === "string" && integration ? integration : agentId,
    title,
    kind: acp ? "acp" : "agui",
    nativeId: acp || agui,
    ...(typeof cwd === "string" ? { cwd } : {}),
    ...(record.worktree ? { worktree: record.worktree } : {}),
    updatedAt: entry.time.updated,
  });
  return parsed.success ? parsed.data : undefined;
}

/** The durable record of one handoff: which messages were carried, how many were left out, and where they went. */
export const aiHandoffEntrySchema = z.object({
  version: z.literal(1),
  id: z.string().min(1).max(200),
  toAi: aiAttributionSchema,
  strategy: z.enum(["selection", "none"]),
  includedMessageIds: z.array(z.string().max(200)).max(2000),
  omittedCount: z.number().int().nonnegative(),
  budgetChars: z.number().int().positive(),
  /** What was deliberately not carried, in words. */
  excluded: z.array(z.string().max(200)).max(20),
  reason: z.enum(["window-too-small", "nothing-to-carry"]).optional(),
  commandOutcomes: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  readTool: z.literal(true).optional(),
  /** Who received the conversation: the data boundary the user sees. */
  egress: z.object({ location: z.string().max(40), title: z.string().max(200) }),
  createdAt: z.number().int().nonnegative(),
});
export type AiHandoffEntry = z.infer<typeof aiHandoffEntrySchema>;
