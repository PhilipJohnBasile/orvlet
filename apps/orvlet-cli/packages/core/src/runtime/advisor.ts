// Runtime side of the advisor model (specs/advisor-model.md). The session runtime owns the advisor
// selection (config.advisorModel, persisted as a session entry) and runs the consultation: a
// summary from the session store, one request to the advisor model without tools, priced with the
// advisor's own price.

import { basename } from "node:path";
import {
  ASK_ADVISOR_QUERY_SOURCE,
  type AskAdvisorOutput,
  type AskAdvisorPort,
  type AskAdvisorPortRequest,
  type ModelSelection,
  type SessionStorePort,
  type SessionId,
} from "@orvlet/contracts";
import { advisorFactsFromMessages, buildAdvisorMessages } from "../advisor/brief.js";
import { readModelVisibleMessages } from "../session-context/private-messages.js";
import { modelRequestCostUsd } from "./helpers/model-request-cost.js";
import { createRuntimeModel } from "./methods/runtime-model.js";
import { generateWorkspaceText } from "./methods/workspace-generate-text.js";
import type { AgentRuntimeInternal } from "./internal.js";
import type { SetAdvisorModelResult } from "./runtime-method-types.js";
export type { SetAdvisorModelResult } from "./runtime-method-types.js";

export const ADVISOR_MAX_OUTPUT_TOKENS = 2_048;
export const ADVISOR_TIMEOUT_MS = 120_000;
export const SESSION_ENTRY_ADVISOR_MODEL = "runtime/advisor_model";
const ADVISOR_ENTRY_ID_SUFFIX = "runtime:advisor_model";

function sameSelection(left: ModelSelection, right: ModelSelection): boolean {
  return String(left.providerId) === String(right.providerId) && String(left.modelId) === String(right.modelId);
}

/** The advisor of this session, or undefined (off). */
export function getAdvisorModelSelection(
  runtime: Pick<AgentRuntimeInternal, "config">,
): ModelSelection | undefined {
  return runtime.config.advisorModel ?? undefined;
}

/**
 * The selection the advisor request runs with. The stored choice names only provider and model; the
 * host's live model catalog supplies the model's default reasoning level and whether it is disabled.
 * Undefined when the model is not usable now.
 */
