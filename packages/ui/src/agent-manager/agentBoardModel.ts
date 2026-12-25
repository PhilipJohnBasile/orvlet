// Agent Manager board (specs/agent-manager.md "Board"). Pure: the column of every entry is derived
// from facts the window already holds (entry status, the completed flag, the pull request watch's
// derived status) and is never stored. Nothing here performs I/O or owns task state.
import type { PullRequestWatchStatus, PullRequestWatchView } from "@orvlet/shared";
import {
  AGENT_MANAGER_LOCAL_HOST,
  isLiveAgentManagerStatus,
  type AgentManagerEntry,
  type AgentManagerGroup,
  type AgentManagerStatus,
} from "@/agent-manager/agentManagerModel.js";

export type AgentBoardColumnId =
  | "working"
  | "needsYou"
  | "failed"
  | "review"
  | "changes"
  | "ready"
  | "done";

/** Left-to-right column order. */
export const AGENT_BOARD_COLUMNS: readonly AgentBoardColumnId[] = [
  "working",
  "needsYou",
  "failed",
  "review",
  "changes",
  "ready",
  "done",
];

/** Settled tasks stay on the board this long after their last activity (open pull requests stay). */
export const AGENT_BOARD_RECENT_MS = 7 * 24 * 60 * 60 * 1000;

export type AgentManagerLayout = "list" | "board" | "graph";
export const AGENT_MANAGER_LAYOUT_STORAGE_KEY = "orvlet-agent-manager-layout";

/** What the board knows about a task's pull request: the watch's derived status. */
export interface AgentBoardPullRequestFacts {
  status: PullRequestWatchStatus;
  /** A paused watch whose pull request merged or closed keeps that outcome without facts. */
  ended?: "merged" | "closed";
}

export interface AgentBoardColumnFacts {
  status: AgentManagerStatus;
  completed: boolean;
  pullRequest: AgentBoardPullRequestFacts | null;
}

function pullRequestOutcome(pr: AgentBoardPullRequestFacts): PullRequestWatchStatus {
  return pr.ended ?? pr.status;
}

/** True while the watched pull request is neither merged nor closed. */
export function isAgentBoardPullRequestOpen(pr: AgentBoardPullRequestFacts | null): boolean {
  if (!pr) return false;
  const outcome = pullRequestOutcome(pr);
  return outcome !== "merged" && outcome !== "closed";
}

/** The column of one entry; first match wins (specs/agent-manager.md "Column derivation"). */
export function deriveAgentBoardColumn(facts: AgentBoardColumnFacts): AgentBoardColumnId {
  const { status, completed, pullRequest } = facts;
  if (status === "approval" || status === "question") return "needsYou";
  if (status === "running") return "working";
  const outcome = pullRequest ? pullRequestOutcome(pullRequest) : null;
  if (outcome === "merged") return "done";
  if (completed) return "done";
  if (status === "failed") return "failed";
  switch (outcome) {
    case "ci-failing":
    case "conflicts":
    case "changes-requested":
      return "changes";
    case "mergeable":
      return "ready";
    case "checks-pending":
    case "review-pending":
    case "approved":
    case "unknown":
      return "review";
    default:
      return "done";
  }
}

/** The board's view of a watch: its status, how it ended, and whether this window may offer Merge. */
export function agentBoardPullRequestFacts(view: PullRequestWatchView): AgentBoardPullRequestFacts {
  const ended =
    view.paused?.reason === "merged" || view.paused?.reason === "closed" ? view.paused.reason : undefined;
  return { status: view.status, ...(ended ? { ended } : {}) };
}

export interface AgentBoardAttempt {
  setId: string;
  setTitle: string;
  index: number;
  count: number;
}

export interface AgentBoardCard {
  entry: AgentManagerEntry;
  column: AgentBoardColumnId;
  projectLabel: string;
  isRemote: boolean;
  hostKey: string;
  completed: boolean;
  pullRequest: PullRequestWatchView | null;
  attempt: AgentBoardAttempt | null;
  /** Changes whenever something the card shows changes (the elapsed clock excluded). */
  signature: string;
}

