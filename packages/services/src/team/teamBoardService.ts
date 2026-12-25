// Local Host implementation of ITeamBoardService (specs/agent-teams.md). No cache: every call folds
// the project's log again, so the agents' writes from CLI processes and the user's writes here
// meet in one place.
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isTeamName, teamBoardSnapshot, TEAM_BOARD_LIMITS } from "@orvlet/shared/team-board";
import {
  commitTeamBoardEvents,
  readTeamBoard,
  teamBoardDir,
  teamBoardWorkspaceKey,
  type TeamBoardEventInput,
} from "@orvlet/shared/team-board-node";
import { getOrvletDataRootDir } from "../paths.js";
import type { ITeamBoardService, TeamBoardChangeResult, TeamBoardRef, TeamBoardUserChange } from "./teamBoard.js";

const REASON_TEXT: Record<string, string> = {
  stale_revision: "The card changed in the meantime. The board shows its current state.",
  unknown_card: "The card no longer exists.",
  assigned_to_other: "The card is assigned to another teammate.",
  card_done: "The card is done.",
  blocked_by_dependency: "A card this one depends on is not done yet.",
  invalid: "The change is not valid.",
  board_full: "The team board log is full.",
  board_busy: "The team board is being written by another process; try again.",
};

/** The board folder of a local project under Orvlet's data root (not inside the project). */
async function boardOf(ref: TeamBoardRef): Promise<{ dir: string; key: string }> {
  if (!ref.workspacePath || !isAbsolute(ref.workspacePath)) throw new Error("The project path must be absolute.");
  const workspacePath = resolve(ref.workspacePath);
  if (!(await stat(workspacePath)).isDirectory()) throw new Error("The project path is not a folder.");
  const workspace = { workspaceIdentity: ref.workspaceIdentity, workspacePath };
  return { dir: teamBoardDir(getOrvletDataRootDir(), workspace), key: teamBoardWorkspaceKey(workspace) };
}

function toEvent(change: TeamBoardUserChange): TeamBoardEventInput | { invalid: string } {
  switch (change.kind) {
    case "add": {
      const title = change.title.trim();
      if (!title || title.length > TEAM_BOARD_LIMITS.title) {
        return { invalid: "A card needs a title of at most 200 characters." };
      }
      if (change.assignee !== undefined && !isTeamName(change.assignee)) {
        return { invalid: "The teammate name is not valid." };
      }
      return {
        type: "card.created",
        card: {
          id: `card_${randomUUID().slice(0, 8)}`,
          title,
          detail: (change.detail ?? "").slice(0, TEAM_BOARD_LIMITS.detail),
          status: "todo",
          ...(change.assignee ? { assignee: change.assignee } : {}),
        },
      };
    }
    case "assign":
      if (change.assignee !== null && !isTeamName(change.assignee)) return { invalid: "The teammate name is not valid." };
      return { type: "card.assigned", cardId: change.cardId, expectedRevision: change.revision, assignee: change.assignee };
    case "status":
      return { type: "card.status", cardId: change.cardId, expectedRevision: change.revision, status: change.status };
  }
}

export function createTeamBoardService(): ITeamBoardService {
  return {
    async getTeamBoard(ref) {
      return teamBoardSnapshot(await readTeamBoard((await boardOf(ref)).dir));
    },
    async changeTeamBoard(params): Promise<TeamBoardChangeResult> {
      const { dir: root, key } = await boardOf(params);
      const event = toEvent(params.change);
      if ("invalid" in event) {
        return { ok: false, reason: "invalid", message: event.invalid, board: teamBoardSnapshot(await readTeamBoard(root)) };
      }
      try {
        const committed = await commitTeamBoardEvents(root, { name: "user" }, [event], Date.now, key);
        const outcome = committed.outcomes[0]!;
        const board = teamBoardSnapshot(committed.state);
        return outcome.applied
          ? { ok: true, board }
          : { ok: false, reason: outcome.reason, message: REASON_TEXT[outcome.reason] ?? outcome.reason, board };
      } catch (cause) {
        const reason = (cause as { reason?: string }).reason ?? "failed";
        const board = teamBoardSnapshot(await readTeamBoard(root));
        const message = REASON_TEXT[reason] ?? (cause instanceof Error ? cause.message : String(cause));
        return { ok: false, reason, message, board };
      }
    },
  };
}
