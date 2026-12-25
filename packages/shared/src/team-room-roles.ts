// Room roles (specs/bot-rooms.md, "Roles"): job-specific instructions any member bot can take on.
// Work addressed to `@role` reaches whoever holds it. Pure fold helpers; team-rooms.ts owns the
// room state and calls these.
export const TEAM_ROOM_ROLE_LIMITS = { roles: 16, instructions: 2000 } as const;

export interface TeamRoomRole {
  id: string;
  /** The address: `@<name>` reaches the holder. Same charset as bot names. */
  name: string;
  instructions?: string;
  /** Profile id of the member currently holding the role. */
  holder?: string;
}

export type TeamRoomRoleEvent =
  | { type: "room.role"; roomId: string; role: { id: string; name: string; instructions?: string; holder?: string | null } }
  | { type: "room.roleRemoved"; roomId: string; roleId: string };

const isString = (value: unknown): value is string => typeof value === "string";

export function isWellFormedRoleEvent(event: TeamRoomRoleEvent): boolean {
  const record = event as unknown as Record<string, unknown>;
  if (event.type === "room.roleRemoved") return isString(record.roomId) && isString(record.roleId);
  const role = record.role as Record<string, unknown> | undefined;
  return (
    isString(record.roomId) &&
    !!role &&
    isString(role.id) &&
    isString(role.name) &&
    (role.instructions === undefined || isString(role.instructions)) &&
    (role.holder === undefined || role.holder === null || isString(role.holder))
  );
}

interface RoleRoom {
  members: readonly { profileId: string; name: string; alias?: string }[];
  roles: TeamRoomRole[];
}

/** True when a member answers to this address (a role may not shadow a bot). */
export function memberAnswersTo(room: Pick<RoleRoom, "members">, address: string): boolean {
  const wanted = address.toLowerCase();
  return room.members.some((member) => member.name.toLowerCase() === wanted || member.alias?.toLowerCase() === wanted);
}

/** Apply a role event to a live room; `invalid` or `room_limit` when it cannot be applied. */
export function applyRoleEvent(
  room: RoleRoom,
  event: TeamRoomRoleEvent,
  isName: (value: string) => boolean,
): "ok" | "invalid" | "room_limit" {
  if (event.type === "room.roleRemoved") {
    const index = room.roles.findIndex((role) => role.id === event.roleId);
    if (index < 0) return "invalid";
    room.roles.splice(index, 1);
    return "ok";
  }
  const { role } = event;
  if (!role.id || !isName(role.name) || memberAnswersTo(room, role.name)) return "invalid";
  if (room.roles.some((other) => other.id !== role.id && other.name.toLowerCase() === role.name.toLowerCase())) return "invalid";
  if (role.holder && !room.members.some((member) => member.profileId === role.holder)) return "invalid";
  const built: TeamRoomRole = {
    id: role.id,
    name: role.name,
    ...(role.instructions ? { instructions: role.instructions.slice(0, TEAM_ROOM_ROLE_LIMITS.instructions) } : {}),
    ...(role.holder ? { holder: role.holder } : {}),
  };
  const index = room.roles.findIndex((other) => other.id === role.id);
  if (index >= 0) room.roles[index] = built;
  else {
    if (room.roles.length >= TEAM_ROOM_ROLE_LIMITS.roles) return "room_limit";
    room.roles.push(built);
  }
  return "ok";
}

/** A role's holder drops out with the member: roles never point at a bot that left. */
export function releaseRolesOf(room: Pick<RoleRoom, "roles">, profileId: string): void {
  for (const role of room.roles) if (role.holder === profileId) delete role.holder;
}
