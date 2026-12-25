// The team board of an isolated test home (specs/agent-teams.md, "Owner"): it lives under the
// home's Orvlet data folder, keyed by the workspace identity, never inside the project.
import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { foldTeamBoardLog, type TeamBoardState } from "@orvlet/shared/team-board";

export async function readHomeTeamBoard(home: { home: string; workspace: string }): Promise<{ state: TeamBoardState; workspaceKey: string }> {
  const teamRoot = join(home.home, ".orvlet", "team");
  const boards = await readdir(teamRoot);
  assert.equal(boards.length, 1, `one project board: ${boards.join(", ")}`);
  const dir = join(teamRoot, boards[0]!);
  const workspaceKey = (JSON.parse(await readFile(join(dir, "workspace.json"), "utf8")) as { workspace: string }).workspace;
  assert.ok(workspaceKey.endsWith("project"), workspaceKey);
  // Nothing of the team is written into the project (it is not a project file edit).
  await assert.rejects(access(join(home.workspace, ".orvlet", "team")));
  return { state: foldTeamBoardLog(await readFile(join(dir, "board.jsonl"), "utf8")), workspaceKey };
}

/**
 * A team tool result as the model sees it: a JSON header line, then (for cards and dispatched
 * titles) the agent-written part inside an untrusted-content block. Plain JSON results pass through.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper over several result shapes
export function parseTeamResult(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    const [header, ...rest] = text.split("\n");
    const inner = /<untrusted-web-content[^>]*>\n([\s\S]*?)\n<\/untrusted-web-content>/u.exec(rest.join("\n"))?.[1];
    let body: Record<string, unknown> = {};
    try {
      body = inner ? (JSON.parse(inner) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    return { ...(JSON.parse(header!) as Record<string, unknown>), ...body };
  }
}
