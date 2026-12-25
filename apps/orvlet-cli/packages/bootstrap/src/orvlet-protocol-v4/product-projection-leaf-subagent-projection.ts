import { ProductProjectionQueueModeMethods } from "./product-projection-leaf-queue-mode.js";
import type {
  ConversationDelta,
  ConversationRow,
  ConversationSnapshot,
  RunningSubagentSummary,
  SubagentProjectionState,
  SubagentRow,
} from "@orvlet/shared/orvlet-protocol-v4";


const EMPTY_SUBAGENTS: SubagentProjectionState = {
  revision: 0, childSessionIds: [], running: [], endedTotal: 0,
};

const childIndex = new WeakMap<string[], Set<string>>();
const runningIndex = new WeakMap<RunningSubagentSummary[], Map<string, RunningSubagentSummary>>();

function compareRunning(left: RunningSubagentSummary, right: RunningSubagentSummary): number {
  return (right.startedAt ?? 0) - (left.startedAt ?? 0)
    || right.childSessionId.localeCompare(left.childSessionId);
}

function runningPosition(running: readonly RunningSubagentSummary[], item: RunningSubagentSummary): number {
  let low = 0;
  let high = running.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareRunning(running[middle]!, item) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

type InteractionStatuses = ReadonlyMap<string, RunningSubagentSummary["status"]>;
type Pending = ConversationSnapshot["pendingInteractions"];
type Background = ConversationSnapshot["backgroundWorks"];
const interactionIndex = new WeakMap<Pending, WeakMap<Background, InteractionStatuses>>();

function subagentInteractionStatuses(pending: Pending, background: Background): InteractionStatuses {
  let byBackground = interactionIndex.get(pending);
  if (!byBackground) {
    byBackground = new WeakMap();
    interactionIndex.set(pending, byBackground);
  }
  const cached = byBackground.get(background);
  if (cached) return cached;
  const statuses = new Map<string, RunningSubagentSummary["status"]>();
  for (const work of background) {
    if (work.kind === "subagent" && work.status === "running" && work.blocked && work.childSessionId) {
      statuses.set(work.childSessionId, "blocked");
    }
  }
  for (const interaction of pending) {
    if ("origin" in interaction.payload && interaction.payload.origin?.kind === "subagent") {
      statuses.set(interaction.payload.origin.childSessionId, "waiting");
    }
  }
  byBackground.set(background, statuses);
  return statuses;
}

function summarize(
  row: SubagentRow,
  childSessionId: string,
  previous: RunningSubagentSummary | undefined,
  statuses: InteractionStatuses,
): RunningSubagentSummary {
  return {
    childSessionId,
    agentId: row.entityId,
    ...(row.parentToolCallId ? { toolCallId: row.parentToolCallId } : {}),
    subagentType: row.subagentType,
    title: previous?.title || row.summaryText.trim() || row.subagentType,
    status: statuses.get(childSessionId) ?? "running",
    ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
  };
}

function sameSummary(left: RunningSubagentSummary, right: RunningSubagentSummary): boolean {
  return left.agentId === right.agentId && left.toolCallId === right.toolCallId
    && left.subagentType === right.subagentType && left.title === right.title
    && left.status === right.status && left.startedAt === right.startedAt;
}

function publish(
  previous: SubagentProjectionState,
  childSessionIds: string[],
  running: RunningSubagentSummary[],
): ConversationDelta[] {
  if (childSessionIds === previous.childSessionIds && running === previous.running) return [];
  // Build lookup indexes when emitting the changed arrays. The next streaming update reuses them.
  if (childSessionIds !== previous.childSessionIds) {
    childIndex.set(childSessionIds, new Set(childSessionIds));
  }
  if (running !== previous.running) {
    runningIndex.set(running, new Map(running.map((item) => [item.childSessionId, item])));
  }
  return [{
    op: "state.updated",
    patch: {
      subagents: {
        revision: previous.revision + 1,
        childSessionIds,
        running,
        endedTotal: childSessionIds.length - running.length,
      },
    },
  }];
}

export abstract class ProductProjectionSubagentProjectionMethods extends ProductProjectionQueueModeMethods {
  // Reconciliation replaces the index so an atomic candidate can safely share its parent's copy.
  protected override latestDuplicateSubagentRows: ReadonlyMap<string, number> = new Map();
  protected override reconcileSubagents = false;

  protected override materializeSubagentProjection(
    reduced: readonly ConversationDelta[],
  ): ConversationDelta[] {
    let before: SubagentRow | undefined;
    let after: SubagentRow | undefined;
    let touched = false;
    let reconcile = this.reconcileSubagents;
    let pending = this.snapshot.pendingInteractions;
    let background = this.snapshot.backgroundWorks;
    for (const delta of reduced) {
      if (delta.op === "state.updated") {
        pending = delta.patch.pendingInteractions ?? pending;
        background = delta.patch.backgroundWorks ?? background;
        continue;
      }
      if (delta.op === "row.removed") {
        reconcile = true;
        continue;
      }
      const existing = delta.op === "row.appended" ? undefined : this.findRow(
        delta.op === "row.delta" ? delta.rowId : delta.row.rowId,
      );
      const next = delta.op === "row.delta"
        ? (existing?.kind === "subagent" ? this.prospectiveSubagentRow(existing, [delta], 0) : null)
        : delta.row;
      if (existing?.kind !== "subagent" && next?.kind !== "subagent") continue;
      if (touched) reconcile = true;
      touched = true;
      before = existing?.kind === "subagent" ? existing : undefined;
      after = next?.kind === "subagent" ? next : undefined;
      // An existing timeline row acquiring or losing an identity can change first-appearance order.
      if (delta.op !== "row.appended" && before?.childSessionId !== after?.childSessionId) {
        reconcile = true;
      }
    }
    const statusesChanged = pending !== this.snapshot.pendingInteractions
      || background !== this.snapshot.backgroundWorks;
    if (!touched && !reconcile && !statusesChanged) return [];

    const previous = this.snapshot.subagents ?? EMPTY_SUBAGENTS;
    const children = childIndex.get(previous.childSessionIds) ?? new Set(previous.childSessionIds);
    childIndex.set(previous.childSessionIds, children);
    const byId = runningIndex.get(previous.running)
      ?? new Map(previous.running.map((item) => [item.childSessionId, item]));
    runningIndex.set(previous.running, byId);
    const childId = after?.childSessionId;
    if (childId && !before && children.has(childId)) {
      reconcile = true;
    }
    const statuses = subagentInteractionStatuses(pending, background);
    if (reconcile) {
      return this.reconcileSubagentProjection(reduced, previous, byId, statuses);
    }

    let { childSessionIds, running } = previous;
    const latestDuplicate = childId ? this.latestDuplicateSubagentRows.get(childId) : undefined;
    if (after && childId && !this.invalidSubagentChildSessionIds.has(childId)
      && (latestDuplicate === undefined || latestDuplicate === after.rowId)) {
      if (!children.has(childId)) childSessionIds = [...childSessionIds, childId];
      const oldItem = byId.get(childId);
      const nextItem = after.status === "running" ? summarize(after, childId, oldItem, statuses) : undefined;
      if ((oldItem || nextItem) && !(oldItem && nextItem && sameSummary(oldItem, nextItem))) {
        running = [...running];
        if (oldItem) running.splice(runningPosition(running, oldItem), 1);
        if (nextItem) running.splice(runningPosition(running, nextItem), 0, nextItem);
      }
    }
    if (statusesChanged) {
      let updated: RunningSubagentSummary[] | undefined;
      for (let index = 0; index < running.length; index += 1) {
        const item = running[index]!;
        const status = statuses.get(item.childSessionId) ?? "running";
        if (status === item.status) continue;
        updated ??= [...running];
        updated[index] = { ...item, status };
      }
      running = updated ?? running;
    }
    return publish(previous, childSessionIds, running);
  }

  private reconcileSubagentProjection(
    reduced: readonly ConversationDelta[],
    previous: SubagentProjectionState,
    previousRunningById: ReadonlyMap<string, RunningSubagentSummary>,
    statuses: InteractionStatuses,
  ): ConversationDelta[] {
    this.reconcileSubagents = false;
    const latestDuplicates = new Map<string, number>();
    const latestRowByChildId = new Map<string, SubagentRow>();
    const collectSubagentRow = (row: SubagentRow | null): void => {
      if (row?.childSessionId && !this.invalidSubagentChildSessionIds.has(row.childSessionId)) {
        if (latestRowByChildId.has(row.childSessionId)) latestDuplicates.set(row.childSessionId, row.rowId);
        latestRowByChildId.set(row.childSessionId, row);
      }
    };
    // Reconciliation visits indexed subagent rows and applies the pending deltas in timeline order.
    const currentRowIds = new Set(this.subagentRowIdByAgentId.values());
    for (const delta of reduced) {
      if (delta.op === "row.upserted") {
        if (delta.row.kind === "subagent" || this.findRow(delta.row.rowId)?.kind === "subagent") {
          currentRowIds.add(delta.row.rowId);
        }
      } else if (delta.op === "row.delta" && this.findRow(delta.rowId)?.kind === "subagent") {
        currentRowIds.add(delta.rowId);
      }
    }
    const currentRows: Array<{ rowIndex: number; row: ConversationRow }> = [];
    for (const rowId of currentRowIds) {
      const rowIndex = this.rowIndexById.get(rowId);
      const row = rowIndex === undefined ? undefined : this.snapshot.rows.window[rowIndex];
      if (rowIndex !== undefined && row !== undefined) currentRows.push({ rowIndex, row });
    }
    currentRows.sort((left, right) => left.rowIndex - right.rowIndex);
    for (const { row } of currentRows) {
      collectSubagentRow(this.prospectiveSubagentRow(row, reduced, 0));
    }
    for (let index = 0; index < reduced.length; index += 1) {
      const delta = reduced[index]!;
      if (delta.op !== "row.appended") continue;
      collectSubagentRow(this.prospectiveSubagentRow(delta.row, reduced, index + 1));
    }

    this.latestDuplicateSubagentRows = latestDuplicates;
    const childSessionIds = [...latestRowByChildId.keys()];
    const running: RunningSubagentSummary[] = [];
    for (const [childSessionId, row] of latestRowByChildId) {
      if (row.status === "running") {
        running.push(summarize(row, childSessionId, previousRunningById.get(childSessionId), statuses));
      }
    }
    running.sort(compareRunning);
    return publish(previous,
      childSessionIds.length === previous.childSessionIds.length &&
        childSessionIds.every((id, index) => id === previous.childSessionIds[index])
        ? previous.childSessionIds : childSessionIds,
      running.length === previous.running.length &&
        running.every((item, index) => item.childSessionId === previous.running[index]!.childSessionId &&
          sameSummary(item, previous.running[index]!))
        ? previous.running : running,
    );
  }

  private prospectiveSubagentRow(
    row: ConversationRow,
    reduced: readonly ConversationDelta[],
    startIndex: number,
  ): SubagentRow | null {
    let prospective: ConversationRow | null = row;
    for (let index = startIndex; index < reduced.length && prospective; index += 1) {
      const delta = reduced[index]!;
      switch (delta.op) {
        case "row.appended":
        case "state.updated":
          break;
        case "row.upserted":
          if (delta.row.rowId === prospective.rowId) prospective = delta.row;
          break;
        case "row.delta":
          if (
            delta.rowId === prospective.rowId &&
            delta.path === "summaryText" &&
            prospective.kind === "subagent"
          ) {
            prospective = {
              ...prospective,
              summaryText: prospective.summaryText + delta.append,
            };
          }
          break;
        case "row.removed":
          if (prospective.rowId >= delta.fromRowId) prospective = null;
          break;
        default: {
          const exhaustiveDelta: never = delta;
          return exhaustiveDelta;
        }
      }
    }
    return prospective?.kind === "subagent" ? prospective : null;
  }
}
