// Runtime side of shadow-first adaptive routing (specs/shadow-adaptive-routing-row1545.md). The
// session runtime owns the decision: at every step where the static task routing is applied, the
// pure policy ranks the task's admitted models behind the validity mask and budgets. In the shadow
// arm the static route runs unchanged and the ranking is only recorded; in the route and full arms
// (explicitly promoted) the policy's valid choice runs. Nothing here sends a request or runs a tool.

import type { Model, SessionStorePort, SessionId } from "@orvlet/contracts";
import {
  ADAPTIVE_ROUTING_MAX_RANKING,
  ADAPTIVE_ROUTING_SESSION_ENTRY,
  adaptiveCandidatesFor,
  adaptiveModelKey,
  adaptiveRoutingLedgerSchema,
  adaptiveRoutingRevision,
  adaptiveStatsFromLedger,
  adaptiveStepOutcome,
  appendAdaptiveDecision,
  emptyAdaptiveRoutingLedger,
  maskAdaptiveCandidates,
  rankAdaptiveRoute,
  resolveAdaptiveDecision,
  sameAdaptiveModel,
  sealUnresolvedAdaptiveDecisions,
  summarizeAdaptiveRouting,
  type AdaptiveModelRef,
  type AdaptiveRoutingLedger,
  type TaskRoutingState,
} from "@orvlet/shared/task-routing";
import type { RuntimeMessageEntry } from "../agent/message-history-types.js";
import type { AgentRuntimeInternal } from "./internal.js";
import type { RegularTurnLoopState } from "./methods/turn-loop-state.js";

const ADAPTIVE_ENTRY_ID_SUFFIX = "runtime:adaptive_routing";

/** The ledger of each runtime: owned by that runtime, loaded once, sealed on load. */
const ledgers = new WeakMap<object, AdaptiveRoutingLedger>();

function refOf(model: Pick<Model, "providerId" | "modelId">): AdaptiveModelRef {
  return { providerId: String(model.providerId), modelId: String(model.modelId) };
}

/** The tool calls of the previous model step in the turn's request history, and how many failed. */
export function previousStepToolOutcome(entries: readonly RuntimeMessageEntry[]): { toolCalls: number; failedToolCalls: number } {
  let failed = 0;
  let results = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (!("message" in entry)) continue;
    const message = entry.message as { role?: string; toolCallId?: string; isError?: boolean; toolCalls?: unknown[] };
    if (message.toolCallId) {
      results += 1;
      if (message.isError === true) failed += 1;
      continue;
    }
    if (message.role === "assistant") {
      const calls = Array.isArray(message.toolCalls) ? message.toolCalls.length : 0;
      return { toolCalls: Math.max(calls, results), failedToolCalls: failed };
    }
    if (message.role === "user") break;
  }
  return { toolCalls: 0, failedToolCalls: 0 };
}

async function readLedger(store: SessionStorePort | undefined, sessionId: SessionId): Promise<AdaptiveRoutingLedger> {
  if (!store?.sessionEntries) return emptyAdaptiveRoutingLedger();
  const entries = await store.sessionEntries({ sessionID: sessionId, type: ADAPTIVE_ROUTING_SESSION_ENTRY });
  const parsed = adaptiveRoutingLedgerSchema.safeParse((entries.at(-1)?.data as { ledger?: unknown } | undefined)?.ledger);
  return parsed.success ? parsed.data : emptyAdaptiveRoutingLedger();
}

async function writeLedger(store: SessionStorePort | undefined, sessionId: SessionId, ledger: AdaptiveRoutingLedger): Promise<void> {
  if (!store?.saveSessionEntry) return;
  const timestamp = Date.now();
  await store.saveSessionEntry({
    id: `${sessionId}:${ADAPTIVE_ENTRY_ID_SUFFIX}`,
    sessionID: sessionId,
    type: ADAPTIVE_ROUTING_SESSION_ENTRY,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { ledger },
  });
}

/**
 * Loads the task's ledger once per runtime. Records an earlier process left without an outcome are
 * sealed as unresolved: they are never counted and nothing they describe runs again.
 */
