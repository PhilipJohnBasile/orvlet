import type { ConversationNormalizationDiagnostic } from "./event-normalizer.js";
import { ProductProjectionStateContract } from "./product-projection-leaf-state-contract.js";
import type {
  ConversationEditTarget,
  ConversationRowTargetAction,
  ConversationRowTargetResolution,
  SessionConfigSeed,
  SessionSubagentsSeed,
  SessionUsageSeed,
  StableForkCandidateResolution,
} from "./product-projection-leaf-types.js";
import type { SessionEvent } from "@orvlet/contracts";
import type {
  ConversationDelta,
  ConversationRowTarget,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionPublicMethodContract extends ProductProjectionStateContract {
  abstract getSnapshot(): ConversationSnapshot;

  abstract getDroppedContentStreamEventCount(): number;

  abstract getNormalizationDiagnostics(): readonly ConversationNormalizationDiagnostic[];

  abstract establishedStreamingAppend(event: SessionEvent): string | null;

  abstract seedConfig(seed: SessionConfigSeed): void;

  abstract seedInterruption(interruption: ConversationSnapshot["interruption"]): void;

  abstract seedImportSync(importSync: ConversationSnapshot["importSync"]): void;

  abstract seedSharedContextImport(
    source: ConversationSnapshot["sharedContextImport"] | null | undefined,
  ): void;

  abstract seedUsage(seed: SessionUsageSeed): void;

  abstract seedSubagents(seed: SessionSubagentsSeed): void;

  abstract getMessageIdForRow(rowId: number): string | null;

  abstract getEntityIdForRow(rowId: number): string | null;

  abstract resolveEditTarget(rowId: number): ConversationEditTarget | null;

  abstract resolveEditTargetByEntityId(entityId: string): ConversationEditTarget | null;

  abstract resolveRowActionTarget(
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ): ConversationRowTargetResolution;

  abstract getMessageIdsForTurnRow(rowId: number): string[];

  abstract getMessageIdsFromTurnRow(rowId: number): string[];

  abstract isLatestAssistantSegmentRow(rowId: number): boolean;

  abstract resolveStableForkCandidate(rowId: number): StableForkCandidateResolution;

  abstract isLatestRetryAssistantRow(rowId: number): boolean;

  abstract isLatestEditableUserRow(rowId: number): boolean;

  abstract getTurnIdForRow(rowId: number): string | null;

  abstract applyEvent(event: SessionEvent): ConversationDelta[];

  abstract beginHydrationReplay(): void;

  abstract applyHydrationEvent(event: SessionEvent): ConversationDelta[];

  abstract completeHydrationReplay(): ConversationDelta[];

  abstract getTurnRewindAnchor(rowId: number): string | null;
}
