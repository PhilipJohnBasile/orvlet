/**
 * Stuck work on the Agent Manager board (row 2904, specs/agent-manager.md "Stuck work"): a task that has waited on the user
 * (an approval or a question) for at least 30 minutes is flagged, with what would unblock it. Pure; the board owns no state.
 */
import type { AgentManagerEntry } from "@/agent-manager/agentManagerModel.js";

export const AGENT_BOARD_STUCK_MS = 30 * 60 * 1000;

export interface AgentBoardStuck {
  /** Whole minutes the task has been waiting. */
  minutes: number;
  kind: "approval" | "question";
  /** The tool the approval is for, when the task reports it. */
  tool?: string;
}

/** The stuck facts of an entry at `now`, or null when it is not waiting on the user or has not waited long enough. */
export function agentBoardStuck(
  entry: Pick<AgentManagerEntry, "status" | "since" | "currentTool">,
  now: number,
): AgentBoardStuck | null {
  if (entry.status !== "approval" && entry.status !== "question") return null;
  const waited = now - entry.since;
  if (!Number.isFinite(waited) || waited < AGENT_BOARD_STUCK_MS) return null;
  return {
    minutes: Math.floor(waited / 60_000),
    kind: entry.status,
    ...(entry.status === "approval" && entry.currentTool ? { tool: entry.currentTool } : {}),
  };
}

/** The cards that are stuck, longest waiting first. */
export function agentBoardStuckCards<T extends { entry: Pick<AgentManagerEntry, "status" | "since" | "currentTool"> }>(
  cards: readonly T[],
  now: number,
): { card: T; stuck: AgentBoardStuck }[] {
  return cards
    .flatMap((card) => {
      const stuck = agentBoardStuck(card.entry, now);
      return stuck ? [{ card, stuck }] : [];
    })
    .sort((a, b) => b.stuck.minutes - a.stuck.minutes);
}