async function ledgerOf(runtime: AgentRuntimeInternal): Promise<AdaptiveRoutingLedger> {
  const known = ledgers.get(runtime);
  if (known) return known;
  let ledger = emptyAdaptiveRoutingLedger();
  try {
    const stored = await readLedger(runtime.sessionStore, runtime.sessionId);
    ledger = sealUnresolvedAdaptiveDecisions(stored);
    if (ledger !== stored) await writeLedger(runtime.sessionStore, runtime.sessionId, ledger);
  } catch (error) {
    runtime.logger?.warn("Adaptive routing ledger could not be read", {
      event: "adaptive_routing.read_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  ledgers.set(runtime, ledger);
  return ledger;
}

async function saveLedger(runtime: AgentRuntimeInternal, ledger: AdaptiveRoutingLedger): Promise<void> {
  ledgers.set(runtime, ledger);
  try {
    await writeLedger(runtime.sessionStore, runtime.sessionId, ledger);
  } catch (error) {
    runtime.logger?.warn("Adaptive routing ledger could not be saved", {
      event: "adaptive_routing.persist_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Restores the ledger on resume (and seals what an earlier process left unresolved). */
export async function restoreAdaptiveRouting(runtime: AgentRuntimeInternal): Promise<void> {
  ledgers.delete(runtime);
  const ledger = await ledgerOf(runtime);
  const routing = runtime.config.taskRouting;
  if (routing?.adaptive && ledger.records.length > 0) {
    runtime.config.taskRouting = { ...routing, adaptiveSummary: summarizeAdaptiveRouting(ledger) };
  }
}

export interface AdaptiveStepPlan {
  /** The model the step runs on; undefined keeps the static route (shadow, or nothing valid). */
  target?: AdaptiveModelRef;
  /** The decision was recorded; the caller announces summary changes. */
  recorded: boolean;
}

/**
 * Decides one step. `staticModel` is the static rules' model (the task's own model when they name
 * none); `available` is the catalog check for a candidate. Never throws: a failure leaves the step on
 * its static route.
 */
export async function decideAdaptiveStep(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  routing: TaskRoutingState,
  input: {
    staticModel: AdaptiveModelRef;
    available: (model: AdaptiveModelRef) => Promise<boolean>;
  },
): Promise<AdaptiveStepPlan> {
  const adaptive = routing.adaptive;
  if (!adaptive || !state.routingBaseModel) return { recorded: false };
  try {
    let ledger = await ledgerOf(runtime);
    const turn = String(state.turnId);
    // The previous decision point of this turn gets its verified outcome now.
    const previous = state.adaptivePreviousStep;
    let previousStep: { model: AdaptiveModelRef; toolCalls: number; failedToolCalls: number } | undefined;
    if (previous) {
      const observed = previousStepToolOutcome(state.turnRequestState.entries);
      const outcome = adaptiveStepOutcome(observed);
      previousStep = { model: previous.model, ...observed };
      if (outcome) {
        ledger = resolveAdaptiveDecision(ledger, turn, previous.step, outcome);
        state.adaptiveFailureStreaks ??= {};
        const key = adaptiveModelKey(previous.model);
        state.adaptiveFailureStreaks[key] = outcome === "failed" ? (state.adaptiveFailureStreaks[key] ?? 0) + 1 : 0;
      }
    }
    const taskModel = refOf(state.routingBaseModel);
    const currentModel = refOf(state.model);
    const revision = adaptiveRoutingRevision(routing);
    const candidates = adaptiveCandidatesFor(taskModel, routing);
    const availability = new Map<string, boolean>();
    for (const candidate of candidates) {
      availability.set(
        adaptiveModelKey(candidate.model),
        sameAdaptiveModel(candidate.model, taskModel) ? true : await input.available(candidate.model),
      );
    }
    // The setting may change while the step is prepared; a decision for an older revision is stale.
    const currentRevision = adaptiveRoutingRevision(runtime.config.taskRouting ?? null);
    const masked = maskAdaptiveCandidates({
      candidates,
      currentModel,
      available: (model) => availability.get(adaptiveModelKey(model)) === true,
      decidedRevision: revision,
      currentRevision,
      switchesUsed: state.adaptiveSwitches ?? 0,
      maxSwitches: adaptive.maxSwitchesPerTurn,
      stepLimitReached: state.toolStepLimitReached === true,
      leadTurn: state.leadTurn === true,
      ...(routing.lead ? { leadModel: routing.lead.model } : {}),
    });
    const decision = rankAdaptiveRoute({
      arm: adaptive.arm,
      candidates: masked,
      staticModel: input.staticModel,
      currentModel,
      stepIndex: state.modelStepCount,
      planMode: runtime.getPlanEnabled(),
      ...(previousStep ? { previousStep } : {}),
      consecutiveFailures: state.adaptiveFailureStreaks ?? {},
      stats: adaptiveStatsFromLedger(ledger),
    });
    const applied = adaptive.arm !== "shadow";
    ledger = appendAdaptiveDecision(ledger, {
      at: Date.now(),
      turn,
      step: state.modelStepCount,
      arm: adaptive.arm,
      revision,
      staticModel: input.staticModel,
      chosenModel: decision.policyModel,
      ranking: decision.ranking.slice(0, ADAPTIVE_ROUTING_MAX_RANKING).map((entry) => ({
        model: entry.model,
        score: entry.score,
        ...(entry.masked ? { masked: entry.masked } : {}),
      })),
      applied,
      ...(decision.reason ? { reason: decision.reason } : {}),
    });
    await saveLedger(runtime, ledger);
    const ranModel = applied ? decision.policyModel : input.staticModel;
    state.adaptivePreviousStep = { step: state.modelStepCount, model: ranModel };
    runtime.config.taskRouting = { ...(runtime.config.taskRouting ?? routing), adaptiveSummary: summarizeAdaptiveRouting(ledger) };
    runtime.logger?.info("Adaptive routing decision", {
      event: "adaptive_routing.decision",
      module: "core.runtime",
      arm: adaptive.arm,
      step: state.modelStepCount,
      agrees: decision.agreesWithStatic,
      applied,
    });
    return applied ? { target: decision.policyModel, recorded: true } : { recorded: true };
  } catch (error) {
    runtime.logger?.warn("Adaptive routing decision failed; the static route applies", {
      event: "adaptive_routing.decision_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
    return { recorded: false };
  }
}
