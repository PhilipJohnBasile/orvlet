import { ProductProjectionBackgroundEventsMethods } from "./product-projection-leaf-background-events.js";
import type {
  ContextReloadedPayload,
  DecisionReportedPayload,
  FastModeChangedPayload,
  MemoryChangeUndonePayload,
  MemoryChangedPayload,
  MemoryRecalledPayload,
  ModelFallbackPayload,
  ModelImagesOffloadedPayload,
  UnattendedFullAccessAttenuatedPayload,
  VideoAnalysisProgressPayload,
  ModelRefusedPayload,
  ModelRoutedPayload,
  ReviewLoopResultPayload,
  SessionEvent,
  StreamRuleFiredPayload,
  TaskRoutingChangedPayload,
  TaskBudgetStoppedPayload,
  TaskServiceTierChangedPayload,
  WorkingFolderReportedPayload,
} from "@orvlet/contracts";
import type { ConversationDelta } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionConfigurationEventsMethods extends ProductProjectionBackgroundEventsMethods {

  // ── config / usage ──

  /** A mid-turn switch to a fallback model, shown in the turn's work (specs/provider-neutral-models.md). */
  protected override onModelFallback(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ModelFallbackPayload;
    const turnId = this.turnIdOf(event);
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, turnId, `model-fallback:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: {
            type: "modelFallback",
            fromProvider: payload.fromModel.providerId,
            fromModel: payload.fromModel.modelId,
            toProvider: payload.toModel.providerId,
            toModel: payload.toModel.modelId,
            cause: payload.cause,
          },
        },
      },
    ];
  }

  /** The task's budget across every AI and child stopped new work: a notice row at the end of the turn (row 3231). */
  protected override onTaskBudgetStopped(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TaskBudgetStoppedPayload;
    const turnId = this.turnIdOf(event);
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, turnId, `task-budget-stopped:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "turnTailBoundary",
          marker: { type: "taskBudgetStopped", kind: payload.kind, used: payload.used, limit: payload.limit, blocked: payload.blocked },
        },
      },
    ];
  }

  /** specs/model-routing-and-review-loops.md: the task's routing setting or lead count changed. */
  protected override onTaskRoutingChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TaskRoutingChangedPayload;
    this.configTaskRoutingTouchedByEvent = true;
    const config = { ...this.snapshot.config };
    if (payload.routing) config.taskRouting = structuredClone(payload.routing);
    else delete config.taskRouting;
    return [{ op: "state.updated", patch: { config } }];
  }

  /** Per-task request tier changed (specs/session-fast-mode.md). */
  protected override onFastModeChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as FastModeChangedPayload;
    this.configFastModeTouchedByEvent = true;
    const config = { ...this.snapshot.config };
    config.fastMode = payload.enabled;
    config.serviceTierSelection = payload.enabled ? "priority" : "inherit";
    return [{ op: "state.updated", patch: { config } }];
  }

  protected override onTaskServiceTierChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TaskServiceTierChangedPayload;
    this.configFastModeTouchedByEvent = true;
    const config = { ...this.snapshot.config };
    config.serviceTierSelection = payload.selection;
    config.fastMode = payload.selection === "priority";
    return [{ op: "state.updated", patch: { config } }];
  }

  /** A step routed to another model (lead, planner, editor, refusal retry). */
  protected override onModelRouted(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ModelRoutedPayload;
    const turnId = this.turnIdOf(event);
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, turnId, `model-routed:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: {
            type: "modelRouted",
            fromProvider: payload.fromModel.providerId,
            fromModel: payload.fromModel.modelId,
            toProvider: payload.toModel.providerId,
            toModel: payload.toModel.modelId,
            rule: payload.rule,
            ...(payload.explanation?.length ? { explanation: payload.explanation.slice(0, 9).map((line) => line.slice(0, 300)) } : {}),
          },
        },
      },
    ];
  }

  /** A model refused the request; the marker offers Retry with another model. */
  protected override onModelRefused(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ModelRefusedPayload;
    const turnId = this.turnIdOf(event);
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, turnId, `model-refused:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: { type: "modelRefused", provider: payload.model.providerId, model: payload.model.modelId },
        },
      },
    ];
  }

  /** A review loop's outcome (advisor review, self-critique, tool-call review, skipped routing). */
  protected override onReviewLoopResult(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ReviewLoopResultPayload;
    const turnId = this.turnIdOf(event);
    const deltas: ConversationDelta[] = payload.discardedAssistantMessageId
      ? this.retractDiscardedStepRows(event, payload.discardedAssistantMessageId)
      : [];
    deltas.push({
      op: "row.appended",
      row: {
        ...this.rowBase(event, turnId, `review-loop:${String(event.id)}`),
        kind: "timelineMarker",
        lane: "assistantWork",
        marker: {
          type: "reviewLoop",
          kind: payload.kind,
          outcome: payload.outcome,
          summary: payload.summary,
          ...(payload.model ? { provider: payload.model.providerId, model: payload.model.modelId } : {}),
          ...(payload.round !== undefined ? { round: payload.round } : {}),
          ...(payload.toolName ? { toolName: payload.toolName } : {}),
          ...(payload.costUsd !== undefined ? { costUsd: payload.costUsd } : {}),
        },
      },
    });
    return deltas;
  }

  /**
   * Loop monitor stop (specs/loop-monitor.md): the discarded step's provisional streamed rows —
   * tool proposals whose arguments were still streaming and that were never admitted — are removed
   * with the step instead of being closed as tool errors at turn end. Truncation is used only when
   * every row from the step's first provisional row onward belongs to that step; with interleaved
   * kept rows, or a call the executor already admitted, the provisional rows are closed as
   * cancelled like a stream-rule discard and admitted rows keep their executor lifecycle.
   */
  private retractDiscardedStepRows(event: SessionEvent, assistantMessageId: string): ConversationDelta[] {
    const belongsToDiscardedStep = (row: (typeof this.snapshot.rows.window)[number]): boolean =>
      "assistantResponseId" in row && row.assistantResponseId === assistantMessageId;
    const discarded = this.snapshot.rows.window.filter(belongsToDiscardedStep);
    if (discarded.length === 0) return [];
    const fromRowId = Math.min(...discarded.map((row) => row.rowId));
    const hasAdmittedToolRow = discarded.some(
      (row) => row.kind === "toolCall" && row.status !== "inputStreaming",
    );
    const suffixIsAllDiscarded = this.snapshot.rows.window.every(
      (row) => row.rowId < fromRowId || belongsToDiscardedStep(row),
    );
    if (hasAdmittedToolRow || !suffixIsAllDiscarded) {
      return this.closeOpenToolRows(
        event,
        "cancelled",
        (row) => row.status === "inputStreaming" && row.assistantResponseId === assistantMessageId,
      );
    }
    if (this.streamingTextRowId !== null && this.streamingTextRowId >= fromRowId) {
      this.streamingTextRowId = null;
    }
    if (this.streamingReasoningRowId !== null && this.streamingReasoningRowId >= fromRowId) {
      this.streamingReasoningRowId = null;
    }
    if (this.outputContinuationTextRowId !== null && this.outputContinuationTextRowId >= fromRowId) {
      this.outputContinuationTextRowId = null;
    }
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
    return [{ op: "row.removed", fromRowId }];
  }

  protected override onVideoAnalysisProgress(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as VideoAnalysisProgressPayload;
    const turnId = this.turnIdOf(event);
    const entityId = `video-analysis:${payload.analysisId}`;
    const existing = this.snapshot.rows.window.find((row) => row.entityId === entityId && row.turnId === turnId);
    return [{ op: existing ? "row.upserted" : "row.appended", row: {
      ...(existing ?? this.rowBase(event, turnId, entityId)), kind: "timelineMarker", lane: "assistantWork",
      marker: { type: "videoAnalysis", ...payload },
    } }];
  }

  /** An external agent could not resume its stored session and started a new one (row 3227). */
  protected override onExternalAgentResumeFallback(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { agentTitle?: string };
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, this.turnIdOf(event), `resume-fallback:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: { type: "resumeFallback", agentTitle: String(payload.agentTitle ?? "The agent").slice(0, 80) },
        },
      },
    ];
  }

  /** An external agent's own project files are not (or are) trusted for the task's folder (row 3115). */
  protected override onExternalAgentFolderTrust(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { agentTitle?: string; trusted?: boolean };
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, this.turnIdOf(event), `folder-trust:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: { type: "folderTrust", agentTitle: String(payload.agentTitle ?? "The agent").slice(0, 80), trusted: payload.trusted === true },
        },
      },
    ];
  }

  /** A step repeated without the images its model rejected (specs/provider-neutral-models.md). */
  protected override onModelImagesOffloaded(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ModelImagesOffloadedPayload;
    const turnId = this.turnIdOf(event);
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, turnId, `images-offloaded:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: {
            type: "imagesOffloaded",
            provider: payload.model.providerId,
            model: payload.model.modelId,
            count: payload.omittedImageCount,
            ...(payload.describedImageCount !== undefined ? { describedCount: payload.describedImageCount } : {}),
            ...(payload.visionModel ? { visionProvider: payload.visionModel.providerId, visionModel: payload.visionModel.modelId } : {}),
          },
        },
      },
    ];
  }

  /** An unattended turn in Full access ran in Ask before changes (specs/dec-2026-audit-council-upgrades.md). */
  protected override onUnattendedFullAccessAttenuated(event: SessionEvent): ConversationDelta[] {
    const { origin, storedMode, summary } = event.payload as UnattendedFullAccessAttenuatedPayload;
    const marker = { type: "unattendedFullAccess" as const, origin, storedMode, summary };
    const row = { ...this.rowBase(event, this.turnIdOf(event), `unattended-full-access:${String(event.id)}`), kind: "timelineMarker" as const, lane: "assistantWork" as const, marker };
    return [{ op: "row.appended", row }];
  }

  /** The reply of `/cd` or `/pwd` as a notice row (specs/core-slash-commands.md, "Working folder"). */
  protected override onWorkingFolderReported(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as WorkingFolderReportedPayload;
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, this.turnIdOf(event), `working-folder:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: { type: "workingFolder", summary: payload.summary },
        },
      },
    ];
  }

  /** The reply of `/decide` as a notice row (specs/typed-decisions.md). */
  protected override onDecisionReported(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as DecisionReportedPayload;
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, this.turnIdOf(event), `decision:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: { type: "decision", summary: payload.summary, failed: payload.status !== "decided" },
        },
      },
    ];
  }

  /** The local reply of `/reload` as a notice row (specs/reload-command.md). */
  protected override onContextReloaded(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ContextReloadedPayload;
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, this.turnIdOf(event), `context-reloaded:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: { type: "contextReloaded", summary: payload.summary },
        },
      },
    ];
  }

  /**
   * A stream rule matched (specs/stream-rules.md): the discarded partial answer is emptied and
   * closed, and a notice row says the step is being retried.
   */
  protected override onStreamRuleFired(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as StreamRuleFiredPayload;
    const turnId = this.turnIdOf(event);
    const deltas: ConversationDelta[] = [];
    if (this.streamingTextRowId !== null) {
      const row = this.findRow(this.streamingTextRowId);
      this.streamingTextRowId = null;
      if (row?.kind === "assistantText") {
        const { tokenMetrics: _discardedMetrics, ...withoutTokenMetrics } = row;
        deltas.push({ op: "row.upserted", row: { ...withoutTokenMetrics, text: "", state: "interrupted" } });
      }
    }
    deltas.push(
      ...this.closeReasoningRow("interrupted"),
      ...this.closeOpenToolRows(event, "cancelled", (row) => row.status === "inputStreaming"),
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, turnId, `stream-rule:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: {
            type: "streamRuleFired",
            ruleName: payload.ruleName,
            source: payload.source,
            attempt: payload.attempt,
            maxRetries: payload.maxRetries,
          },
        },
      },
    );
    return deltas;
  }

  /**
   * A memory tool changed the project memory (specs/agent-memory.md): a marker outside the collapsed
   * work group with an Undo action.
   */
  protected override onMemoryChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as MemoryChangedPayload;
    const turnId = this.turnIdOf(event);
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, turnId, `memory-change:${payload.changeId}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: {
            type: "memoryChanged",
            changeId: payload.changeId,
            summary: payload.summary,
            undone: false,
          },
        },
      },
    ];
  }

  /**
   * Memories were recalled into this user turn automatically (specs/memory-auto-recall.md): a
   * marker outside the collapsed work group naming them.
   */
  protected override onMemoryRecalled(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as MemoryRecalledPayload;
    const turnId = this.turnIdOf(event);
    return [
      {
        op: "row.appended",
        row: {
          ...this.rowBase(event, turnId, `memory-recall:${String(event.id)}`),
          kind: "timelineMarker",
          lane: "assistantWork",
          marker: {
            type: "memoryRecalled",
            names: [...payload.names],
            // Why each memory was chosen, not the ranking mode: a memory that qualified by two
            // shared words is "keywords" even when vectors ranked the turn. A missing reason falls
            // back to the weakest claim rather than inventing "meaning".
            matchedBy: payload.names.map((_, index) => payload.matchedBy?.[index] ?? "keywords"),
            summary: payload.summary,
            ...(payload.sourceTasks ? { sourceTasks: payload.sourceTasks.slice(0, payload.names.length) } : {}),
          },
        },
      },
    ];
  }

  protected override onMemoryChangeUndone(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as MemoryChangeUndonePayload;
    const entityId = `memory-change:${payload.changeId}`;
    for (const [rowId, candidate] of this.entityIdByRowId) {
      if (candidate !== entityId) continue;
      const row = this.findRow(rowId);
      if (row?.kind !== "timelineMarker" || row.marker.type !== "memoryChanged") return [];
      return [{ op: "row.upserted", row: { ...row, marker: { ...row.marker, undone: true } } }];
    }
    return [];
  }
}
