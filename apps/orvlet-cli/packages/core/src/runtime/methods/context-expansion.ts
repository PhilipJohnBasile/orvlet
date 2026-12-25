import { CoreErrorType, SessionEventType, createCoreError, estimateMessageTokens, type Model } from "../deps.js";
import { getAutoCompactThreshold, type AutoCompactPolicyConfig } from "../../compact/policy.js";
import { estimateToolSchemaTokens } from "../../tool/deferred-tools.js";
import { buildRuntimeProviderRequestMessages, throwIfTurnAborted } from "../helpers/index.js";
import { buildProviderUsageTokenOverride } from "./compact-token-override.js";
import { resolveNormalRequestMaxOutputTokens } from "./model-token-limits.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import type { ContextCapacityNoticeDetails } from "@orvlet/contracts";

const notices = new WeakMap<RegularTurnLoopState, Set<string>>();
const maximumContext = 1_048_576;

/** Preserve every invocation wrapper and capability while changing only this step's projection. */
export function withServingContext(model: Model, contextWindow: number): Model {
  if (model.properties.contextWindow === contextWindow) return model;
  return Object.freeze(Object.create(model, {
    properties: { value: Object.freeze({ ...model.properties, contextWindow }), enumerable: true },
    bind: { value: (options: Parameters<Model["bind"]>[0]) => withServingContext(model.bind(options), contextWindow) },
    generateText: { value: (request: Parameters<Model["generateText"]>[0]) => model.generateText(request) },
    streamText: { value: (request: Parameters<Model["streamText"]>[0]) => model.streamText(request) },
  })) as Model;
}

export function requiredServingContext(tokens: number, policy: AutoCompactPolicyConfig): number {
  let lower = 1;
  let upper = maximumContext;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (getAutoCompactThreshold({ ...policy, contextWindow: middle }) > tokens) upper = middle;
    else lower = middle + 1;
  }
  return lower;
}

/** A request with nothing to summarize: only the fixed context and the user's first input. */
function isFirstRequest(state: RegularTurnLoopState): boolean {
  if ((state.modelStepCount ?? 0) !== 0) return false;
  return !state.turnRequestState.entries.some((entry) => {
    const role = (entry as { message?: { role?: string } }).message?.role;
    return role === "assistant" || role === "tool";
  });
}

/** Compaction cannot shrink the system prompt and tool schemas, so the session is refused with the size that works. */
export function firstRequestContextRefusal(tokens: number, loadedContext: number, requiredContext: number): Error {
  const message = `This model's loaded context (${loadedContext.toLocaleString("en-US")} tokens) is smaller than the first request `
    + `(about ${tokens.toLocaleString("en-US")} tokens: system prompt, tool schemas and your message). `
    + `Load it with a context of at least ${requiredContext.toLocaleString("en-US")} tokens, or use a model with a larger context.`;
  return createCoreError(CoreErrorType.InvalidInput, message, {
    context: { tokens, loadedContext, requiredContext },
  });
}

/** Called only after CommandInbox admission/routing, before either compaction policy. */
export async function expandContextForStep(runtime: AgentRuntimeInternal, state: RegularTurnLoopState): Promise<void> {
  const model = state.model;
  if (!model.admitContext) return;
  throwIfTurnAborted(state.turnAbortSignal);
  const projection = buildRuntimeProviderRequestMessages(runtime, {
    entries: state.turnRequestState.entries, applyCacheControl: false, model,
  });
  const reported = buildProviderUsageTokenOverride(projection.messages, projection.sourceEntries);
  const tokens = reported?.tokenCount ?? estimateMessageTokens(projection.messages)
    + runtime.getTools(model).reduce((sum, tool) => sum + estimateToolSchemaTokens(tool), 0);
  const policy = {
    ...runtime.config.compact,
    maxOutputTokens: resolveNormalRequestMaxOutputTokens({ modelMaxOutputTokens: model.optionSpecs.maxOutputTokens.max }),
    modelContextBudgetStrategy: runtime.config.modelContextBudgetStrategy,
  };
  const requiredContextTokens = requiredServingContext(tokens, policy);
  let summary: string | undefined;
  let noticeKey: string | undefined;
  let capacityNotice: ContextCapacityNoticeDetails | undefined;
  let refusal: Error | undefined;
  try {
    const result = await model.admitContext({ requiredContextTokens, abortSignal: state.turnAbortSignal });
    throwIfTurnAborted(state.turnAbortSignal);
    if (state.model !== model) return;
    state.model = withServingContext(model, result.contextTokens);
    if (result.outcome !== "expanded" && isFirstRequest(state)
      && tokens >= getAutoCompactThreshold({ ...policy, contextWindow: result.contextTokens })) {
      refusal = firstRequestContextRefusal(tokens, result.contextTokens, requiredContextTokens);
    }
    if (result.outcome === "expanded") {
      summary = `The context window expanded automatically from ${result.previousContextTokens.toLocaleString("en-US")} to ${result.contextTokens.toLocaleString("en-US")} tokens. Earlier conversation remains available.`;
      noticeKey = `expanded:${result.previousContextTokens}:${result.contextTokens}`;
      capacityNotice = { outcome: "expanded", previousContextTokens: result.previousContextTokens, contextTokens: result.contextTokens };
    } else if (result.outcome === "refused" && tokens >= getAutoCompactThreshold({ ...policy, contextWindow: result.contextTokens })) {
      summary = `The context needs more room, but expansion was unavailable: ${result.reason} The current window is ${result.contextTokens.toLocaleString("en-US")} tokens. Your existing compaction setting applies when needed.`;
      noticeKey = `refused:${result.contextTokens}:${result.reason}`;
      capacityNotice = { outcome: "refused", contextTokens: result.contextTokens };
    }
  } catch  {
    throwIfTurnAborted(state.turnAbortSignal);
    // Do not expose transport/auth details. A failed probe never increases the assumed window.
    summary = "The model's context window could not be checked or expanded. The current model context limit and your existing compaction setting still apply.";
    noticeKey = "unavailable";
    capacityNotice = { outcome: "unavailable" };
    runtime.logger?.warn("Context admission unavailable", { event: "model.context.admission_unavailable", module: "core.runtime" });
  }
  if (refusal) throw refusal;
  if (!summary || !noticeKey || !capacityNotice) return;
  const seen = notices.get(state) ?? new Set<string>();
  if (seen.has(noticeKey)) return;
  const event = runtime.createEvent(SessionEventType.ContextReloaded, {
    summary, capacityNotice: { anchorMessageId: state.currentUserMessageId, ...capacityNotice },
  }, state.turnTraceContext);
  await runtime.appendEvent(event, state.turnTraceContext);
  state.events.push(event);
  seen.add(noticeKey);
  notices.set(state, seen);
}
