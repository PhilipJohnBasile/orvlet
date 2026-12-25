// Manager bot service methods (specs/bot-rooms.md, "Manager bot"): setup and answering a plan,
// built only on the rooms service's public methods so the owner-only rules stay in one place.
import { randomUUID } from "node:crypto";
import { commitTeamBoardEvents, readTeamBoard } from "@orvlet/shared/team-board-node";
import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import { boardOf } from "./teamRoomBoard.js";
import type { ITeamRoomsService, TeamRoomChangeResult } from "./teamRooms.js";
import { applyManagerPlan, MANAGER_INSTRUCTIONS, managerBotIds, type ManagerAgentsPort } from "./teamRoomManager.js";
import { decisionLine, MANAGER_NAME, MANAGER_PROFILE_ID, MANAGER_ROOM_SLUG, parseManagerPlan } from "./teamRoomManagerPlan.js";
import { roomMessageSender } from "./teamRoomView.js";

const SYSTEM_ACTOR = "orvlet-rooms";

type Core = Pick<ITeamRoomsService, "getTeamRooms" | "changeTeamRoom" | "postRoomMessage">;

export function managerMethods(core: Core, agents: ManagerAgentsPort | undefined): Pick<ITeamRoomsService, "setupManager" | "answerRoomPlan"> {
  return {
    async setupManager(ref): Promise<TeamRoomChangeResult> {
      if (!agents) return { ok: false, reason: "unavailable", message: "Bot profiles cannot be created here.", rooms: await core.getTeamRooms(ref) };
      const listed = await agents.list({ ...ref, provider: ORVLET_AGENT_PROVIDER }).catch(() => null);
      if (!listed?.agents.some((agent) => agent.name === MANAGER_NAME)) {
        await agents.createAgent({
          provider: ORVLET_AGENT_PROVIDER,
          scope: "user",
          // TeamChannel named explicitly survives Compact narrowing (specs/agent-profiles.md); the
          // manager needs nothing else — it only proposes.
          config: { name: MANAGER_NAME, description: "Sets up rooms and bots and routes work; proposes plans the owner approves.", systemPrompt: MANAGER_INSTRUCTIONS, avatar: "MG", color: "purple", tools: ["TeamChannel"] },
        } as never);
      }
      const rooms = await core.getTeamRooms(ref);
      const existing = rooms.rooms.find((room) => !room.archived && room.slug === MANAGER_ROOM_SLUG);
      if (existing) {
        return existing.members.some((member) => member.profileId === MANAGER_PROFILE_ID)
          ? { ok: true, rooms }
          : core.changeTeamRoom({ ...ref, change: { kind: "member", roomId: existing.id, profileId: MANAGER_PROFILE_ID } });
      }
      return core.changeTeamRoom({
        ...ref,
        change: {
          kind: "create",
          slug: MANAGER_ROOM_SLUG,
          title: "Manager",
          instructions: "Tell @manager what you need in plain language. It proposes rooms, bots and routing as a plan; nothing changes until you approve it.",
          members: [{ profileId: MANAGER_PROFILE_ID }],
        },
      });
    },

    async answerRoomPlan(params): Promise<TeamRoomChangeResult> {
      const board = await boardOf(params);
      const state = await readTeamBoard(board.dir);
      const room = state.roomIndex.get(params.roomId);
      const message = room ? (state.messages.get(room.channel) ?? []).find((candidate) => candidate.id === params.messageId) : undefined;
      const current = await core.getTeamRooms(params);
      const pending = current.rooms.find((candidate) => candidate.id === params.roomId)?.plans?.some((plan) => plan.messageId === params.messageId && !plan.error);
      if (!room || !message || !pending || roomMessageSender(room, message) !== MANAGER_NAME) {
        return { ok: false, reason: "stale_plan", message: "That plan was already answered or no longer exists.", rooms: current };
      }
      const plan = parseManagerPlan(message.body);
      let detail = "";
      if (params.approve && plan && !("error" in plan)) {
        // A bot created earlier in this plan is resolvable by the time later actions name it.
        const resolveBot = async (nameOrId: string) => (await managerBotIds(agents, params)).get(nameOrId.trim().toLowerCase());
        detail = await applyManagerPlan(plan, state, {
          resolveBot,
          change: async (change) => {
            const result = await core.changeTeamRoom({ ...params, change });
            return { ok: result.ok, ...(result.ok ? {} : { message: result.message }), state: await readTeamBoard(board.dir) };
          },
          createBot: async (bot) => {
            if (!agents) throw new Error("Bot profiles cannot be created here.");
            await agents.createAgent({ provider: ORVLET_AGENT_PROVIDER, scope: "user", config: { name: bot.name, description: bot.description, systemPrompt: bot.instructions, ...(bot.avatar ? { avatar: bot.avatar } : {}) } } as never);
          },
          post: async (roomId, body) => {
            const result = await core.postRoomMessage({ ...params, roomId, body });
            return { ok: result.ok, ...(result.ok ? {} : { message: result.message }) };
          },
        });
      }
      await commitTeamBoardEvents(
        board.dir,
        { name: SYSTEM_ACTOR },
        [{ type: "message.posted", message: { id: `msg_${randomUUID().slice(0, 8)}`, channel: room.channel, body: decisionLine(params.messageId, params.approve, detail) } }],
        Date.now,
        board.key,
      );
      return { ok: true, rooms: await core.getTeamRooms(params) };
    },
  };
}
