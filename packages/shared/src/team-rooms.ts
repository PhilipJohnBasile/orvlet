// Bot rooms on the team log (specs/bot-rooms.md): room events and their fold, plus who a room
// message reaches. Room state folds from the same append-only log as the board
// (`team-board.ts` delegates its room cases here), so a room and its messages commit atomically
// under the one store lock. Pure domain: no I/O, no delivery — the rooms service delivers.

import { applyInboxRead, applyMemberInbox } from "./team-room-inbox.js";
import {
  applyRoleEvent,
  isWellFormedRoleEvent,
  memberAnswersTo,
  releaseRolesOf,
  type TeamRoomRole,
  type TeamRoomRoleEvent,
} from "./team-room-roles.js";
export type { TeamRoomRole, TeamRoomRoleEvent } from "./team-room-roles.js";
import {
  applyScheduleEvent,
  isWellFormedScheduleEvent,
  type TeamRoomSchedule,
  type TeamRoomScheduleEvent,
} from "./team-room-schedules.js";
export type { TeamRoomSchedule, TeamRoomScheduleEvent } from "./team-room-schedules.js";

export const TEAM_ROOM_LIMITS = {
  title: 200,
  instructions: 4000,
  profileId: 128,
  members: 32,
  memberTools: 64,
  rooms: 100,
  documents: 16,
  documentName: 120,
  documentDescription: 500,
  documentInstructions: 2000,
  documentContent: 20000,
  references: 32,
  referenceLabel: 200,
  referenceTarget: 2000,
  referenceInstructions: 1000,
} as const;

/** At most this many bot deliveries may follow from one owner message (specs/bot-rooms.md). */
export const TEAM_ROOM_CASCADE_LIMIT = 8;

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const CHANNEL_PATTERN = /^[#@][A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export function isTeamName(value: string): boolean {
  return NAME_PATTERN.test(value);
}

/** `#topic` for a shared channel, `@name` for a teammate's mailbox. */
export function isTeamChannel(value: string): boolean {
  return CHANNEL_PATTERN.test(value);
}

export function mailboxChannel(name: string): string {
  return `@${name}`;
}

/** A bot in a room: a main-agent profile invited under a teammate name. */
export interface TeamRoomMember {
  /** Main-agent profile id, e.g. `custom:release-helper` or `reviewer`. */
  profileId: string;
  /** Teammate name on this log: the profile id without a leading `custom:`. */
  name: string;
  /** Shorter per-room address; both names work in this room only. */
  alias?: string;
  /** The bot session's task id, recorded by the rooms service; absent when not running. */
  taskId?: string;
  /** Owner-set tool limit for this room only (narrows the profile's tools, never widens; TeamChannel always stays). */
  tools?: string[];
  /** Coordinator inbox note (specs/bot-rooms.md, "Inbox notes"): re-read before every task; `version` counts edits. */
  inbox?: { text: string; version: number };
  /** What this bot last read: the inbox and brief versions delivered, and what it said it applied. */
  inboxRead?: { inbox: number; brief: number; ack?: string; at: number };
}

/** Knowledge a room holds (specs/bot-rooms.md, slice 1f): briefed to every bot on delivery. */
export interface TeamRoomDocument {
  id: string;
  name: string;
  description?: string;
  /** What a bot should do about the content; without it the document is only reference. */
  instructions?: string;
  content: string;
}

/** Something a room points at — a workspace path or a URL a bot opens with its own tools. */
export interface TeamRoomReference {
  id: string;
  label: string;
  target: string;
  instructions?: string;
}

