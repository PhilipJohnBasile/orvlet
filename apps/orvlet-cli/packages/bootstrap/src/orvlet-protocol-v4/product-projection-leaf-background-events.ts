import { ProductProjectionSubagentEventsMethods } from "./product-projection-leaf-subagent-events.js";
import type { DynamicWorkflowRunProgressPayload, SessionEvent } from "@orvlet/contracts";
import { resolveOrvletBackgroundTaskControlKind } from "@orvlet/shared";
import {
  type BackgroundWorkSummary,
  type ConversationDelta,
  type WorkflowRunProgressEnvelope,
  reduceWorkflowRunsState,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionBackgroundEventsMethods extends ProductProjectionSubagentEventsMethods {

  // cancelBackgroundWork: The life cycle ( BackgroundTaskStarted/Updated/Completed)
  // → to maintain snapshot.backgroundWorks (Background work read it rendering + cancel The entrance).
  // taskId≡workId No need for translation; status Returning to summary of 4 Closed the list.
  protected override onBackgroundTaskLifecycle(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as {
      taskId?: string;
      toolName?: string;
      taskKind?: string;
      command?: string;
      description?: string;
      status?: string;
      cancellable?: boolean;
      stoppedBy?: "user" | "agent";
      blocked?: boolean;
      childSessionId?: string;
      totalTokens?: number;
    };
    const workId = payload.taskId;
    if (!workId) return [];
    const prev = this.snapshot.backgroundWorks;
    const existing = prev.find((work) => work.workId === workId);
    const legacyKind = resolveOrvletBackgroundTaskControlKind(payload);
    // Use of New Events runtime The manifestation taskKind; The old event united shared resolver,
    // can no longer be there reducer Dispersed inside Agent/Task/subagent The string branch.
    // "workflow" is workflow run (Previously mistaken bash); legacy resolver There is no value, because
    // legacy `Workflow` the tools are intentionally returned bash — both are different things, sharing categories will make the panel mixed together.
    const kind: BackgroundWorkSummary["kind"] =
      payload.taskKind === "subagent"
        ? "subagent"
        : payload.taskKind === "bash"
          ? "bash"
          : payload.taskKind === "workflow"
            ? "workflow"
            : payload.taskKind === "monitor"
              ? "monitor"
              : legacyKind === "agent"
              ? "subagent"
              : legacyKind === "bash"
                ? "bash"
                : (existing?.kind ?? "bash");
    // event status (running/completed/failed/timed_out/cancelled/spawn_error/lost)
    // → summary status (running/resultPending/failed/cancelled).
    const rawStatus = payload.status ?? "running";
    const status: "running" | "resultPending" | "failed" | "cancelled" =
      rawStatus === "running"
        ? "running"
        : rawStatus === "cancelled"
          ? "cancelled"
          : rawStatus === "completed"
            ? "resultPending"
            : "failed";
    const title =
      payload.description?.trim() ||
      payload.command?.trim() ||
      existing?.title ||
      payload.toolName ||
      workId;
    const command = payload.command?.trim().slice(0, 4000) || existing?.command;
    const next: BackgroundWorkSummary = {
      workId,
      kind,
      title,
      status,
      startedAt: existing?.startedAt ?? this.ms(event),
      ...(status === "running" ? {} : { endedAt: this.ms(event) }),
      ...(typeof payload.cancellable === "boolean"
        ? { cancellable: payload.cancellable }
        : existing?.cancellable !== undefined
          ? { cancellable: existing.cancellable }
          : {}),
      ...(typeof payload.blocked === "boolean"
        ? { blocked: payload.blocked }
        : existing?.blocked !== undefined
          ? { blocked: existing.blocked }
          : {}),
      ...(status === "cancelled" && (payload.stoppedBy ?? existing?.stoppedBy)
        ? { stoppedBy: (payload.stoppedBy ?? existing?.stoppedBy)! }
        : {}),
      anchorRowId: existing?.anchorRowId ?? null,
      ...(payload.childSessionId
        ? { childSessionId: payload.childSessionId }
        : existing?.childSessionId
          ? { childSessionId: existing.childSessionId }
          : {}),
      ...(typeof payload.totalTokens === "number" && payload.totalTokens >= 0
        ? { totalTokens: Math.floor(payload.totalTokens) }
        : existing?.totalTokens !== undefined
          ? { totalTokens: existing.totalTokens }
          : {}),
      // Command text of a shell work for the desktop's Background tasks pane (specs/background-tasks.md).
      ...(kind === "bash" && command ? { command } : {}),
    };
    // No change in content delta.
    if (
      existing &&
      existing.status === next.status &&
      existing.title === next.title &&
      existing.kind === next.kind &&
      existing.cancellable === next.cancellable &&
      existing.blocked === next.blocked &&
      existing.stoppedBy === next.stoppedBy &&
      existing.childSessionId === next.childSessionId &&
      existing.command === next.command &&
      existing.totalTokens === next.totalTokens
    ) {
      return [];
    }
    const backgroundWorks = existing
      ? prev.map((work) => (work.workId === workId ? next : work))
      : [...prev, next];
    return [{ op: "state.updated", patch: { backgroundWorks } }];
  }

  // ── dwf Operating in real time: DynamicWorkflowRunProgress → workflowRuns The state key ──
  // A motor RunEvent A session event, in which a key-level replacement is agreed. Go reducer Not the side path,
  // So permanent, recoverable, cold recovery is free (examples: subagents The key).
  //
  // The agreement is in @orvlet/shared of workflow-runs-reducer (and the state schema to live together : ) TUI Mirror to be used
  // The same signature, in both places, is written one is two hours.
  // Only the unclean part of the project remains here — take the load from the incident cover, make a new state state.updated.
  protected override onDynamicWorkflowRunProgress(event: SessionEvent): ConversationDelta[] {
    // Turn first contracts There are boundaries payload, Give it again shared Structural input: This value is"The two sides are not moving"
    // compile-time gate ( shared Not to reverse dependence contracts, Therefore, the type of entry can only be structured defined).
    const envelope: WorkflowRunProgressEnvelope = {
      ...(event.payload as DynamicWorkflowRunProgressPayload),
      // Event time for per-ask start and end (specs/background-tasks.md); the reducer has no clock.
      at: this.ms(event),
    };
    const workflowRuns = reduceWorkflowRunsState(this.snapshot.workflowRuns, envelope);
    // null = No change in terms (unvalid event or the same event is re-represented): property delta, revision Not to lift.
    if (workflowRuns === null) return [];
    return [{ op: "state.updated", patch: { workflowRuns } }];
  }

  protected override removeQueueItems(ids: readonly string[]): ConversationDelta[] {
    const idSet = new Set(ids);
    for (const id of ids) this.deliveryByPendingInputId.delete(id);
    const items = this.snapshot.queue.items
      .filter((item) => !idSet.has(item.queueItemId))
      .map((item, index) =>
        item.order.queuePosition === index
          ? item
          : { ...item, order: { ...item.order, queuePosition: index } },
      );
    if (items.length === this.snapshot.queue.items.length) return [];
    return [
      {
        op: "state.updated",
        patch: this.queuePatch({ ...this.snapshot.queue, items }),
      },
    ];
  }
}
