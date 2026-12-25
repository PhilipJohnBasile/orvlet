// Which seed a fork child starts from (specs/forked-subagents.md "Opt-in" and "1."), and the seed's
// share of a fork child's first-step input estimate ("5.").
import type { ModelInputMessage } from "@orvlet/contracts";
import type { AgentProfile } from "../../subagent/profile.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { FORK_WITHOUT_PARENT_NOTE, forkSeedTokens, type ForkPrefix } from "../fork-prefix.js";
import { buildProviderUsageTokenOverride } from "./compact-token-override.js";
import { promptCacheScopeFor } from "./prompt-cache-scope.js";

export interface ForkSeedDecision {
  forkPrefix?: ForkPrefix;
  /** Prepended to the child's first message when a fork profile starts without the seed. */
  note?: string;
}

export function resolveForkSeed(
  runtime: Pick<AgentRuntimeInternal, "config" | "forkStepSnapshot" | "logger" | "promptCacheGeneration" | "sessionId">,
  input: {
    profile: Pick<AgentProfile, "fork" | "source" | "name">;
    resumeFromStore?: boolean;
    parentToolCallId?: string;
    childSelection: { providerId: unknown; modelId: unknown };
  },
): ForkSeedDecision {
  if (input.profile.fork !== true || input.resumeFromStore === true) return {};
  const log = (event: string, message: string) =>
    runtime.logger?.info(message, { event, module: "core.runtime.fork", agentType: input.profile.name });
  // A repository's `fork: true` needs the user's folder trust.
  if (input.profile.source === "project" && runtime.config.forkProjectProfilesAllowed !== true) {
    log("subagent.fork.project_untrusted", "Project fork profile ignored: the folder is not explicitly trusted");
    return {};
  }
  const snapshot = runtime.forkStepSnapshot;
  if (!snapshot || !input.parentToolCallId || !snapshot.toolCallIds.has(input.parentToolCallId)) {
    log("subagent.fork.no_parent_request", "Fork profile started without the parent request that made the call");
    return { note: FORK_WITHOUT_PARENT_NOTE };
  }
  if (
    snapshot.providerId !== String(input.childSelection.providerId) ||
    snapshot.modelId !== String(input.childSelection.modelId)
  ) {
    // Another model would get the whole conversation and gain nothing from the parent's cache.
    log("subagent.fork.model_mismatch", "Fork profile runs on another model; it starts without the parent's conversation");
    return { note: FORK_WITHOUT_PARENT_NOTE };
  }
  return {
    forkPrefix: {
      snapshot,
      promptCacheScope: promptCacheScopeFor(String(runtime.sessionId), runtime.promptCacheGeneration),
    },
  };
}

/** Seed tokens a fork child's first-step output limit must leave room for (0 once it has usage). */
export function forkSeedInputTokens(
  runtime: Pick<AgentRuntimeInternal, "config" | "forkPrefixDropped">,
  messages: ModelInputMessage[],
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[] | undefined,
): number {
  const prefix = runtime.config.forkPrefix;
  if (!prefix || runtime.forkPrefixDropped === true) return 0;
  if (buildProviderUsageTokenOverride(messages, sourceEntries ?? [])) return 0;
  return forkSeedTokens(prefix.snapshot);
}
