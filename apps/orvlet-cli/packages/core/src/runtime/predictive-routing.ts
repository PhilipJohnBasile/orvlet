// Runtime side of live predictive routing (specs/predictive-router-and-harness-rows1594-1596.md,
// "Live wiring"). The session runtime that owns the task consults the pure decision layer once, at
// admission of a new task's first user turn, and only when the Host's explicit user setting is on.
// The receipt is persisted before the first request; follow-up turns never re-route. Nothing here
// sends a request or runs a tool: application reuses the routed-model machinery of task routing.

import type { Model, SessionId, SessionStorePort } from "@orvlet/contracts";
import {
  predictiveDecisionReceiptSchema,
  resolvePredictiveFirstTurn,
  type PredictiveDecisionReceipt,
  type PredictiveFirstTurnResolution,
} from "@orvlet/shared/predictive-receipt";
import {
  ESCALATION_FEATURES_VERSION,
  escalationFeatureVector,
  predictEscalation,
} from "@orvlet/shared/escalation-classifier";
import {
  bindRegistryToCandidates,
  buildCapabilityRegistry,
  classifyPredictiveRequest,
  PREDICTIVE_ROUTING_SESSION_ENTRY,
} from "@orvlet/shared/predictive-routing";
import { adaptiveModelKey } from "@orvlet/shared/task-routing";
import type { TaskRoutingModelRef } from "@orvlet/shared/task-routing";
import type { AgentRuntimeInternal } from "./internal.js";
import { buildRoutedModel, isRoutableTask, switchLoopModel } from "./task-routing.js";
import type { RegularTurnLoopState } from "./methods/turn-loop-state.js";

const PREDICTIVE_ENTRY_ID_SUFFIX = "runtime:predictive_routing";

export interface PredictiveFirstTurnDeps {
  buildModel?: (
    runtime: AgentRuntimeInternal,
    state: RegularTurnLoopState,
    model: TaskRoutingModelRef,
  ) => Promise<Model | undefined>;
  switchModel?: (
    runtime: AgentRuntimeInternal,
    state: RegularTurnLoopState,
    next: Model,
    explanation?: string[],
  ) => Promise<void>;
  now?: () => number;
}

function refOf(model: Pick<Model, "providerId" | "modelId">): TaskRoutingModelRef {
  return { providerId: String(model.providerId), modelId: String(model.modelId) };
}

/** The task's stored predictive receipt, or undefined when the router was never consulted. */
export async function readPredictiveReceipt(
  store: SessionStorePort | undefined,
  sessionId: SessionId,
): Promise<PredictiveDecisionReceipt | undefined> {
  if (!store?.sessionEntries) return undefined;
  const entries = await store.sessionEntries({ sessionID: sessionId, type: PREDICTIVE_ROUTING_SESSION_ENTRY });
  const parsed = predictiveDecisionReceiptSchema.safeParse(
    (entries.at(-1)?.data as { receipt?: unknown } | undefined)?.receipt,
  );
  return parsed.success ? parsed.data : undefined;
}

async function persistPredictiveReceipt(
  store: SessionStorePort | undefined,
  sessionId: SessionId,
  receipt: PredictiveDecisionReceipt,
): Promise<void> {
  if (!store?.saveSessionEntry) return;
  const timestamp = Date.now();
  await store.saveSessionEntry({
    id: `${sessionId}:${PREDICTIVE_ENTRY_ID_SUFFIX}`,
    sessionID: sessionId,
    type: PREDICTIVE_ROUTING_SESSION_ENTRY,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { receipt },
  });
}

const EXPLANATION_MAX_LINES = 9;
const EXPLANATION_MAX_CHARS = 300;

/**
 * The timeline's display copy of a stored receipt (spec "Receipt in the task timeline"): a header
 * line and one line per ranked candidate with its score, mask and the receipt's own reasons. Ids,
 * numbers and reason strings only; never prompt or answer text.
 */
export function predictiveReceiptExplanation(receipt: PredictiveDecisionReceipt): string[] {
  const clip = (line: string) =>
    line.length <= EXPLANATION_MAX_CHARS ? line : `${line.slice(0, EXPLANATION_MAX_CHARS - 1)}…`;
  const header = `Strategy ${receipt.strategy}; ${receipt.taskClass} task, ${receipt.complexity} complexity${receipt.localOnly ? "; local only" : ""}.`;
  const lines = receipt.candidates.map((candidate, index) => {
    const name = `${candidate.model.providerId}/${candidate.model.modelId}`;
    const chosen =
      candidate.model.providerId === receipt.chosenModel.providerId &&
      candidate.model.modelId === receipt.chosenModel.modelId
        ? " (chosen)"
        : "";
    const parts = [
      ...(candidate.masked ? [`masked: ${candidate.masked}`] : []),
      ...(candidate.reasons ?? []).filter((reason) => !reason.startsWith("masked:")),
    ];
    return clip(`${index + 1}. ${name}${chosen}: score ${candidate.score}${parts.length ? `; ${parts.join("; ")}` : ""}`);
  });
  return [clip(header), ...lines].slice(0, EXPLANATION_MAX_LINES);
}

