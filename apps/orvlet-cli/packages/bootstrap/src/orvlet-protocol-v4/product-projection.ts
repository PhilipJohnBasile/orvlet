import type { ConversationNormalizationDiagnostic } from "./event-normalizer.js";
import { ProductProjectionRowIndexesMethods } from "./product-projection-leaf-row-indexes.js";
import type {
  ContextWindowProjectionState,
  ConversationEditTarget,
  FileToolInputPreviewState,
  PendingSessionHookInvocation,
  TurnModelBaseline,
} from "./product-projection-leaf-types.js";
import { createInitialConversationSnapshot } from "./projection-state.js";
import type { SessionEvent } from "@orvlet/contracts";
import type {
  ConversationDelta,
  ConversationSnapshot,
  MutableConversationSnapshotAccumulator,
} from "@orvlet/shared/orvlet-protocol-v4";


export class ProductProjection extends ProductProjectionRowIndexesMethods {
  protected override snapshot: ConversationSnapshot;
  // reducer The internal rowId The need to be found with rows.window Sync; Cold recovery past every time find Scanning the full table
  // tool/turn The more the end is degraded, the more obvious rewind Only rebuilt.
  protected override rowIndexById = new Map<number, number>();
  protected override hydrationAccumulator: MutableConversationSnapshotAccumulator | null = null;
  protected override nextRowId = 1;
  protected override streamingTextRowId: number | null = null;
  protected override streamingReasoningRowId: number | null = null;
  // output-token Continue is the same product turn The request level restored within, should not be disclosed into the new original line.
  // There is only one satisfaction length/zero-tool/Visual proximity conditions text row, Any real boundaries are empty.
  protected override outputContinuationTextRowId: number | null = null;
  protected override toolRowIdByCallId = new Map<string, number>();
  // snapshot the authority; it is Set Only TurnComplete Lack of derivative index on the bottom of the end, avoiding each round of scanning of the full table.
  protected override openForegroundToolCallIds = new Set<string>();
  protected override fileToolInputPreviewByCallId = new Map<string, FileToolInputPreviewState>();
  protected override subagentRowIdByAgentId = new Map<string, number>();
  protected override hookRowIdByInvocationId = new Map<string, number>();
  // resume SessionStart no turnId; First to be kept CLI projection, Next is true user-intent
  // TurnStarted Distribution after arrival rowId/turnId. not to build session-hooks:* synthetic turn.
  protected override pendingSessionHookInvocations = new Map<string, PendingSessionHookInvocation>();
  // rewind after async Hook of terminal It may be late; keep invocation Cemetery to avoid removing old branches
  // Not to find the original row and being terminal-only Compatible route again append.
  protected override rewoundHookInvocationIds = new Set<string>();
  // Cold recovery transcript It may include old versions that are first published, and later sustained failure ghost child. store seed after
  // It must be continuously excluded, not covered only once snapshot; Otherwise the next unrelated event will be from history row Repair it.
  protected override invalidSubagentChildSessionIds = new Set<string>();
  // rowId → Authority messageId The side table. forkAssistant/editUserQuery Command to load rowId
  // Located but old fork/rewind operations using messageId (history target) — the bridge is translated by this table.
  // Not to enter row schema (I’m sorry, client rowId, messageId It is the server internal curve point, avoiding pollution of the freezing line structure).
  protected override messageIdByRowId = new Map<number, string>();
  // Continue Recycled rowId After that, move to the last point assistant message; previous partial messageId
  // You need to be the same row, of compact coverage, rewind And the whole round of the document facts are recovered.
  protected override outputContinuationRowIdByMessageId = new Map<string, number>();
  protected override entityIdByRowId = new Map<number, string>();
  // canonical command target Find a place only according to the stabil entity identity; rowId Only this time materialization of
  // transient lookup, refresh/replay The change will not change target identity.
  protected override editTargetByEntityId = new Map<string, ConversationEditTarget>();
  // Entities whose prompt can be edited now: the latest real prompt, and earlier real prompts of
  // finished turns while nothing runs (specs/conversation-actions.md, "Edit a sent prompt").
  protected override editableEntityIds = new Set<string>();
  protected override stableCompactCoverageBoundaryRowId: number | null = null;
  protected override turnHeaderRowIdByTurnId = new Map<string, number>();
  protected override compactMarkerRowIdByOperationId = new Map<string, number>();
  // goal verify boundary Identity = targetId_goalIteration
  // (verificationId only attempt alias — same iteration try to bring new verificationId,
  // The old accomplishment verificationId keying He grows the second marker).
  protected override goalVerifyMarkerRowIdByLifecycleKey = new Map<string, number>();
  // queue drain in the same runtimeTurn Cut out new
  // product turn. runtimeTurnId → current productTurnId Showing; Following events turnIdOf
  // to the latest productTurn. steer (guide)Not a row, the current row.
  protected override productTurnIdByRuntimeTurnId = new Map<string, string>();
  protected override runtimeTurnIdByProductTurnId = new Map<string, string>();
  protected override productTurnSplitOrdinalByRuntimeTurnId = new Map<string, number>();
  protected override currentProductTurnStartedAtMs: number | null = null;
  // Submission of the language side table: TurnSteerQueued The time according to the incident payload (or followupMode and the record,
  // drain Deciding to cut the wheel vs The account is made after the account is made.
  protected override deliveryByPendingInputId = new Map<string, "guide" | "queue">();
  protected override currentTurnId: string | null = null;
  // current runtime turn Is it by model-only TurnStarted established ( manual /compact,
  // goal continuation Waiting for maintenance turn). SessionStart The summary pending Not to be kept
  // turn For the goal, you have to wait for the next user-visible actual turn.
  protected override currentTurnStartedModelOnly = false;
  // contextWindow=null The time agreement does not disclose the partition and the already used quantity, but reducer Keep the latest context and the quantity,
  // so that registry Atoms rebuild at the time of recovery of known capacity usage, Not the error to zero.
  protected override contextWindowState: ContextWindowProjectionState = {
    maxTokens: null,
    touchedByEvent: false,
    usedTokens: 0,
  };
  // modelChange marker in the next turn “In the beginning” was created.
  // silentInitial Keep Normal Main The first round of silence; sourceLess expressed clearly ∅→X; known Save the last round
  // The actual use provider/model. thought Only with the base line record, not triggering model identity changes.
  protected override lastTurnModel: TurnModelBaseline = { kind: "silentInitial" };
  // Seed Guard: The incident (Authority Journal) has been touched config The blocks are no longer covered by seeds.
  protected override configModelTouchedByEvent = false;
  // previous ModelSelected No capacity to gather; independent guard permits runtime seed Complete the old journal
  // Furthermore, it is avoided that subsequent seeds cover the new event’s atoms have released the model capacity.
  protected override configThoughtLevelsTouchedByEvent = false;
  protected override configModeTouchedByEvent = false;
  protected override configAdvisorTouchedByEvent = false;
  protected override configTaskRoutingTouchedByEvent = false;
  protected override configTaskMemoryTouchedByEvent = false;
  protected override configFastModeTouchedByEvent = false;
  protected override configTurnBriefsTouchedByEvent = false;
  // assistant The number of non-operative flow rejected ( gateway according to this stale).
  protected override droppedContentStreamEventCount = 0;
  // period of reading legacy fallback must be observed; otherwise normalizer missing fields would still leave it visible but not addressable.
  protected override normalizationDiagnostics: ConversationNormalizationDiagnostic[] = [];

