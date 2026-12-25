// The manager bot's plans (specs/bot-rooms.md, "Manager bot"): a fenced `orvlet-room-plan` JSON
// block at the end of the manager's room post, validated as a whole. Pure — applying a plan is the
// rooms service's job, and only after the owner approves it.
import type { TeamMessage } from "@orvlet/shared/team-board";

export const MANAGER_NAME = "manager";
export const MANAGER_PROFILE_ID = `custom:${MANAGER_NAME}`;
export const MANAGER_ROOM_SLUG = "manager";
export const PLAN_LIMITS = { actions: 12, text: 4000, name: 64 } as const;

export type ManagerAction =
  | { type: "createRoom"; slug: string; title: string; instructions?: string; members?: string[] }
  | { type: "addMember"; room: string; profileId: string; alias?: string }
  | { type: "addDocument"; room: string; name: string; content: string }
  | { type: "createBot"; name: string; description: string; instructions: string; avatar?: string }
  | { type: "routeMessage"; room: string; message: string };

export interface ManagerPlan {
  summary: string;
  actions: ManagerAction[];
}

const FENCE = /```orvlet-room-plan\s*\n([\s\S]*?)```/u;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

const str = (value: unknown, max: number = PLAN_LIMITS.text): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
const optStr = (value: unknown, max: number = PLAN_LIMITS.text) => value === undefined || str(value, max);

function validAction(raw: unknown): ManagerAction | string {
  if (!raw || typeof raw !== "object") return "an action is not an object";
  const a = raw as Record<string, unknown>;
  switch (a.type) {
    case "createRoom":
      if (!str(a.slug, 64) || !SLUG.test(a.slug)) return "createRoom needs a lowercase slug";
      if (!str(a.title, 200) || !optStr(a.instructions)) return "createRoom needs a title";
      if (a.members !== undefined && !(Array.isArray(a.members) && a.members.every((m) => str(m, 128)))) return "createRoom members must be profile ids";
      return { type: "createRoom", slug: a.slug, title: a.title, ...(a.instructions ? { instructions: a.instructions as string } : {}), ...(a.members ? { members: a.members as string[] } : {}) };
    case "addMember":
      if (!str(a.room, 64) || !str(a.profileId, 128) || !optStr(a.alias, 64)) return "addMember needs room and profileId";
      return { type: "addMember", room: a.room, profileId: a.profileId, ...(a.alias ? { alias: a.alias as string } : {}) };
    case "addDocument":
      if (!str(a.room, 64) || !str(a.name, 120) || !str(a.content)) return "addDocument needs room, name and content";
      return { type: "addDocument", room: a.room, name: a.name, content: a.content };
    case "createBot":
      if (!str(a.name, PLAN_LIMITS.name) || !NAME.test(a.name) || a.name.toLowerCase() === MANAGER_NAME) return "createBot needs a bot name (letters, digits, . _ -)";
      if (!str(a.description, 500) || !str(a.instructions) || !optStr(a.avatar, 8)) return "createBot needs a description and instructions";
      return { type: "createBot", name: a.name, description: a.description, instructions: a.instructions, ...(a.avatar ? { avatar: a.avatar as string } : {}) };
    case "routeMessage":
      if (!str(a.room, 64) || !str(a.message)) return "routeMessage needs room and message";
      return { type: "routeMessage", room: a.room, message: a.message };
    default:
      return `unknown action ${JSON.stringify(a.type)}`;
  }
}

/** The plan in a manager post: null when there is none, `{ error }` when the block is invalid. */
export function parseManagerPlan(body: string): ManagerPlan | { error: string } | null {
  const match = FENCE.exec(body);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    return { error: "The plan is not valid JSON." };
  }
  const plan = parsed as { summary?: unknown; actions?: unknown };
  if (!Array.isArray(plan.actions) || plan.actions.length === 0) return { error: "The plan has no actions." };
  if (plan.actions.length > PLAN_LIMITS.actions) return { error: `A plan holds at most ${PLAN_LIMITS.actions} actions.` };
  const actions: ManagerAction[] = [];
  for (const raw of plan.actions) {
    const action = validAction(raw);
    if (typeof action === "string") return { error: `The plan is invalid: ${action}.` };
    actions.push(action);
  }
  return { summary: str(plan.summary, 500) ? plan.summary : "The manager proposes changes.", actions };
}

/** One line per action, as the card and the decision line show it. */
export function describeAction(action: ManagerAction): string {
  switch (action.type) {
    case "createRoom":
      return `Create #${action.slug} (${action.title})${action.members?.length ? ` with ${action.members.join(", ")}` : ""}`;
    case "addMember":
      return `Add ${action.profileId} to #${action.room}`;
    case "addDocument":
      return `Add document "${action.name}" to #${action.room}`;
    case "createBot":
      return `Create bot "${action.name}" — ${action.description}`;
    case "routeMessage":
      return `Post to #${action.room} as you: "${action.message.length > 80 ? `${action.message.slice(0, 79)}…` : action.message}"`;
  }
}

const DECISION = /^Plan (\S+) (approved|declined)\b/u;

/** The decision line the service posts; parsed back to know a plan was answered. */
export function decisionLine(messageId: string, approved: boolean, detail: string): string {
  return `Plan ${messageId} ${approved ? "approved" : "declined"}${detail ? `: ${detail}` : "."}`;
}

/** Message ids of plans already answered, from the rooms service's own lines. */
export function answeredPlans(messages: readonly TeamMessage[], systemActor: string): Set<string> {
  const answered = new Set<string>();
  for (const message of messages) {
    if (message.from !== systemActor) continue;
    const match = DECISION.exec(message.body);
    if (match) answered.add(match[1]!);
  }
  return answered;
}
