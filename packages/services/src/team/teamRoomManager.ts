// The manager bot at runtime (specs/bot-rooms.md, "Manager bot"): setup (profile + #manager room),
// the workspace directory it is briefed with, its pending plans, and applying a plan the owner
// approved — as the owner, one action at a time, stopping at the first refusal.
import type { TeamBoardState, TeamMessage } from "@orvlet/shared/team-board";
import { botTeammateName, type TeamRoom } from "@orvlet/shared/team-rooms";
import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import type { ISubagentsService } from "../subagents/subagents.js";
import type { TeamRoomChange, TeamRoomPlanView } from "./teamRooms.js";
import {
  answeredPlans,
  describeAction,
  MANAGER_NAME,
  MANAGER_PROFILE_ID,
  parseManagerPlan,
  type ManagerPlan,
} from "./teamRoomManagerPlan.js";

export type ManagerAgentsPort = Pick<ISubagentsService, "list" | "createAgent">;

const BUILT_IN_BOTS = [
  { id: "reviewer", name: "reviewer", description: "Reviews changes for correctness, completeness and tests." },
  { id: "planner", name: "planner", description: "Plans work before building it." },
  { id: "orchestrator", name: "orchestrator", description: "Routes a request to the right built-in path." },
];

export const MANAGER_INSTRUCTIONS = [
  "You are the manager of the owner's Work chat. You set up rooms and bots and route work to the right room.",
  "You never change anything yourself: you propose a plan and the owner approves or declines it.",
  "Reply in the room with TeamChannel. Keep the text short. When you want changes, end your post with one block:",
  "```orvlet-room-plan",
  '{"summary": "one line", "actions": [',
  '  {"type": "createRoom", "slug": "billing", "title": "Billing bugs", "instructions": "...", "members": ["reviewer"]},',
  '  {"type": "addMember", "room": "billing", "profileId": "custom:coder"},',
  '  {"type": "addDocument", "room": "billing", "name": "Rules", "content": "..."},',
  '  {"type": "createBot", "name": "coder", "description": "...", "instructions": "..."},',
  '  {"type": "routeMessage", "room": "billing", "message": "@coder please ..."}',
  "]}",
  "```",
  "Use only bot ids and rooms from the workspace directory you are given (or ones your own plan creates). At most 12 actions.",
].join("\n");

/** What the manager is briefed with on every delivery: the bots it can use and the rooms that exist. */
export async function managerDirectory(
  state: TeamBoardState,
  agents: ManagerAgentsPort | undefined,
  workspace: { workspacePath: string; workspaceIdentity?: string },
): Promise<string> {
  const custom = agents
    ? ((await agents.list({ ...workspace, provider: ORVLET_AGENT_PROVIDER }).catch(() => null))?.agents ?? [])
    : [];
  const bots = [
    ...BUILT_IN_BOTS,
    ...custom.filter((agent) => agent.name !== MANAGER_NAME).map((agent) => ({ id: `custom:${agent.name}`, name: agent.name, description: agent.description })),
  ];
  const rooms = state.rooms.filter((room) => !room.archived);
  return [
    "Workspace directory (for your plans):",
    "Bots:",
    ...bots.map((bot) => `- ${bot.id} (${bot.name}): ${bot.description.slice(0, 160)}`),
    "Rooms:",
    ...(rooms.length
      ? rooms.map((room) => `- #${room.slug} "${room.title}" — members: ${room.members.map((m) => m.name).join(", ") || "none"}${room.instructions ? ` — brief: ${room.instructions.slice(0, 160)}` : ""}`)
      : ["- (none yet)"]),
  ].join("\n");
}

/** Pending plans of the room's manager member, with their validation errors. */
export function pendingManagerPlans(room: TeamRoom, messages: readonly TeamMessage[], systemActor: string, senderOf: (m: TeamMessage) => string): TeamRoomPlanView[] {
  const manager = room.members.find((member) => member.profileId === MANAGER_PROFILE_ID);
  if (!manager || room.archived) return [];
  const answered = answeredPlans(messages, systemActor);
  const plans: TeamRoomPlanView[] = [];
  for (const message of messages) {
    if (answered.has(message.id) || senderOf(message) !== manager.name) continue;
    const plan = parseManagerPlan(message.body);
    if (!plan) continue;
    plans.push(
      "error" in plan
        ? { messageId: message.id, summary: "The manager's plan could not be read.", actions: [], error: plan.error }
        : { messageId: message.id, summary: plan.summary, actions: plan.actions.map(describeAction) },
    );
  }
  return plans;
}