  constructor(sessionId: string, logEpoch: string) {
    super();
    this.snapshot = createInitialConversationSnapshot(sessionId, logEpoch);
  }

  override getSnapshot(): ConversationSnapshot {
    return this.snapshot;
  }

  /** assistant The number of rejected events (>0 = Projects may be missing, weighing hydration). */
  override getDroppedContentStreamEventCount(): number {
    return this.droppedContentStreamEventCount;
  }

  override getNormalizationDiagnostics(): readonly ConversationNormalizationDiagnostic[] {
    return this.normalizationDiagnostics;
  }

  /**
   * In the independent candidate projections, the accusation event, the test passed only after the atom submitted.
   *
   * projection More than logical frame assembly If you change the current instance, then wait again
   * Prevents snapshot sender from hanging permanently on encoding errors.
   * Separation snapshot and reducer The types of side-map; The current instance is completely unchanged when rejected, and the client can still
   * The last can be transmitted snapshot to recover.
   */
  applyEventAtomically(
    event: SessionEvent,
    accept: (snapshot: ConversationSnapshot) => boolean,
  ): ConversationDelta[] | null {
    const candidate = this.cloneProjection();
    const deltas = candidate.applyEvent(event);
    if (!accept(candidate.snapshot)) return null;
    this.adoptProjection(candidate);
    return deltas;
  }

