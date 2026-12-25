// Team board in the Agent Manager (specs/agent-teams.md, "Team board"). Pure: columns and texts
// from the Host's board snapshot. The project's board log owns the cards.
import type { TeamBoardSnapshot, TeamCard, TeamCardStatus } from "@orvlet/shared/team-board";
import { describeTeamElection } from "@orvlet/shared/team-election";

export const TEAM_BOARD_COLUMNS: ReadonlyArray<{ status: TeamCardStatus; label: string }> = [
  { status: "todo", label: "To do" },
  { status: "in_progress", label: "In progress" },
  { status: "blocked", label: "Blocked" },
  { status: "done", label: "Done" },
];

/** A project the board is shown for: a local project of the window (no remote endpoint). */
export interface TeamBoardProject {
  workspacePath: string;
  workspaceIdentity?: string;
  label: string;
}

/** The Host's board key of a project: `workspaceIdentity?.trim() || workspacePath`. */
export function teamBoardProjectKey(project: { workspacePath: string; workspaceIdentity?: string }): string {
  return project.workspaceIdentity?.trim() || project.workspacePath;
}

export function teamBoardProjects(
  projects: ReadonlyArray<{
    workspacePath: string;
    workspaceIdentity?: string;
    label: string;
    endpointKey?: string;
    isNoProject?: boolean;
  }>,
): TeamBoardProject[] {
  const seen = new Set<string>();
  const result: TeamBoardProject[] = [];
  for (const project of projects) {
    // One board per workspace key (`workspaceIdentity?.trim() || workspacePath`), as the Host stores it.
    const key = teamBoardProjectKey(project);
    if (project.endpointKey || project.isNoProject || seen.has(key)) continue;
    seen.add(key);
    result.push({
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity?.trim() ? { workspaceIdentity: project.workspaceIdentity } : {}),
      label: project.label,
    });
  }
  return result;
}

export function teamBoardColumns(board: TeamBoardSnapshot | null): Array<{ status: TeamCardStatus; label: string; cards: TeamCard[] }> {
  return TEAM_BOARD_COLUMNS.map((column) => ({
    ...column,
    cards: (board?.cards ?? []).filter((card) => card.status === column.status).sort((left, right) => right.updatedAt - left.updatedAt),
  }));
}

export function teamCardAssigneeText(card: TeamCard): string {
  return card.assignee ? `Assigned to ${card.assignee}` : "Unassigned";
}

/** "alpha → beta: summary" of the latest hand-off, or null. */
export function teamCardLastHandoffText(card: TeamCard): string | null {
  const last = card.handoffs.at(-1);
  if (!last) return null;
  return `${last.from} → ${last.to}: ${last.summary}`;
}

export function teamBoardSummaryText(board: TeamBoardSnapshot | null): string {
  const cards = board?.cards ?? [];
  if (cards.length === 0) return "No cards yet";
  const open = cards.filter((card) => card.status !== "done").length;
  const channels = board?.channels.length ?? 0;
  const parts = [`${cards.length} ${cards.length === 1 ? "card" : "cards"}`, `${open} open`];
  if (channels > 0) parts.push(`${channels} ${channels === 1 ? "channel" : "channels"}`);
  return parts.join(", ");
}

/** The latest election (specs/agent-teams.md, "Election"), or null when there is none. */
export function teamElectionText(board: TeamBoardSnapshot | null): string | null {
  const election = board?.election;
  if (!election) return null;
  return `${describeTeamElection(election)} · for one task, until ${new Date(election.expiresAt).toLocaleString()}`;
}

/** A blocked or in-progress card with no change for this long is flagged (row 2904). */
export const TEAM_CARD_STALL_MS = 30 * 60_000;

export interface TeamCardStall {
  cardId: string;
  minutes: number;
  /** One line saying what would unblock the card. */
  hint: string;
}

/** The stall of a card at `now`, or null: only blocked and in-progress cards can stall, after 30 minutes without an update. */
export function teamCardStall(card: TeamCard, cards: readonly TeamCard[], now: number): TeamCardStall | null {
  if (card.status !== "blocked" && card.status !== "in_progress") return null;
  const idle = now - card.updatedAt;
  if (idle < TEAM_CARD_STALL_MS) return null;
  const waiting = card.dependsOn
    .map((id) => cards.find((candidate) => candidate.id === id))
    .filter((dependency): dependency is TeamCard => dependency !== undefined && dependency.status !== "done");
  let hint: string;
  if (waiting.length > 0) hint = `Waiting on ${waiting.map((dependency) => `"${dependency.title}"`).join(", ")}.`;
  else if (card.status === "blocked") hint = "Nothing is waiting on it: say what it needs, reassign it, or move it back to To do.";
  else if (card.assignee) hint = `No update from ${card.assignee}: message them, or move the card back to To do.`;
  else hint = "No one is assigned: assign a teammate, or move the card back to To do.";
  return { cardId: card.id, minutes: Math.floor(idle / 60_000), hint };
}

/** Every stalled card of the board, longest-idle first. */
export function teamBoardStalls(board: TeamBoardSnapshot | null, now: number): TeamCardStall[] {
  const cards = board?.cards ?? [];
  return cards
    .map((card) => teamCardStall(card, cards, now))
    .filter((stall): stall is TeamCardStall => stall !== null)
    .sort((left, right) => right.minutes - left.minutes);
}

export function teamCardStallText(stall: TeamCardStall): string {
  return `Stalled ${stall.minutes} min. ${stall.hint}`;
}
