// Team boards of the Local Host's projects (specs/agent-teams.md, "Team board"). The project's
// append-only board log is the single owner; this service reads its fold and writes the user's
// changes as events. Local Host only: a remote project's board is not served.
import type { TeamBoardSnapshot, TeamCardStatus } from "@orvlet/shared/team-board";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface TeamBoardRef {
  workspacePath: string;
  /** The project's workspace identity when it has one; the board key is `workspaceIdentity?.trim() || workspacePath`. */
  workspaceIdentity?: string;
}

export type TeamBoardUserChange =
  | { kind: "add"; title: string; detail?: string; assignee?: string }
  | { kind: "assign"; cardId: string; revision: number; assignee: string | null }
  | { kind: "status"; cardId: string; revision: number; status: TeamCardStatus };

export type TeamBoardChangeResult =
  | { ok: true; board: TeamBoardSnapshot }
  | { ok: false; reason: string; message: string; board: TeamBoardSnapshot };

export interface ITeamBoardService {
  /** The fold of the project's board log; an empty board when there is no log yet. */
  getTeamBoard(params: TeamBoardRef): Promise<TeamBoardSnapshot>;
  /** A change by the user (actor `user`); a stale revision is refused with the current board. */
  changeTeamBoard(params: TeamBoardRef & { change: TeamBoardUserChange }): Promise<TeamBoardChangeResult>;
}

export const ITeamBoardService = createServiceDescriptor<ITeamBoardService>(ServiceChannels.TeamBoard);
