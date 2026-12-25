/**
 * Public entrypoint for server-executed provider built-in tool rounds
 * (specs/custom-model-catalog.md).
 * Stream splitting and card lifecycle run in `model-stream-request.ts`; live replay entries are
 * committed via `commitAssistantWithProviderToolRounds` and `buildCancelledSnapshotHistoryEntries`;
 * cold-resume hydration identifies round boundaries via `isProviderExecutedToolPartMetadata`.
 */
export {
  PROVIDER_EXECUTED_TOOL_PART_METADATA_KEY,
  createProviderToolRoundEntries,
  hasProviderToolRoundContent,
  isProviderExecutedToolPartMetadata,
  orderedAssistantHistoryBlocks,
  providerToolOutputText,
  providerToolRoundsCompactGroupKey,
} from "./rounds.js";
export { withCompactGroupKey } from "../../agent/message-history.js";
export type { ProviderToolRound } from "./rounds.js";
export {
  PROVIDER_TOOL_INTERRUPTED_RESULT,
  createProviderToolStreamTracker,
  finishProviderToolCard,
  persistProviderToolRoundContent,
  settleUnfinishedProviderToolCards,
  startProviderToolCard,
  type ProviderToolCardContext,
  type ProviderToolStreamTracker,
} from "./cards.js";
export {
  buildCancelledSnapshotHistoryEntries,
  commitAssistantWithProviderToolRounds,
} from "./commit.js";
