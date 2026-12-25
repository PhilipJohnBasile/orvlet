// Scheduled room work (specs/bot-rooms.md, "Scheduled room work"): a prompt on a cadence addressed
// to a bot or role. Pure fold helpers like team-room-roles.ts; team-rooms.ts owns the room state.
export const TEAM_ROOM_SCHEDULE_LIMITS = { schedules: 8, minMinutes: 5, maxMinutes: 10080, prompt: 2000 } as const;

export interface TeamRoomSchedule {
  id: string;
  /** Cadence in whole minutes, 5..10080. */
  everyMinutes: number;
  /** A member name or alias, or a role name (the mention address without the `@`). */
  to: string;
  prompt: string;
  enabled: boolean;
  /** Wall-clock ms of the event that last set this schedule; the first run is one cadence later. */
  since: number;
}

export type TeamRoomScheduleEvent =
  | {
      type: "room.schedule";
      roomId: string;
      schedule: { id: string; everyMinutes: number; to: string; prompt: string; enabled: boolean };
    }
  | { type: "room.scheduleRemoved"; roomId: string; scheduleId: string };

const isString = (value: unknown): value is string => typeof value === "string";

export function isWellFormedScheduleEvent(event: TeamRoomScheduleEvent): boolean {
  const record = event as unknown as Record<string, unknown>;
  if (event.type === "room.scheduleRemoved") return isString(record.roomId) && isString(record.scheduleId);
  const schedule = record.schedule as Record<string, unknown> | undefined;
  return (
    isString(record.roomId) &&
    !!schedule &&
    isString(schedule.id) &&
    Number.isInteger(schedule.everyMinutes) &&
    isString(schedule.to) &&
    isString(schedule.prompt) &&
    typeof schedule.enabled === "boolean"
  );
}

interface ScheduleRoom {
  members: readonly { name: string; alias?: string }[];
  roles: readonly { name: string }[];
  schedules: TeamRoomSchedule[];
}

/** True when the address is a member's name or alias, or a role name. */
function addressable(room: ScheduleRoom, address: string): boolean {
  const wanted = address.toLowerCase();
  return (
    room.members.some((member) => member.name.toLowerCase() === wanted || member.alias?.toLowerCase() === wanted) ||
    room.roles.some((role) => role.name.toLowerCase() === wanted)
  );
}

/** Apply a schedule event to a live room; `invalid` or `room_limit` when it cannot be applied. */
export function applyScheduleEvent(
  room: ScheduleRoom,
  event: TeamRoomScheduleEvent,
  at: number,
  isName: (value: string) => boolean,
): "ok" | "invalid" | "room_limit" {
  if (event.type === "room.scheduleRemoved") {
    const index = room.schedules.findIndex((schedule) => schedule.id === event.scheduleId);
    if (index < 0) return "invalid";
    room.schedules.splice(index, 1);
    return "ok";
  }
  const { schedule } = event;
  const { minMinutes, maxMinutes, prompt } = TEAM_ROOM_SCHEDULE_LIMITS;
  if (!schedule.id || schedule.everyMinutes < minMinutes || schedule.everyMinutes > maxMinutes) return "invalid";
  if (!isName(schedule.to) || !addressable(room, schedule.to)) return "invalid";
  const text = schedule.prompt.trim();
  if (!text || text.length > prompt) return "invalid";
  const built: TeamRoomSchedule = {
    id: schedule.id,
    everyMinutes: schedule.everyMinutes,
    to: schedule.to,
    prompt: text,
    enabled: schedule.enabled,
    since: at,
  };
  const index = room.schedules.findIndex((other) => other.id === schedule.id);
  if (index >= 0) room.schedules[index] = built;
  else {
    if (room.schedules.length >= TEAM_ROOM_SCHEDULE_LIMITS.schedules) return "room_limit";
    room.schedules.push(built);
  }
  return "ok";
}

/** The one system line a due schedule posts; also how a restart finds the last run in the log. */
export function scheduleRunLine(schedule: Pick<TeamRoomSchedule, "everyMinutes" | "to" | "prompt">): string {
  const clipped = schedule.prompt.length > 200 ? `${schedule.prompt.slice(0, 200)}…` : schedule.prompt;
  return `Scheduled (every ${schedule.everyMinutes} min) for @${schedule.to}: ${clipped}`;
}
