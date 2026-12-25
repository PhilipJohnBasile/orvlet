import type { Model, ModelToolContract, PromptProfile } from "@orvlet/contracts";
import {
  fromCorePromptProfile,
  isSystemPromptProfileId,
  projectSystemPromptBudget,
  recommendSystemPromptProfile,
  toCorePromptProfile,
  type SystemPromptBudgetProjection,
  type SystemPromptProfileId,
  type SystemPromptProfileRecommendation,
} from "@orvlet/shared/system-prompt-profiles";
import type { ContextBuildResult } from "../../context/types.js";
import { estimateTokens } from "../../context/utils.js";
import type { AgentRuntimeInternal } from "../internal.js";

export interface RuntimePromptProfileConfigCarrier {
  readonly config: Pick<
    AgentRuntimeInternal["config"],
    "subagentContext" | "workflowActor" | "systemPrompt" | "taskType" | "agentProfile"
  > & {
    readonly systemPromptProfile?: SystemPromptProfileId;
  };
}

/**
 * The prompt profile of the interactive agent for this model step. Subagents, workflow actors and
 * custom-prompt sessions keep the tool set and prompt they were configured with.
 */
export function resolveRuntimePromptProfile(
  runtime: RuntimePromptProfileConfigCarrier,
  model: Model | undefined,
): PromptProfile | undefined {
  const config = runtime.config;
  if (
    config.subagentContext ||
    config.workflowActor ||
    config.systemPrompt?.trim() ||
    config.taskType === "workflow_child"
  ) {
    return undefined;
  }
  if (isSystemPromptProfileId(config.systemPromptProfile)) {
    const configured = toCorePromptProfile(config.systemPromptProfile);
    // The default "frontier-full" setting must never expand a narrower agent or local-model profile.
    if (configured !== "full") return configured;
    return config.agentProfile?.promptProfile ?? model?.promptProfile ?? configured;
  }
  // A main-agent profile's prompt size applies to every model of the task (specs/agent-profiles.md).
  return config.agentProfile?.promptProfile ?? model?.promptProfile;
}

export interface ResolvedRuntimeSystemPromptSelection {
  readonly profileId: SystemPromptProfileId;
  readonly coreProfile: PromptProfile;
  readonly explicit: boolean;
  readonly recommendation: SystemPromptProfileRecommendation;
}

/**
 * Resolves the model-tier SystemPromptProfileId alongside the auto-recommendation for the active
 * model (specs/compact-prompt-profiles-and-state-handoff.md, ledger row #3280).
 */
export function resolveRuntimeSystemPromptSelection(
  runtime: RuntimePromptProfileConfigCarrier,
  model: Model | undefined,
  options?: { readonly localEndpoint?: boolean; readonly parameterBillions?: number | null },
): ResolvedRuntimeSystemPromptSelection {
  const recommendation = recommendSystemPromptProfile({
    modelId: model ? String(model.modelId) : undefined,
    parameterBillions: options?.parameterBillions,
    contextWindowTokens: model?.properties?.contextWindow ?? null,
    localEndpoint: options?.localEndpoint,
  });
  const explicitTier = isSystemPromptProfileId(runtime.config.systemPromptProfile)
    ? runtime.config.systemPromptProfile
    : undefined;
  if (explicitTier) {
    return {
      profileId: explicitTier,
      coreProfile: toCorePromptProfile(explicitTier),
      explicit: true,
      recommendation,
    };
  }
  const coreProfile = resolveRuntimePromptProfile(runtime, model);
  if (coreProfile) {
    return {
      profileId: fromCorePromptProfile(coreProfile),
      coreProfile,
      explicit: true,
      recommendation,
    };
  }
  return {
    profileId: recommendation.profileId,
    coreProfile: recommendation.coreProfile,
    explicit: false,
    recommendation,
  };
}

/**
 * Projects exact startup-prompt token usage and percentage of the loaded model's context window
 * from the live ContextBuilder output and provider-visible tool contracts.
 */
export function projectRuntimeStartupPromptBudget(input: {
  readonly profileId: SystemPromptProfileId;
  readonly contextResult: Pick<ContextBuildResult, "totalTokens">;
  readonly tools: readonly Pick<ModelToolContract, "name" | "description" | "inputSchema">[];
  readonly contextWindowTokens: number | null | undefined;
  readonly measuredStartupTokens?: number;
}): SystemPromptBudgetProjection {
  const toolJson = JSON.stringify(
    input.tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    })),
  );
  return projectSystemPromptBudget({
    profileId: input.profileId,
    systemInstructionTokens: input.contextResult.totalTokens,
    toolSchemaTokens: input.tools.length > 0 ? estimateTokens(toolJson) : 0,
    measuredStartupTokens: input.measuredStartupTokens,
    contextWindowTokens: input.contextWindowTokens,
  });
}
