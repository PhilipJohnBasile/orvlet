// Room templates (specs/bot-rooms.md, "Room templates"): a working setup — bots, roles, brief,
// documents, references — a room can start from in one step. Built-ins ship with the app; the
// owner's own are saved from an existing room into the user's data folder. A template holds
// configuration only: no messages, no sessions, nothing a bot said.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TeamBoardState } from "@orvlet/shared/team-board";
import { commitTeamBoardEvents } from "@orvlet/shared/team-board-node";
import type { TeamRoom } from "@orvlet/shared/team-rooms";
import { getOrvletDataRootDir } from "../paths.js";
import { toRoomEvent } from "./teamRoomEvents.js";
import type { TeamRoomTemplate } from "./teamRooms.js";

export const TEMPLATE_LIMITS = { userTemplates: 50, name: 80 } as const;

export const BUILT_IN_ROOM_TEMPLATES: readonly TeamRoomTemplate[] = [
  {
    id: "builtin-triage", name: "Bug triage", builtIn: true,
    description: "Sort incoming bugs by severity, then hand the real ones to a builder.",
    instructions: "This room triages incoming bugs. Whoever holds @triage reads each report first and says how severe it is and what is needed, in one line. Keep replies short.",
    members: ["reviewer"], roles: [{ name: "triage", instructions: "Look at each new bug first; say severity (low/medium/high) and the next step in one line.", holder: "reviewer" }],
    documents: [{ name: "Severity guide", content: "high: data loss, security, or blocks every user.\nmedium: a feature is wrong for some users.\nlow: cosmetic or rare." }],
    references: [],
  },
  {
    id: "builtin-feature", name: "Feature work", builtIn: true,
    description: "A builder and a reviewer: build, review, owner approves, then commit.",
    instructions: "This room ships one feature. @builder makes the smallest change that works and runs the tests; @reviewer checks root cause, completeness and test coverage. Nothing is committed until the owner approves in the room.",
    members: ["planner", "reviewer"], roles: [{ name: "builder", instructions: "Implement the change, run the tests, report briefly, then hand to @reviewer.", holder: "planner" }, { name: "checker", instructions: "Review every change before the owner approves.", holder: "reviewer" }],
    documents: [{ name: "Definition of done", content: "Tests pass. The change is small. The owner has approved in this room." }],
    references: [],
  },
  {
    id: "builtin-oncall", name: "On-call", builtIn: true,
    description: "Someone holds the pager role; the runbook is in the room.",
    instructions: "This room handles incidents. Whoever holds @oncall acknowledges each report, states the impact, and follows the runbook. Keep updates short and timestamped by the thread itself.",
    members: ["reviewer"], roles: [{ name: "oncall", instructions: "Acknowledge, state impact, follow the runbook, post short updates.", holder: "reviewer" }],
    documents: [{ name: "Runbook", content: "1. Acknowledge in the room.\n2. State impact (who, how many).\n3. Mitigate first, root-cause later.\n4. Post a one-line summary when resolved." }],
    references: [],
  },
];

function storePath(): string {
  return join(getOrvletDataRootDir(), "team", "room-templates.json");
}

async function readUserTemplates(): Promise<TeamRoomTemplate[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(storePath(), "utf8"));
    return Array.isArray(parsed) ? (parsed.filter((item) => item && typeof item === "object" && typeof (item as TeamRoomTemplate).id === "string") as TeamRoomTemplate[]) : [];
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("The saved room templates could not be read.", { cause });
  }
}

async function writeUserTemplates(templates: readonly TeamRoomTemplate[]): Promise<void> {
  const target = storePath();
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temporary, JSON.stringify(templates, null, 2), "utf8");
  await rename(temporary, target);
}

export async function listRoomTemplates(): Promise<TeamRoomTemplate[]> {
  return [...BUILT_IN_ROOM_TEMPLATES, ...(await readUserTemplates())];
}

export async function findRoomTemplate(id: string): Promise<TeamRoomTemplate | undefined> {
  return (await listRoomTemplates()).find((template) => template.id === id);
}

