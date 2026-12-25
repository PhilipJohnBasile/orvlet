import { V4CapabilityUnsupportedError } from "./commands/handlers/interaction-background.js";
import { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import { toRuntimeTurnId } from "./v4-gateway-leaf-wire-helpers.js";
import { ConversationV4GatewayWorkflowReadsMethods } from "./v4-gateway-leaf-workflow-reads.js";
import {
  type BackgroundBashOutputResult,
  type ConversationRowTarget,
  type V4ConversationCheckpointFileStateResult,
  type V4ConversationCheckpointRestorePreviewResult,
  type V4ConversationCheckpointsResult,
  type V4ConversationFileChangesResult,
  type V4ConversationFileRewindPreviewResult,
  backgroundBashOutputResultSchema,
  v4BackgroundBashOutputParamsSchema,
  v4ConversationCheckpointFileStateParamsSchema,
  v4ConversationCheckpointFileStateResultSchema,
  v4ConversationCheckpointRestorePreviewParamsSchema,
  v4ConversationCheckpointRestorePreviewResultSchema,
  v4ConversationCheckpointsParamsSchema,
  v4ConversationCheckpointsResultSchema,
  v4ConversationFileChangesParamsSchema,
  v4ConversationFileRewindPreviewParamsSchema,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayHistoryQueriesMethods extends ConversationV4GatewayWorkflowReadsMethods {

  /**
   * dwf Two of journal The hosts read record the front.
   *
   * The two query all over app capacity to read journal, the host is sessionId find out record — history
   * session record Only by**Subscribe to**The route is activated. renderer I found the query effect Declaration is lease/Subscribe to
   * effect Before, and CLI A stringent request to send (`orvlet-protocol/transport.ts`, only session/stop
   * Must be handled before subscribing so that reopening a nonexistent session returns sessionNotFound immediately.
   * The tool card join Returning the whole block disappears, the card returns to compilation, is interrupted run There is no entrance.
   *
   * only dra record, **No**Building READY publisher: journal and conversation log No matter, read a page run
   * No need to project (the same judgment to see these two query I didn’t mean to atSeq/atLogEpoch). The language and attachmentBegin
   * the same letter;`ensureResumed` Flight on a single session, sharing the same with the joint subscription activation.
   *
   * The judgment must be subscribe The same one
   * `hasLiveConversation`, Not to see only `sessionExists`. dwf actor transcript is detached live
   * session — true runtime live in run service the host does not intend record; embedded SessionPane the discovery
   * Question with me actor id The old judgment is against one**is running**The Second Division (The Second Division)
   * runtime: It adds to the same event log SessionResumed, discard pending steer, Recovered resume hooks,
   * Duplicate writes would distort sequence numbers, corrupting transcript ordering (manifesting as UI freezing on "Worked for xx seconds").
   */
  protected override async ensureHostRecordForJournalRead(sessionId: string): Promise<void> {
    if (this.hasLiveConversation(sessionId)) return;
    await this.coldResume.ensureResumed(sessionId);
  }

  override async fileChanges(rawParams: unknown): Promise<V4ConversationFileChangesResult> {
    const params = v4ConversationFileChangesParamsSchema.parse(rawParams);
    if (!this.host.getConversationFileChanges) {
      throw new Error("fault.fileChanges.unsupported");
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.hasLiveConversation(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const resolution = this.resolveQueryRowTarget(publisher, params, "fileChanges");
    const messageIds = resolution.messageIds ?? [];
    const targetTurnId = toRuntimeTurnId(resolution.row.turnId);
    return this.host.getConversationFileChanges(
      params.sessionId,
      params.target.rowId,
      messageIds,
      targetTurnId,
    );
  }

  override async backgroundBashOutput(rawParams: unknown): Promise<BackgroundBashOutputResult> {
    const { sessionId, workId } = v4BackgroundBashOutputParamsSchema.parse(rawParams);
    // Not observed hydrate/Resume cold session; tasks from existing runtime and authorized.
    if (!this.host.readBackgroundBashOutput) return { kind: "unsupported", workId };
    return backgroundBashOutputResultSchema.parse(
      await this.host.readBackgroundBashOutput(sessionId, workId),
    );
  }

  override async fileRewindPreview(rawParams: unknown): Promise<V4ConversationFileRewindPreviewResult> {
    const params = v4ConversationFileRewindPreviewParamsSchema.parse(rawParams);
    if (!this.host.previewConversationFileRewind) {
      throw new Error("fault.fileRewindPreview.unsupported");
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.host.sessionExists(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const resolution = this.resolveQueryRowTarget(publisher, params, "fileRewindPreview");
    const messageIds = resolution.messageIds ?? [];
    const targetTurnId = toRuntimeTurnId(resolution.row.turnId);
    return this.host.previewConversationFileRewind(
      params.sessionId,
      params.target.rowId,
      messageIds,
      targetTurnId,
    );
  }

  /** Checkpoint tree list (read-only). Cold tasks are resumed like the other conversation reads. */
  override async checkpoints(rawParams: unknown): Promise<V4ConversationCheckpointsResult> {
    const params = v4ConversationCheckpointsParamsSchema.parse(rawParams);
    if (!this.host.listConversationCheckpoints) {
      throw new V4CapabilityUnsupportedError("listConversationCheckpoints", params.sessionId);
    }
    if (!this.host.sessionExists(params.sessionId)) {
      await this.coldResume.ensureResumed(params.sessionId);
    }
    return v4ConversationCheckpointsResultSchema.parse(
      await this.host.listConversationCheckpoints(params.sessionId),
    );
  }

  /** Restore preview (read-only). The command re-plans; this result is never trusted as the plan. */
  override async checkpointRestorePreview(
    rawParams: unknown,
  ): Promise<V4ConversationCheckpointRestorePreviewResult> {
    const params = v4ConversationCheckpointRestorePreviewParamsSchema.parse(rawParams);
    if (!this.host.previewCheckpointRestore) {
      throw new V4CapabilityUnsupportedError("previewCheckpointRestore", params.sessionId);
    }
    if (!this.host.sessionExists(params.sessionId)) {
      await this.coldResume.ensureResumed(params.sessionId);
    }
    const preview = await this.host.previewCheckpointRestore(
      params.sessionId,
      params.checkpointId,
    );
    if (!preview) throw new Error("fault.checkpoint.notFound");
    return v4ConversationCheckpointRestorePreviewResultSchema.parse(preview);
  }

  /** Row 3408: file state at a checkpoint (read-only; specs/trajectory-time-travel-row3408.md). */
  override async checkpointFileState(
    rawParams: unknown,
  ): Promise<V4ConversationCheckpointFileStateResult> {
    const params = v4ConversationCheckpointFileStateParamsSchema.parse(rawParams);
    if (!this.host.readCheckpointFileState) {
      throw new V4CapabilityUnsupportedError("readCheckpointFileState", params.sessionId);
    }
    if (!this.host.sessionExists(params.sessionId)) {
      await this.coldResume.ensureResumed(params.sessionId);
    }
    const state = await this.host.readCheckpointFileState(params.sessionId, params.checkpointId);
    if (!state) throw new Error("fault.checkpoint.notFound");
    return v4ConversationCheckpointFileStateResultSchema.parse(state);
  }

  /**
   * Rebuilds a conversation projection from the transcript after a checkpoint restore changed the
   * active branch (rows can come back on redo, which the live cut path cannot express).
   */
  override async rebuildConversationProjection(sessionId: string): Promise<void> {
    if (!this.publishers.has(sessionId)) return;
    await this.hydrationInFlight.get(sessionId);
    this.hydratedSessions.delete(sessionId);
    await this.hydratePublisher(sessionId, undefined, true);
  }

  protected override resolveQueryRowTarget(
    publisher: ConversationTopicPublisher,
    params: {
      target: ConversationRowTarget;
      baseRevision: number;
      baseLogEpoch: string;
    },
    action: "fileChanges" | "fileRewindPreview",
  ): Extract<ReturnType<ConversationTopicPublisher["resolveRowActionTarget"]>, { ok: true }> {
    const snapshot = publisher.getSnapshot();
    if (params.baseLogEpoch !== snapshot.logEpoch) throw new Error("proto.staleLogEpoch");
    if (params.baseRevision !== snapshot.revision) throw new Error("proto.staleRevision");
    const resolution = publisher.resolveRowActionTarget(params.target, action);
    if (!resolution.ok) throw new Error(resolution.reasonCode);
    return resolution;
  }
}
