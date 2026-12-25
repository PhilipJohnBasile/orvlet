import type { StepRunStatus } from "@/components/workflow-graph/types.js";
import type { TimelinePill } from "./timeline-model.js";

/**
 * Station participant roster: partitions participants of a station phase when exceeding thresholds.
 * Displays pinned priority pills plus a "+n more" indicator, shared across cards, summary digests, and side panes.
 */

/** Participants <= this many pills = compact height. */
export const ROSTER_THRESHOLD = 6;
/** Number of pinned pills on the card: 5 + n overflow. */
export const ROSTER_PINS_CARD = 5;
/** Number of pinned pills on the side panel. */
export const ROSTER_PINS_PANE = 5;
/** Maximum running items to pin as stragglers. */
export const STRAGGLER_LIMIT = 3;
/** Number of preview avatar items in the overflow row. */
export const ROSTER_DECK = 3;

export type RosterCounts = Record<StepRunStatus, number>;

export interface StationRoster {
  /** Pinned pills: failed -> asking -> stragglers -> remaining in participant order. */
  pinned: TimelinePill[];
  /** Remaining participants (not pinned): in participant order. */
  rest: TimelinePill[];
  /** All participants (including pinned ones) counted by status; static pills counted as pending. */
  counts: RosterCounts;
  total: number;
}

/** Static (unrun) and pending are equivalent for display and count. */
export function pillStatusOf(pill: Pick<TimelinePill, "status">): StepRunStatus {
  return pill.status ?? "pending";
}

/** Unique key (`siteId@ordinal`) for participant instances. */
export function pillInstanceKey(pill: Pick<TimelinePill, "instance">): string | undefined {
  return pill.instance === undefined
    ? undefined
    : `${pill.instance.siteId}@${pill.instance.ordinal}`;
}

export function rosterCounts(pills: readonly TimelinePill[]): RosterCounts {
  const counts: RosterCounts = { done: 0, failed: 0, pending: 0, running: 0 };
  for (const pill of pills) counts[pillStatusOf(pill)] += 1;
  return counts;
}

/** Priority order for attention: failed takes precedence, followed by running, pending, and completed. */
export const ATTENTION_ORDER: readonly StepRunStatus[] = ["failed", "running", "pending", "done"];
const ATTENTION_RANK: Record<StepRunStatus, number> = {
  failed: 0,
  running: 1,
  pending: 2,
  done: 3,
};

/** Stable attention order: preserves participant order within the same status class. */
function byAttention(pills: readonly TimelinePill[]): TimelinePill[] {
  return pills
    .map((pill, index) => ({ index, pill }))
    .sort(
      (left, right) =>
        ATTENTION_RANK[pillStatusOf(left.pill)] - ATTENTION_RANK[pillStatusOf(right.pill)] ||
        left.index - right.index,
    )
    .map((entry) => entry.pill);
}

export function stationRoster(
  pills: readonly TimelinePill[],
  options: { pins: number },
): StationRoster | undefined {
  if (pills.length <= ROSTER_THRESHOLD) return undefined;
  const counts = rosterCounts(pills);

  const pinned: TimelinePill[] = [];
  const pin = (pill: TimelinePill) => {
    if (pinned.length < options.pins && !pinned.includes(pill)) pinned.push(pill);
  };
  for (const pill of pills) if (pillStatusOf(pill) === "failed") pin(pill);
  for (const pill of pills) if (pill.asking === true) pin(pill);
  if (counts.running <= STRAGGLER_LIMIT) {
    for (const pill of pills) if (pillStatusOf(pill) === "running") pin(pill);
  }
  for (const pill of pills) pin(pill);

  const rest = pills.filter((pill) => !pinned.includes(pill));
  return { counts, pinned, rest, total: pills.length };
}

/** Content for the "+n more" overflow row on a card. */
export interface RosterMore {
  /** The number of remaining participants not pinned. */
  count: number;
  /** Attention-ranked preview sample (failed -> running -> pending -> done). */
  deck: TimelinePill[];
  /** Count of failed participants among the overflow items. */
  failed: number;
}

export function rosterMore(roster: StationRoster, deck: number = ROSTER_DECK): RosterMore {
  const pinnedFailed = roster.pinned.filter((pill) => pillStatusOf(pill) === "failed").length;
  return {
    count: roster.rest.length,
    deck: byAttention(roster.rest).slice(0, deck),
    failed: roster.counts.failed - pinnedFailed,
  };
}

/** A grouped slice of remaining participants with identical status. */
export interface RollGroup {
  status: StepRunStatus;
  pills: TimelinePill[];
}

/** Groups overflow participants by status in attention order, filtering out empty groups. */
export function rosterRoll(roster: StationRoster): RollGroup[] {
  return ATTENTION_ORDER.map((status) => ({
    pills: roster.rest.filter((pill) => pillStatusOf(pill) === status),
    status,
  })).filter((group) => group.pills.length > 0);
}
