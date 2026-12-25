import { ProductProjectionCompactGoal2Methods } from "./product-projection-leaf-compact-goal-2.js";
import { computeAvailability, computeInputRouting } from "./projection-state.js";
import type { SessionEvent, SessionForkedPayload } from "@orvlet/contracts";
import type {
  ConversationDelta,
  ConversationSnapshot,
  GoalState,
  SessionControl,
  StatePatch,
  TimelineMarkerRow,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionForkControlPatchesMethods extends ProductProjectionCompactGoal2Methods {

  // ── fork marker (forkAssistant The effect of the command)──

  protected override onSessionForked(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as SessionForkedPayload;
    const isParent = String(payload.originalSessionId) === this.snapshot.sessionId;
    if (isParent) {
      // The time line does not show forkCreated — fork the relationship is only sessions
      // The Tree/The list is presented.Old implementation nextRowId-1 It is like a production point row, and UI rendered to null
      // (Invisible pollution turn the grouping); child The first forkNotice No change.
      return [];
    }
    // child The first forkNotice (forkTimelineIsBoundary): event payload Not carrying
    // parent Side of rowId, First of all 0 occupation of place; transcript The Point → rowId The transmission is filled with the outskirts.
    const row: TimelineMarkerRow = {
      ...this.rowBase(
        event,
        this.turnIdOf(event),
        `fork:${String(payload.originalSessionId)}:${String(payload.targetMessageId ?? "unknown")}`,
      ),
      kind: "timelineMarker",
      lane: "turnTailBoundary",
      marker: {
        type: "forkNotice",
        parentSessionId: String(payload.originalSessionId),
        parentRowId: 0,
      },
    };
    return [{ op: "row.appended", row }];
  }

  // ── The internal tools ──

  // goal by undefined = Don’t move goal; by null/Objects = with the book patch The replacement ( availability The source is derived).
  // queue by undefined = Don’t move queue; held The origin ( heldQueueInputRequiresChoice)Dependency
  // queue.items.length + autoDrain, So any control/goal/queue Changes are counted from the same place A The area.
  protected override controlPatch(
    control: Partial<SessionControl>,
    goal?: GoalState | null,
    queue?: ConversationSnapshot["queue"],
  ): StatePatch {
    const next: SessionControl = { ...this.snapshot.control, ...control };
    // The first-token wait exists only while a turn runs; absent rather than null keeps snapshots of
    // idle sessions identical to those of earlier builds.
    if (next.modelWait == null || next.phase !== "running") delete next.modelWait;
    const nextGoal = goal === undefined ? this.snapshot.goal : goal;
    const nextQueue = queue ?? this.snapshot.queue;
    const context = {
      phase: next.phase,
      goalStatus: nextGoal?.status ?? null,
      // compacting Not independent phase (Closed from, from activeWorks of origin.
      compacting: next.activeWorks.some((work) => work.kind === "compact"),
      goalVerifying: next.activeWorks.some((work) => work.kind === "goalVerifier"),
      queueLength: nextQueue.items.length,
      autoDrain: nextQueue.autoDrain,
    };
    return {
      control: next,
      ...(goal === undefined ? {} : { goal }),
      ...(queue === undefined ? {} : { queue }),
      availability: computeAvailability(context),
      inputRouting: computeInputRouting(context, this.snapshot.config.followupMode),
    };
  }

  // goal Changes at the time patch (availability and goal The source, phase/activeWorks No change).
  protected override goalPatch(goal: GoalState | null): StatePatch {
    return {
      goal,
      availability: computeAvailability(this.deriveContext({ goal })),
    };
  }

  // queue Changes at the time patch: queue The length/autoDrain influence held The Driving → Synchronize the recount A The area.
  protected override queuePatch(queue: ConversationSnapshot["queue"]): StatePatch {
    const context = this.deriveContext({ queue });
    return {
      queue,
      availability: computeAvailability(context),
      inputRouting: computeInputRouting(context, this.snapshot.config.followupMode),
    };
  }

  protected override deriveContext(overrides: {
    goal?: GoalState | null;
    queue?: ConversationSnapshot["queue"];
  }) {
    const goal = overrides.goal === undefined ? this.snapshot.goal : overrides.goal;
    const queue = overrides.queue ?? this.snapshot.queue;
    return {
      phase: this.snapshot.control.phase,
      goalStatus: goal?.status ?? null,
      compacting: this.snapshot.control.activeWorks.some((work) => work.kind === "compact"),
      goalVerifying: this.snapshot.control.activeWorks.some((work) => work.kind === "goalVerifier"),
      queueLength: queue.items.length,
      autoDrain: queue.autoDrain,
    };
  }
}