  private cloneProjection(): ProductProjection {
    const clone = Object.create(ProductProjection.prototype) as ProductProjection;
    clone.snapshot = this.snapshot;
    clone.rowIndexById = new Map(this.rowIndexById);
    clone.hydrationAccumulator = null;
    clone.nextRowId = this.nextRowId;
    clone.streamingTextRowId = this.streamingTextRowId;
    clone.streamingReasoningRowId = this.streamingReasoningRowId;
    clone.outputContinuationTextRowId = this.outputContinuationTextRowId;
    clone.toolRowIdByCallId = new Map(this.toolRowIdByCallId);
    clone.openForegroundToolCallIds = new Set(this.openForegroundToolCallIds);
    clone.fileToolInputPreviewByCallId = new Map(
      [...this.fileToolInputPreviewByCallId].map(([toolCallId, state]) => [
        toolCallId,
        { ...state },
      ]),
    );
    clone.subagentRowIdByAgentId = new Map(this.subagentRowIdByAgentId);
    clone.hookRowIdByInvocationId = new Map(this.hookRowIdByInvocationId);
    clone.pendingSessionHookInvocations = new Map(
      [...this.pendingSessionHookInvocations].map(([invocationId, pending]) => [
        invocationId,
        {
          firstEvent: pending.firstEvent,
          content: {
            ...pending.content,
            executions: pending.content.executions.map((execution) => ({ ...execution })),
          },
        },
      ]),
    );
    clone.rewoundHookInvocationIds = new Set(this.rewoundHookInvocationIds);
    clone.invalidSubagentChildSessionIds = new Set(this.invalidSubagentChildSessionIds);
    clone.latestDuplicateSubagentRows = this.latestDuplicateSubagentRows;
    clone.reconcileSubagents = this.reconcileSubagents;
    clone.messageIdByRowId = new Map(this.messageIdByRowId);
    clone.outputContinuationRowIdByMessageId = new Map(this.outputContinuationRowIdByMessageId);
    clone.entityIdByRowId = new Map(this.entityIdByRowId);
    clone.editTargetByEntityId = new Map(this.editTargetByEntityId);
    clone.editableEntityIds = new Set(this.editableEntityIds);
    clone.stableCompactCoverageBoundaryRowId = this.stableCompactCoverageBoundaryRowId;
    clone.turnHeaderRowIdByTurnId = new Map(this.turnHeaderRowIdByTurnId);
    clone.privateShellTurnIds = new Set(this.privateShellTurnIds);
    clone.compactMarkerRowIdByOperationId = new Map(this.compactMarkerRowIdByOperationId);
    clone.goalVerifyMarkerRowIdByLifecycleKey = new Map(this.goalVerifyMarkerRowIdByLifecycleKey);
    clone.productTurnIdByRuntimeTurnId = new Map(this.productTurnIdByRuntimeTurnId);
    clone.runtimeTurnIdByProductTurnId = new Map(this.runtimeTurnIdByProductTurnId);
    clone.productTurnSplitOrdinalByRuntimeTurnId = new Map(
      this.productTurnSplitOrdinalByRuntimeTurnId,
    );
    clone.currentProductTurnStartedAtMs = this.currentProductTurnStartedAtMs;
    clone.deliveryByPendingInputId = new Map(this.deliveryByPendingInputId);
    clone.currentTurnId = this.currentTurnId;
    clone.currentTurnStartedModelOnly = this.currentTurnStartedModelOnly;
    clone.contextWindowState = { ...this.contextWindowState };
    clone.lastTurnModel = { ...this.lastTurnModel };
    clone.configModelTouchedByEvent = this.configModelTouchedByEvent;
    clone.configThoughtLevelsTouchedByEvent = this.configThoughtLevelsTouchedByEvent;
    clone.configModeTouchedByEvent = this.configModeTouchedByEvent;
    clone.configAdvisorTouchedByEvent = this.configAdvisorTouchedByEvent;
    clone.configTaskRoutingTouchedByEvent = this.configTaskRoutingTouchedByEvent;
    clone.configTaskMemoryTouchedByEvent = this.configTaskMemoryTouchedByEvent;
    clone.configFastModeTouchedByEvent = this.configFastModeTouchedByEvent;
    clone.configTurnBriefsTouchedByEvent = this.configTurnBriefsTouchedByEvent;
    clone.droppedContentStreamEventCount = this.droppedContentStreamEventCount;
    clone.normalizationDiagnostics = [...this.normalizationDiagnostics];
    return clone;
  }

