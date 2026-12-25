// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Public entrypoint for model-tier compact agent system-prompt profiles, compiler, safety
 * invariant verification, and startup-prompt context budget projection
 * (specs/compact-prompt-profiles-and-state-handoff.md, ledger row #3280).
 */
export {
  COMPACT_CONTEXT_WINDOW_MAX_TOKENS,
  MID_LOCAL_PARAM_MAX_BILLIONS,
  MINIMAL_CONTEXT_WINDOW_MAX_TOKENS,
  SMALL_LOCAL_PARAM_MAX_BILLIONS,
  SYSTEM_PROMPT_PROFILE_CATALOG,
  SYSTEM_PROMPT_PROFILE_IDS,
  extractModelParameterBillions,
  fromCorePromptProfile,
  getSystemPromptProfileDescriptor,
  isSystemPromptProfileId,
  recommendSystemPromptProfile,
  systemPromptProfileIdSchema,
  toCorePromptProfile,
  type SystemPromptProfileDescriptor,
  type SystemPromptProfileId,
  type SystemPromptProfileRecommendation,
  type SystemPromptProfileRecommendationInput,
} from "./system-prompt-catalog.js";

export {
  MANDATORY_SYSTEM_PROMPT_INVARIANTS,
  compileSystemPromptForProfile,
  estimateSystemPromptTokens,
  projectSystemPromptBudget,
  verifyMandatorySafetyInvariants,
  type CompileSystemPromptInput,
  type CompiledSystemPromptResult,
  type MandatoryInvariantId,
  type MandatoryInvariantSpec,
  type ProjectSystemPromptBudgetInput,
  type PromptToolSummaryInput,
  type SystemPromptBudgetProjection,
  type SystemPromptBudgetStatus,
} from "./system-prompt-compiler.js";
