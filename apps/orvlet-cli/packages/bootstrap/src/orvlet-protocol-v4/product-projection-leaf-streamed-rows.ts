import type { CanonicalAssistantSegmentFact } from "./event-normalizer.js";
import { ProductProjectionModelActivityMethods } from "./product-projection-leaf-model-activity.js";
import type {
  AssistantDisplayUpdatedPayload,
  AssistantFeedbackUpdatedPayload,
  AssistantMessageEditedPayload,
  ModelStreamingPayload,
  SessionEvent,
} from "@orvlet/contracts";
import type {
  AssistantTextRow,
  ConversationDelta,
  ReasoningRow,
  ToolCallRow,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionStreamedRowsMethods extends ProductProjectionModelActivityMethods {

  protected override onModelStreaming(fact: CanonicalAssistantSegmentFact): ConversationDelta[] {
    const event = fact.event;
    const tokenMetrics = (event.payload as ModelStreamingPayload).tokenMetrics;
    // Late to the final state does not resurrect: all flowing events that arrive in the non-operative period are rejected.
    // assistant rejected: rejected is not harmless — projects are later
    // TurnStarted (Subscription to the middle publisher)The whole response will be silent until the update
    // ("The whole response disappears.” live The number exposed to gateway: put it stale and mark,
    // The next subscription is forced again hydration Completed with permanent facts.
    if (!this.isRunning()) {
      const dropped = fact.stream;
      if (
        dropped.kind === "text_start" ||
        dropped.kind === "text_delta" ||
        dropped.kind === "reasoning_start" ||
        dropped.kind === "reasoning_delta"
      ) {
        this.droppedContentStreamEventCount += 1;
      }
      return [];
    }
    const payload = fact.stream;
    switch (payload.kind) {
      case "text_start":
        return this.openTextRow(event, fact);
      case "text_delta": {
        const open = this.streamingTextRowId === null ? this.openTextRow(event, fact) : [];
        return [
          ...open,
          {
            op: "row.delta",
            rowId: this.streamingTextRowId as number,
            path: "text",
            append: payload.delta,
            ...(tokenMetrics ? { tokenMetrics } : {}),
          },
        ];
      }
      case "text_end":
        return this.closeTextRow("complete", tokenMetrics);
      case "finish":
        return this.streamingTextRowId !== null && tokenMetrics
          ? [{ op: "row.delta", rowId: this.streamingTextRowId, path: "text", append: "", tokenMetrics }]
          : [];
      case "reasoning_start":
        return this.openReasoningRow(event, fact);
      case "reasoning_delta": {
        const open =
          this.streamingReasoningRowId === null ? this.openReasoningRow(event, fact) : [];
        return [
          ...open,
          {
            op: "row.delta",
            rowId: this.streamingReasoningRowId as number,
            path: "text",
            append: payload.delta,
          },
        ];
      }
      case "reasoning_end":
        return this.closeReasoningRow();
      case "tool_input_start":
        return this.openToolRow(event, payload, fact.entityId);
      case "tool_input_delta": {
        return this.appendStreamingToolInput(event, payload);
      }
      case "tool_input_end":
        return this.flushStreamingToolInput(String(payload.toolCallId ?? ""));
      case "tool_call":
        return this.finalizeStreamingToolInput(event, payload);
      default:
        return [];
    }
  }

  protected override openTextRow(
    event: SessionEvent,
    fact: CanonicalAssistantSegmentFact,
  ): ConversationDelta[] {
    const close = this.closeTextRow("complete");
    const continuationRowId = this.outputContinuationTextRowId;
    this.outputContinuationTextRowId = null;
    const continuationRow =
      continuationRowId === null ? undefined : this.findRow(continuationRowId);
    const currentTurnId = this.turnIdOf(event);
    const lastVisibleRow = this.snapshot.rows.window.at(-1);
    if (
      continuationRow?.kind === "assistantText" &&
      continuationRow.turnId === currentTurnId &&
      lastVisibleRow?.rowId === continuationRow.rowId
    ) {
      // runtime of output-token Continue It will be for every time provider Request to create new
      // assistantMessageId; The old projection thus dissolves one word history partial + The rounds. length
      // already in ModelComplete To provide accurate qualifications, here only reopen the nearby county turn text row,
      // Let the outside continuous/replayable The client only observes a continuous growth assistant.
      const {
        actions: _actions,
        assistantResponseId: _assistantResponseId,
        feedback: _feedback,
        tokenMetrics: _tokenMetrics,
        tasteAttribution: _tasteAttribution,
        ...continuedBase
      } = continuationRow;
      const row: AssistantTextRow = {
        ...continuedBase,
        entityId: fact.entityId,
        ...(fact.stream.tasteAttribution ? { tasteAttribution: fact.stream.tasteAttribution } : {}),
        ...(fact.stream.assistantResponseId
          ? { assistantResponseId: fact.stream.assistantResponseId }
          : {}),
        state: "streaming",
      };
      this.streamingTextRowId = row.rowId;
      this.entityIdByRowId.set(row.rowId, fact.entityId);
      const previousMessageId = this.messageIdByRowId.get(row.rowId);
      if (previousMessageId) {
        this.outputContinuationRowIdByMessageId.set(previousMessageId, row.rowId);
      }
      if (fact.transcriptMessageId) {
        this.messageIdByRowId.set(row.rowId, fact.transcriptMessageId);
      }
      return [...close, { op: "row.upserted", row }];
    }

    // No variable: No output-token Continue The new section is new rowId; There is already streaming First to receive.
    const row: AssistantTextRow = {
      ...this.rowBase(event, this.turnIdOf(event), fact.entityId),
      kind: "assistantText",
      ...(fact.stream.assistantResponseId
        ? { assistantResponseId: fact.stream.assistantResponseId }
        : {}),
      text: "",
      ...(fact.stream.tasteAttribution ? { tasteAttribution: fact.stream.tasteAttribution } : {}),
      state: "streaming",
    };
    this.streamingTextRowId = row.rowId;
    this.entityIdByRowId.set(row.rowId, fact.entityId);
    // forkAssistant The point: assistant to → Authority messageId (provider The first is to be taken).
    if (fact.transcriptMessageId) {
      this.messageIdByRowId.set(row.rowId, fact.transcriptMessageId);
    }
    return [...close, { op: "row.appended", row }];
  }

  protected override closeTextRow(
    state: "complete" | "interrupted",
    tokenMetrics?: ModelStreamingPayload["tokenMetrics"],
  ): ConversationDelta[] {
    if (this.streamingTextRowId === null) return [];
    const row = this.findRow(this.streamingTextRowId);
    this.streamingTextRowId = null;
    if (row?.kind !== "assistantText") return [];
    if (state === "interrupted") {
      const { tokenMetrics: _discardedMetrics, ...withoutTokenMetrics } = row;
      return [{ op: "row.upserted", row: { ...withoutTokenMetrics, state } }];
    }
    return [{ op: "row.upserted", row: { ...row, state, ...(tokenMetrics ? { tokenMetrics } : {}) } }];
  }

  protected override onAssistantFeedbackUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as AssistantFeedbackUpdatedPayload;
    const row = this.snapshot.rows.window.find(
      (candidate): candidate is AssistantTextRow =>
        candidate.kind === "assistantText" && candidate.entityId === payload.entityId,
    );
    if (!row) return [];
    if (payload.feedback === null) {
      if (row.feedback === undefined) return [];
      const { feedback: _removedFeedback, ...withoutFeedback } = row;
      return [{ op: "row.upserted", row: withoutFeedback }];
    }
    if (row.feedback === payload.feedback) return [];
    return [{ op: "row.upserted", row: { ...row, feedback: payload.feedback } }];
  }

  /** The user edited a finished message: its answer row and thinking row take the new text (specs/assistant-message-edit.md). */
  protected override onAssistantMessageEdited(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as AssistantMessageEditedPayload;
    const deltas: ConversationDelta[] = [];
    for (const row of this.snapshot.rows.window) {
      if (row.kind === "assistantText" && row.entityId === payload.entityId && typeof payload.text === "string") {
        const { displayRewritten: _rewritten, ...stored } = row;
        deltas.push({ op: "row.upserted", row: { ...stored, text: payload.text } });
      } else if (row.kind === "reasoning" && row.entityId === payload.entityId && typeof payload.reasoning === "string") {
        deltas.push({ op: "row.upserted", row: { ...row, text: payload.reasoning } });
      }
    }
    return deltas;
  }

  /** An AssistantDisplay hook changed how the message is shown: the row's text changes, the stored text does not. */
  protected override onAssistantDisplayUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as AssistantDisplayUpdatedPayload;
    const row = this.snapshot.rows.window.find(
      (candidate): candidate is AssistantTextRow =>
        candidate.kind === "assistantText" && candidate.entityId === payload.entityId,
    );
    if (!row) return [];
    if (payload.hidden === true) {
      return [{ op: "row.upserted", row: { ...row, text: "", hidden: true, displayRewritten: true } }];
    }
    if (typeof payload.text !== "string") return [];
    return [{ op: "row.upserted", row: { ...row, text: payload.text, displayRewritten: true } }];
  }

  protected override openReasoningRow(
    event: SessionEvent,
    fact: CanonicalAssistantSegmentFact,
  ): ConversationDelta[] {
    const close = this.closeReasoningRow();
    const row: ReasoningRow = {
      ...this.rowBase(event, this.turnIdOf(event), fact.entityId),
      kind: "reasoning",
      // Bug The reason: canonical stream has been carried assistant response Identity, but old projections are only in original text and tools
      // to save it, so the UI could not group reasoning rows with their response.
      ...(fact.stream.assistantResponseId
        ? { assistantResponseId: fact.stream.assistantResponseId }
        : {}),
      text: "",
      state: "streaming",
      ...((event.payload as { reasoningFormat?: unknown }).reasoningFormat === "summary"
        ? { format: "summary" as const }
        : {}),
    };
    this.streamingReasoningRowId = row.rowId;
    this.entityIdByRowId.set(row.rowId, fact.entityId);
    return [...close, { op: "row.appended", row }];
  }

  protected override closeReasoningRow(state: "complete" | "interrupted" = "complete"): ConversationDelta[] {
    if (this.streamingReasoningRowId === null) return [];
    const row = this.findRow(this.streamingReasoningRowId);
    this.streamingReasoningRowId = null;
    if (row?.kind !== "reasoning") return [];
    return [{ op: "row.upserted", row: { ...row, state } }];
  }

  protected override closeStreamingRows(state: "complete" | "interrupted"): ConversationDelta[] {
    return [...this.closeTextRow(state), ...this.closeReasoningRow(state)];
  }

  // turn Finally all of them foreground Unfinished tool row (Lateness is not the way to be raised isRunning The guarantee;
  // `only` let stream recovery Only the unfinished part of the document.
  protected override closeOpenToolRows(
    event: SessionEvent,
    status: "cancelled" | "error",
    only?: (row: ToolCallRow) => boolean,
  ): ConversationDelta[] {
    if (this.openForegroundToolCallIds.size === 0) return [];
    const openRows: ToolCallRow[] = [];
    for (const toolCallId of this.openForegroundToolCallIds) {
      const row = this.findToolRow(toolCallId);
      // The derivative index cannot be the second authority state; before the receipt, the current snapshot row and re-examination .
      if (!row || !this.isOpenForegroundToolRow(row)) continue;
      if (only && !only(row)) continue;
      openRows.push(row);
    }
    if (openRows.length === 0) return [];
    // Set Maybe because of delay reopen Change the order of entry; rowId Additionally, it remains old after ordering timeline delta in order.
    if (openRows.length > 1) {
      openRows.sort((left, right) => left.rowId - right.rowId);
    }
    const deltas: ConversationDelta[] = [];
    const closedToolCallIds = new Set<string>();
    for (const row of openRows) {
      const next: ToolCallRow = {
        ...row,
        status,
        inputText: `${row.inputText ?? ""}${this.takePendingStreamingToolInput(row.toolCallId)}`,
        endedAt: this.ms(event),
      };
      delete next.approvalInteractionId;
      if (status === "error") {
        // executor When early retreat or event is missing, the old projections are only stop The road receipt tools;
        // success/error turn It will remain operational, cold snapshot Lack of header After being UI The wrong judgment thinking.
        next.error = {
          code: "fault.runtime.toolLifecycleIncomplete",
          message: "Tool call ended without a terminal event.",
        };
      } else {
        delete next.error;
      }
      closedToolCallIds.add(row.toolCallId);
      deltas.push({ op: "row.upserted", row: next });
    }

    const pendingInteractions = this.snapshot.pendingInteractions.filter(
      (interaction) =>
        !(
          (interaction.payload.kind === "permission" || interaction.payload.kind === "userInput") &&
          typeof interaction.payload.toolCallId === "string" &&
          closedToolCallIds.has(interaction.payload.toolCallId)
        ),
    );
    if (pendingInteractions.length !== this.snapshot.pendingInteractions.length) {
      deltas.push({ op: "state.updated", patch: { pendingInteractions } });
    }
    return deltas;
  }
}
