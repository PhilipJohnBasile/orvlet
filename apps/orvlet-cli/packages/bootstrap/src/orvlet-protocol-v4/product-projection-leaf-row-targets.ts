import { ProductProjectionSeeds2Methods } from "./product-projection-leaf-seeds-2.js";
import type {
  ConversationEditTarget,
  ConversationRowTargetAction,
  ConversationRowTargetResolution,
  StableForkCandidateResolution,
} from "./product-projection-leaf-types.js";
import type { ConversationRowTarget } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionRowTargetsMethods extends ProductProjectionSeeds2Methods {

  /**
   * rowId → Authority messageId. The bridge is implemented forkAssistant/editUserQuery When the order is charged
   * within rowId Translated into core Needed messageId. Unknown rowId (non- assistant/user and the
   * or late to return null, The bridge is back here rejected.
   */
  override getMessageIdForRow(rowId: number): string | null {
    return this.messageIdByRowId.get(rowId) ?? null;
  }

  override getEntityIdForRow(rowId: number): string | null {
    return this.entityIdByRowId.get(rowId) ?? null;
  }

  override resolveEditTarget(rowId: number): ConversationEditTarget | null {
    if (!this.isLatestEditableUserRow(rowId)) return null;
    const entityId = this.entityIdByRowId.get(rowId);
    return entityId ? this.resolveEditTargetByEntityId(entityId) : null;
  }

  override resolveEditTargetByEntityId(entityId: string): ConversationEditTarget | null {
    if (!this.editableEntityIds.has(entityId)) return null;
    const target = this.editTargetByEntityId.get(entityId);
    return target ? { ...target, intent: { ...target.intent } } : null;
  }

  /**
   * V3 The only analyzer of action. show rowId and stability entityId must be present at the same time projection;
   * action Availability read directly at the same time materialization produced row.actions, handler/preview
   * No more to place each one phase or the text recount.
   */
  override resolveRowActionTarget(
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ): ConversationRowTargetResolution {
    const row = this.findRow(target.rowId);
    // A denied tool row offering one retry (specs/denied-action-retry.md). A tool row's stable
    // identity is its call id (the entity index may hold its stream's id); anything else is stale.
    if (action === "retryDeniedToolCall") {
      if (row?.kind !== "toolCall" || row.toolCallId !== target.entityId || !row.userDenied?.retryActionDigest) {
        return { ok: false, status: "stale", reasonCode: "guard.retryUnavailable" };
      }
      return { ok: true, action, row };
    }
    if (!row || this.entityIdByRowId.get(target.rowId) !== target.entityId) {
      return { ok: false, status: "stale", reasonCode: "proto.staleTarget" };
    }
    if (action === "editUserQuery") {
      const editTarget = this.resolveEditTargetByEntityId(target.entityId);
      if (row.actions?.canEdit !== true || !row.actions.editDisposition || !editTarget) {
        return {
          ok: false,
          status: "rejected",
          reasonCode: "guard.actionUnavailable",
        };
      }
      return { ok: true, action, row, editTarget };
    }
    if (action === "retryTurn") {
      const messageId = this.messageIdByRowId.get(row.rowId);
      const userRow = this.snapshot.rows.window.find(
        (candidate) =>
          candidate.turnId === row.turnId &&
          candidate.kind === "userInput" &&
          candidate.origin === "realUser",
      );
      const userEntityId = userRow ? this.entityIdByRowId.get(userRow.rowId) : undefined;
      const editTarget = userEntityId ? this.editTargetByEntityId.get(userEntityId) : undefined;
      if (row.actions?.canRetry !== true || !messageId || !editTarget) {
        return {
          ok: false,
          status: "rejected",
          reasonCode: "guard.actionUnavailable",
        };
      }
      return { ok: true, action, row, messageId, editTarget };
    }
    if (action === "forkAssistant") {
      const messageId = this.messageIdByRowId.get(row.rowId);
      if (row.actions?.canFork !== true || !messageId) {
        return {
          ok: false,
          status: "rejected",
          reasonCode: "guard.actionUnavailable",
        };
      }
      return { ok: true, action, row, messageId };
    }
    // "Summarize up to here" (specs/partial-compaction.md): one of the user's own prompts.
    if (action === "summarizeUpTo") {
      const messageId = this.messageIdByRowId.get(row.rowId);
      if (row.kind !== "userInput" || row.origin !== "realUser" || !messageId) {
        return { ok: false, status: "rejected", reasonCode: "guard.actionUnavailable" };
      }
      return { ok: true, action, row, messageId };
    }
    if (action === "setAssistantFeedback" || action === "editAssistantMessage") {
      const messageId = this.messageIdByRowId.get(row.rowId);
      if (row.kind !== "assistantText" || !messageId) {
        return {
          ok: false,
          status: "rejected",
          reasonCode: "guard.actionUnavailable",
        };
      }
      return { ok: true, action, row, messageId };
    }
    if (row.kind !== "turnHeader") {
      return {
        ok: false,
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      };
    }
    if (
      (action === "applyFileRewind" || action === "fileRewindPreview") &&
      (!row.fileChanges || row.actions?.canRewindFiles !== true)
    ) {
      return {
        ok: false,
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      };
    }
    return {
      ok: true,
      action,
      row,
      messageIds: this.getMessageIdsForTurnRow(row.rowId),
    };
  }

  /**
   * The document was cancelled turn rowId For entrance, the server analyzes the same product turn all within
   * messageId, Covering many parts assistant / Many of checkpoint; UI Not exposed inside messageId.
   */
  override getMessageIdsForTurnRow(rowId: number): string[] {
    const row = this.findRow(rowId);
    if (!row) return [];
    const messageIds = new Set<string>();
    const runtimeTurnId = this.runtimeTurnIdByProductTurnId.get(row.turnId);
    // Bug The reason: model-only turn Not visible userInput row, Only scanning row will be missed
    // checkpoint Hidden used user messageId. New turn When there is a permanent news productTurnId
    // That should be messageId; No need to expand it as a precise point runtime turn The bottom range.
    if (runtimeTurnId && runtimeTurnId !== row.turnId) {
      messageIds.add(row.turnId);
    }
    for (const candidate of this.snapshot.rows.window) {
      if (candidate.turnId !== row.turnId) continue;
      const messageId = this.messageIdByRowId.get(candidate.rowId);
      if (messageId) messageIds.add(messageId);
    }
    for (const [messageId, continuationRowId] of this.outputContinuationRowIdByMessageId) {
      const continuationRow = this.findRow(continuationRowId);
      if (continuationRow?.turnId === row.turnId) messageIds.add(messageId);
    }
    return [...messageIds];
  }

  /**
   * Message ids of the turn that holds `rowId` and of every later turn in the window, for a file
   * rewind that returns the workspace to before an earlier prompt (specs/conversation-actions.md).
   */
  override getMessageIdsFromTurnRow(rowId: number): string[] {
    const row = this.findRow(rowId);
    if (!row) return [];
    const turnIds: string[] = [];
    let reached = false;
    for (const candidate of this.snapshot.rows.window) {
      if (candidate.turnId === row.turnId) reached = true;
      if (!reached || candidate.kind !== "turnHeader") continue;
      if (!turnIds.includes(candidate.turnId)) turnIds.push(candidate.turnId);
    }
    if (!turnIds.includes(row.turnId)) turnIds.unshift(row.turnId);
    const messageIds = new Set<string>();
    for (const turnId of turnIds) {
      const headerId = this.turnHeaderRowIdByTurnId.get(turnId);
      for (const messageId of this.getMessageIdsForTurnRow(headerId ?? rowId)) messageIds.add(messageId);
    }
    return [...messageIds];
  }

  /**
   * core The side test:
   * rowId Whether it belongs to it productTurn The last part assistantText. UI (Only after the floor
   * The last exposure fork the entrance is the defense gate — direct command/the old client is not fork the middle section.
   */
  override isLatestAssistantSegmentRow(rowId: number): boolean {
    const row = this.findRow(rowId);
    if (row?.kind !== "assistantText") return false;
    for (let index = this.snapshot.rows.window.length - 1; index >= 0; index -= 1) {
      const candidate = this.snapshot.rows.window[index]!;
      if (candidate.kind === "assistantText" && candidate.turnId === row.turnId) {
        return candidate.rowId === rowId;
      }
    }
    return false;
  }

  /**
   * running fork Synchronized projector gate: here is only analyzed row/product-turn and message The border; complete
   * orderedMessageIds by host Use again session store Authority order is completed and sustained anchor.
   */
  override resolveStableForkCandidate(rowId: number): StableForkCandidateResolution {
    if (this.snapshot.control.activeWorks.some((work) => work.kind === "compact")) {
      return { ok: false, reasonCode: "guard.compactOperationLock" };
    }
    const row = this.findRow(rowId);
    if (row?.kind !== "assistantText") {
      return { ok: false, reasonCode: "guard.forkAssistantOnly" };
    }
    const headerRowId = this.turnHeaderRowIdByTurnId.get(row.turnId);
    const header = headerRowId === undefined ? undefined : this.findRow(headerRowId);
    if (
      row.state !== "complete" ||
      row.actions?.canFork !== true ||
      header?.kind !== "turnHeader" ||
      header.state !== "completedSuccess" ||
      !this.isLatestAssistantSegmentRow(rowId)
    ) {
      return { ok: false, reasonCode: "guard.forkTargetNotStable" };
    }
    const boundaryMessageId = this.messageIdByRowId.get(rowId);
    if (!boundaryMessageId) {
      return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
    }
    const startMessageId =
      this.snapshot.rows.window
        .filter((candidate) => candidate.turnId === row.turnId && candidate.kind === "userInput")
        .map((candidate) => this.messageIdByRowId.get(candidate.rowId))
        .find((messageId): messageId is string => Boolean(messageId)) ?? null;
    return {
      ok: true,
      candidate: {
        productTurnId: row.turnId,
        transcriptTurnId: this.runtimeTurnIdByProductTurnId.get(row.turnId) ?? row.turnId,
        startMessageId,
        boundaryMessageId,
      },
    };
  }

  /** latestAssistantRetryOnly: retry It can only be indicated to the full time line and is realUser cause of assistantText. */
  override isLatestRetryAssistantRow(rowId: number): boolean {
    const row = this.findRow(rowId);
    return Boolean(
      row?.kind === "assistantText" &&
      row.actions?.canRetry === true &&
      this.messageIdByRowId.has(rowId),
    );
  }

  /** Whether this real prompt row can be edited now (the latest, or an earlier one while idle). */
  override isLatestEditableUserRow(rowId: number): boolean {
    const row = this.findRow(rowId);
    return Boolean(
      row?.kind === "userInput" &&
      row.origin === "realUser" &&
      row.actions?.canEdit === true &&
      this.messageIdByRowId.has(rowId),
    );
  }

  /** rowId → product turnId (Command Layer running edit in no assistant anchor Time to check store to use). */
  override getTurnIdForRow(rowId: number): string | null {
    return this.findRow(rowId)?.turnId ?? null;
  }
}
