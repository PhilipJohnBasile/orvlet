import type { ConversationNormalizationDiagnostic } from "./event-normalizer.js";
import type {
  ContextWindowProjectionState,
  ConversationEditTarget,
  FileToolInputPreviewState,
  PendingSessionHookInvocation,
  TurnModelBaseline,
} from "./product-projection-leaf-types.js";
import type { ConversationSnapshot, MutableConversationSnapshotAccumulator } from "@orvlet/shared/orvlet-protocol-v4";

export abstract class ProductProjectionStateContract {
  protected abstract snapshot: ConversationSnapshot;
  protected abstract rowIndexById: Map<number, number>;
  protected abstract hydrationAccumulator: MutableConversationSnapshotAccumulator | null;
  protected abstract nextRowId: number;
  protected abstract streamingTextRowId: number | null;
  protected abstract streamingReasoningRowId: number | null;
  protected abstract outputContinuationTextRowId: number | null;
  protected abstract toolRowIdByCallId: Map<string, number>;
  protected abstract openForegroundToolCallIds: Set<string>;
  protected abstract fileToolInputPreviewByCallId: Map<string, FileToolInputPreviewState>;
  protected abstract subagentRowIdByAgentId: Map<string, number>;
  protected abstract hookRowIdByInvocationId: Map<string, number>;
  protected abstract pendingSessionHookInvocations: Map<string, PendingSessionHookInvocation>;
  protected abstract rewoundHookInvocationIds: Set<string>;
  protected abstract invalidSubagentChildSessionIds: Set<string>;
  protected abstract latestDuplicateSubagentRows: ReadonlyMap<string, number>;
  protected abstract reconcileSubagents: boolean;
  protected abstract messageIdByRowId: Map<number, string>;
  protected abstract outputContinuationRowIdByMessageId: Map<string, number>;
  protected abstract entityIdByRowId: Map<number, string>;
  protected abstract editTargetByEntityId: Map<string, ConversationEditTarget>;
  protected abstract editableEntityIds: Set<string>;
  protected abstract stableCompactCoverageBoundaryRowId: number | null;
  protected abstract turnHeaderRowIdByTurnId: Map<string, number>;
  protected abstract compactMarkerRowIdByOperationId: Map<string, number>;
  protected abstract goalVerifyMarkerRowIdByLifecycleKey: Map<string, number>;
  protected abstract productTurnIdByRuntimeTurnId: Map<string, string>;
  protected abstract runtimeTurnIdByProductTurnId: Map<string, string>;
  protected abstract productTurnSplitOrdinalByRuntimeTurnId: Map<string, number>;
  protected abstract currentProductTurnStartedAtMs: number | null;
  protected abstract deliveryByPendingInputId: Map<string, "guide" | "queue">;
  protected abstract currentTurnId: string | null;
  protected abstract currentTurnStartedModelOnly: boolean;
  protected abstract contextWindowState: ContextWindowProjectionState;
  protected abstract lastTurnModel: TurnModelBaseline;
  protected abstract configModelTouchedByEvent: boolean;
  protected abstract configThoughtLevelsTouchedByEvent: boolean;
  protected abstract configModeTouchedByEvent: boolean;
  protected abstract configAdvisorTouchedByEvent: boolean;
  protected abstract configTaskRoutingTouchedByEvent: boolean;
  protected abstract configTaskMemoryTouchedByEvent: boolean;
  protected abstract configFastModeTouchedByEvent: boolean;
  protected abstract configTurnBriefsTouchedByEvent: boolean;
  protected abstract droppedContentStreamEventCount: number;
  protected abstract normalizationDiagnostics: ConversationNormalizationDiagnostic[];
  protected abstract privateShellTurnIds: Set<string>;
}
