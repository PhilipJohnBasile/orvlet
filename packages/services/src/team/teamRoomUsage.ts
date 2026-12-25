// Per-member usage of a room (specs/bot-rooms.md, "Usage"). Turns come from the persistent room
// log ("<bot> was briefed with" system lines), so they survive a restart; model, time and context
// come from the bot's task snapshot. A figure the data does not have is omitted, never estimated.
import type { TeamBoardState } from "@orvlet/shared/team-board";
import type { TeamRoom } from "@orvlet/shared/team-rooms";
import type { TeamBoardRef } from "./teamBoard.js";
import type { TeamRoomMemberUsage, TeamRoomUsage } from "./teamRooms.js";
import type { IOrvletTaskService } from "../session/orvletTaskService.js";

type UsageTaskPort = Pick<IOrvletTaskService, "getTaskSnapshot"> &
  Partial<Pick<IOrvletTaskService, "getTaskTokenUsage">>;

const SYSTEM_ACTOR = "orvlet-rooms";
const BRIEFED = /([A-Za-z0-9._-]{1,64}) was briefed with: /;

/** Delivery count and latest delivery time per lower-cased bot name, from the room's system lines. */
export function briefedDeliveries(
  messages: readonly { from: string; body: string; at: number }[],
): Map<string, { turns: number; lastAt: number }> {
  const out = new Map<string, { turns: number; lastAt: number }>();
  for (const message of messages) {
    if (message.from !== SYSTEM_ACTOR) continue;
    const name = BRIEFED.exec(message.body)?.[1]?.toLowerCase();
    if (!name) continue;
    const entry = out.get(name) ?? { turns: 0, lastAt: 0 };
    out.set(name, { turns: entry.turns + 1, lastAt: Math.max(entry.lastAt, message.at) });
  }
  return out;
}

async function memberUsage(
  tasks: UsageTaskPort,
  member: TeamRoom["members"][number],
  delivered: { turns: number; lastAt: number } | undefined,
  workspacePath: string,
  ref: TeamBoardRef,
): Promise<TeamRoomMemberUsage> {
  const usage: TeamRoomMemberUsage = { profileId: member.profileId, name: member.name, turns: delivered?.turns ?? 0 };
  if (delivered) usage.lastActiveAt = delivered.lastAt;
  if (!member.taskId) return usage;
  const snapshot = await tasks
    .getTaskSnapshot({ taskId: member.taskId, workspacePath, ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}) })
    .catch(() => null);
  if (!snapshot) return usage;
  if (snapshot.meta?.model) usage.model = snapshot.meta.model;
  if (snapshot.meta?.provider) usage.provider = snapshot.meta.provider;
  const durations = (snapshot.messages ?? []).flatMap((message) =>
    message.role === "assistant" && typeof message.durationMs === "number" ? [message.durationMs] : [],
  );
  if (durations.length > 0 && !snapshot.history?.truncatedBefore) usage.workedMs = durations.reduce((a, b) => a + b, 0);
  const context = snapshot.runtime?.contextUsage;
  if (context && typeof context.used === "number") usage.contextTokens = context.used;
  if (context?.cost) usage.cost = context.cost;
  if (tasks.getTaskTokenUsage) {
    const tokens = await tasks
      .getTaskTokenUsage({ taskId: member.taskId, workspacePath, ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}) })
      .catch(() => null);
    if (tokens && tokens.totalTokens > 0) {
      usage.inputTokens = tokens.inputTokens;
      usage.outputTokens = tokens.outputTokens;
      usage.totalTokens = tokens.totalTokens;
      if (!usage.cost && tokens.models && tokens.models.length > 0) {
        const priced = tokens.models.every((model) => model.costUsd !== null && model.unpricedTokens === 0);
        if (priced) {
          const amount = tokens.models.reduce((sum, model) => sum + (model.costUsd ?? 0), 0);
          if (amount > 0) usage.cost = { amount, currency: "USD" };
        }
      }
    }
  }
  return usage;
}

export async function computeRoomUsage(
  tasks: UsageTaskPort,
  state: TeamBoardState,
  workspacePath: string,
  ref: TeamBoardRef & { roomId: string },
): Promise<TeamRoomUsage> {
  const room = state.roomIndex.get(ref.roomId);
  if (!room) return { roomId: ref.roomId, members: [], total: { turns: 0 } };
  const delivered = briefedDeliveries(state.messages.get(room.channel) ?? []);
  const members = await Promise.all(
    room.members.map((member) => memberUsage(tasks, member, delivered.get(member.name.toLowerCase()), workspacePath, ref)),
  );
  const total: TeamRoomUsage["total"] = { turns: members.reduce((sum, member) => sum + member.turns, 0) };
  const lasts = members.flatMap((member) => (member.lastActiveAt ? [member.lastActiveAt] : []));
  if (lasts.length > 0) total.lastActiveAt = Math.max(...lasts);
  const withTokens = members.filter((member) => member.totalTokens !== undefined);
  if (withTokens.length > 0) total.totalTokens = withTokens.reduce((sum, member) => sum + (member.totalTokens ?? 0), 0);
  const active = members.filter((member) => member.turns > 0);
  if (active.length > 0 && active.every((member) => member.workedMs !== undefined)) {
    total.workedMs = active.reduce((sum, member) => sum + (member.workedMs ?? 0), 0);
  }
  return { roomId: room.id, members, total };
}
