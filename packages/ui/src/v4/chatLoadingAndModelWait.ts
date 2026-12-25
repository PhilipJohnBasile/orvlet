// Chat-loading blockers and model-wait progress for SessionPane
// (extracted from SessionPane.tsx, row 3494). Pure: only reshapes
// the snapshot; no pane state is written.
import type { ActiveWorkSummary, PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import {
  hasChatLoadingBlockingActiveWork,
  hasChatLoadingBlockingInteraction,
} from "@/v4/chatLoadingVisibility.js";

export interface ChatLoadingAndModelWaitInput {
  snapshot: {
    pendingInteractions?: readonly PendingInteraction[];
    control: {
      activeWorks?: readonly ActiveWorkSummary[];
      modelWait?: {
        startedAt?: number;
        progress?: { processed?: number; total?: number };
      } | null;
    };
  } | null | undefined;
}

export function resolveChatLoadingAndModelWait({ snapshot }: ChatLoadingAndModelWaitInput) {
  const chatLoadingBlockedByInteraction = hasChatLoadingBlockingInteraction(
    snapshot?.pendingInteractions ?? [],
  );
  const chatLoadingBlockedByActiveWork = hasChatLoadingBlockingActiveWork(
    snapshot?.control.activeWorks ?? [],
  );
  // specs/provider-neutral-models.md "Waiting for the first token".
  const modelWaitStartedAt = snapshot?.control.modelWait?.startedAt;
  const modelWaitProcessed = snapshot?.control.modelWait?.progress?.processed;
  const modelWaitTotal = snapshot?.control.modelWait?.progress?.total;
  return {
    chatLoadingBlockedByInteraction,
    chatLoadingBlockedByActiveWork,
    modelWaitStartedAt,
    modelWaitProcessed,
    modelWaitTotal,
  };
}
