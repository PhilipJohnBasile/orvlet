import type { TaskShareCursor } from "@orvlet/shared/taskShare";
import { projectTaskShareHistory, storedTaskShareRef } from "@orvlet/shared/task-share-history";
import { TERMINAL_PLAN_STATUSES, hasPlanMarkdown } from "./conversation-topic-publisher-leaf-plan-helpers.js";
import { ConversationTopicPublisherWireMeasurementMethods } from "./conversation-topic-publisher-leaf-wire-measurement.js";
import type {
  ConversationRowTargetAction,
  ConversationRowTargetResolution,
  StableForkCandidateResolution,
} from "./product-projection.js";
import {
  type ConversationRowTarget,
  DELIVERY_PROFILES,
  type DeliveryProfileName,
  PROTOCOL_V4_LIMITS,
  type ToolCallRow,
  type V4ConversationPlansResult,
  type V4ConversationRowsRangeResult,
  filterConversationRowsForProfile,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationTopicPublisherRowTargetReadsMethods extends ConversationTopicPublisherWireMeasurementMethods {

  override resolveStableForkCandidate(rowId: number): StableForkCandidateResolution {
    return this.projection.resolveStableForkCandidate(rowId);
  }

  /**
   * rows/range (Rules: Take it rowId < beforeRowId The last limit to
   * (rowId Return to the source of data = The full number of events (recall)/transcript hydration has been inserted,
   * Subscriptions maintain byte-exact ordering across turns.
   * read-only, non-state, overtime security; atLogEpoch For client to discard the old read whole.
   */
  override getRowsRange(
    params: { beforeRowId?: number; limit: number; sharePage?: { cursor?: TaskShareCursor } },
    deliveryProfile: DeliveryProfileName = "replayable",
  ): V4ConversationRowsRangeResult {
    const snapshot = this.projection.getSnapshot();
    if (params.sharePage) {
      const sharePage = projectTaskShareHistory(snapshot, this.logEpoch, params.sharePage.cursor);
      const row = snapshot.rows.window.find((r) => r.rowId === sharePage.cursor?.rowId);
      const shareAttachmentTargets = sharePage.attachments.flatMap((a) => {
        const attachmentIndex = Number(a.id.split("-").at(-1));
        const attachment = row?.kind === "userInput" ? row.attachments?.[attachmentIndex] : undefined;
        const ref = attachment?.previewRef ?? attachment?.ref;
        return ref && row?.entityId && storedTaskShareRef(ref, snapshot.sessionId)
          ? [{ id: a.id, ref, attachmentIndex, target: { rowId: row.rowId, entityId: row.entityId } }]
          : [];
      });
      return { rows: [], atSeq: snapshot.seq, atRevision: snapshot.revision, atLogEpoch: this.logEpoch,
        hasMore: false, sharePage, shareAttachmentTargets };
    }
    const limit = Math.max(1, Math.min(params.limit, PROTOCOL_V4_LIMITS.rowsRangeMaxLimit));
    const visibleRows = filterConversationRowsForProfile(
      snapshot.rows.window,
      DELIVERY_PROFILES[deliveryProfile],
    );
    const eligible =
      params.beforeRowId === undefined
        ? visibleRows
        : visibleRows.filter((row) => row.rowId < (params.beforeRowId as number));
    const rows = eligible.slice(-limit);
    return {
      rows,
      atSeq: snapshot.seq,
      atRevision: snapshot.revision,
      atLogEpoch: this.logEpoch,
      hasMore: eligible.length > rows.length,
    };
  }

  /**
   * Returning the full Final Planning Catalog in the current effective branch.
   * wire snapshot Only retain tail window; renderer Scanning is visible rows The early plan will be missed
   * edit/retry It may also be kept authorized projection Delete the old catalogue.
   */
  override getPlans(): V4ConversationPlansResult {
    const snapshot = this.projection.getSnapshot();
    const plans = snapshot.rows.window
      .filter(
        (row): row is ToolCallRow =>
          row.kind === "toolCall" &&
          row.toolName === "ExitPlanMode" &&
          TERMINAL_PLAN_STATUSES.has(row.status) &&
          hasPlanMarkdown(row),
      )
      .toSorted((left, right) => right.rowId - left.rowId);
    return {
      plans,
      atSeq: snapshot.seq,
      atLogEpoch: this.logEpoch,
    };
  }

  /** rowId → Authority messageId (forkAssistant/editUserQuery bridge translation). */
  override getMessageIdForRow(rowId: number): string | null {
    return this.projection.getMessageIdForRow(rowId);
  }

  override resolveRowActionTarget(
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ): ConversationRowTargetResolution {
    return this.projection.resolveRowActionTarget(target, action);
  }

  /** rowId → the same product turn all within transcript messageId. */
  override getMessageIdsForTurnRow(rowId: number): string[] {
    return this.projection.getMessageIdsForTurnRow(rowId);
  }

  /** rowId → message ids of its product turn and every later turn. */
  override getMessageIdsFromTurnRow(rowId: number): string[] {
    return this.projection.getMessageIdsFromTurnRow(rowId);
  }

  /** fork The goal must be the last round assistantText. */
  override isLatestAssistantSegmentRow(rowId: number): boolean {
    return this.projection.isLatestAssistantSegmentRow(rowId);
  }

  /** latestAssistantRetryOnly: retry The goal must be the latest and full-time line realUser cause of assistantText. */
  override isLatestRetryAssistantRow(rowId: number): boolean {
    return this.projection.isLatestRetryAssistantRow(rowId);
  }

  /** latestQueryEditOnly: Only the last round realUser userInput row can edit. */
  override isLatestEditableUserRow(rowId: number): boolean {
    return this.projection.isLatestEditableUserRow(rowId);
  }

  /** rowId → product turnId (editUserQuery none assistant anchor Time to check user messageId). */
  override getTurnIdForRow(rowId: number): string | null {
    return this.projection.getTurnIdForRow(rowId);
  }

  /** assistant The number of rejected events (>0 = Projects may be missing). */
  override getDroppedContentStreamEventCount(): number {
    return this.projection.getDroppedContentStreamEventCount();
  }

  /** rowId → The turn of rewind The Point messageId (editUserQuery user and positioning). */
  override getTurnRewindAnchor(rowId: number): string | null {
    return this.projection.getTurnRewindAnchor(rowId);
  }
}