export function resolveAdvisorRunSelection(
  runtime: AgentRuntimeInternal,
  selection: ModelSelection,
): ModelSelection | undefined {
  const entry = runtime.modelCatalogPort
    ?.listModels()
    .find(
      (candidate) =>
        candidate.providerId === String(selection.providerId) &&
        candidate.modelId === String(selection.modelId),
    );
  if (runtime.modelCatalogPort && (!entry || entry.disabledReason)) return undefined;
  const reasoningLevel =
    selection.options?.reasoningLevel ?? entry?.defaultReasoningLevel ?? entry?.reasoningLevels[0];
  const resolved = {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  } as ModelSelection;
  try {
    createRuntimeModel(runtime, { selection: resolved });
    return resolved;
  } catch (error) {
    runtime.logger?.info("Advisor model is not usable", {
      event: "advisor.selection.unusable",
      module: "core.runtime",
      providerId: String(selection.providerId),
      modelId: String(selection.modelId),
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

export function parseAdvisorEntryData(data: unknown): { modelSelection: ModelSelection | null } | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const raw = (data as { modelSelection?: unknown }).modelSelection;
  if (raw === null) return { modelSelection: null };
  if (!raw || typeof raw !== "object") return undefined;
  const { providerId, modelId } = raw as { providerId?: unknown; modelId?: unknown };
  if (typeof providerId !== "string" || !providerId.trim() || typeof modelId !== "string" || !modelId.trim()) {
    return undefined;
  }
  return { modelSelection: { providerId, modelId } as ModelSelection };
}

/** Restores the task's own choice (including an explicit Off) over the profile default. */
export async function restoreAdvisorModelSelection(runtime: AgentRuntimeInternal): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries) return;
  try {
    const entries = await store.sessionEntries({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_ADVISOR_MODEL,
    });
    const parsed = parseAdvisorEntryData(entries.at(-1)?.data);
    if (parsed) runtime.config.advisorModel = parsed.modelSelection;
  } catch (error) {
    runtime.logger?.warn("Advisor model selection could not be read", {
      event: "advisor.selection.read_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  runtime.cachedTools = null;
}

/** Validates, persists (session entry, upsert) and applies the task's advisor choice. */
export async function setAdvisorModelSelection(
  runtime: AgentRuntimeInternal,
  selection: ModelSelection | null,
): Promise<SetAdvisorModelResult> {
  const normalized = selection
    ? ({ providerId: selection.providerId, modelId: selection.modelId } as ModelSelection)
    : null;
  if (normalized && !resolveAdvisorRunSelection(runtime, normalized)) return { status: "unavailable" };
  await persistAdvisorEntry(runtime.sessionStore, runtime.sessionId, normalized);
  runtime.config.advisorModel = normalized;
  runtime.cachedTools = null;
  return { status: "applied", modelSelection: normalized };
}

async function persistAdvisorEntry(
  store: SessionStorePort | undefined,
  sessionId: SessionId,
  selection: ModelSelection | null,
): Promise<void> {
  if (!store?.saveSessionEntry) return;
  const timestamp = Date.now();
  await store.saveSessionEntry({
    id: `${sessionId}:${ADVISOR_ENTRY_ID_SUFFIX}`,
    sessionID: sessionId,
    type: SESSION_ENTRY_ADVISOR_MODEL,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { modelSelection: selection },
  });
}

async function readGoal(runtime: AgentRuntimeInternal): Promise<string | undefined> {
  try {
    const target = await runtime.sessionStore?.readTarget?.({ sessionID: runtime.sessionId });
    return target?.objective?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function failed(error: string, selection?: ModelSelection): AskAdvisorOutput {
  return {
    status: "failed",
    error,
    ...(selection ? { model: { providerId: String(selection.providerId), modelId: String(selection.modelId) } } : {}),
  };
}

/** One consultation. Never throws for a model failure; an abort by the task still propagates. */
export async function consultAdvisor(
  runtime: AgentRuntimeInternal,
  request: AskAdvisorPortRequest,
): Promise<AskAdvisorOutput> {
  const stored = getAdvisorModelSelection(runtime);
  if (!stored) return failed("No advisor model is set for this task.");
  const selection = resolveAdvisorRunSelection(runtime, stored);
  if (!selection) {
    return failed("The advisor model is no longer available. Choose another advisor in the composer.", stored);
  }
  const model = createRuntimeModel(runtime, { selection });
  // Private `!!` messages and shell rows never reach the advisor.
  const messages = await readModelVisibleMessages(runtime.sessionStore, runtime.sessionId);
  const workspaceRoot = runtime.workspaceRoot;
  const goal = await readGoal(runtime);
  const brief = buildAdvisorMessages({
    question: request.question,
    ...(request.context ? { context: request.context } : {}),
    ...(goal ? { goal } : {}),
    ...advisorFactsFromMessages(messages),
    ...(workspaceRoot ? { workspaceName: basename(workspaceRoot) } : {}),
  });
  const abortSignal = AbortSignal.any([request.abortSignal, AbortSignal.timeout(ADVISOR_TIMEOUT_MS)]);
  try {
    const result = await generateWorkspaceText.call(
      runtime,
      {
        selection,
        messages: brief,
        tools: [],
        querySource: ASK_ADVISOR_QUERY_SOURCE,
        maxOutputTokens: ADVISOR_MAX_OUTPUT_TOKENS,
      },
      { abortSignal, traceContext: runtime.rootTraceContext },
    );
    const costUsd = modelRequestCostUsd(model, result.usage);
    const advice = result.text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    return {
      status: advice ? "success" : "failed",
      ...(advice ? { advice } : { error: "The advisor gave no answer." }),
      model: { providerId: String(selection.providerId), modelId: String(selection.modelId) },
      ...(result.usage
        ? {
            usage: {
              inputTokens: Math.max(0, Math.floor(result.usage.inputTokens ?? 0)),
              outputTokens: Math.max(0, Math.floor(result.usage.outputTokens ?? 0)),
            },
          }
        : {}),
      ...(costUsd === undefined ? {} : { costUsd }),
    };
  } catch (error) {
    if (request.abortSignal.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return failed(
      abortSignal.aborted ? "The advisor did not answer within 2 minutes." : `The advisor request failed: ${message.slice(0, 300)}`,
      selection,
    );
  }
}

export function createAskAdvisorPort(runtime: AgentRuntimeInternal): AskAdvisorPort {
  return { consult: (request) => consultAdvisor(runtime, request) };
}

export function isSameAdvisorSelection(left: ModelSelection | null | undefined, right: ModelSelection | null | undefined): boolean {
  if (!left || !right) return !left && !right;
  return sameSelection(left, right);
}
