// A plain, JSON-safe snapshot of a team board (specs/agent-teams.md) for the desktop and tool
// output, derived from the fold in `team-board.ts`.
import type { TeamBoardState, TeamCard } from "./team-board.js";
import type { TeamElection } from "./team-election.js";

/** A plain, JSON-safe snapshot of the board for the desktop and tool output. */
export interface TeamBoardSnapshot {
  cards: TeamCard[];
  channels: Array<{ channel: string; messages: number; subscribers: string[]; publishers: string[] }>;
  /** Teammates that wrote to the board, with how many sessions they wrote from. */
  teammates: Array<{ name: string; sessions: number }>;
  /** The latest election (specs/agent-teams.md, "Election"). */
  election?: TeamElection & { at: number; by: string };
}

export function teamBoardSnapshot(state: TeamBoardState): TeamBoardSnapshot {
  const names = new Set<string>([...state.messages.keys(), ...state.subscriptions.keys()]);
  return {
    cards: state.cards.map((card) => ({
      ...card,
      dependsOn: [...card.dependsOn],
      handoffs: card.handoffs.map((handoff) => ({ ...handoff })),
    })),
    channels: [...names].sort().map((channel) => ({
      channel,
      messages: state.messages.get(channel)?.length ?? 0,
      subscribers: [...(state.subscriptions.get(channel) ?? [])].sort(),
      publishers: [...(state.publishers.get(channel) ?? [])].sort(),
    })),
    teammates: [...state.actors.entries()]
      .map(([name, sessions]) => ({ name, sessions: sessions.size }))
      .sort((left, right) => left.name.localeCompare(right.name)),
    ...(state.election ? { election: structuredClone(state.election) } : {}),
  };
}
