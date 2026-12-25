import { normalizeConversationEvent } from "./event-normalizer.js";
import { clearSettledOutputPreviews } from "./product-projection-bash-progress.js";
import { ProductProjectionRowTargetsMethods } from "./product-projection-leaf-row-targets.js";
import { deltaBumpsRevision } from "./projection-state.js";
import { type SessionEvent, SessionEventType } from "@orvlet/contracts";
import {
  type AssistantTextRow,
  type ConversationDelta,
  type ConversationRow,
  applyConversationDeltas,
  applyConversationDeltasMutable,
  createMutableConversationSnapshotAccumulator,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionEventApplication1Methods extends ProductProjectionRowTargetsMethods {

  /** Apply an authoritative event to return the event that occurred delta A series (may be empty) */
  override applyEvent(event: SessionEvent): ConversationDelta[] {
    return this.applyEventInternal(event, true);
  }

  /**
   * The Cold Recovery Mass Route is only permitted for unpublished candidates projection to use. begin after rows.window
   * advance in place, avoiding each event replicating growth group; publisher Not before the full exam passes adopt The candidate.
   */
  override beginHydrationReplay(): void {
    if (this.hydrationAccumulator) throw new Error("hydration replay already active");
    this.hydrationAccumulator = createMutableConversationSnapshotAccumulator(this.snapshot);
    this.snapshot = this.hydrationAccumulator.snapshot;
    this.rowIndexById = this.hydrationAccumulator.rowIndexById;
  }

  override applyHydrationEvent(event: SessionEvent): ConversationDelta[] {
    if (!this.hydrationAccumulator) throw new Error("hydration replay is not active");
    return this.applyEventInternal(event, false);
  }

  /**
   * Delayed during the mass period command actions Get up to the current photo. actions is the same reducer The origin
   * materialization, Not increasing alone revision; The structure that causes it to change/guard The incident has been recorded.
   */
  override completeHydrationReplay(): ConversationDelta[] {
    if (!this.hydrationAccumulator) throw new Error("hydration replay is not active");
    const deltas = this.materializeCommandRowActions([]);
    applyConversationDeltasMutable(this.hydrationAccumulator, deltas);
    this.hydrationAccumulator = null;
    return deltas;
  }

  protected override applyEventInternal(
    event: SessionEvent,
    materializeActions: boolean,
  ): ConversationDelta[] {
    if (event.type === SessionEventType.SubagentSpawned) {
      const childSessionId = this.stringPayload(
        event.payload as Record<string, unknown>,
        "childSessionId",
      );
      // live spawn has passed core persist-before-publish If it is old, if it is old ghost The Legal resume,
      // Recovery of the qualification for new events. hydration during seed There is no exclusive collection yet, and there is no misleading historical quotations.
      if (childSessionId && this.invalidSubagentChildSessionIds.delete(childSessionId)) {
        this.reconcileSubagents = true;
      }
    }
    const runtimeTurnId = String(event.turnId ?? this.currentTurnId ?? "turn-unknown");
    const productTurnId =
      event.type === SessionEventType.TurnStarted
        ? undefined
        : (this.productTurnIdByRuntimeTurnId.get(runtimeTurnId) ?? runtimeTurnId);
    const reduced =
      event.type === SessionEventType.AssistantFeedbackUpdated
        ? this.onAssistantFeedbackUpdated(event)
        : event.type === SessionEventType.AssistantDisplayUpdated
          ? this.onAssistantDisplayUpdated(event)
          : event.type === SessionEventType.AssistantMessageEdited
          ? this.onAssistantMessageEdited(event)
          : (() => {
            const fact = normalizeConversationEvent(event, {
              productTurnId,
              openAssistantSegments: this.openAssistantSegments(),
            });
            this.normalizationDiagnostics.push(...fact.diagnostics);
            return this.reduce(fact);
          })();
    const subagentDeltas = this.materializeSubagentProjection(reduced);
    const reducedWithSubagents = [...reduced, ...subagentDeltas];
    // row, Commandment target and actions Must be the same materialization transaction.
    // The old only preserves side-map/The latest judgment, UI action infer elsewhere, cold/tool-only/failed
    // The entrance is visible, but target It is unable to analyze,” the old entrance will not be cancelled after the new goal appears.
    const deltas = materializeActions
      ? [...reducedWithSubagents, ...this.materializeCommandRowActions(reducedWithSubagents)]
      : reducedWithSubagents;
    const finalDeltas = this.attachRevision(clearSettledOutputPreviews(deltas));
    if (this.hydrationAccumulator) {
      applyConversationDeltasMutable(this.hydrationAccumulator, finalDeltas);
      this.snapshot.seq = event.sequenceNumber;
    } else {
      const previousRowsLength = this.snapshot.rows.window.length;
      this.snapshot = {
        ...applyConversationDeltas(this.snapshot, finalDeltas),
        seq: event.sequenceNumber,
      };
      this.updateRowIndexAfterImmutableApply(previousRowsLength, finalDeltas);
    }
    this.updateToolIndexesAfterDeltas(finalDeltas);
    return finalDeltas;
  }

  /**
   * Based on the event prospective rows The atom was created edit/retry actions.
   * action=true It must be in command level revision It can be analyzed permanently message target; The latest goal
   * Changing at the same time upsert Old, new, new line, client need not be extrapolated by array position.
   */
  protected override materializeCommandRowActions(reduced: ConversationDelta[]): ConversationDelta[] {
    const prospective = applyConversationDeltas(this.snapshot, reduced);
    const rows = prospective.rows.window;
    const rowById = new Map(rows.map((row) => [row.rowId, row]));
    const latestAssistantRowIdByTurn = new Map<string, number>();
    for (const row of rows) {
      if (row.kind !== "assistantText") continue;
      const current = latestAssistantRowIdByTurn.get(row.turnId);
      if (current === undefined || row.rowId > current) {
        latestAssistantRowIdByTurn.set(row.turnId, row.rowId);
      }
    }
    const compactActive = prospective.control.activeWorks.some((work) => work.kind === "compact");
    const completionBlockingActive = prospective.control.activeWorks.length > 0;
    let latestEditable: ConversationRow | undefined;
    let latestAssistant: AssistantTextRow | undefined;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index]!;
      if (
        !latestEditable &&
        !compactActive &&
        row.kind === "userInput" &&
        row.origin === "realUser"
      ) {
        latestEditable = row;
      }
      if (!latestAssistant && row.kind === "assistantText") {
        latestAssistant = row;
      }
      if (latestEditable && latestAssistant) break;
    }
    // Prioritizes retrying latest assistant message.
    // synthetic turn Therefore, it is erroneous to access the entrance; if only find Filtered under conditions synthetic, I will jump again
    // The latest background assistant, Make the real user wheel earlier retry Here you must first lock the full time line
    // The latest assistant, Re-examination with the wheel realUser canonical cause, guaranteed normal retry Not over the round.
    const latestRetryable = (() => {
      if (
        completionBlockingActive ||
        !latestAssistant ||
        latestAssistant.state !== "complete" ||
        !this.messageIdByRowId.has(latestAssistant.rowId)
      ) {
        return undefined;
      }
      const headerId = this.turnHeaderRowIdByTurnId.get(latestAssistant.turnId);
      const header = headerId === undefined ? undefined : rowById.get(headerId);
      if (header?.kind !== "turnHeader" || header.state === "running") return undefined;
      const canonicalUserRow = rows.find(
        (row) =>
          row.turnId === latestAssistant.turnId &&
          row.kind === "userInput" &&
          row.origin === "realUser",
      );
      const canonicalUserEntityId = canonicalUserRow
        ? this.entityIdByRowId.get(canonicalUserRow.rowId)
        : undefined;
      if (!canonicalUserEntityId || !this.editTargetByEntityId.has(canonicalUserEntityId)) {
        return undefined;
      }
      return latestAssistant;
    })();
    const latestEditableEntityId =
      latestEditable === undefined
        ? null
        : (this.entityIdByRowId.get(latestEditable.rowId) ?? null);
    // edit action with orders resolver must be shared canonical target authority. The past drain The branch only
    // Registration messageId, UI Therefore showing Edit, Submission must be resolver using actionUnavailable to refuse.
    const latestEditableRowId =
      latestEditable &&
      latestEditableEntityId &&
      this.messageIdByRowId.has(latestEditable.rowId) &&
      this.editTargetByEntityId.has(latestEditableEntityId)
        ? latestEditable.rowId
        : null;
    // entity target History tables will keep old records; only cancelled row action Not enough to stop
    // entityId Check out around latest-only Currently edited authority and actions at the same time
    // materialization update within, resolver Not repeated again rows, Not to rowId when canonical key.
    // Earlier prompts (specs/conversation-actions.md, "Edit a sent prompt"): editable in place only
    // while nothing runs, nothing waits for the user and no compaction is active, and only for a
    // finished turn whose canonical target is known. Editing one drops every later turn.
    const editableRowIds = new Set<number>();
    const editableEntityIds = new Set<string>();
    if (latestEditableRowId !== null && latestEditableEntityId) {
      editableRowIds.add(latestEditableRowId);
      editableEntityIds.add(latestEditableEntityId);
    }
    if (!compactActive && !completionBlockingActive && prospective.pendingInteractions.length === 0) {
      for (const row of rows) {
        if (row.kind !== "userInput" || row.origin !== "realUser") continue;
        if (row.rowId === latestEditableRowId) continue;
        const headerId = this.turnHeaderRowIdByTurnId.get(row.turnId);
        const header = headerId === undefined ? undefined : rowById.get(headerId);
        if (header?.kind === "turnHeader" && header.state === "running") continue;
        const entityId = this.entityIdByRowId.get(row.rowId);
        if (!entityId || !this.messageIdByRowId.has(row.rowId)) continue;
        if (!this.editTargetByEntityId.has(entityId)) continue;
        editableRowIds.add(row.rowId);
        editableEntityIds.add(entityId);
      }
    }
    this.editableEntityIds = editableEntityIds;
    const latestRetryableRowId = latestRetryable?.rowId ?? null;
    const deltas: ConversationDelta[] = [];

    for (const row of rows) {
      if (row.kind !== "turnHeader" && row.kind !== "userInput" && row.kind !== "assistantText")
        continue;
      const nextActions = { ...row.actions };
      if (row.kind === "turnHeader") {
        const canRewindFiles =
          !completionBlockingActive &&
          prospective.pendingInteractions.length === 0 &&
          row.state !== "running" &&
          row.fileChanges?.state === "active";
        if (canRewindFiles) nextActions.canRewindFiles = true;
        else delete nextActions.canRewindFiles;
      } else if (row.kind === "userInput") {
        if (editableRowIds.has(row.rowId)) {
          nextActions.canEdit = true;
          nextActions.editDisposition = "rewind";
        } else {
          delete nextActions.canEdit;
          delete nextActions.editDisposition;
        }
      } else {
        if (row.rowId === latestRetryableRowId) nextActions.canRetry = true;
        else delete nextActions.canRetry;
        const headerId = this.turnHeaderRowIdByTurnId.get(row.turnId);
        const header = headerId === undefined ? undefined : rowById.get(headerId);
        const canFork =
          !compactActive &&
          row.state === "complete" &&
          header?.kind === "turnHeader" &&
          header.state === "completedSuccess" &&
          latestAssistantRowIdByTurn.get(row.turnId) === row.rowId &&
          this.messageIdByRowId.has(row.rowId);
        if (canFork) nextActions.canFork = true;
        else delete nextActions.canFork;
      }
      const actions = Object.keys(nextActions).length > 0 ? nextActions : undefined;
      if (JSON.stringify(actions) === JSON.stringify(row.actions)) continue;
      const nextRow: ConversationRow = { ...row, actions };
      if (!actions) delete nextRow.actions;
      deltas.push({ op: "row.upserted", row: nextRow });
    }
    return deltas;
  }

  // revision This event contains a structural delta → revision +1,
  // and carry the rules deltas must contain state.updated.revision.
  protected override attachRevision(deltas: ConversationDelta[]): ConversationDelta[] {
    if (!deltas.some(deltaBumpsRevision)) return deltas;
    const revision = this.snapshot.revision + 1;
    const last = deltas[deltas.length - 1];
    if (last?.op === "state.updated") {
      return [...deltas.slice(0, -1), { op: "state.updated", patch: { ...last.patch, revision } }];
    }
    return [...deltas, { op: "state.updated", patch: { revision } }];
  }
}