/** A template from a live room: configuration only. */
export function templateFromRoom(room: TeamRoom, name: string): TeamRoomTemplate {
  return {
    id: `tpl_${randomUUID().slice(0, 8)}`,
    name: name.trim().slice(0, TEMPLATE_LIMITS.name),
    description: `Saved from #${room.slug}.`,
    builtIn: false,
    ...(room.instructions ? { instructions: room.instructions } : {}),
    members: room.members.map((member) => member.profileId),
    roles: room.roles.map((role) => ({ name: role.name, ...(role.instructions ? { instructions: role.instructions } : {}), ...(role.holder ? { holder: role.holder } : {}) })),
    documents: room.documents.map(({ name: documentName, description, instructions, content }) => ({ name: documentName, ...(description ? { description } : {}), ...(instructions ? { instructions } : {}), content })),
    references: room.references.map(({ label, target, instructions }) => ({ label, target, ...(instructions ? { instructions } : {}) })),
  };
}

export async function saveUserTemplate(template: TeamRoomTemplate): Promise<"saved" | "limit"> {
  const existing = await readUserTemplates();
  if (existing.length >= TEMPLATE_LIMITS.userTemplates) return "limit";
  await writeUserTemplates([...existing, template]);
  return "saved";
}

export async function removeUserTemplate(id: string): Promise<boolean> {
  const existing = await readUserTemplates();
  if (!existing.some((template) => template.id === id)) return false;
  await writeUserTemplates(existing.filter((template) => template.id !== id));
  return true;
}

/** The log events that make a new room from a template: room, documents, roles, references. */
export function templateEvents(template: TeamRoomTemplate, roomId: string, slug: string, title: string): Record<string, unknown>[] {
  const inputOf = (change: Parameters<typeof toRoomEvent>[0]): Record<string, unknown> => {
    const event = toRoomEvent(change);
    if ("invalid" in event) throw new Error(event.invalid);
    return event.input;
  };
  return [
    {
      type: "room.created",
      room: { id: roomId, slug, title, ...(template.instructions ? { instructions: template.instructions } : {}), members: template.members.map((profileId) => ({ profileId })) },
    },
    ...template.documents.map((document) => inputOf({ kind: "document", roomId, document })),
    ...template.roles.map((role) =>
      inputOf({ kind: "role", roomId, role: { name: role.name, ...(role.instructions ? { instructions: role.instructions } : {}), holder: role.holder && template.members.includes(role.holder) ? role.holder : null } }),
    ),
    ...template.references.map((reference) => inputOf({ kind: "reference", roomId, reference })),
  ];
}

export type StartRoomOutcome =
  | { ok: true; state: TeamBoardState }
  | { ok: false; reason: string; message: string; state?: TeamBoardState };

/** Make a room from a template in one commit; a refused event (e.g. a duplicate room name) is reported. */
export async function startRoomFromTemplate(
  board: { dir: string; key: string },
  params: { templateId: string; slug: string; title: string },
): Promise<StartRoomOutcome> {
  const template = await findRoomTemplate(params.templateId);
  if (!template) return { ok: false, reason: "unknown_template", message: "That template no longer exists." };
  const slug = params.slug.trim().toLowerCase();
  const title = params.title.trim();
  if (!slug || !title) return { ok: false, reason: "invalid", message: "A room needs a name and a title." };
  try {
    const events = templateEvents(template, `room_${randomUUID().slice(0, 8)}`, slug, title.slice(0, 200));
    const committed = await commitTeamBoardEvents(board.dir, { name: "user" }, events as never[], Date.now, board.key);
    const refused = committed.outcomes.find((outcome) => !outcome.applied);
    return refused && !refused.applied
      ? { ok: false, reason: refused.reason, message: refused.reason, state: committed.state }
      : { ok: true, state: committed.state };
  } catch (cause) {
    return { ok: false, reason: "failed", message: cause instanceof Error ? cause.message : String(cause) };
  }
}

/** Save a room's setup as the owner's template and return the updated list. */
export async function saveRoomTemplate(
  room: TeamRoom,
  name: string,
): Promise<{ ok: true; templates: TeamRoomTemplate[] } | { ok: false; message: string }> {
  if (!name.trim()) return { ok: false, message: "A template needs a name." };
  return (await saveUserTemplate(templateFromRoom(room, name))) === "limit"
    ? { ok: false, message: "There are too many saved templates; remove one first." }
    : { ok: true, templates: await listRoomTemplates() };
}
