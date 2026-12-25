// `!` room commands (specs/bot-rooms.md, "Room commands"): the owner types `!help` and the app
// itself answers with one system line; no bot is involved and nothing is delivered. Pure over the
// room view so it is testable without a task port.
import type { TeamRoom } from "@orvlet/shared/team-rooms";

export interface RoomCommandContext {
  room: TeamRoom;
  /** Profile ids of members with a live room turn right now. */
  working: ReadonlySet<string>;
}

export type RoomCommand =
  | { kind: "reply"; text: string }
  | { kind: "handoff"; to: string; note: string }
  | { kind: "unknown"; text: string };

export const ROOM_COMMAND_HELP = [
  "Room commands (answered by Orvlet, no bot involved):",
  "!help — this list",
  "!agents-status — who is in the room and what they are doing",
  "!list-roles — roles and who holds them",
  "!schedules — the room's scheduled work",
  "!list-documents — the room's documents",
  "!list-references — the room's references",
  "!room-info — name, brief and counts",
  "!handoff @bot <note> — hand the work to a bot with the thread and materials already here",
].join("\n");

function statusOf(room: TeamRoom, working: ReadonlySet<string>, profileId: string): string {
  const member = room.members.find((candidate) => candidate.profileId === profileId);
  if (working.has(profileId)) return "working";
  return member?.taskId ? "idle (session recorded)" : "not running";
}

/** The command a message line is, or null when it is an ordinary message. */
export function parseRoomCommand(body: string, ctx: RoomCommandContext): RoomCommand | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith("!") || trimmed.length < 2 || /\s/u.test(trimmed[1]!)) return null;
  const [head = "", ...rest] = trimmed.split(/\s+/u);
  const name = head.slice(1).toLowerCase();
  const { room, working } = ctx;
  switch (name) {
    case "help":
      return { kind: "reply", text: ROOM_COMMAND_HELP };
    case "agents-status":
      return {
        kind: "reply",
        text:
          room.members.length === 0
            ? "No bots in this room yet."
            : room.members
                .map((member) => {
                  const roles = room.roles.filter((role) => role.holder === member.profileId).map((role) => `@${role.name}`);
                  return `${member.name}${member.alias ? ` (${member.alias})` : ""}: ${statusOf(room, working, member.profileId)}${roles.length ? ` — holds ${roles.join(", ")}` : ""}`;
                })
                .join("\n"),
      };
    case "list-roles":
      return {
        kind: "reply",
        text:
          room.roles.length === 0
            ? "No roles yet."
            : room.roles
                .map((role) => {
                  const holder = room.members.find((member) => member.profileId === role.holder);
                  return `@${role.name}: ${holder ? `held by ${holder.name}` : "unheld"}${role.instructions ? ` — ${role.instructions}` : ""}`;
                })
                .join("\n"),
      };
    case "schedules":
      return {
        kind: "reply",
        text:
          room.schedules.length === 0
            ? "No scheduled work yet."
            : room.schedules.map((item) => `Every ${item.everyMinutes} min for @${item.to}${item.enabled ? "" : " (off)"}: ${item.prompt.slice(0, 200)}`).join("\n"),
      };
    case "list-documents":
      return {
        kind: "reply",
        text:
          room.documents.length === 0
            ? "No documents yet."
            : room.documents.map((document) => `${document.name}${document.description ? ` — ${document.description}` : ""} (${document.content.length} characters)`).join("\n"),
      };
    case "list-references":
      return {
        kind: "reply",
        text: room.references.length === 0 ? "No references yet." : room.references.map((reference) => `${reference.label}: ${reference.target}`).join("\n"),
      };
    case "room-info":
      return {
        kind: "reply",
        text: [
          `${room.channel} · ${room.title}`,
          room.instructions ? `Brief: ${room.instructions}` : "No brief.",
          `${room.members.length} bot(s), ${room.roles.length} role(s), ${room.documents.length} document(s), ${room.references.length} reference(s).`,
        ].join("\n"),
      };
    case "handoff": {
      const target = /^@([A-Za-z0-9._-]+)$/u.exec(rest[0] ?? "")?.[1]?.toLowerCase();
      if (!target) return { kind: "unknown", text: "Usage: !handoff @bot <note>" };
      const member =
        room.members.find((candidate) => candidate.name.toLowerCase() === target || candidate.alias?.toLowerCase() === target) ??
        room.members.find((candidate) => candidate.profileId === room.roles.find((role) => role.name.toLowerCase() === target)?.holder);
      if (!member) return { kind: "unknown", text: `@${target} is not a member of this room or a held role.` };
      return { kind: "handoff", to: member.profileId, note: rest.slice(1).join(" ").trim() };
    }
    default:
      return { kind: "unknown", text: `Unknown command !${name}. Try !help.` };
  }
}
