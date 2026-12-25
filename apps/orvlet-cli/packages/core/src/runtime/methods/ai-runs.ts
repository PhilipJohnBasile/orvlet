// Runs and provider session references of a task (specs/multi-ai-chat.md). The conversation is
// Orvlet's; each run records which AI carried out a turn, and a provider's session id is kept beside
// it as a reference. Only the two task-turn entry points open a run. A failed write is logged and
// never fails a turn, except the session reference saved before a first prompt (its caller decides).
import { classifyPredictiveRequest } from "@orvlet/shared/predictive-routing";
import { appendAiOutcome } from "@orvlet/shared/ai-outcome-history-node";
import {
  AI_HANDOFF_SESSION_ENTRY_TYPE,
  AI_RUN_SESSION_ENTRY_TYPE,
  aiHandoffEntrySchema,
  AI_SESSION_REF_ENTRY_TYPE,
  ORVLET_AI_ID,
  acpAgentCapabilities,
  aiModelLabel,
  aiSessionRefSchema,
  hasActiveReasoningLevels,
  orvletModelCapabilities,
  type AiAttribution,
  type AiCapabilities,
  type AiRunRecord,
  type AiRunStatus,
  type AiSessionRef,
  type OrvletModelFacts,
  type SessionAi,
} from "@orvlet/shared/ai-participants";
import {
  SessionEventType,
  type ExternalAgentBindingData,
  type ExternalAgentPort,
  type MessageId,
  type Model,
  type ModelSelection,
  type SessionEvent,
  type SessionStorePort,
  type TraceContext,
  type UsageStorePort,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

/** The built-in agent's title in attribution. */
const ORVLET_AI_TITLE = "Orvlet";
const MAX_OPEN_RUNS = 64;
const openRuns = new WeakMap<AgentRuntimeInternal, Map<string, AiRunRecord>>();

export function aiOfExternalAgent(port: Pick<ExternalAgentPort, "agentId" | "title" | "binding">): AiAttribution {
  return {
    runner: "external",
    id: port.agentId,
    integration: port.binding().integration ?? port.agentId,
    title: port.title,
    location: "agent",
  };
}

/** Who answers through the built-in agent: the resolved model, else the task's selection. */
export function aiOfOrvletModel(model: Model | undefined, selection: ModelSelection | undefined): AiAttribution {
  const providerId = model ? String(model.providerId) : selection?.providerId;
  const modelId = aiModelLabel(model ? String(model.modelId) : selection?.modelId);
  const location = !model ? "unknown" : model.localEndpoint === true || model.loopbackEndpoint === true ? "local" : "cloud";
  return {
    runner: "orvlet",
    id: ORVLET_AI_ID,
    integration: ORVLET_AI_ID,
    title: ORVLET_AI_TITLE,
    ...(providerId ? { providerId } : {}),
    ...(modelId ? { modelId } : {}),
    location,
  };
}

/** The facts the capability description takes from a resolved model. */
function modelFacts(model: Model): OrvletModelFacts {
  const window = model.properties.contextWindow;
  return {
    toolCalling: model.toolCalling ?? (model.properties.supportsToolCall ? "native" : "text"),
    supportsImages: model.properties.inputFormat?.supportsImage === true,
    supportsReasoning: hasActiveReasoningLevels(model.optionSpecs.reasoningLevel),
    ...(typeof window === "number" ? { contextWindow: window } : {}),
  };
}

/**
 * What the task's current AI can do. This is the one place that picks a builder; everything else
 * asks here. Without a resolved model the built-in agent is described as assumed.
 */
export function currentAiCapabilities(
  runtime: Pick<AgentRuntimeInternal, "externalAgent">,
  model?: Model,
): AiCapabilities {
  const port = runtime.externalAgent;
  if (port) return port.capabilities?.() ?? acpAgentCapabilities();
  return orvletModelCapabilities(model ? modelFacts(model) : undefined);
}

const lastEmitted = new WeakMap<AgentRuntimeInternal, string>();

/** Publishes the current AI when it or its description differs from the last one published. */
export async function publishCurrentAi(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  model?: Model,
): Promise<void> {
  const port = runtime.externalAgent;
  const payload: SessionAi = {
    ai: port ? aiOfExternalAgent(port) : aiOfOrvletModel(model, runtime.getSessionModelSelection()),
    capabilities: currentAiCapabilities(runtime, model),
  };
  const key = JSON.stringify(payload);
  if (lastEmitted.get(runtime) === key) return;
  lastEmitted.set(runtime, key);
  await runtime.appendEvent(runtime.createEvent(SessionEventType.AiChanged, payload, traceContext), traceContext);
}

function workspaceKey(runtime: AgentRuntimeInternal): string {
  const identity = runtime.config.workspaceIdentity?.toString().trim();
  return identity || runtime.config.workspacePath || runtime.workspaceRoot;
}

async function saveRun(runtime: AgentRuntimeInternal, run: AiRunRecord): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.saveSessionEntry || !runtime.sessionPersisted) return;
  const now = Date.now();
  try {
    await store.saveSessionEntry({
      id: `${runtime.sessionId}:${AI_RUN_SESSION_ENTRY_TYPE}:${run.runId}`,
      sessionID: runtime.sessionId,
      type: AI_RUN_SESSION_ENTRY_TYPE,
      touchSession: false,
      time: { created: run.startedAt, updated: now },
      data: run,
    });
  } catch (error) {
    runtime.logger?.warn("The run record could not be saved", {
      error: error instanceof Error ? error.message : String(error),
      event: "ai_run.persist_failed",
      module: "core.runtime",
    });
  }
}

