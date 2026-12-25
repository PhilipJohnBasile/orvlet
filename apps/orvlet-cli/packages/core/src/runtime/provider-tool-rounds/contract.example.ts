/**
 * Example usage of `provider-tool-rounds`: convert a server-executed built-in tool round into
 * replayable assistant + tool history entries.
 */
import type { ModelToolCall } from "@orvlet/contracts";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import {
  createProviderToolRoundEntries,
  providerToolOutputText,
  type ProviderToolRound,
} from "./contract.js";

/** One round = preceding text/reasoning + server tool call + result -> assistant + tool entries. */
export function exampleReplayProviderToolRound(
  toolCall: ModelToolCall,
  assistantMessageId: string,
): RuntimeMessageEntry[] {
  const round: ProviderToolRound = {
    messageId: assistantMessageId,
    reasoning: [],
    text: "Inspecting the uploaded image with the built-in analysis tool.",
    toolCall,
    result: {
      output: providerToolOutputText([{ type: "text", text: "Order Console" }]),
      isError: false,
    },
  };
  return createProviderToolRoundEntries([round]);
}
