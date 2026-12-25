import { ProductProjectionSessionHooks2Methods } from "./product-projection-leaf-session-hooks-2.js";
import type { ConversationEditTarget } from "./product-projection-leaf-types.js";
import type { SessionEvent } from "@orvlet/contracts";
import type { ConversationDelta, ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionRewindTargetsMethods extends ProductProjectionSessionHooks2Methods {

  /**
   * rewind/edit/retry of live Projects are cut ( editUserQuery/retryTurn of
   * `row.removed(target The up)`). RewindTriggered with targetMessageId → Reviews rowId →
   * From that line turn The first ( turnHeader)Remove the whole section, allow live The subscriber immediately sees the cut,
   * followed editRerun New turn Walk both events routes added. cold subscription/Updated truncated transcript
   * by transcript synthesized hydration Rebuilding the bottom.
   * messageId It is not checked ( user No time messageId, And then, when it comes back, it will not be removed.
   */
  protected override onRewindTriggered(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as {
      targetMessageId?: string;
      scope?: string;
      branchCutAfterMessageId?: string;
      branchGeneration?: number;
      createdMessageId?: string;
      reason?: string;
    };
    if (payload.scope === "workspace" && payload.reason === "file_summary_rewind") {
      const targetMessageId = payload.targetMessageId;
      if (!targetMessageId) return [];
      const targetRowId = this.rowIdForMessageId(targetMessageId);
      if (targetRowId === null) return [];
      const targetRow = this.findRow(targetRowId);
      if (!targetRow) return [];
      const headerRowId = this.turnHeaderRowIdByTurnId.get(targetRow.turnId);
      const headerRow = headerRowId !== undefined ? this.findRow(headerRowId) : undefined;
      if (headerRow?.kind !== "turnHeader" || !headerRow.fileChanges) return [];
      return [
        {
          op: "row.upserted",
          row: {
            ...headerRow,
            fileChanges: {
              ...headerRow.fileChanges,
              state: "reverted",
            },
          },
        },
      ];
    }
    // New language only consumption belt branchGeneration/cut has been submitted conversation rewind; createdMessageId
    // Old only transcript. failed/There is no conflict, therefore it is not created UI The false cessation.
    const applied =
      (payload.branchGeneration !== undefined && payload.branchCutAfterMessageId !== undefined) ||
      payload.createdMessageId !== undefined;
    if ((payload.scope !== "conversation" && payload.scope !== "both") || !applied) return [];
    const targetMessageId = payload.targetMessageId;
    if (!targetMessageId) return [];
    const targetRowId = this.rowIdForMessageId(targetMessageId);
    if (targetRowId === null) return [];
    const targetRow = this.findRow(targetRowId);
    if (!targetRow) return [];
    // From that line turn The first part is removed (the whole part) turn being rewind/edit/retry and replacement).
    const turnHeaderRowId = this.turnHeaderRowIdByTurnId.get(targetRow.turnId) ?? targetRowId;
    const fromRowId = Math.min(turnHeaderRowId, targetRowId);
    // Cleaning is removed messageId/tool Indicate, avoid hanging screens.
    for (const [rowId] of this.messageIdByRowId) {
      if (rowId >= fromRowId) this.messageIdByRowId.delete(rowId);
    }
    for (const [messageId, rowId] of this.outputContinuationRowIdByMessageId) {
      if (rowId >= fromRowId) this.outputContinuationRowIdByMessageId.delete(messageId);
    }
    for (const [rowId, entityId] of this.entityIdByRowId) {
      if (rowId >= fromRowId) {
        this.entityIdByRowId.delete(rowId);
        this.editTargetByEntityId.delete(entityId);
      }
    }
    for (const [hookInvocationId, rowId] of this.hookRowIdByInvocationId) {
      if (rowId >= fromRowId) {
        this.rewoundHookInvocationIds.add(hookInvocationId);
        this.hookRowIdByInvocationId.delete(hookInvocationId);
      }
    }
    return [{ op: "row.removed", fromRowId }];
  }

  /** messageId → rowId The review ( messageIdByRowId The reverse linear scanning; the number of lines is limited, no additional indexation is required). */
  protected override rowIdForMessageId(messageId: string): number | null {
    const continuationRowId = this.outputContinuationRowIdByMessageId.get(messageId);
    if (continuationRowId !== undefined) return continuationRowId;
    for (const [rowId, mid] of this.messageIdByRowId) {
      if (mid === messageId) return rowId;
    }
    return null;
  }

  /**
   * by arbitrary rowId → It belongs to turn of rewind The Point messageId. New live/cold user row All should
   * Direct to permanent user messageId; same turn assistant It is compatible with the old event fallback.
   * `canEdit` It is not permitted to depend on it fallback, must be by user row of itself exact target to drive.
   */
  override getTurnRewindAnchor(rowId: number): string | null {
    return this.rewindAnchorForRows(this.snapshot.rows.window, rowId);
  }

  protected override rewindAnchorForRows(rows: readonly ConversationRow[], rowId: number): string | null {
    const row = rows.find((candidate) => candidate.rowId === rowId);
    if (!row) return null;
    const turnId = row.turnId;
    for (const [candidateRowId, messageId] of this.messageIdByRowId) {
      const candidate = rows.find((item) => item.rowId === candidateRowId);
      if (candidate && candidate.turnId === turnId) return messageId;
    }
    return null;
  }

  /**
   * real-user row The identity display and the identity of the command must be atomic registered.
   * TurnSteerDrained Only wrote messageId/entityId, Lack of writing edit target,
   * causes UI action and editUserQuery resolver The opposite conclusion was made on the same line.
   */
  protected override registerCanonicalUserRowTarget(
    rowId: number,
    entityId: string,
    editTarget?: ConversationEditTarget,
  ): void {
    this.entityIdByRowId.set(rowId, entityId);
    if (!editTarget) return;
    this.messageIdByRowId.set(rowId, editTarget.transcriptMessageId);
    this.editTargetByEntityId.set(entityId, editTarget);
  }

  // ── The life cycle ──

  protected override onSessionCreated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { contextWindow?: number };
    this.contextWindowState.maxTokens = payload.contextWindow ?? null;
    // draft semantic: session entity already exists, none row; phase preserve draft, Invisible delta.
    return [];
  }

  // renameSession / The automatic title: SessionTitleUpdated(title, source) → update meta.
  // custom (The user’s name is the highest priority custom After that no longer generated covered (and core titleSource of consensus).
  protected override onSessionTitleUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as {
      title?: string;
      source?: string;
    };
    const title = payload.title ?? "";
    // core of titleSource There is 4 The value ( default/first_input/generated/custom); projected meta to one
    // default/generated/custom (first_input to enter generated: All belong"Non-User is clear").
    const source: "default" | "generated" | "custom" =
      payload.source === "custom"
        ? "custom"
        : payload.source === "default"
          ? "default"
          : "generated";
    const prev = this.snapshot.meta;
    if (prev.titleSource === "custom" && source === "generated") return [];
    if (prev.title === title && prev.titleSource === source) return [];
    return [
      {
        op: "state.updated",
        patch: { meta: { title, titleSource: source } },
      },
    ];
  }
}
