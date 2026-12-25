import {
  CoreErrorType,
  createCoreError,
  getCurrentModelInvocationContext,
  type Model,
  type ModelInvocationContext,
} from "../deps.js";
import { ModelRetryBudget } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { withModelInvocationContext } from "../model-invocation-wrapper.js";

export { withModelInvocationContext };
import { promptCacheScopeFor } from "./prompt-cache-scope.js";
import type { RuntimeModelFactoryInput } from "../types.js";
import { resolveModelRetryBudgetFromTaskType } from "./model-request-session-type.js";
import { recordPrivacyNeuralOutcome, recordPrivacyRedactions } from "../helpers/privacy-redactions.js";
import { resolvePrivacyNeuralEndpoint } from "./privacy-neural-endpoint.js";
import { wantsTokenConfidence } from "@orvlet/shared/task-routing";
import { engineSpeculationRequest } from "@orvlet/shared/agent-profiles";
import { getTaskServiceTier } from "../fast-mode.js";

/** The task's own main session with a confidence part or the loop monitor on (the routing rule of isRoutableTask). */
function runtimeWantsTokenConfidence(runtime: Pick<AgentRuntimeInternal, "config">): boolean {
  const taskType = runtime.config.taskType;
  if (taskType === "subagent_child" || taskType === "workflow_child" || taskType === "nested_workflow_child") return false;
  // The loop monitor reads the same log-probabilities while streaming (specs/loop-monitor.md).
  return wantsTokenConfidence(runtime.config.taskRouting) || runtime.config.streamRules?.loopMonitor?.enabled === true;
}

export function createRuntimeModel(
  runtime: AgentRuntimeInternal,
  input: Omit<RuntimeModelFactoryInput, "selection"> & {
    selection: RuntimeModelFactoryInput["selection"] | undefined;
  },
): Model {
  // A not-connected session can restore history; only the execution entry rejects the missing option, and the Factory contract remains strict.
  if (!input.selection) {
    throw createCoreError(CoreErrorType.ConfigurationError, "Select a model before continuing", {
      recoverable: true,
    });
  }
  return withRuntimeInvocationLayer(
    runtime,
    runtime.modelFactory({ ...input, selection: input.selection }),
  );
}

/**
 * runtime invocation level.
 *
 * The access port and retry budget answer "who is changing" (which control tube this runtime is on, how many times it is permitted to retry), not
 * "why it is" (agent step / web_search / compact / title). Design fault: if they are injected only at the turn step
 * call site, WebSearch / WebFetch processing / compaction / title sidecars need 9 responses to "why?"
 * and every call site surrounds the door — the controller cannot see two-thirds of the 429s. Now the two fields are handled
 * once at the Factory; the combination order of `withModelInvocationContext` lets this layer press the call layer, without a per-call withdrawal:
 * not bound by the door, the runtime had no entry port.
 */
