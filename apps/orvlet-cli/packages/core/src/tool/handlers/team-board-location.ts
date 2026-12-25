// Where a task's team board lives (specs/agent-teams.md, "Owner"): Orvlet's own data folder, keyed
// by the workspace identity (`workspaceIdentity?.trim() || workspacePath`), never the project.
import {
  commitTeamBoardEvents,
  defaultOrvletDataRoot,
  readTeamBoard,
  teamBoardDir,
  teamBoardWorkspaceKey,
  type TeamBoardEventInput,
} from "@orvlet/shared/team-board-node";
import type { TeamActor } from "@orvlet/shared/team-board";
import type { ToolExecutionContext } from "../types.js";

export interface TeamBoardHandle {
  dir: string;
  read: () => ReturnType<typeof readTeamBoard>;
  commit: (actor: TeamActor, inputs: readonly TeamBoardEventInput[]) => ReturnType<typeof commitTeamBoardEvents>;
}

export function teamBoardFor(
  context: Pick<ToolExecutionContext, "workspaceIdentity" | "teamWorkspaceIdentity" | "workspaceRoot">,
): TeamBoardHandle {
  // A subagent's own identity is unset; it inherits its task's for the board (teamWorkspaceIdentity).
  const workspace = {
    workspaceIdentity: context.teamWorkspaceIdentity ?? context.workspaceIdentity,
    workspacePath: context.workspaceRoot,
  };
  const dir = teamBoardDir(defaultOrvletDataRoot(), workspace);
  const key = teamBoardWorkspaceKey(workspace);
  return {
    dir,
    read: () => readTeamBoard(dir),
    commit: (actor, inputs) => commitTeamBoardEvents(dir, actor, inputs, Date.now, key),
  };
}