/** Opens the run of a task turn, right after its TurnStarted event is stored. */
export async function openAiRun(
  runtime: AgentRuntimeInternal,
  input: {
    traceContext: TraceContext;
    turnNumber: number;
    userMessageId?: MessageId;
    ai: AiAttribution;
    reasoningLevel?: string;
    prompt?: string;
    outputSchema?: Record<string, unknown>;
  },
): Promise<void> {
  const turnId = input.traceContext.turnId;
  if (!turnId || runtime.config.ephemeral === true) return;
  let runs = openRuns.get(runtime);
  if (!runs) {
    runs = new Map();
    openRuns.set(runtime, runs);
  }
  if (runs.has(String(turnId))) return;
  if (runs.size >= MAX_OPEN_RUNS) runs.delete(runs.keys().next().value as string);
  const mode = runtime.config.mode;
  const options = {
    ...(mode ? { mode } : {}),
    ...(input.reasoningLevel ? { reasoningLevel: input.reasoningLevel } : {}),
  };
  const run: AiRunRecord = {
    version: 1,
    runId: String(turnId),
    turnNumber: input.turnNumber,
    ...(input.userMessageId ? { userMessageId: String(input.userMessageId) } : {}),
    ai: input.ai,
    ...(Object.keys(options).length > 0 ? { options } : {}),
    workspaceKey: workspaceKey(runtime),
    ...(runtime.config.remoteSessionId ? { remoteSessionId: runtime.config.remoteSessionId } : {}),
    cwd: runtime.workingDirectory,
    status: "running",
    startedAt: Date.now(),
    // The class of request (never its text), so what this Mac learns about each AI can be matched to the next request (row 3233).
    ...(input.prompt ? { taskClass: classifyPredictiveRequest({ prompt: input.prompt }).taskClass } : {}),
    ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
  };
  runs.set(run.runId, run);
  await saveRun(runtime, run);
}

/** Records a validated `submit_output` payload onto the active run record and persists it. */
export async function recordAiRunOutput(
  runtime: AgentRuntimeInternal,
  turnId: string,
  output: unknown,
): Promise<void> {
  const run = openRuns.get(runtime)?.get(turnId);
  if (!run) return;
  run.output = output;
  await saveRun(runtime, run);
}

/** Who carries out an open run; undefined outside a task turn. */
export function openAiRunAttribution(
  runtime: AgentRuntimeInternal,
  turnId: unknown,
): AiAttribution | undefined {
  return turnId === undefined ? undefined : openRuns.get(runtime)?.get(String(turnId))?.ai;
}