/**
 * Row 1717 (specs/escalation-classifier.md): logs the decision's numeric features locally and, when
 * the user has a trained classifier, what it would decide (shadow). Only a classifier promoted through
 * the gate changes the decision, and only among the router's own unmasked candidates: it keeps the
 * task's model instead of an escalation, or escalates to the router's best other candidate. A manual
 * pick always wins. Never fails the turn.
 */
async function applyEscalationClassifier(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  resolution: PredictiveFirstTurnResolution,
  input: { manualModel: TaskRoutingModelRef; manualOverride: boolean; attachments: number; images?: number; pdfs?: number; at: number },
): Promise<Pick<PredictiveFirstTurnResolution, "model" | "routed"> & { receipt: PredictiveDecisionReceipt }> {
  const receipt = resolution.receipt!;
  const unchanged = { model: resolution.model, routed: resolution.routed, receipt };
  const port = runtime.config.escalationClassifier;
  if (!port) return unchanged;
  try {
    const features = classifyPredictiveRequest({
      prompt: state.input,
      attachmentCount: input.attachments,
      ...(input.images !== undefined ? { imageCount: input.images } : {}),
      ...(input.pdfs !== undefined ? { pdfCount: input.pdfs } : {}),
      ...(runtime.config.predictiveRouting?.localOnly !== undefined ? { localOnly: runtime.config.predictiveRouting.localOnly } : {}),
    });
    const vector = escalationFeatureVector(state.input, features, input.attachments);
    const classifier = await port.load().catch(() => undefined);
    const probability = classifier ? predictEscalation(classifier.artifact, vector) : undefined;
    const shadow =
      classifier && probability !== undefined
        ? { artifactHash: classifier.artifactHash, probability, escalate: probability >= classifier.threshold }
        : undefined;
    let next = unchanged;
    if (classifier?.promoted && shadow && !input.manualOverride) {
      const isManual = (model: TaskRoutingModelRef) =>
        model.providerId === input.manualModel.providerId && model.modelId === input.manualModel.modelId;
      if (!shadow.escalate && resolution.routed) {
        next = {
          model: input.manualModel,
          routed: false,
          receipt: { ...receipt, chosenModel: input.manualModel, reason: "Escalation classifier (promoted): the task's model is enough." },
        };
      } else if (shadow.escalate && !resolution.routed) {
        const best = [...receipt.candidates]
          .filter((candidate) => !candidate.masked && !isManual(candidate.model))
          .sort((left, right) => right.score - left.score)[0];
        if (best) {
          next = {
            model: best.model,
            routed: true,
            receipt: {
              ...receipt,
              chosenModel: best.model,
              reason: `Escalation classifier (promoted): escalated to ${best.model.providerId}/${best.model.modelId}.`,
            },
          };
        }
      }
    }
    await port.record({
      version: 1,
      id: String(runtime.sessionId),
      at: input.at,
      featuresVersion: ESCALATION_FEATURES_VERSION,
      features: vector,
      taskModel: input.manualModel,
      routerModel: receipt.chosenModel,
      routerEscalated: resolution.routed,
      manualOverride: input.manualOverride,
      ...(shadow ? { shadow } : {}),
      ...(classifier?.promoted
        ? { applied: { artifactHash: classifier.artifactHash, model: next.model, changed: next.routed !== resolution.routed } }
        : {}),
    });
    return next;
  } catch (error) {
    runtime.logger?.warn("Escalation classifier step failed; the router's decision applies", {
      event: "escalation_classifier.failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
    return unchanged;
  }
}

/**
 * Admits the one live predictive decision for a new task's first turn. Runs after task-routing
 * admission, before the first model request. Never fails the turn: any problem keeps the task's
 * model, and a receipt that cannot be stored means the pick is not applied.
 */
export async function admitPredictiveFirstTurn(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  deps: PredictiveFirstTurnDeps = {},
): Promise<void> {
  const setting = runtime.config.predictiveRouting;
  if (!setting?.enabled) return;
  if (!isRoutableTask(runtime) || state.modelSelectionScope === "execution") return;
  if (runtime.turnNumber !== 0) return;
  try {
    if (await readPredictiveReceipt(runtime.sessionStore, runtime.sessionId)) return;
    const manualModel = refOf(state.routingBaseModel ?? state.model);
    const seen = new Set<string>();
    const candidates: TaskRoutingModelRef[] = [];
    for (const entry of runtime.modelCatalogPort?.listModels() ?? []) {
      if (entry.disabledReason) continue;
      const key = `${entry.providerId}\u0000${entry.modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ providerId: entry.providerId, modelId: entry.modelId });
    }
    if (!seen.has(`${manualModel.providerId}\u0000${manualModel.modelId}`)) candidates.unshift(manualModel);
    const counts = state.inputAttachmentCounts;
    const resolution = resolvePredictiveFirstTurn({
      setting,
      prompt: state.input,
      ...(counts
        ? { attachmentCount: counts.total, imageCount: counts.images, pdfCount: counts.pdfs }
        : {}),
      candidates,
      manualModel,
      manualOverride: state.manualModelPick === true || state.leadTurn === true,
      ...(runtime.config.predictiveOutcomeHistory
        ? { history: runtime.config.predictiveOutcomeHistory }
        : {}),
      at: (deps.now ?? Date.now)(),
    });
    if (!resolution.receipt) return;
    const advised = await applyEscalationClassifier(runtime, state, resolution, {
      manualModel,
      manualOverride: state.manualModelPick === true || state.leadTurn === true,
      attachments: counts?.total ?? 0,
      ...(counts ? { images: counts.images, pdfs: counts.pdfs } : {}),
      at: (deps.now ?? Date.now)(),
    });
    resolution.receipt = advised.receipt;
    resolution.routed = advised.routed;
    resolution.model = advised.model;
    try {
      await persistPredictiveReceipt(runtime.sessionStore, runtime.sessionId, resolution.receipt);
    } catch (error) {
      runtime.logger?.warn("Predictive routing receipt could not be saved; the task model applies", {
        event: "predictive_routing.persist_failed",
        module: "core.runtime",
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    runtime.logger?.info("Predictive routing decision", {
      event: "predictive_routing.decision",
      module: "core.runtime",
      routed: resolution.routed,
      chosenProviderId: resolution.receipt.chosenModel.providerId,
      chosenModelId: resolution.receipt.chosenModel.modelId,
      taskClass: resolution.receipt.taskClass,
    });
    if (!resolution.routed) return;
    const build = deps.buildModel ?? ((rt, st, model) => buildRoutedModel(rt, st, model, "Predictive route"));
    const built = await build(runtime, state, resolution.model);
    if (!built) return;
    state.routingBaseModel = built;
    const explanation = predictiveReceiptExplanation(resolution.receipt);
    const applySwitch =
      deps.switchModel ?? ((rt, st, next, lines) => switchLoopModel(rt, st, next, "predictive", lines));
    await applySwitch(runtime, state, built, explanation);
  } catch (error) {
    runtime.logger?.warn("Predictive routing decision failed; the task model applies", {
      event: "predictive_routing.decision_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Records the observed outcome of the one consulted first turn (row 1595 outcome history): the
 * model the stored receipt chose, keyed by its qualified registry revision. With the setting off
 * there is no receipt and nothing is recorded. Never fails the turn.
 */
export async function recordPredictiveFirstTurnOutcome(
  runtime: AgentRuntimeInternal,
  input: { outcome: "ok" | "failed"; latencyMs?: number; at?: number },
): Promise<void> {
  const setting = runtime.config.predictiveRouting;
  const recorder = runtime.config.predictiveOutcomeRecorder;
  if (!setting?.enabled || !recorder) return;
  if (runtime.turnNumber !== 0) return;
  try {
    const receipt = await readPredictiveReceipt(runtime.sessionStore, runtime.sessionId);
    if (!receipt) return;
    // Bound the same way the first-turn resolver bound it, so a receipt entry that described the
    // chosen catalog ref (Catalog binding) records under that ref and its qualified revision.
    const entry = buildCapabilityRegistry(
      bindRegistryToCandidates(setting.registry ?? [], [receipt.chosenModel]),
    ).get(adaptiveModelKey(receipt.chosenModel));
    if (!entry) return;
    await recorder({
      model: receipt.chosenModel,
      revision: entry.revision,
      outcome: input.outcome,
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      at: input.at ?? Date.now(),
    });
  } catch (error) {
    runtime.logger?.warn("Predictive routing outcome could not be recorded", {
      event: "predictive_routing.outcome_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
