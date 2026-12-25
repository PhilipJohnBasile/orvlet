import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { Model } from "../deps.js";
import type { AgentRuntimeConfig } from "../types.js";
import { withoutToolAdditionEntries } from "./tool-additions.js";
import {
  buildProviderRequestMessages,
  type ProviderRequestMessageProjectionResult,
} from "./provider-request-messages.js";

export function buildRuntimeProviderRequestMessages(
  runtime: { readonly config: Pick<AgentRuntimeConfig, "midConversationSystem"> },
  input: {
    entries: readonly RuntimeMessageEntry[];
    applyCacheControl?: boolean;
    model: Model;
  },
): ProviderRequestMessageProjectionResult {
  const useMidConversationSystem =
    runtime.config.midConversationSystem?.mode === "force" ||
    input.model.properties.supportsMidConversationSystem;
  return buildProviderRequestMessages({
    ...input,
    // Tool-addition entries reach only models that take them (specs/anthropic-5x-compatibility.md).
    entries: input.model.deferredToolActivation === true ? input.entries : withoutToolAdditionEntries(input.entries),
    dropReasoningOnlyOrBlankAssistants: input.model.dropReasoningOnlyOrBlankAssistants === true,
    targetProviderId: input.model.providerId,
    useMidConversationSystem,
  });
}
