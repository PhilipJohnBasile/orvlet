// Delivery of one morning brief into a Work chat room (specs/proactive-watcher.md, row 1757;
// specs/bot-rooms.md). The line is posted by `orvlet-rooms` like every other system line, so the
// room shows it without pretending the owner wrote it.
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { foldTeamBoardLog, parseTeamBoardLine } from "@orvlet/shared/team-board";
import {
  commitTeamBoardEvents,
  readTeamBoard,
  teamBoardDir,
  teamBoardPath,
  teamBoardWorkspaceKey,
} from "@orvlet/shared/team-board-node";
import type { ProactiveWatcherRoom } from "@orvlet/shared/proactive-watcher";

function briefDigestOf(idempotencyKey: string): string {
  return createHash("sha256").update(idempotencyKey).digest("hex");
}

export async function isProactiveWatcherBriefDelivered(params: {
  dataRoot: string;
  room: ProactiveWatcherRoom;
  idempotencyKey: string;
}): Promise<boolean> {
  const workspace = {
    workspacePath: params.room.workspacePath,
    ...(params.room.workspaceIdentity ? { workspaceIdentity: params.room.workspaceIdentity } : {}),
  };
  const boardPath = teamBoardPath(teamBoardDir(params.dataRoot, workspace));
  let text: string;
  try {
    text = await readFile(boardPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }
  const eventId = `tev_pw_${briefDigestOf(params.idempotencyKey).slice(0, 24)}`;
  const state = foldTeamBoardLog(text);
  if (state.outcomes.get(eventId)?.applied === true) return true;
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim().length > 0 && !parseTeamBoardLine(line)) {
      throw new Error(`The Work chat room log at ${boardPath} contains an unreadable record.`);
    }
  }
  return false;
}

export async function deliverProactiveWatcherBrief(params: {
  dataRoot: string;
  room: ProactiveWatcherRoom;
  body: string;
  idempotencyKey?: string;
  now?: () => number;
}): Promise<void> {
  await postToRoom({ ...params, author: { name: "orvlet-rooms" } });
}

/**
 * Posts the exact message an approved `send` action carries. The approval was the user's, so the
 * line is written as the user's own message; the check never calls this function.
 */
export async function deliverProactiveWatcherAction(params: {
  dataRoot: string;
  room: ProactiveWatcherRoom;
  body: string;
  idempotencyKey?: string;
  now?: () => number;
}): Promise<void> {
  await postToRoom({ ...params, author: { name: "user" } });
}

async function postToRoom(params: {
  dataRoot: string;
  room: ProactiveWatcherRoom;
  body: string;
  author: { name: string };
  idempotencyKey?: string;
  now?: () => number;
}): Promise<void> {
  const workspace = {
    workspacePath: params.room.workspacePath,
    ...(params.room.workspaceIdentity ? { workspaceIdentity: params.room.workspaceIdentity } : {}),
  };
  const dir = teamBoardDir(params.dataRoot, workspace);
  const state = await readTeamBoard(dir);
  const room = state.roomIndex.get(params.room.roomId);
  if (!room || room.archived) throw new Error("The Work chat room for the morning brief does not exist or is archived.");
  const digest = params.idempotencyKey ? briefDigestOf(params.idempotencyKey) : null;
  const eventId = digest ? `tev_pw_${digest.slice(0, 24)}` : undefined;
  if (eventId && state.outcomes.get(eventId)?.applied === true) {
    return;
  }
  const messageId = digest ? `msg_pw_${digest.slice(0, 16)}` : `msg_${randomUUID().slice(0, 8)}`;
  await commitTeamBoardEvents(
    dir,
    params.author,
    [
      {
        ...(eventId ? { id: eventId } : {}),
        type: "message.posted",
        message: { id: messageId, channel: room.channel, body: params.body },
      },
    ],
    params.now ?? Date.now,
    teamBoardWorkspaceKey(workspace),
  );
}
