import { ProductProjectionModelUsageMethods } from "./product-projection-leaf-model-usage.js";
import {
  compactMarkerStrategy,
  mapCompactMarkerOrigin,
  mapCompactMarkerStatus,
  mapGoalStatus,
} from "./projection-rows.js";
import type {
  CompactLifecyclePayload,
  SessionEvent,
  TargetChangedPayload,
} from "@orvlet/contracts";
import type {
  ConversationDelta,
  GoalState,
  TimelineMarkerPayload,
  TimelineMarkerRow,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionCompactGoal1Methods extends ProductProjectionModelUsageMethods {

  // ── compact marker (compact The effect of the command)──
  // the same operationId The whole life cycle is the same marker row: running → success/failed/noop/cancelled.
  // It belongs to: marker Falling at the end of the event when it arrives, the client’s zero attributes to logic.

  protected override onCompactLifecycle(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as CompactLifecyclePayload & {
      anchorMessageId?: string;
      tailStartMessageId?: string;
    };
    const existingRowId = this.compactMarkerRowIdByOperationId.get(payload.operationId);
    const existingRow = existingRowId !== undefined ? this.findRow(existingRowId) : undefined;
    const prev =
      existingRow?.kind === "timelineMarker" && existingRow.marker.type === "compact"
        ? existingRow.marker
        : undefined;

    const status = mapCompactMarkerStatus(payload.status);
    if (status === "success") {
      const coverageMessageId = payload.tailStartMessageId ?? payload.anchorMessageId;
      const coverageRowId = coverageMessageId ? this.rowIdForMessageId(coverageMessageId) : null;
      if (coverageRowId !== null) {
        this.stableCompactCoverageBoundaryRowId = Math.max(
          this.stableCompactCoverageBoundaryRowId ?? 0,
          coverageRowId,
        );
        for (const [rowId, entityId] of this.entityIdByRowId) {
          if (rowId > this.stableCompactCoverageBoundaryRowId) continue;
          const target = this.editTargetByEntityId.get(entityId);
          if (target && !target.coveredByStableCompact) {
            this.editTargetByEntityId.set(entityId, {
              ...target,
              coveredByStableCompact: true,
            });
          }
        }
      }
    }
    const tokensAfter =
      payload.truePostCompactTokenCount ?? payload.postCompactTokenCount ?? prev?.tokensAfter;
    const strategy = compactMarkerStrategy(payload.reason) ?? prev?.strategy;
    const marker: TimelineMarkerPayload = {
      type: "compact",
      origin: prev?.origin ?? mapCompactMarkerOrigin(payload.trigger),
      status,
      ...(strategy ? { strategy } : {}),
      ...(payload.status === "retrying" && payload.attempt !== undefined && payload.maxAttempts !== undefined
        ? { retry: { attempt: payload.attempt, maxAttempts: payload.maxAttempts, ...(payload.retryAt !== undefined ? { retryAt: payload.retryAt } : {}) } }
        : {}),
      // The final event is brought token The number; upsert The time is known ( retry Not clear to zero).
      ...(payload.preCompactTokenCount !== undefined || prev?.tokensBefore !== undefined
        ? { tokensBefore: payload.preCompactTokenCount ?? prev?.tokensBefore }
        : {}),
      ...(tokensAfter !== undefined ? { tokensAfter } : {}),
      // summary The full text ref with (with) toolOutput/get); using summaryMessageId occupation of place.
      ...(payload.summaryMessageId !== undefined || prev?.summaryRef
        ? {
            summaryRef:
              payload.summaryMessageId !== undefined
                ? String(payload.summaryMessageId)
                : prev?.summaryRef,
          }
        : {}),
      ...(payload.summaryText !== undefined || prev?.summaryText
        ? { summaryText: payload.summaryText ?? prev?.summaryText }
        : {}),
    };

    const deltas: ConversationDelta[] = [];
    if (existingRow?.kind === "timelineMarker") {
      deltas.push({
        op: "row.upserted",
        row: {
          ...existingRow,
          marker,
          ...(payload.sourceCommandId ? { sourceCommandId: payload.sourceCommandId } : {}),
        },
      });
    } else {
      const row: TimelineMarkerRow = {
        ...this.rowBase(event, this.turnIdOf(event), String(payload.operationId)),
        kind: "timelineMarker",
        lane: "assistantWork",
        marker,
        ...(payload.sourceCommandId ? { sourceCommandId: payload.sourceCommandId } : {}),
      };
      this.compactMarkerRowIdByOperationId.set(payload.operationId, row.rowId);
      deltas.push({ op: "row.appended", row });
    }

    // compacting to enter activeWorks (guard The same source: compactOperationLock /
    // compactingAcceptsFutureInput This is driven by, and formal-proof evaluateCompacting to match).
    const otherWorks = this.snapshot.control.activeWorks.filter((work) => work.kind !== "compact");
    if (status === "running") {
      deltas.push({
        op: "state.updated",
        patch: this.controlPatch({
          activeWorks: [...otherWorks, { kind: "compact", startedAt: this.ms(event) }],
          canStop: true,
          stopState: otherWorks.length > 0 && this.snapshot.control.stopState === "stopping"
            ? "stopping" : "stoppable",
          stopTargetKind: otherWorks.length > 0 ? "mixed" : "compact",
        }),
      });
    } else {
      deltas.push({
        op: "state.updated",
        patch: this.controlPatch({
          activeWorks: otherWorks,
          ...(otherWorks.length === 0
            ? {
                canStop: false,
                stopState: "idle" as const,
                stopTargetKind: "unknown" as const,
              }
            : {}),
        }),
      });
    }

    // compact success → context The water level is down immediately usage.contextWindow to update).
    if (status === "success" && tokensAfter !== undefined) {
      this.contextWindowState.usedTokens = tokensAfter;
      const maxTokens =
        this.snapshot.usage.contextWindow?.maxTokens ?? this.contextWindowState.maxTokens;
      deltas.push({
        op: "state.updated",
        patch: {
          usage: {
            ...this.snapshot.usage,
            contextWindow:
              maxTokens === null
                ? null
                : {
                    usedTokens: tokensAfter,
                    maxTokens,
                    autoCompactThresholdTokens:
                      this.snapshot.usage.contextWindow?.autoCompactThresholdTokens ?? null,
                  },
          },
        },
      });
    }
    return deltas;
  }

  // ── goal The state machine──

  protected override onTargetChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TargetChangedPayload;
    switch (payload.action) {
      case "set": {
        if (!payload.target) return [];
        // The new goal: iteration/verifications to zero.
        // goalSet is stateOnly — no, I’m not timeline row (old realization
        // of goalSet marker It is “in” window rendering null"Invisible, contaminated turn The group is determined,
        // The goal shows goal The panel/The state area.
        const goal: GoalState = {
          targetId: payload.target.targetID,
          objective: payload.target.objective,
          summaryTitle: payload.target.summaryTitle,
          tokenBudget: payload.target.tokenBudget ?? null,
          costBudgetUsd: payload.target.costBudgetUsd ?? null,
          timeUsedSeconds: payload.target.timeUsedSeconds,
          activeRunStartedAtMs: payload.target.activeRunStartedAtMs ?? null,
          status: mapGoalStatus(payload.target.status),
          iteration: 0,
          verifications: [],
          iterations: [],
        };
        return [{ op: "state.updated", patch: this.goalPatch(goal) }];
      }
      case "cleared": {
        if (!this.snapshot.goal) return [];
        return [{ op: "state.updated", patch: this.goalPatch(null) }];
      }
      default: {
        // status_updated / run_started / run_finished / usage_accounted / summary_updated:
        // Synchronize updating time and summary title. old realization only compares status, It will sweat 1 More than a second run accounting
        // and summaryTitle Updated, resulting in updating before UI Unconformity is.
        const goal = this.snapshot.goal;
        if (!goal || !payload.target) return [];
        const nextGoal: GoalState = {
          ...goal,
          targetId: payload.target.targetID,
          objective: payload.target.objective,
          summaryTitle: payload.target.summaryTitle,
          tokenBudget: payload.target.tokenBudget ?? null,
          costBudgetUsd: payload.target.costBudgetUsd ?? null,
          timeUsedSeconds: payload.target.timeUsedSeconds,
          activeRunStartedAtMs: payload.target.activeRunStartedAtMs ?? null,
          status: mapGoalStatus(payload.target.status),
        };
        if (
          nextGoal.targetId === goal.targetId &&
          nextGoal.objective === goal.objective &&
          nextGoal.summaryTitle === goal.summaryTitle &&
          (nextGoal.tokenBudget ?? null) === (goal.tokenBudget ?? null) &&
          (nextGoal.costBudgetUsd ?? null) === (goal.costBudgetUsd ?? null) &&
          nextGoal.timeUsedSeconds === goal.timeUsedSeconds &&
          nextGoal.activeRunStartedAtMs === goal.activeRunStartedAtMs &&
          nextGoal.status === goal.status
        ) {
          return [];
        }
        return [{ op: "state.updated", patch: this.goalPatch(nextGoal) }];
      }
    }
  }
}