export interface AgentBoardColumn {
  id: AgentBoardColumnId;
  cards: AgentBoardCard[];
}

export interface AgentManagerScopeFilter {
  /** A group key (identity + endpoint), or null for every project. */
  projectKey: string | null;
  /** AGENT_MANAGER_LOCAL_HOST, a remote session id, or null for every host. */
  hostKey: string | null;
}

/** Groups limited to one project and/or one host; empty groups are dropped. */
export function filterAgentManagerGroupsByScope(
  groups: readonly AgentManagerGroup[],
  filter: AgentManagerScopeFilter,
): AgentManagerGroup[] {
  if (!filter.projectKey && !filter.hostKey) return [...groups];
  return groups.filter(
    (group) =>
      (!filter.projectKey || group.key === filter.projectKey) &&
      (!filter.hostKey || group.hostKey === filter.hostKey),
  );
}

export interface AgentManagerFilterOption {
  key: string;
  label: string;
}

/** Project and host choices from the groups currently known, in group order, without duplicates. */
export function agentManagerScopeOptions(
  groups: readonly AgentManagerGroup[],
  localHostLabel: string,
): { projects: AgentManagerFilterOption[]; hosts: AgentManagerFilterOption[] } {
  const projects: AgentManagerFilterOption[] = [];
  const hosts = new Map<string, string>();
  for (const group of groups) {
    projects.push({ key: group.key, label: group.isRemote && group.hostLabel ? `${group.label} (${group.hostLabel})` : group.label });
    if (!hosts.has(group.hostKey)) {
      hosts.set(
        group.hostKey,
        group.hostKey === AGENT_MANAGER_LOCAL_HOST ? localHostLabel : (group.hostLabel ?? group.hostKey),
      );
    }
  }
  return {
    projects,
    hosts: [...hosts.entries()].map(([key, label]) => ({ key, label })),
  };
}

export interface BuildAgentBoardInput {
  groups: readonly AgentManagerGroup[];
  /** The task's watch, for local tasks only (watches never exist for remote tasks). */
  lookupPullRequest: (entry: AgentManagerEntry) => PullRequestWatchView | null;
  lookupAttempt: (entry: AgentManagerEntry) => AgentBoardAttempt | null;
}

function cardSignature(
  entry: AgentManagerEntry,
  column: AgentBoardColumnId,
  pr: PullRequestWatchView | null,
  attempt: AgentBoardAttempt | null,
): string {
  return [
    column,
    entry.status,
    entry.title,
    entry.since,
    entry.lastActivityAt,
    entry.modelLabel ?? entry.model ?? "",
    entry.branch ?? "",
    entry.completedAt ?? 0,
    entry.subagentsRunning,
    entry.currentTool ?? "",
    entry.currentStep ?? "",
    entry.pendingInteraction?.interactionId ?? "",
    pr ? `${pr.watchId}:${pr.number}:${pr.status}:${pr.paused?.reason ?? ""}:${pr.leaseHeldElsewhere ? 1 : 0}:${pr.mergeOffer?.headSha ?? ""}` : "",
    attempt ? `${attempt.setId}:${attempt.index}:${attempt.count}:${attempt.setTitle}` : "",
  ].join("\u0001");
}

function compareCards(column: AgentBoardColumnId) {
  return (left: AgentBoardCard, right: AgentBoardCard): number => {
    if (column === "needsYou") {
      const kind = Number(left.entry.status !== "approval") - Number(right.entry.status !== "approval");
      if (kind !== 0) return kind;
      if (left.entry.since !== right.entry.since) return left.entry.since - right.entry.since;
    }
    return (
      right.entry.lastActivityAt - left.entry.lastActivityAt || left.entry.key.localeCompare(right.entry.key)
    );
  };
}