function nativeSession(binding: ExternalAgentBindingData): AiRunRecord["session"] {
  if (binding.openCodeTarget) return { kind: "native", id: binding.openCodeTarget.sessionID };
  const acp = binding.acpSessionId?.trim();
  if (acp) return { kind: "acp", id: acp };
  const agui = binding.aguiThreadId?.trim();
  return agui ? { kind: "agui", id: agui } : undefined;
}

function runUsage(payload: Record<string, unknown>): AiRunRecord["usage"] {
  const usage = payload.usage as { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown } | undefined;
  if (!usage || typeof usage.totalTokens !== "number") return undefined;
  return {
    inputTokens: typeof usage.inputTokens === "number" ? usage.inputTokens : 0,
    outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : 0,
    totalTokens: usage.totalTokens,
  };
}

function extractRunFailureReason(payload: Record<string, unknown>): string | undefined {
  const error = payload.error as
    | { message?: unknown; detail?: unknown; underlyingErrorMessage?: unknown; underlyingErrorDetail?: unknown }
    | undefined;
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  const underlying = typeof error?.underlyingErrorMessage === "string" ? error.underlyingErrorMessage.trim() : "";
  const detail = typeof error?.detail === "string" ? error.detail.trim() : "";
  const underlyingDetail = typeof error?.underlyingErrorDetail === "string" ? error.underlyingErrorDetail.trim() : "";
  const raw =
    (message && message !== "Turn execution failed" ? message : "") ||
    underlying ||
    detail ||
    underlyingDetail ||
    message;
  return raw ? raw.slice(0, 1_000) : undefined;
}

/** Called for every stored session event; only events of an open run matter. */
export async function observeAiRunEvent(
  runtime: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): Promise<void> {
  const runs = openRuns.get(runtime);
  const turnId = traceContext.turnId === undefined ? undefined : String(traceContext.turnId);
  const run = turnId === undefined ? undefined : runs?.get(turnId);
  if (!runs || !run || turnId === undefined) return;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  if (event.type === SessionEventType.ModelRequest) {
    if (payload.querySource !== undefined && payload.querySource !== "main_turn") return;
    const model = aiModelLabel(typeof payload.modelId === "string" ? payload.modelId : undefined);
    if (model && !run.modelsUsed?.includes(model)) run.modelsUsed = [...(run.modelsUsed ?? []), model];
    return;
  }
  if (event.type !== SessionEventType.TurnComplete && event.type !== SessionEventType.TurnError) return;
  runs.delete(turnId);
  const status: AiRunStatus =
    event.type === SessionEventType.TurnError ? "failed" : payload.resultType === "cancelled" ? "cancelled" : "completed";
  const usage = runUsage(payload);
  const port = runtime.externalAgent;
  const session = run.ai.runner === "external" && port?.agentId === run.ai.id ? nativeSession(port.binding()) : undefined;
  const failureReason =
    event.type === SessionEventType.TurnError ? extractRunFailureReason(payload) : undefined;
  const finished: AiRunRecord = {
    ...run,
    status,
    endedAt: Date.now(),
    ...(usage ? { usage } : {}),
    ...(session ? { session } : {}),
    ...(payload.output !== undefined ? { output: payload.output } : {}),
    ...(failureReason ? { failureReason } : {}),
  };
  await saveRun(runtime, finished);
  if (finished.taskClass && status !== "cancelled") {
    // The priced cost of a built-in run comes from the usage store (the model's own price from Settings); an external agent's
    // cost stays unknown. Unpriced is absent, never zero.
    const usageStore = runtime.sessionStore as Partial<UsageStorePort> | undefined;
    const priced =
      finished.ai.runner === "orvlet" && usageStore?.queryModelUsageSince
        ? await usageStore.queryModelUsageSince({ sessionID: runtime.sessionId, since: finished.startedAt }).then(
            (modelUsage) => modelUsage.costUsd ?? undefined,
            () => undefined,
          )
        : undefined;
    // The model a built-in run used, so a local model can be weighed (and its memory fit checked) on its own.
    const selection = finished.ai.runner === "orvlet" ? runtime.getSessionModelSelection() : undefined;
    const builtInModel = selection?.providerId && selection.modelId ? { providerId: String(selection.providerId), modelId: String(selection.modelId) } : undefined;
    // What this Mac learns about each AI: one local record per finished run (counts and a request class, no text).
    void appendAiOutcome({
      at: finished.endedAt ?? Date.now(),
      aiId: finished.ai.id,
      title: finished.ai.title,
      location: finished.ai.location,
      taskClass: finished.taskClass,
      ok: status === "completed",
      durationMs: Math.max(0, (finished.endedAt ?? Date.now()) - finished.startedAt),
      ...(usage ? { totalTokens: usage.totalTokens } : {}),
      ...(priced !== undefined ? { costUsd: priced } : {}),
      ...(builtInModel ? { model: builtInModel } : {}),
    });
  }
}

