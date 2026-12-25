import { projectTaskShareHistory, TASK_SHARE_ATTACHMENT_PAGE_SIZE } from "@orvlet/shared/task-share-history";
import { resolveStoredTaskShareRow } from "./task-share-stored-references.js";
import { V4CapabilityUnsupportedError } from "./commands/handlers/interaction-background.js";
import { ConversationV4GatewayConversationSubscriptionsMethods } from "./v4-gateway-leaf-conversation-subscriptions.js";
import {
  repairBoundaryQuerySchema,
  repairBoundaryResultSchema,
  repairHistoryQuerySchema,
  repairHistoryResultSchema,
} from "@orvlet/shared";
import {
  type V4ConversationPlansResult,
  type V4ConversationRowsRangeResult,
  type V4ConversationWorkflowRunEventsResult,
  type V4ConversationWorkflowRunsResult,
  v4ConversationPlansParamsSchema,
  v4ConversationRowsRangeParamsSchema,
  v4ConversationWorkflowRunEventsParamsSchema,
  v4ConversationWorkflowRunEventsResultSchema,
  v4ConversationWorkflowRunsParamsSchema,
  v4ConversationWorkflowRunsResultSchema,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayJournalReadsMethods extends ConversationV4GatewayConversationSubscriptionsMethods {

  /**
   * v4/conversation/rowsRange: by beforeRowId Take a window upward
   * History line. Read-only query, no subscription; data source = the session project full-line — cold session (reboot immediately after opening)
   * History of Reproduction and subscribe The same cold recovery + hydration The pipeline first builds the projection.
   */
  override async rowsRange(rawParams: unknown): Promise<V4ConversationRowsRangeResult> {
    const params = v4ConversationRowsRangeParamsSchema.parse(rawParams);
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.hasLiveConversation(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    if (params.sharePage && (this.disposed || this.publishers.get(params.sessionId) !== publisher)) {
      throw new Error("Task changed or sharing session is no longer active.");
    }
    const result = publisher.getRowsRange(
      {
        ...(params.beforeRowId !== undefined ? { beforeRowId: params.beforeRowId } : {}),
        limit: params.limit,
        ...(params.sharePage ? { sharePage: params.sharePage } : {}),
      },
      // clientMode Deciding line visibility filter archive: desktop continuous (The default)/ Cut line recovery replayable.
      params.clientMode === "desktop-continuous" ? "continuous" : "replayable",
    );
    const cursor = result.sharePage?.cursor;
    if (!params.sharePage || !cursor || !this.host.resolveSessionStoredAttachmentReferences) return result;
    const snapshot = publisher.getSnapshot();
    const row = snapshot.rows.window.find((candidate) => candidate.rowId === cursor.rowId);
    if (row?.kind !== "userInput" || !row.entityId) return result;
    const indices = Array.from({ length: Math.min(TASK_SHARE_ATTACHMENT_PAGE_SIZE,
      Math.max(0, (row.attachments?.length ?? 0) - cursor.attachmentOffset)) }, (_, offset) => cursor.attachmentOffset + offset);
    if (!indices.length) return result;
    const stored = await resolveStoredTaskShareRow(this.host, publisher, params.sessionId, row, indices);
    if (this.disposed || this.publishers.get(params.sessionId) !== publisher) {
      throw new Error("Task changed or sharing session is no longer active.");
    }
    // Re-run the original cursor check after the owner await: epoch, revision and streamed sequence.
    publisher.getRowsRange({ limit: params.limit, sharePage: { cursor } });
    const sharePage = projectTaskShareHistory({ ...snapshot, rows: { ...snapshot.rows,
      window: snapshot.rows.window.map((candidate) => candidate === row ? stored.row : candidate) } }, result.atLogEpoch, cursor, stored.resolved);
    const shareAttachmentTargets = sharePage.attachments.flatMap((attachment) => {
      if (attachment.available === false) return [];
      const attachmentIndex = Number(attachment.id.split("-").at(-1));
      const storedAttachment = stored.row.attachments?.[attachmentIndex];
      const ref = storedAttachment?.previewRef ?? storedAttachment?.ref;
      return ref ? [{ id: attachment.id, ref, attachmentIndex,
        target: { rowId: row.rowId, entityId: row.entityId! } }] : [];
    });
    return { ...result, sharePage, shareAttachmentTargets };

  }

  /** Complete Effective projection The Final Planning Catalog; Cold Session Repeat Subscription hydration. */
  override async plans(rawParams: unknown): Promise<V4ConversationPlansResult> {
    const params = v4ConversationPlansParamsSchema.parse(rawParams);
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.hasLiveConversation(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    return publisher.getPlans();
  }

  /**
   * workflow run Read the page of the event log ( cursor = journal sequence).
   *
   * and rows/range, plans same family: read-only, in a state of inactivity, extended security **not** v4 command —
   * Command ACK results form a closed "mutation result" union; read-only events are separate.
   *
   * `hasMore` “Filled” limit"Read more one to confirm the latter, more than renderer rely on"This page is full"
   * The assumption is more reliable (not twice a page empty when it is finished).
   */
  override async workflowRunEvents(rawParams: unknown): Promise<V4ConversationWorkflowRunEventsResult> {
    const params = v4ConversationWorkflowRunEventsParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRunEvents) {
      throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunEvents", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const limit = params.limit;
    const events = await this.host.listDynamicWorkflowRunEvents(params.sessionId, {
      runId: params.runId,
      ...(params.afterSequence === undefined ? {} : { afterSequence: params.afterSequence }),
      // Take one for judgment hasMore; It does not enter the results page.
      ...(limit === undefined ? {} : { limit: limit + 1 }),
    });
    const hasMore = limit !== undefined && events.length > limit;
    return v4ConversationWorkflowRunEventsResultSchema.parse({
      events: hasMore ? events.slice(0, limit) : events,
      hasMore,
    });
  }

  /**
   * dwf run The Tape query. and
   * workflowRunEvents Same family: read-only, in a state of emergency, overtime and safe. limit Lack of district and district CLI Side of
   * (run service), It is only communicated;`resumable` by CLI by resume The same word of the door is good.
   */
  override getRepairLogEpoch(sessionId: string): string {
    if (!this.host.sessionExists(sessionId)) throw new Error("The repair task is no longer active.");
    return this.ensurePublisher(sessionId).getSnapshot().logEpoch;
  }

  override repairBoundary(rawParams: unknown): import("@orvlet/shared").RepairBoundaryResult {
    const params = repairBoundaryQuerySchema.parse(rawParams);
    if (!this.host.readRepairBoundary) throw new V4CapabilityUnsupportedError("readRepairBoundary", params.sessionId);
    return repairBoundaryResultSchema.parse(this.host.readRepairBoundary(params));
  }

  override async repairReceipts(rawParams: unknown): Promise<import("@orvlet/shared").RepairHistoryResult> {
    const params = repairHistoryQuerySchema.parse(rawParams);
    if (!this.host.readRepairReceipts) throw new V4CapabilityUnsupportedError("readRepairReceipts", params.sessionId);
    // No ensureHostRecordForJournalRead: receipt history cannot activate a task on restart.
    return repairHistoryResultSchema.parse(await this.host.readRepairReceipts(params));
  }

  override async workflowRuns(rawParams: unknown): Promise<V4ConversationWorkflowRunsResult> {
    const params = v4ConversationWorkflowRunsParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRuns) {
      throw new V4CapabilityUnsupportedError("listDynamicWorkflowRuns", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const runs = await this.host.listDynamicWorkflowRuns(params.sessionId, (params.limit === undefined ? {} : { limit: params.limit }));
    return v4ConversationWorkflowRunsResultSchema.parse({ runs });
  }
}