/** Every entry of the groups placed in its column; columns are always all seven, possibly empty. */
export function buildAgentBoard(input: BuildAgentBoardInput): AgentBoardColumn[] {
  const byColumn = new Map<AgentBoardColumnId, AgentBoardCard[]>(
    AGENT_BOARD_COLUMNS.map((id) => [id, []]),
  );
  for (const group of input.groups) {
    for (const entry of group.entries) {
      const pr = group.isRemote ? null : input.lookupPullRequest(entry);
      const completed = typeof entry.completedAt === "number" && entry.completedAt > 0;
      const column = deriveAgentBoardColumn({
        status: entry.status,
        completed,
        pullRequest: pr ? agentBoardPullRequestFacts(pr) : null,
      });
      const attempt = group.isRemote ? null : input.lookupAttempt(entry);
      byColumn.get(column)!.push({
        entry,
        column,
        projectLabel: group.label,
        isRemote: group.isRemote,
        hostKey: group.hostKey,
        completed,
        pullRequest: pr,
        attempt,
        signature: cardSignature(entry, column, pr, attempt),
      });
    }
  }
  return AGENT_BOARD_COLUMNS.map((id) => ({ id, cards: byColumn.get(id)!.sort(compareCards(id)) }));
}

/** A settled card outside Done that is not completed can be dropped on Done (Mark as completed). */
export function canDropAgentBoardCard(
  card: Pick<AgentBoardCard, "column" | "completed" | "entry">,
  target: AgentBoardColumnId,
): boolean {
  return target === "done" && isAgentBoardCardDraggable(card);
}

export function isAgentBoardCardDraggable(card: Pick<AgentBoardCard, "column" | "completed" | "entry">): boolean {
  return (
    !isLiveAgentManagerStatus(card.entry.status) &&
    !card.completed &&
    (card.column === "failed" || card.column === "review" || card.column === "changes" || card.column === "ready")
  );
}

export type AgentBoardMove = "up" | "down" | "left" | "right" | "home" | "end";

/**
 * The card selected after a keyboard move. ↑/↓ stay in the column, ←/→ go to the nearest non-empty
 * column at the same position (clamped), Home/End go to the ends of the column. With nothing
 * selected, the first card of the first non-empty column.
 */
export function moveAgentBoardSelection(
  columns: readonly AgentBoardColumn[],
  selectedKey: string | null,
  move: AgentBoardMove,
): string | null {
  const firstCard = columns.find((column) => column.cards.length > 0)?.cards[0]?.entry.key ?? null;
  let columnIndex = -1;
  let row = -1;
  if (selectedKey) {
    columnIndex = columns.findIndex((column) => {
      const found = column.cards.findIndex((card) => card.entry.key === selectedKey);
      if (found >= 0) row = found;
      return found >= 0;
    });
  }
  if (columnIndex < 0) return firstCard;
  const cards = columns[columnIndex]!.cards;
  switch (move) {
    case "up":
      return cards[Math.max(0, row - 1)]!.entry.key;
    case "down":
      return cards[Math.min(cards.length - 1, row + 1)]!.entry.key;
    case "home":
      return cards[0]!.entry.key;
    case "end":
      return cards[cards.length - 1]!.entry.key;
    case "left":
    case "right": {
      const step = move === "left" ? -1 : 1;
      for (let next = columnIndex + step; next >= 0 && next < columns.length; next += step) {
        const target = columns[next]!.cards;
        if (target.length > 0) return target[Math.min(row, target.length - 1)]!.entry.key;
      }
      return selectedKey;
    }
  }
}

/** Stored layout; anything unreadable is the List. */
export function parseAgentManagerLayout(value: unknown): AgentManagerLayout {
  if (value === "board" || value === "graph") return value;
  return "list";
}

export function readAgentManagerLayout(storage: Pick<Storage, "getItem"> | null | undefined): AgentManagerLayout {
  try {
    return parseAgentManagerLayout(storage?.getItem(AGENT_MANAGER_LAYOUT_STORAGE_KEY));
  } catch {
    return "list";
  }
}

export function writeAgentManagerLayout(
  storage: Pick<Storage, "setItem"> | null | undefined,
  layout: AgentManagerLayout,
): void {
  try {
    storage?.setItem(AGENT_MANAGER_LAYOUT_STORAGE_KEY, layout);
  } catch {
    // A profile without storage keeps the choice for this window only.
  }
}
