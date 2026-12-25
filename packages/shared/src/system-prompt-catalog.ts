// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Core identifiers, catalog metadata, and model-tier auto-recommendation for system-prompt
 * profiles (specs/compact-prompt-profiles-and-state-handoff.md, ledger row #3280).
 *
 * Pure leaf module: zero imports from compiler or higher layers (acyclic DAG).
 */
import { z } from "zod";
import type { PromptProfile } from "./model-config.js";

export const SYSTEM_PROMPT_PROFILE_IDS = [
  "frontier-full",
  "local-compact-mid",
  "local-minimal",
] as const;

export const systemPromptProfileIdSchema = z.enum(SYSTEM_PROMPT_PROFILE_IDS);
export type SystemPromptProfileId = z.infer<typeof systemPromptProfileIdSchema>;

export function isSystemPromptProfileId(value: unknown): value is SystemPromptProfileId {
  return (
    typeof value === "string" && (SYSTEM_PROMPT_PROFILE_IDS as readonly string[]).includes(value)
  );
}

export interface SystemPromptProfileDescriptor {
  readonly id: SystemPromptProfileId;
  readonly coreProfile: PromptProfile;
  readonly label: string;
  readonly shortLabel: string;
  readonly targetParameterTier: string;
  readonly description: string;
  readonly targetStartupTokenBudget: number;
  readonly recommendedMaxStartupRatio: number;
  readonly includesFullToolScaffolding: boolean;
  readonly includesExamplesAndElaboration: boolean;
  readonly preservesSafetyAndApprovalInvariants: true;
}

export const SYSTEM_PROMPT_PROFILE_CATALOG: readonly SystemPromptProfileDescriptor[] = [
  {
    id: "frontier-full",
    coreProfile: "full",
    label: "Frontier full",
    shortLabel: "Frontier full",
    targetParameterTier: "Cloud frontier / >35B",
    description:
      "Complete agent instructions, multi-turn workflow guidance, examples, and full tool schemas for large context windows.",
    targetStartupTokenBudget: 16_000,
    recommendedMaxStartupRatio: 0.25,
    includesFullToolScaffolding: true,
    includesExamplesAndElaboration: true,
    preservesSafetyAndApprovalInvariants: true,
  },
  {
    id: "local-compact-mid",
    coreProfile: "compact",
    label: "Local compact (14B–35B)",
    shortLabel: "Local compact (14B–35B)",
    targetParameterTier: "14B–35B local models",
    description:
      "Condensed rules and hand-sized tool schemas that keep safety and approval invariants while preserving headroom on local windows.",
    targetStartupTokenBudget: 8_400,
    recommendedMaxStartupRatio: 0.25,
    includesFullToolScaffolding: false,
    includesExamplesAndElaboration: false,
    preservesSafetyAndApprovalInvariants: true,
  },
  {
    id: "local-minimal",
    coreProfile: "minimal",
    label: "Local minimal (≤12B)",
    shortLabel: "Local minimal (≤12B)",
    targetParameterTier: "≤12B local models / ≤8K context",
    description:
      "Tight imperative rules and core file/shell tools only, preserving all mandatory safety and approval checks for small local models.",
    targetStartupTokenBudget: 3_000,
    recommendedMaxStartupRatio: 0.35,
    includesFullToolScaffolding: false,
    includesExamplesAndElaboration: false,
    preservesSafetyAndApprovalInvariants: true,
  },
] as const;

export function getSystemPromptProfileDescriptor(
  id: SystemPromptProfileId,
): SystemPromptProfileDescriptor {
  return (
    SYSTEM_PROMPT_PROFILE_CATALOG.find((entry) => entry.id === id) ??
    SYSTEM_PROMPT_PROFILE_CATALOG[0]!
  );
}

/** Maps a model-tier system prompt profile id to the core runtime's PromptProfile. */
export function toCorePromptProfile(id: SystemPromptProfileId): PromptProfile {
  switch (id) {
    case "frontier-full":
      return "full";
    case "local-compact-mid":
      return "compact";
    case "local-minimal":
      return "minimal";
  }
}

/** Maps a core runtime PromptProfile back to its canonical model-tier SystemPromptProfileId. */
export function fromCorePromptProfile(profile: PromptProfile | undefined): SystemPromptProfileId {
  switch (profile) {
    case "minimal":
      return "local-minimal";
    case "compact":
      return "local-compact-mid";
    case "full":
    case undefined:
      return "frontier-full";
  }
}

export const SMALL_LOCAL_PARAM_MAX_BILLIONS = 12;
export const MID_LOCAL_PARAM_MAX_BILLIONS = 35;
export const MINIMAL_CONTEXT_WINDOW_MAX_TOKENS = 8_192;
export const COMPACT_CONTEXT_WINDOW_MAX_TOKENS = 32_768;

/**
 * Extracts a parameter count in billions from a model identifier when present (for example
 * `qwen3:8b` -> 8, `gemma-4-27b-it` -> 27, `llama-3.2-3.2b` -> 3.2, `mixtral-8x7b` -> 56).
 */
export function extractModelParameterBillions(modelId: string | undefined): number | null {
  if (!modelId) return null;
  const moeMatch = /(?:^|[^a-z0-9.])(\d+)x(\d+(?:\.\d+)?)b(?![a-z0-9])/iu.exec(modelId);
  if (moeMatch) {
    const total = Number(moeMatch[1]) * Number(moeMatch[2]);
    if (Number.isFinite(total) && total > 0 && total <= 2_000) return total;
  }
  const denseMatch = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/iu.exec(modelId);
  if (denseMatch) {
    const value = Number(denseMatch[1]);
    if (Number.isFinite(value) && value > 0 && value <= 2_000) return value;
  }
  return null;
}

export interface SystemPromptProfileRecommendationInput {
  readonly modelId?: string;
  readonly parameterBillions?: number | null;
  readonly contextWindowTokens?: number | null;
  readonly localEndpoint?: boolean;
}

export interface SystemPromptProfileRecommendation {
  readonly profileId: SystemPromptProfileId;
  readonly coreProfile: PromptProfile;
  readonly reason: string;
  readonly detectedParameterBillions: number | null;
}

/** Auto-recommends a system-prompt profile from model parameter tier and loaded context length. */
export function recommendSystemPromptProfile(
  input: SystemPromptProfileRecommendationInput,
): SystemPromptProfileRecommendation {
  const detectedParameterBillions =
    typeof input.parameterBillions === "number" &&
    Number.isFinite(input.parameterBillions) &&
    input.parameterBillions > 0
      ? input.parameterBillions
      : extractModelParameterBillions(input.modelId);
  const contextWindow =
    typeof input.contextWindowTokens === "number" &&
    Number.isFinite(input.contextWindowTokens) &&
    input.contextWindowTokens > 0
      ? input.contextWindowTokens
      : null;

  if (contextWindow !== null && contextWindow <= MINIMAL_CONTEXT_WINDOW_MAX_TOKENS) {
    return {
      profileId: "local-minimal",
      coreProfile: "minimal",
      reason: `Loaded context window (${contextWindow.toLocaleString("en-US")} tokens) is at or below 8,192 tokens.`,
      detectedParameterBillions,
    };
  }
  if (
    detectedParameterBillions !== null &&
    detectedParameterBillions <= SMALL_LOCAL_PARAM_MAX_BILLIONS
  ) {
    return {
      profileId: "local-minimal",
      coreProfile: "minimal",
      reason: `Detected ≤12B model tier (${detectedParameterBillions}B parameters).`,
      detectedParameterBillions,
    };
  }
  if (
    detectedParameterBillions !== null &&
    detectedParameterBillions <= MID_LOCAL_PARAM_MAX_BILLIONS
  ) {
    return {
      profileId: "local-compact-mid",
      coreProfile: "compact",
      reason: `Detected 14B–35B local model tier (${detectedParameterBillions}B parameters).`,
      detectedParameterBillions,
    };
  }
  if (
    input.localEndpoint === true ||
    (contextWindow !== null && contextWindow <= COMPACT_CONTEXT_WINDOW_MAX_TOKENS)
  ) {
    return {
      profileId: "local-compact-mid",
      coreProfile: "compact",
      reason: input.localEndpoint
        ? "Local inference endpoint defaults to compact startup scaffolding."
        : `Context window (${contextWindow!.toLocaleString("en-US")} tokens) fits compact startup scaffolding best.`,
      detectedParameterBillions,
    };
  }
  return {
    profileId: "frontier-full",
    coreProfile: "full",
    reason: "Frontier or >35B model with large context window.",
    detectedParameterBillions,
  };
}