/** Every bot the manager may name, by id and by name (lowercase) → profile id. */
export async function managerBotIds(agents: ManagerAgentsPort | undefined, workspace: { workspacePath: string; workspaceIdentity?: string }): Promise<Map<string, string>> {
  const custom = agents ? ((await agents.list({ ...workspace, provider: ORVLET_AGENT_PROVIDER }).catch(() => null))?.agents ?? []) : [];
  const ids = new Map<string, string>();
  for (const bot of BUILT_IN_BOTS) ids.set(bot.id, bot.id);
  for (const agent of custom) {
    ids.set(`custom:${agent.name}`.toLowerCase(), `custom:${agent.name}`);
    ids.set(agent.name.toLowerCase(), `custom:${agent.name}`);
  }
  return ids;
}

export interface ApplyPlanDeps {
  /** Resolve a bot name or id the plan used to a real profile id; undefined when unknown. */
  resolveBot: (nameOrId: string) => Promise<string | undefined>;
  change: (change: TeamRoomChange) => Promise<{ ok: boolean; message?: string; state: TeamBoardState }>;
  createBot: (config: { name: string; description: string; instructions: string; avatar?: string }) => Promise<void>;
  post: (roomId: string, body: string) => Promise<{ ok: boolean; message?: string }>;
}

/** Apply an approved plan in order as the owner; stops at the first refusal. Returns the summary line. */
export async function applyManagerPlan(plan: ManagerPlan, initial: TeamBoardState, deps: ApplyPlanDeps): Promise<string> {
  let state = initial;
  const done: string[] = [];
  const roomBySlug = (slug: string) => state.rooms.find((room) => !room.archived && room.slug === slug.replace(/^#/u, "").toLowerCase());
  for (const action of plan.actions) {
    let refusal: string | undefined;
    if (action.type === "createBot") {
      try {
        await deps.createBot(action);
        done.push(`created bot ${action.name}`);
        continue;
      } catch (cause) {
        refusal = cause instanceof Error ? cause.message : String(cause);
      }
    } else if (action.type === "createRoom") {
      const members = await Promise.all((action.members ?? []).map(async (name) => ({ name, id: await deps.resolveBot(name) })));
      const unknown = members.find((member) => !member.id);
      if (unknown) refusal = `${unknown.name} is not a bot here`;
      else {
        const result = await deps.change({ kind: "create", slug: action.slug, title: action.title, ...(action.instructions ? { instructions: action.instructions } : {}), ...(members.length ? { members: members.map((member) => ({ profileId: member.id! })) } : {}) });
        state = result.state;
        if (result.ok) done.push(`created #${action.slug}`);
        else refusal = result.message;
      }
    } else {
      const room = roomBySlug(action.room);
      if (!room) refusal = `#${action.room} does not exist`;
      else if (action.type === "addMember") {
        const profileId = await deps.resolveBot(action.profileId);
        if (!profileId) refusal = `${action.profileId} is not a bot here`;
        else {
          const result = await deps.change({ kind: "member", roomId: room.id, profileId, ...(action.alias ? { alias: action.alias } : {}) });
          state = result.state;
          if (result.ok) done.push(`added ${botTeammateName(profileId)} to #${room.slug}`);
          else refusal = result.message;
        }
      } else if (action.type === "addDocument") {
        const result = await deps.change({ kind: "document", roomId: room.id, document: { name: action.name, content: action.content } });
        state = result.state;
        if (result.ok) done.push(`added "${action.name}" to #${room.slug}`);
        else refusal = result.message;
      } else {
        const result = await deps.post(room.id, action.message);
        if (result.ok) done.push(`routed a message to #${room.slug}`);
        else refusal = result.message;
      }
    }
    if (refusal) return `${done.length ? `${done.join(", ")}; ` : ""}stopped at "${describeAction(action)}": ${refusal}`;
  }
  return done.join(", ");
}