/**
 * Saves the agent's own session reference, kept for as long as the task lives, so a later switch
 * does not lose it. A binding with no native id has nothing to keep. Throws on a store failure.
 */
export async function saveAiSessionRef(
  store: Pick<SessionStorePort, "saveSessionEntry" | "sessionEntries">,
  sessionId: AgentRuntimeInternal["sessionId"],
  binding: ExternalAgentBindingData,
  update: { lastRunId?: string; coveredThroughMessageId?: string } = {},
): Promise<void> {
  const session = nativeSession(binding);
  if (!session || !store.saveSessionEntry) return;
  const id = `${sessionId}:${AI_SESSION_REF_ENTRY_TYPE}:${binding.agentId}`;
  const stored = (await store.sessionEntries?.({ sessionID: sessionId, type: AI_SESSION_REF_ENTRY_TYPE }))?.find(
    (entry) => entry.id === id,
  );
  const previous = aiSessionRefSchema.safeParse(stored?.data);
  const now = Date.now();
  // Another session of the same agent starts over: what the old one saw says nothing about it.
  const kept = previous.success && previous.data.nativeId === session.id ? previous.data : undefined;
  const lastRunId = update.lastRunId ?? kept?.lastRunId;
  const covered = update.coveredThroughMessageId ?? kept?.coveredThroughMessageId;
  const ref: AiSessionRef = {
    version: 1,
    aiId: binding.agentId,
    integration: binding.integration ?? binding.agentId,
    title: binding.title,
    kind: session.kind,
    nativeId: session.id,
    ...(binding.cwd ? { cwd: binding.cwd } : {}),
    ...(binding.worktree ? { worktree: { ...binding.worktree } } : {}),
    ...(lastRunId ? { lastRunId } : {}),
    ...(covered ? { coveredThroughMessageId: covered } : {}),
    updatedAt: now,
  };
  await store.saveSessionEntry({
    id,
    sessionID: sessionId,
    type: AI_SESSION_REF_ENTRY_TYPE,
    touchSession: false,
    time: { created: stored?.time.created ?? now, updated: now },
    data: ref,
  });
}

/** Records what a handoff carried (best effort: a failed write is logged and never fails the turn). */
export async function saveAiHandoffEntry(
  runtime: AgentRuntimeInternal,
  input: {
    id: string;
    toAi: AiAttribution;
    record: Omit<import("./ai-handoff-selection.js").AiHandoffRecord, "version">;
  },
): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.saveSessionEntry || !runtime.sessionPersisted) return;
  const now = Date.now();
  const data = aiHandoffEntrySchema.safeParse({
    version: 1,
    id: input.id,
    toAi: input.toAi,
    ...input.record,
    egress: { location: input.toAi.location ?? "unknown", title: input.toAi.title },
    createdAt: now,
  });
  if (!data.success) return;
  try {
    await store.saveSessionEntry({
      id: `${runtime.sessionId}:${AI_HANDOFF_SESSION_ENTRY_TYPE}:${input.id}`,
      sessionID: runtime.sessionId,
      type: AI_HANDOFF_SESSION_ENTRY_TYPE,
      touchSession: false,
      time: { created: now, updated: now },
      data: data.data,
    });
  } catch (error) {
    runtime.logger?.warn("Saving the AI handoff record failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "ai_handoff.save_failed",
      module: "core.runtime",
    });
  }
}
