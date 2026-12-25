// Owner room changes as team-log event inputs (specs/bot-rooms.md). Pure: ids are minted here,
// the fold in packages/shared/src/team-rooms.ts validates and applies them.
import { randomUUID } from "node:crypto";
import { TEAM_BOARD_LIMITS } from "@orvlet/shared/team-board";
import type { TeamRoomChange } from "./teamRooms.js";

export function toRoomEvent(change: TeamRoomChange): { input: Record<string, unknown> } | { invalid: string } {
  switch (change.kind) {
    case "create": {
      const slug = change.slug.trim().toLowerCase();
      const title = change.title.trim();
      if (!slug || !title) return { invalid: "A room needs a name and a title." };
      return {
        input: {
          type: "room.created",
          room: {
            id: `room_${randomUUID().slice(0, 8)}`,
            slug,
            title: title.slice(0, TEAM_BOARD_LIMITS.title),
            ...(change.instructions?.trim() ? { instructions: change.instructions } : {}),
            ...(change.members?.length ? { members: change.members } : {}),
          },
        },
      };
    }
    case "rename":
      if (!change.title.trim()) return { invalid: "A room needs a title." };
      return { input: { type: "room.renamed", roomId: change.roomId, title: change.title } };
    case "instructions":
      return { input: { type: "room.instructions", roomId: change.roomId, instructions: change.instructions } };
    case "member":
      return {
        input: {
          type: "room.member",
          roomId: change.roomId,
          profileId: change.profileId,
          ...(change.alias !== undefined ? { alias: change.alias } : {}),
          ...(change.tools !== undefined ? { tools: change.tools } : {}),
          ...(change.inbox !== undefined ? { inbox: change.inbox } : {}),
        },
      };
    case "memberRemoved":
      return { input: { type: "room.memberRemoved", roomId: change.roomId, profileId: change.profileId } };
    case "document": {
      if (!change.document.name.trim()) return { invalid: "A document needs a name." };
      return {
        input: {
          type: "room.document",
          roomId: change.roomId,
          document: { id: `doc_${randomUUID().slice(0, 8)}`, ...change.document, ...(change.document.id ? { id: change.document.id } : {}) },
        },
      };
    }
    case "documentRemoved":
      return { input: { type: "room.documentRemoved", roomId: change.roomId, documentId: change.documentId } };
    case "reference": {
      if (!change.reference.label.trim() || !change.reference.target.trim()) {
        return { invalid: "A reference needs a label and a target." };
      }
      return {
        input: {
          type: "room.reference",
          roomId: change.roomId,
          reference: { id: `ref_${randomUUID().slice(0, 8)}`, ...change.reference, ...(change.reference.id ? { id: change.reference.id } : {}) },
        },
      };
    }
    case "referenceRemoved":
      return { input: { type: "room.referenceRemoved", roomId: change.roomId, referenceId: change.referenceId } };
    case "role": {
      if (!change.role.name.trim()) return { invalid: "A role needs a name." };
      return {
        input: {
          type: "room.role",
          roomId: change.roomId,
          role: { ...change.role, id: change.role.id ?? `role_${randomUUID().slice(0, 8)}` },
        },
      };
    }
    case "roleRemoved":
      return { input: { type: "room.roleRemoved", roomId: change.roomId, roleId: change.roleId } };
    case "schedule": {
      if (!change.schedule.prompt.trim()) return { invalid: "A schedule needs a prompt." };
      return {
        input: {
          type: "room.schedule",
          roomId: change.roomId,
          schedule: { ...change.schedule, id: change.schedule.id ?? `sched_${randomUUID().slice(0, 8)}` },
        },
      };
    }
    case "scheduleRemoved":
      return { input: { type: "room.scheduleRemoved", roomId: change.roomId, scheduleId: change.scheduleId } };
    case "archive":
      return { input: { type: "room.archived", roomId: change.roomId } };
  }
}
