import type { PromptProfile, PromptProfilePreference } from "@orvlet/shared/model-config";
import { isLocalNetworkProviderBaseUrl } from "./provider-response-timeout.js";

export type { PromptProfile, PromptProfilePreference } from "@orvlet/shared/model-config";

/**
 * The smallest context window that holds the full prompt: the full system prompt and tool schemas
 * measured about 41,000 tokens with Qwen3's tokenizer (row 1471 receipt), and the conversation and the
 * reply need room too. Smaller known windows use the compact prompt, even when Full was chosen.
 */
export const FULL_PROMPT_CONTEXT_WINDOW_MIN = 65_536;
/** Auto selects the compact prompt for context windows at or below this size. */
export const COMPACT_PROMPT_CONTEXT_WINDOW_MAX = FULL_PROMPT_CONTEXT_WINDOW_MIN - 1;
/** Auto selects the minimal prompt for context windows at or below this size (Apple's on-device model). */
export const MINIMAL_PROMPT_CONTEXT_WINDOW_MAX = 8_192;

/**
 * Resolves a model's prompt size preference to the profile its requests use
 * (specs/provider-neutral-models.md "Prompt size"). An explicit choice wins, except that Full falls
 * back to Auto's choice when the known context window is too small to hold it; auto picks the
 * compact prompt for endpoints on this Mac or the local network and for windows below 65,536 tokens,
 * and the minimal prompt for windows of 8,192 tokens or less, where the compact prompt would leave
 * too little room for the conversation and the reply.
 */
export function resolvePromptProfile(input: {
  readonly preference?: PromptProfilePreference | null;
  readonly baseUrl?: string | null;
  readonly contextWindow?: number | null;
}): PromptProfile {
  const contextWindow = input.contextWindow;
  if (input.preference === "compact") return "compact";
  // Full that cannot fit the known window would be refused before the first token; such a model
  // gets what Auto would choose for it instead.
  const fullFits = !(typeof contextWindow === "number" && contextWindow > 0 && contextWindow < FULL_PROMPT_CONTEXT_WINDOW_MIN);
  if (input.preference === "full" && fullFits) return "full";
  if (
    typeof contextWindow === "number" &&
    contextWindow > 0 &&
    contextWindow <= MINIMAL_PROMPT_CONTEXT_WINDOW_MAX
  ) {
    return "minimal";
  }
  if (isLocalNetworkProviderBaseUrl(input.baseUrl)) return "compact";
  if (
    typeof contextWindow === "number" &&
    contextWindow > 0 &&
    contextWindow <= COMPACT_PROMPT_CONTEXT_WINDOW_MAX
  ) {
    return "compact";
  }
  return "full";
}