  private adoptProjection(candidate: ProductProjection): void {
    this.snapshot = candidate.snapshot;
    this.rowIndexById = candidate.rowIndexById;
    this.hydrationAccumulator = null;
    this.nextRowId = candidate.nextRowId;
    this.streamingTextRowId = candidate.streamingTextRowId;
    this.streamingReasoningRowId = candidate.streamingReasoningRowId;
    this.outputContinuationTextRowId = candidate.outputContinuationTextRowId;
    this.toolRowIdByCallId = candidate.toolRowIdByCallId;
    this.openForegroundToolCallIds = candidate.openForegroundToolCallIds;
    this.fileToolInputPreviewByCallId = candidate.fileToolInputPreviewByCallId;
    this.subagentRowIdByAgentId = candidate.subagentRowIdByAgentId;
    this.hookRowIdByInvocationId = candidate.hookRowIdByInvocationId;
    this.pendingSessionHookInvocations = candidate.pendingSessionHookInvocations;
    this.rewoundHookInvocationIds = candidate.rewoundHookInvocationIds;
    this.invalidSubagentChildSessionIds = candidate.invalidSubagentChildSessionIds;
    this.latestDuplicateSubagentRows = candidate.latestDuplicateSubagentRows;
    this.reconcileSubagents = candidate.reconcileSubagents;
    this.messageIdByRowId = candidate.messageIdByRowId;
    this.outputContinuationRowIdByMessageId = candidate.outputContinuationRowIdByMessageId;
    this.entityIdByRowId = candidate.entityIdByRowId;
    this.editTargetByEntityId = candidate.editTargetByEntityId;
    this.editableEntityIds = candidate.editableEntityIds;
    this.stableCompactCoverageBoundaryRowId = candidate.stableCompactCoverageBoundaryRowId;
    this.turnHeaderRowIdByTurnId = candidate.turnHeaderRowIdByTurnId;
    this.privateShellTurnIds = candidate.privateShellTurnIds;
    this.compactMarkerRowIdByOperationId = candidate.compactMarkerRowIdByOperationId;
    this.goalVerifyMarkerRowIdByLifecycleKey = candidate.goalVerifyMarkerRowIdByLifecycleKey;
    this.productTurnIdByRuntimeTurnId = candidate.productTurnIdByRuntimeTurnId;
    this.runtimeTurnIdByProductTurnId = candidate.runtimeTurnIdByProductTurnId;
    this.productTurnSplitOrdinalByRuntimeTurnId = candidate.productTurnSplitOrdinalByRuntimeTurnId;
    this.currentProductTurnStartedAtMs = candidate.currentProductTurnStartedAtMs;
    this.deliveryByPendingInputId = candidate.deliveryByPendingInputId;
    this.currentTurnId = candidate.currentTurnId;
    this.currentTurnStartedModelOnly = candidate.currentTurnStartedModelOnly;
    this.contextWindowState = candidate.contextWindowState;
    this.lastTurnModel = candidate.lastTurnModel;
    this.configModelTouchedByEvent = candidate.configModelTouchedByEvent;
    this.configThoughtLevelsTouchedByEvent = candidate.configThoughtLevelsTouchedByEvent;
    this.configModeTouchedByEvent = candidate.configModeTouchedByEvent;
    this.configAdvisorTouchedByEvent = candidate.configAdvisorTouchedByEvent;
    this.configTaskRoutingTouchedByEvent = candidate.configTaskRoutingTouchedByEvent;
    this.configTaskMemoryTouchedByEvent = candidate.configTaskMemoryTouchedByEvent;
    this.configFastModeTouchedByEvent = candidate.configFastModeTouchedByEvent;
    this.configTurnBriefsTouchedByEvent = candidate.configTurnBriefsTouchedByEvent;
    this.droppedContentStreamEventCount = candidate.droppedContentStreamEventCount;
    this.normalizationDiagnostics = candidate.normalizationDiagnostics;
  }

  /** Product turns of private `!!command` messages; their rows are marked `privateShell`. */
  protected override privateShellTurnIds = new Set<string>();
}

export type { SessionConfigSeed } from "./product-projection-leaf-types.js";

export type { SessionUsageSeed } from "./product-projection-leaf-types.js";

export type { SessionSubagentsSeed } from "./product-projection-leaf-types.js";

export type { StableForkCandidate } from "./product-projection-leaf-types.js";

export type { StableForkCandidateResolution } from "./product-projection-leaf-types.js";

export type { ConversationEditTarget } from "./product-projection-leaf-types.js";

export type { ConversationRowTargetAction } from "./product-projection-leaf-types.js";

export type { ConversationRowTargetResolution } from "./product-projection-leaf-types.js";