function withRuntimeInvocationLayer(runtime: AgentRuntimeInternal, model: Model): Model {
  const layer: ModelInvocationContext = {
    modelRetryBudget: resolveModelRetryBudgetFromTaskType(runtime.config.taskType),
    // Each session (main, subagent, workflow actor) has its own prompt cache key
    // (specs/provider-neutral-models.md "Prompt cache keys").
    // `/reset-cache` moves the session to a new cache generation (a new key, same transcript).
    promptCacheScope: promptCacheScopeFor(String(runtime.sessionId), runtime.promptCacheGeneration),
    // Parallel subagents of one task and one agent type share a cache partition
    // (specs/subagent-prompt-cache-sharing.md).
    ...subagentPromptCacheFamilyScope(runtime),
    // Task scope of the privacy filter; a child session joins its parent task's mapping, and the
    // placeholders of each filtered request feed the next model_complete (specs/privacy-filter.md).
    privacyFilter: {
      sessionId: String(runtime.sessionId),
      ...(runtime.config.parentSessionId
        ? { parentSessionId: String(runtime.config.parentSessionId) }
        : {}),
      report: (placeholders) => recordPrivacyRedactions(runtime, placeholders),
      reportNeural: (report) => recordPrivacyNeuralOutcome(runtime, report),
      // The neural lane's Orvlet Engine endpoint, resolved through the Host's provider credentials
      // (specs/privacy-filter.md, "Neural detection"); without a Host the lane cannot run.
      ...(runtime.providerRuntimeHeadersPort
        ? { resolveNeuralEndpoint: (input) => resolvePrivacyNeuralEndpoint(runtime, input) }
        : {}),
    },
    ...(runtime.modelRequestAdmission === undefined
      ? {}
      : { modelRequestAdmission: runtime.modelRequestAdmission }),
  };
  // A caller that asked for a single attempt (review requests, specs/model-routing-and-review-loops.md)
  // keeps it: this layer never widens a retry budget.
  return withModelInvocationContext(model, () => {
    const current = getCurrentModelInvocationContext();
    const childHasServiceTierContext =
      current !== undefined && Object.hasOwn(current, "requestServiceTierOverride");
    const taskServiceTier = getTaskServiceTier(runtime);
    // Read the runtime config at every request so a task toggle affects subsequent calls without
    // rebuilding the model. Explicit undefined clears an inherited parent-task override when off.
    const requestLayer: ModelInvocationContext = {
      ...layer,
      // Startup can finish configuring the owning runtime after this model is created.
      // Read each invocation and explicitly clear an earlier opt-in when both consumers are off.
      requestTokenConfidence: runtimeWantsTokenConfidence(runtime) ? true : undefined,
      // A phone-local conversation reaches only a model on this Mac (row 1706); the adapter refuses
      // any other endpoint before sending.
      phoneLocalOnly: runtime.config.phoneControl?.localOnly === true ? true : undefined,
      // Read the owning session lifecycle on every request; draft and ephemeral sessions cannot
      // authorize automatic Orvlet Engine cache persistence (specs/provider-neutral-models.md).
      cachePersistenceAllowed:
        runtime.config.ephemeral !== true && runtime.sessionPersisted,
      // Only a temporary chat's requests may be remembered for its end-of-session engine wipe.
      engineSessionWipeEligible: runtime.config.ephemeral === true ? true : undefined,
      // Row 2585: the agent's saved speculation setting travels with every request, so the engine
      // applies it per request instead of only at load.
      engineSpeculationRequest: engineSpeculationRequest(runtime.config.agentProfile?.generationDefaults?.speculation),
      // Row 2927: this turn's message asked for the model card. Undefined clears a parent context's flag.
      useModelCardDefaults: runtime.useModelCardDefaults === true ? true : undefined,
      // Row 2565: the automatic routing decision of this turn travels with the request so the Request
      // inspector can say which model answered and why.
      modelRouting: runtime.autoRoutingDecision,
      requestServiceTierOverride: taskServiceTier === "inherit" ? undefined : taskServiceTier,
    };
    const budgeted =
      current?.modelRetryBudget === ModelRetryBudget.Single
        ? { ...requestLayer, modelRetryBudget: ModelRetryBudget.Single }
        : requestLayer;
    return current?.promptCacheScope === undefined
      ? budgeted
      : withoutCallerScopedFields(budgeted, !childHasServiceTierContext);
  });
}

/**
 * Root cause of subagents sharing their parent's llama.cpp slot or MTPLX session: a subagent that
 * inherits its parent's model wraps the parent's already-layered model, and the inner (parent's)
 * layer used to overwrite the child's cache scopes, so every such child sent the parent's session
 * key. Only runtime layers set cache scopes (call sites never do), so a scope already in the
 * context comes from the runtime that makes the call, and it wins (specs/forked-subagents.md "4.").
 */
export function withoutCallerScopedFields(
  layer: ModelInvocationContext,
  preserveServiceTierFallback = false,
): ModelInvocationContext {
  // requestTokenConfidence too: a child never asks for log-probabilities because its parent's task
  // routing does (specs/forked-subagents.md "6."). A child can still use its parent as a service-tier
  // fallback when it has no explicit requestServiceTierOverride of its own.
  const {
    promptCacheScope: _scope,
    promptCacheFamilyScope: _family,
    requestTokenConfidence: _confidence,
    cachePersistenceAllowed: _cachePersistenceAllowed,
    engineSessionWipeEligible: _engineSessionWipeEligible,
    requestServiceTierOverride,
    ...rest
  } = layer;
  return {
    ...rest,
    ...(preserveServiceTierFallback ? { requestServiceTierOverride } : {}),
  };
}

/** `<parentSessionId>\u0000subagent\u0000<agentType>` for a subagent child; nothing for other sessions. */
export function subagentPromptCacheFamilyScope(
  runtime: Pick<AgentRuntimeInternal, "config">,
): { promptCacheFamilyScope?: string } {
  // A fork child shares its parent's own key (specs/forked-subagents.md "4. The prompt cache key");
  // selectPromptCacheKey still sends a family key only where the key names a cache partition.
  if (runtime.config.forkPrefix) return { promptCacheFamilyScope: runtime.config.forkPrefix.promptCacheScope };
  const { taskType, parentSessionId, agentName } = runtime.config;
  if (taskType !== "subagent_child" || !parentSessionId || !agentName) return {};
  return { promptCacheFamilyScope: `${String(parentSessionId)}\u0000subagent\u0000${agentName}` };
}