/** A bot room: a named channel plus its membership and brief. */
export interface TeamRoom {
  id: string;
  slug: string;
  /** `#<slug>` — room messages are ordinary channel messages on it. */
  channel: string;
  title: string;
  instructions?: string;
  /** Counts edits of the shared brief (instructions and documents); absent means 1. */
  briefVersion?: number;
  members: TeamRoomMember[];
  documents: TeamRoomDocument[];
  references: TeamRoomReference[];
  /** Roles any member can hold (specs/bot-rooms.md). */
  roles: TeamRoomRole[];
  /** Recurring prompts the app runs while the project is open (specs/bot-rooms.md). */
  schedules: TeamRoomSchedule[];
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

/** The teammate name a bot profile writes under: its id without a leading `custom:`. */
export function botTeammateName(profileId: string): string {
  return profileId.startsWith("custom:") ? profileId.slice("custom:".length) : profileId;
}

interface TeamRoomEventBase {
  v: 1;
  id: string;
  /** Wall-clock ms at append; sets presentation order, never identity. */
  at: number;
  actor: { name: string; sessionId?: string };
}

/** Room events on the team log. Only the `user` actor may write these; bots post messages. */
export type TeamRoomEvent =
  | (TeamRoomEventBase & {
      type: "room.created";
      room: {
        id: string;
        slug: string;
        title: string;
        instructions?: string;
        members?: { profileId: string; alias?: string }[];
      };
    })
  | (TeamRoomEventBase & { type: "room.renamed"; roomId: string; title: string })
  | (TeamRoomEventBase & { type: "room.instructions"; roomId: string; instructions: string | null })
  | (TeamRoomEventBase & { type: "room.member"; roomId: string; profileId: string; alias?: string | null; tools?: string[] | null; inbox?: string | null })
  | (TeamRoomEventBase & { type: "room.inboxRead"; roomId: string; profileId: string; inbox: number; brief: number; ack?: string | null })
  | (TeamRoomEventBase & { type: "room.memberRemoved"; roomId: string; profileId: string })
  | (TeamRoomEventBase & { type: "room.document"; roomId: string; document: TeamRoomDocument })
  | (TeamRoomEventBase & { type: "room.documentRemoved"; roomId: string; documentId: string })
  | (TeamRoomEventBase & { type: "room.reference"; roomId: string; reference: TeamRoomReference })
  | (TeamRoomEventBase & { type: "room.referenceRemoved"; roomId: string; referenceId: string })
  | (TeamRoomEventBase & { type: "room.session"; roomId: string; profileId: string; taskId: string | null })
  | (TeamRoomEventBase & TeamRoomRoleEvent)
  | (TeamRoomEventBase & TeamRoomScheduleEvent)
  | (TeamRoomEventBase & { type: "room.archived"; roomId: string });

export type TeamRoomRejection = "duplicate_room" | "unknown_room" | "room_limit" | "invalid";

export type TeamRoomApplyResult = { applied: true } | { applied: false; reason: TeamRoomRejection };

/** The slice of board state the room fold owns. */
export interface TeamRoomsFoldState {
  rooms: TeamRoom[];
  roomIndex: Map<string, TeamRoom>;
}

const isString = (value: unknown): value is string => typeof value === "string";

export function isWellFormedTeamRoomEvent(event: TeamRoomEvent): boolean {
  const record = event as unknown as Record<string, unknown>;
  switch (event.type) {
    case "room.created": {
      const room = record.room as Record<string, unknown> | undefined;
      const members = room?.members;
      return (
        !!room &&
        isString(room.id) &&
        isString(room.slug) &&
        isString(room.title) &&
        (room.instructions === undefined || isString(room.instructions)) &&
        (members === undefined ||
          (Array.isArray(members) &&
            members.every(
              (member) =>
                !!member &&
                typeof member === "object" &&
                isString((member as Record<string, unknown>).profileId) &&
                ((member as Record<string, unknown>).alias === undefined ||
                  isString((member as Record<string, unknown>).alias)),
            )))
      );
    }
    case "room.renamed":
      return isString(record.roomId) && isString(record.title);
    case "room.instructions":
      return isString(record.roomId) && (record.instructions === null || isString(record.instructions));
    case "room.member":
      return (
        isString(record.roomId) &&
        isString(record.profileId) &&
        (record.alias === undefined || record.alias === null || isString(record.alias)) &&
        (record.inbox === undefined || record.inbox === null || isString(record.inbox)) &&
        (record.tools === undefined || record.tools === null || (Array.isArray(record.tools) && record.tools.length <= TEAM_ROOM_LIMITS.memberTools && record.tools.every((tool) => isString(tool) && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u.test(tool))))
      );
    case "room.inboxRead":
      return (
        isString(record.roomId) &&
        isString(record.profileId) &&
        Number.isInteger(record.inbox) &&
        Number.isInteger(record.brief) &&
        (record.ack === undefined || record.ack === null || isString(record.ack))
      );
    case "room.memberRemoved":
      return isString(record.roomId) && isString(record.profileId);
    case "room.document": {
      const document = record.document as Record<string, unknown> | undefined;
      return (
        isString(record.roomId) &&
        !!document &&
        isString(document.id) &&
        isString(document.name) &&
        isString(document.content) &&
        (document.description === undefined || isString(document.description)) &&
        (document.instructions === undefined || isString(document.instructions))
      );
    }
    case "room.documentRemoved":
      return isString(record.roomId) && isString(record.documentId);
    case "room.reference": {
      const reference = record.reference as Record<string, unknown> | undefined;
      return (
        isString(record.roomId) &&
        !!reference &&
        isString(reference.id) &&
        isString(reference.label) &&
        isString(reference.target) &&
        (reference.instructions === undefined || isString(reference.instructions))
      );
    }
    case "room.referenceRemoved":
      return isString(record.roomId) && isString(record.referenceId);
    case "room.session":
      return isString(record.roomId) && isString(record.profileId) && (record.taskId === null || isString(record.taskId));
    case "room.role":
    case "room.roleRemoved":
      return isWellFormedRoleEvent(event);
    case "room.schedule":
    case "room.scheduleRemoved":
      return isWellFormedScheduleEvent(event);
    case "room.archived":
      return isString(record.roomId);
    default:
      return false;
  }
}

export function applyTeamRoomEvent(state: TeamRoomsFoldState, event: TeamRoomEvent): TeamRoomApplyResult {
  const reject = (reason: TeamRoomRejection): TeamRoomApplyResult => ({ applied: false, reason });
  // Only the desktop (the `user` actor) creates or changes rooms; bots post messages.
  if (event.actor.name !== "user") return reject("invalid");
  if (event.type === "room.created") {
    const { room } = event;
    if (!room.id || !room.title.trim() || !isTeamChannel(`#${room.slug}`)) return reject("invalid");
    if (state.roomIndex.has(room.id)) return reject("duplicate_room");
    if (state.rooms.some((candidate) => !candidate.archived && candidate.slug === room.slug)) {
      return reject("duplicate_room");
    }
    if (state.rooms.filter((candidate) => !candidate.archived).length >= TEAM_ROOM_LIMITS.rooms) {
      return reject("room_limit");
    }
    const members: TeamRoomMember[] = [];
    for (const member of room.members ?? []) {
      const built = buildRoomMember(member.profileId, member.alias, members);
      if (!built) return reject("invalid");
      members.push(built);
    }
    if (members.length > TEAM_ROOM_LIMITS.members) return reject("room_limit");
    const createdRoom: TeamRoom = {
      id: room.id,
      slug: room.slug,
      channel: `#${room.slug}`,
      title: room.title.slice(0, TEAM_ROOM_LIMITS.title),
      ...(room.instructions ? { instructions: room.instructions.slice(0, TEAM_ROOM_LIMITS.instructions) } : {}),
      members,
      documents: [],
      references: [],
      roles: [],
      schedules: [],
      archived: false,
      createdAt: event.at,
      updatedAt: event.at,
    };
    state.rooms.push(createdRoom);
    state.roomIndex.set(createdRoom.id, createdRoom);
    return { applied: true };
  }
  const room = state.roomIndex.get(event.roomId);
  if (!room || room.archived) return reject("unknown_room");
  if (event.type === "room.renamed") {
    if (!event.title.trim()) return reject("invalid");
    room.title = event.title.slice(0, TEAM_ROOM_LIMITS.title);
  } else if (event.type === "room.instructions") {
    if (event.instructions === null || event.instructions === "") delete room.instructions;
    else room.instructions = event.instructions.slice(0, TEAM_ROOM_LIMITS.instructions);
  } else if (event.type === "room.member") {
    const existing = room.members.find((member) => member.profileId === event.profileId);
    if (existing) {
      if (event.alias !== undefined) {
        if (event.alias === null) delete existing.alias;
        else {
          if (!isTeamName(event.alias) || roomAddressTaken(room, event.alias, existing)) return reject("invalid");
          existing.alias = event.alias;
        }
      }
      if (event.inbox !== undefined) applyMemberInbox(existing, event.inbox);
      if (event.tools !== undefined) {
        const next = event.tools === null || event.tools.length === 0 ? undefined : [...new Set(event.tools)];
        const changed = JSON.stringify(next ?? null) !== JSON.stringify(existing.tools ?? null);
        if (next) existing.tools = next;
        else delete existing.tools;
        // A limit applies to a new session; the old one keeps the tools it started with.
        if (changed) delete existing.taskId;
      }
    } else {
      if (room.members.length >= TEAM_ROOM_LIMITS.members) return reject("room_limit");
      const built = buildRoomMember(event.profileId, event.alias ?? undefined, room.members);
      if (!built) return reject("invalid");
      if (room.roles.some((role) => memberAnswersTo({ members: [built] }, role.name))) return reject("invalid");
      room.members.push(built);
    }
  } else if (event.type === "room.memberRemoved") {
    const index = room.members.findIndex((member) => member.profileId === event.profileId);
    if (index < 0) return reject("invalid");
    releaseRolesOf(room, event.profileId);
    room.members.splice(index, 1);
  } else if (event.type === "room.document") {
    const built = buildRoomDocument(event.document);
    if (!built) return reject("invalid");
    const index = room.documents.findIndex((candidate) => candidate.id === built.id);
    if (index >= 0) room.documents[index] = built;
    else {
      if (room.documents.length >= TEAM_ROOM_LIMITS.documents) return reject("room_limit");
      room.documents.push(built);
    }
  } else if (event.type === "room.documentRemoved") {
    const index = room.documents.findIndex((candidate) => candidate.id === event.documentId);
    if (index < 0) return reject("invalid");
    room.documents.splice(index, 1);
  } else if (event.type === "room.reference") {
    const built = buildRoomReference(event.reference);
    if (!built) return reject("invalid");
    const index = room.references.findIndex((candidate) => candidate.id === built.id);
    if (index >= 0) room.references[index] = built;
    else {
      if (room.references.length >= TEAM_ROOM_LIMITS.references) return reject("room_limit");
      room.references.push(built);
    }
  } else if (event.type === "room.referenceRemoved") {
    const index = room.references.findIndex((candidate) => candidate.id === event.referenceId);
    if (index < 0) return reject("invalid");
    room.references.splice(index, 1);
  } else if (event.type === "room.role" || event.type === "room.roleRemoved") {
    const result = applyRoleEvent(room, event, isTeamName);
    if (result !== "ok") return reject(result);
  } else if (event.type === "room.schedule" || event.type === "room.scheduleRemoved") {
    const result = applyScheduleEvent(room, event, event.at, isTeamName);
    if (result !== "ok") return reject(result);
  } else if (event.type === "room.inboxRead") {
    const member = room.members.find((candidate) => candidate.profileId === event.profileId);
    if (!member) return reject("invalid");
    applyInboxRead(member, event);
  } else if (event.type === "room.session") {
    const member = room.members.find((candidate) => candidate.profileId === event.profileId);
    if (!member) return reject("invalid");
    if (event.taskId === null) delete member.taskId;
    else member.taskId = event.taskId;
  } else {
    room.archived = true;
  }
  if (event.type === "room.instructions" || event.type === "room.document" || event.type === "room.documentRemoved") {
    room.briefVersion = (room.briefVersion ?? 1) + 1;
  }
  room.updatedAt = event.at;
  return { applied: true };
}

/** A stored document from an event, clipped to the limits; undefined when it cannot be one. */
function buildRoomDocument(document: TeamRoomDocument): TeamRoomDocument | undefined {
  if (!document.id || !document.name.trim()) return undefined;
  return {
    id: document.id,
    name: document.name.slice(0, TEAM_ROOM_LIMITS.documentName),
    ...(document.description
      ? { description: document.description.slice(0, TEAM_ROOM_LIMITS.documentDescription) }
      : {}),
    ...(document.instructions
      ? { instructions: document.instructions.slice(0, TEAM_ROOM_LIMITS.documentInstructions) }
      : {}),
    content: document.content.slice(0, TEAM_ROOM_LIMITS.documentContent),
  };
}

/** A stored reference from an event, clipped to the limits; undefined when it cannot be one. */
function buildRoomReference(reference: TeamRoomReference): TeamRoomReference | undefined {
  if (!reference.id || !reference.label.trim() || !reference.target.trim()) return undefined;
  return {
    id: reference.id,
    label: reference.label.slice(0, TEAM_ROOM_LIMITS.referenceLabel),
    target: reference.target.slice(0, TEAM_ROOM_LIMITS.referenceTarget),
    ...(reference.instructions
      ? { instructions: reference.instructions.slice(0, TEAM_ROOM_LIMITS.referenceInstructions) }
      : {}),
  };
}

/** True when another member already answers to this address (name or alias, case-insensitive). */
function roomAddressTaken(room: TeamRoom, address: string, except?: TeamRoomMember): boolean {
  const wanted = address.toLowerCase();
  return (
    room.roles.some((role) => role.name.toLowerCase() === wanted) ||
    room.members.some(
      (member) =>
        member !== except && (member.name.toLowerCase() === wanted || member.alias?.toLowerCase() === wanted),
    )
  );
}

/** A member from an event, or undefined when the profile or alias cannot be addressed in the room. */
function buildRoomMember(
  profileId: string,
  alias: string | undefined,
  existing: readonly TeamRoomMember[],
): TeamRoomMember | undefined {
  if (!profileId || profileId.length > TEAM_ROOM_LIMITS.profileId) return undefined;
  if (existing.some((member) => member.profileId === profileId)) return undefined;
  const name = botTeammateName(profileId);
  if (!isTeamName(name)) return undefined;
  const addresses = new Set<string>();
  for (const member of existing) {
    addresses.add(member.name.toLowerCase());
    if (member.alias) addresses.add(member.alias.toLowerCase());
  }
  if (addresses.has(name.toLowerCase())) return undefined;
  if (alias !== undefined) {
    if (!isTeamName(alias) || addresses.has(alias.toLowerCase()) || alias.toLowerCase() === name.toLowerCase()) {
      return undefined;
    }
  }
  return { profileId, name, ...(alias !== undefined ? { alias } : {}) };
}

export { parseRoomMentions, routeRoomMessage } from "./team-room-routing.js";
