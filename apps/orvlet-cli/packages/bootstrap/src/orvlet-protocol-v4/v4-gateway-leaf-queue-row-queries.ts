import type { ConversationRowTargetAction } from "./product-projection-leaf-types.js";
import { ConversationV4GatewayCommandAdmissionMethods } from "./v4-gateway-leaf-command-admission.js";
import type {
  ConversationRowTarget,
  ConversationSnapshot,
  QueueItem,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayQueueRowQueriesMethods extends ConversationV4GatewayCommandAdmissionMethods {

  override getQueueItem(sessionId: string, queueItemId: string): QueueItem | null {
    const snapshot = this.publishers.get(sessionId)?.getSnapshot();
    const item = snapshot?.queue.items.find((candidate) => candidate.queueItemId === queueItemId);
    return item ?? null;
  }

  override hasQueueItemKind(sessionId: string, kind: QueueItem["kind"]): boolean {
    return Boolean(
      this.publishers
        .get(sessionId)
        ?.getSnapshot()
        .queue.items.some((candidate) => candidate.kind === kind),
    );
  }

  override hasQueuedDelivery(sessionId: string, delivery: "guide" | "queue"): boolean {
    return Boolean(
      this.publishers
        .get(sessionId)
        ?.getSnapshot()
        .queue.items.some((candidate) => candidate.delivery.admitted === delivery),
    );
  }

  override getQueueLength(sessionId: string): number {
    return this.publishers.get(sessionId)?.getSnapshot().queue.items.length ?? 0;
  }

  /** Resident Recycling protection: publisher queue and CommandInbox pinned facts No existence can be closed. */
  override hasResidencyBlockingCommands(sessionId: string): boolean {
    return this.getQueueLength(sessionId) > 0 || this.inbox.hasPinnedSessionState(sessionId);
  }

  override getQueueHead(sessionId: string): {
    autoDrain: boolean;
    dispatchState: QueueItem["dispatch"]["state"];
    kind: QueueItem["kind"];
    queueItemId: string;
    text: string;
  } | null {
    const snapshot = this.publishers.get(sessionId)?.getSnapshot();
    const item = snapshot?.queue.items[0];
    if (!snapshot || !item) return null;
    return {
      autoDrain: snapshot.queue.autoDrain,
      dispatchState: item.dispatch.state,
      kind: item.kind,
      queueItemId: item.queueItemId,
      text: item.text,
    };
  }

  /**
   * Current entry routing mode ( v4 The original ability to command host.getInputRoutingMode for use :
   * held choice The judgment ( heldQueueInputRequiresChoice)Read the projection inputRouting.mode.
   */
  override getInputRoutingMode(
    sessionId: string,
  ): "startNow" | "enqueue" | "guide" | "reject" | "choice" | null {
    return this.publishers.get(sessionId)?.getSnapshot().inputRouting.mode ?? null;
  }

  override getSessionFollowupMode(sessionId: string): "queue" | "guide" | null {
    return this.publishers.get(sessionId)?.getSnapshot().config.followupMode ?? null;
  }

  /**
   * rowId → Authority messageId (v4 Native capacity, to be forkAssistant/retryTurn positioning assistant and the
   * Session None publisher / not existing / non- assistant to → null (Command according to this reject, Not to be silent.)
   */
  override getMessageIdForRow(sessionId: string, rowId: number): string | null {
    return this.publishers.get(sessionId)?.getMessageIdForRow(rowId) ?? null;
  }

  override resolveRowActionTarget(
    sessionId: string,
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ) {
    return this.publishers.get(sessionId)?.resolveRowActionTarget(target, action) ?? null;
  }

  /** rowId → which belongs product turn all within transcript messageId (The document resume cancelled / diff and the question). */
  override getMessageIdsForTurnRow(sessionId: string, rowId: number): string[] {
    return this.publishers.get(sessionId)?.getMessageIdsForTurnRow(rowId) ?? [];
  }

  /** rowId → message ids of its product turn and every later turn. */
  override getMessageIdsFromTurnRow(sessionId: string, rowId: number): string[] {
    return this.publishers.get(sessionId)?.getMessageIdsFromTurnRow(rowId) ?? [];
  }

  /** fork The goal must be the last round assistantText (No projections → null, treat as unknown). */
  override isLatestAssistantSegmentRow(sessionId: string, rowId: number): boolean | null {
    return this.publishers.get(sessionId)?.isLatestAssistantSegmentRow(rowId) ?? null;
  }

  override resolveStableForkCandidate(sessionId: string, rowId: number) {
    return this.publishers.get(sessionId)?.resolveStableForkCandidate(rowId) ?? null;
  }

  /** latestAssistantRetryOnly: retry The goal must be the latest and full-time line realUser cause of assistantText. */
  override isLatestRetryAssistantRow(sessionId: string, rowId: number): boolean | null {
    return this.publishers.get(sessionId)?.isLatestRetryAssistantRow(rowId) ?? null;
  }

  /** latestQueryEditOnly: edit The goal must be the last one in the current project realUser userInput row. */
  /** The projected interrupted turn of a session (specs/interrupted-turns.md). */
  override getTurnInterruption(sessionId: string): ConversationSnapshot["interruption"] {
    return this.publishers.get(sessionId)?.getSnapshot().interruption ?? null;
  }

  /** Whether the projected conversation has a tool call that is still running. */
  override hasRunningToolCall(sessionId: string): boolean {
    const rows = this.publishers.get(sessionId)?.getSnapshot().rows.window ?? [];
    return rows.some(
      (row) => row.kind === "toolCall" && (row.status === "running" || row.status === "pendingApproval"),
    );
  }

  override isLatestEditableUserRow(sessionId: string, rowId: number): boolean | null {
    return this.publishers.get(sessionId)?.isLatestEditableUserRow(rowId) ?? null;
  }

  /** rowId → product turnId (editUserQuery none assistant anchor Time to check user messageId). */
  override getTurnIdForRow(sessionId: string, rowId: number): string | null {
    return this.publishers.get(sessionId)?.getTurnIdForRow(rowId) ?? null;
  }

  /**
   * rowId → which belongs turn of rewind The Point messageId (of editUserQuery: user the row has no messageId,
   * Use with turn within assistant to do messageId to do `/rewind` The goal).
   */
  override getTurnRewindAnchor(sessionId: string, rowId: number): string | null {
    return this.publishers.get(sessionId)?.getTurnRewindAnchor(rowId) ?? null;
  }

  /** Row #3402: inspects projected rows for a turn to check assistant output and recover user attachments. */
  override getProjectedTurnReclaimState(sessionId: string, turnId: string) {
    const publisher = this.publishers.get(sessionId);
    if (!publisher) return null;
    const rows = publisher.getSnapshot().rows.window.filter((row) => row.turnId === turnId);
    if (rows.length === 0) return null;
    const hasAssistantActivity = rows.some(
      (row) =>
        (row.kind === "assistantText" && row.text.length > 0) ||
        (row.kind === "reasoning" && row.text.length > 0) ||
        row.kind === "toolCall" ||
        row.kind === "subagent",
    );
    const userRow = rows.find(
      (row) => row.kind === "userInput" && row.origin === "realUser",
    );
    return {
      hasAssistantActivity,
      ...(userRow && userRow.kind === "userInput"
        ? {
            text: userRow.text,
            ...(userRow.attachments?.length ? { attachments: userRow.attachments } : {}),
          }
        : {}),
    };
  }
}
