/* oxlint-disable eslint(max-lines) -- The rooms service owns delivery, sessions, approvals, cascades and scheduling for every room on one board in a single closure. */
// Local Host implementation of ITeamRoomsService (specs/bot-rooms.md). Rooms fold from the
// project's team log beside cards and channels; this service writes the user's room changes and
// messages as events and delivers addressed messages into bot sessions (tasks running the bot's
// main-agent profile). Delivery is Host-owned: the runtime never routes, and a bot's own tool
// approvals are untouched. Bot-to-bot cascades are noticed when a bot task's turn ends and are
// bounded per owner message; that cascade state is in memory only.
import { randomUUID } from "node:crypto";
import { generateTraceId } from "@orvlet/shared";
import type { TeamBoardState, TeamMessage } from "@orvlet/shared/team-board";
import { commitTeamBoardEvents, readTeamBoard } from "@orvlet/shared/team-board-node";
import { routeRoomMessage, TEAM_ROOM_CASCADE_LIMIT, type TeamRoom, type TeamRoomMember } from "@orvlet/shared/team-rooms";
import { roomThreadIndex, threadRootOf } from "@orvlet/shared/team-room-threads";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { IOrvletTaskService } from "../session/orvletTaskService.js";
import type { TeamBoardRef } from "./teamBoard.js";
import type {
  ITeamRoomsService,
  TeamRoomChangeResult,
  TeamRoomPostResult,
} from "./teamRooms.js";
import { briefingSummary, composeRoomPrompt, deliveryHistory } from "./teamRoomPrompt.js";
import { recordInboxAck, recordInboxRead } from "./teamRoomInbox.js";
import { toRoomEvent } from "./teamRoomEvents.js";
import { parseRoomCommand } from "./teamRoomCommands.js";
import { roomParticipantMessages } from "./teamRoomAccess.js";
import { roomMessageSender, roomsSnapshot } from "./teamRoomView.js";
import { unansweredTurn } from "./teamRoomTurnNotice.js";
import { listRoomTemplates, removeUserTemplate, saveRoomTemplate, startRoomFromTemplate } from "./teamRoomTemplates.js";
import { computeRoomUsage } from "./teamRoomUsage.js";
import { createRoomApprovals } from "./teamRoomApprovals.js";
import { allowPairHop, boardOf, followUpTarget } from "./teamRoomBoard.js";
import { managerDirectory, type ManagerAgentsPort } from "./teamRoomManager.js";
import { MANAGER_PROFILE_ID } from "./teamRoomManagerPlan.js";
import { managerMethods } from "./teamRoomManagerService.js";
import { createRoomScheduler, realSchedulerTimers, type RoomSchedulerTimers } from "./teamRoomSchedules.js";
import { createTeamRoomsLiveHub } from "./teamRoomStream.js";
import { isRoomPromptTitle, nameRoomTask, roomTaskTitle } from "./teamRoomTaskTitle.js";

export type TeamRoomsTaskPort = Pick<
  IOrvletTaskService,
  "createTask" | "sendPrompt" | "getTaskSnapshot" | "onDynamicTaskTerminalOutcome" | "respondPermission"
> &
  Partial<Pick<IOrvletTaskService, "renameTask" | "getTaskTokenUsage" | "onDynamicTaskEvent">>;

export interface CreateTeamRoomsServiceOptions {
  tasks: TeamRoomsTaskPort;
  /** Injectable clock and timers for scheduled room work (tests). */
  timers?: RoomSchedulerTimers;
  /** Bot profiles, for the manager bot's setup, directory and createBot (specs/bot-rooms.md). */
  agents?: ManagerAgentsPort;
}

const log = createServiceLogger("team-rooms");
const SYSTEM_ACTOR = "orvlet-rooms";

const REASON_TEXT: Record<string, string> = {
  duplicate_room: "A room with this id or name already exists.",
  unknown_room: "The room no longer exists.",
  room_limit: "The room is full, or this project has too many rooms.",
  invalid: "The change is not valid.",
  board_full: "The team board log is full.",
  board_busy: "The team board is being written by another process; try again.",
};

interface RoomDelivery {
  ref: TeamBoardRef;
  dir: string;
  key: string;
  roomId: string;
  /** Highest channel seq already considered for cascade delivery. */
  cursorSeq: number;
  /** Bot deliveries still allowed after the latest owner message. */
  hopsLeft: number;
  stopped: boolean;
  lastHop?: { from: string; to: string };
  pairRun?: number;
}

export function createTeamRoomsService(options: CreateTeamRoomsServiceOptions): ITeamRoomsService {
  const deliveries = new Map<string, RoomDelivery>();
  const taskRooms = new Map<string, { deliveryKey: string; profileId: string; sinceSeq: number; thread: string }>();
  const subscriptions = new Map<string, { dispose(): void }>();
  const approvals = createRoomApprovals(options.tasks);
  const view = (state: TeamBoardState, dir: string) => approvals.attach(roomsSnapshot(state), dir);
  const live = createTeamRoomsLiveHub({
    tasks: options.tasks,
    loadSnapshot: async (dir) => view(await readTeamBoard(dir), dir),
    warn: (message, detail) => log.warn(message, detail),
  });

  const deliveryKeyOf = (dir: string, roomId: string) => `${dir}\u0000${roomId}`;

  async function postSystemLine(dir: string, key: string, channel: string, body: string, thread?: string): Promise<void> {
    const committed = await commitTeamBoardEvents(
      dir,
      { name: SYSTEM_ACTOR },
      [{ type: "message.posted", message: { id: `msg_${randomUUID().slice(0, 8)}`, channel, body, ...(thread ? { thread } : {}) } }],
      options.timers?.now ?? Date.now,
      key,
    ).catch((cause: unknown) => {
      log.warn("system room line failed", { cause: String(cause) });
      return null;
    });
    if (committed) live.publishSnapshot(dir, key, await view(committed.state, dir));
  }

  function watchTask(taskId: string, deliveryKey: string, profileId: string, sinceSeq: number, thread: string): void {
    taskRooms.set(taskId, { deliveryKey, profileId, sinceSeq, thread });
    if (subscriptions.has(taskId)) return;
    const subscription = options.tasks.onDynamicTaskTerminalOutcome(taskId)((terminal) => {
      approvals.turnEnded(taskId);
      live.clearTurnStream(taskId);
      void onBotTurnEnded(taskId, terminal).catch((cause: unknown) => log.warn("room cascade failed", { cause: String(cause) }));
    });
    subscriptions.set(taskId, subscription);
  }

  async function ensureSession(
    board: { dir: string; key: string; workspacePath: string },
    ref: TeamBoardRef,
    room: TeamRoom,
    member: TeamRoomMember,
  ): Promise<{ taskId: string; needsName: boolean }> {
    if (member.taskId) {
      const snapshot = await options.tasks
        .getTaskSnapshot({
          taskId: member.taskId,
          workspacePath: board.workspacePath,
          ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
        })
        .catch(() => null);
      if (snapshot) return { taskId: member.taskId, needsName: isRoomPromptTitle(snapshot.meta, member.name) };
    }
    const task = await options.tasks.createTask({
      workspacePath: board.workspacePath,
      ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
      agentProfile: member.profileId,
      // The owner's limit for this room: intersected with the profile's own tools by the runtime, never wider.
      ...(member.tools?.length ? { toolAllowlist: [...new Set([...member.tools, "TeamChannel"])] } : {}),
      // The first prompt follows immediately; like recipes/automations, persist on its admission.
      deferPersistenceUntilFirstPrompt: true,
    });
    await commitTeamBoardEvents(
      board.dir,
      { name: "user" },
      [{ type: "room.session", roomId: room.id, profileId: member.profileId, taskId: task.taskId }],
      Date.now,
      board.key,
    );
    return { taskId: task.taskId, needsName: true };
  }

  async function deliverOne(
    board: { dir: string; key: string; workspacePath: string },
    ref: TeamBoardRef,
    room: TeamRoom,
    member: TeamRoomMember,
    incoming: TeamMessage,
    transcript: readonly TeamMessage[],
    lead = "",
    // The thread the work lives in (specs/bot-rooms.md, "Threads"): the incoming message's own
    // thread, else the message itself as the root.
    thread: string = incoming.thread ?? incoming.id,
  ): Promise<boolean> {
    let taskId: string;
    let needsName: boolean;
    try {
      ({ taskId, needsName } = await ensureSession(board, ref, room, member));
    } catch (cause) {
      log.warn("bot session could not start", { roomId: room.id, profileId: member.profileId, cause: String(cause) });
      await postSystemLine(board.dir, board.key, room.channel, `${member.name} could not start, so it did not get that message.`, thread);
      return false;
    }
    watchTask(taskId, deliveryKeyOf(board.dir, room.id), member.profileId, incoming.seq, thread);
    live.watchTurnStream({
      dir: board.dir,
      workspaceKey: board.key,
      workspacePath: board.workspacePath,
      ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
      roomId: room.id,
      profileId: member.profileId,
      taskId,
      thread,
    });
    if (member.inbox || member.inboxRead) await recordInboxRead({ board, room, member, log });
    // The delivery record, written before the turn starts so the bot's posts file under this thread.
    const index = roomThreadIndex(transcript, { systemActor: SYSTEM_ACTOR, senderOf: (message) => roomMessageSender(room, message) });
    const history = deliveryHistory(transcript, { incomingId: incoming.id, thread, threadOf: (message) => index.get(message.id), systemActor: SYSTEM_ACTOR });
    const summary = briefingSummary(room, { count: history.messages.length, scope: history.scope });
    await postSystemLine(board.dir, board.key, room.channel, `${lead}${member.name} was briefed with: ${summary}.`, thread);
    approvals.turnStarted({
      taskId,
      dir: board.dir,
      roomId: room.id,
      profileId: member.profileId,
      botName: member.name,
      workspacePath: board.workspacePath,
      ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
    });
    try {
      await options.tasks.sendPrompt({
        taskId,
        traceId: generateTraceId(taskId),
        content: composeRoomPrompt({
          ...(member.profileId === MANAGER_PROFILE_ID
            ? { extra: await managerDirectory(await readTeamBoard(board.dir), options.agents, { workspacePath: board.workspacePath, ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}) }) }
            : {}),
          room,
          member,
          // Attributed senders: a post labelled `lead` by a member's own session replays as that member.
          transcript: history.messages.map((message) => ({ ...message, from: roomMessageSender(room, message) })),
          historyScope: history.scope,
          incoming: { ...incoming, from: roomMessageSender(room, incoming) },
        }),
        // Headless Host-driven turn, like recipes/task loops (continuous journal visibility).
        clientMode: "desktop-continuous",
      });
      if (needsName) {
        const title = roomTaskTitle(member.alias ?? member.name, room.slug);
        const identity = ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {};
        if (!(await nameRoomTask(options.tasks, { taskId, workspacePath: board.workspacePath, ...identity, title }))) {
          log.info("bot session keeps its automatic title", { roomId: room.id, profileId: member.profileId });
        }
      }
      return true;
    } catch (cause) {
      approvals.turnEnded(taskId);
      live.clearTurnStream(taskId);
      log.warn("bot prompt failed", { roomId: room.id, profileId: member.profileId, cause: String(cause) });
      await postSystemLine(board.dir, board.key, room.channel, `${member.name} could not be reached just now.`, thread);
      return false;
    }
  }

  async function onBotTurnEnded(
    taskId: string,
    terminal?: { outcome: string; error?: string; interrupted?: true },
  ): Promise<void> {
    const known = taskRooms.get(taskId);
    if (!known) return;
    const delivery = deliveries.get(known.deliveryKey);
    if (!delivery) return;
    const board = await boardOf(delivery.ref);
    const state = await readTeamBoard(board.dir);
    const room = state.roomIndex.get(delivery.roomId);
    if (!room || room.archived) return;
    let messages = roomParticipantMessages(room, state.messages.get(room.channel));
    // A delivered bot whose turn ended without it publishing to the room (failed, or answered only
    // in its own task) must not leave the room silently unanswered.
    const silent = room.members.find((candidate) => candidate.profileId === known.profileId);
    const answered =
      silent &&
      messages.some((message) => message.seq > known.sinceSeq && roomMessageSender(room, message).toLowerCase() === silent.name.toLowerCase());
    if (silent && !answered && terminal?.outcome !== "stopped" && !terminal?.interrupted) {
      const outcome = await unansweredTurn({
        tasks: options.tasks,
        taskId,
        workspacePath: board.workspacePath,
        ...(delivery.ref.workspaceIdentity ? { workspaceIdentity: delivery.ref.workspaceIdentity } : {}),
        memberName: silent.name,
        ...(terminal ? { terminal } : {}),
      });
      if (outcome.kind === "line") await postSystemLine(board.dir, board.key, room.channel, outcome.text, known.thread);
      else {
        // The bot's own final reply, written under its name and session so attribution and
        // hand-offs (its @mentions) work exactly as for a TeamChannel post.
        const posted = await commitTeamBoardEvents(
          board.dir,
          { name: silent.name, sessionId: taskId },
          [{ type: "message.posted", message: { id: `msg_${randomUUID().slice(0, 8)}`, channel: room.channel, body: outcome.body, thread: known.thread } }],
          Date.now,
          board.key,
        ).catch((cause: unknown) => (log.warn("bot reply could not be posted", { cause: String(cause) }), null));
        if (posted) messages = roomParticipantMessages(room, posted.state.messages.get(room.channel));
      }
    }
    if (silent?.inbox) await recordInboxAck({ board, room, member: silent, taskMessages: messages, sinceSeq: known.sinceSeq, senderOf: (message) => roomMessageSender(room, message), log });
    if (delivery.stopped) {
      await live.refreshBoard(board.dir, board.key);
      return;
    }
    const profileOfName = (name: string) =>
      room.members.find(
        (member) => member.name.toLowerCase() === name.toLowerCase() || member.alias?.toLowerCase() === name.toLowerCase(),
      )?.profileId;
    // A bot's hand-off stays in the thread its post belongs to (specs/bot-rooms.md, "Threads").
    const threads = roomThreadIndex(messages, { systemActor: SYSTEM_ACTOR, senderOf: (message) => roomMessageSender(room, message) });
    for (const message of messages) {
      if (message.seq <= delivery.cursorSeq) continue;
      delivery.cursorSeq = message.seq;
      const from = roomMessageSender(room, message);
      if (from === "user" || from === SYSTEM_ACTOR) continue;
      const senderProfileId = profileOfName(from);
      if (!senderProfileId) continue;
      const targets = routeRoomMessage({ room, sender: senderProfileId, body: message.body });
      for (const profileId of targets) {
        const member = room.members.find((candidate) => candidate.profileId === profileId);
        if (!member) continue;
        // A chain pauses for the owner at the hop limit, or when two bots only hand back and forth.
        const stop =
          delivery.hopsLeft <= 0
            ? "Bot-to-bot chain stopped at the hop limit. It resumes when the owner posts again."
            : allowPairHop(delivery, senderProfileId, profileId)
              ? undefined
              : `${from} and ${member.name} went back and forth three times; post in the thread to continue.`;
        if (stop) {
          delivery.stopped = true;
          await postSystemLine(board.dir, board.key, room.channel, stop, threadRootOf(message, threads));
          return;
        }
        delivery.hopsLeft -= 1;
        await deliverOne(board, delivery.ref, room, member, message, messages, `${from} handed this to ${member.name}. `, threadRootOf(message, threads));
      }
    }
    await live.refreshBoard(board.dir, board.key);
  }

  const startDelivery = (board: { dir: string; key: string }, ref: TeamBoardRef, roomId: string, cursorSeq: number) =>
    deliveries.set(deliveryKeyOf(board.dir, roomId), {
      ref: { workspacePath: ref.workspacePath, ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}) },
      dir: board.dir,
      key: board.key,
      roomId,
      cursorSeq,
      hopsLeft: TEAM_ROOM_CASCADE_LIMIT,
      stopped: false,
    });
  const scheduler = createRoomScheduler({
    timers: options.timers ?? realSchedulerTimers,
    postSystemLine,
    deliver: (board, ref, room, member, incoming, transcript) => deliverOne(board, ref, room, member, incoming, transcript),
    beginDelivery: startDelivery,
    warn: (message, cause) => log.warn(message, { cause: String(cause) }),
  });

  const service: ITeamRoomsService = {
    ...managerMethods({ getTeamRooms: (ref) => service.getTeamRooms(ref), changeTeamRoom: (p) => service.changeTeamRoom(p), postRoomMessage: (p) => service.postRoomMessage(p) }, options.agents),
    onDidChangeTeamRooms: live.onDidChangeTeamRooms,
    onDidStreamTeamRoom: live.onDidStreamTeamRoom,
    async getRoomUsage(params) {
      const board = await boardOf(params);
      return computeRoomUsage(options.tasks, await readTeamBoard(board.dir), board.workspacePath, params);
    },

    async getTeamRooms(ref) {
      scheduler.watch(ref);
      const board = await boardOf(ref);
      live.trackBoard(board.dir, board.key);
      return view(await readTeamBoard(board.dir), board.dir);
    },

    async changeTeamRoom(params): Promise<TeamRoomChangeResult> {
      const board = await boardOf(params);
      const event = toRoomEvent(params.change);
      if ("invalid" in event) {
        return { ok: false, reason: "invalid", message: event.invalid, rooms: await view(await readTeamBoard(board.dir), board.dir) };
      }
      try {
        const committed = await commitTeamBoardEvents(board.dir, { name: "user" }, [event.input as never], Date.now, board.key);
        const outcome = committed.outcomes[0]!;
        const rooms = await view(committed.state, board.dir);
        if (outcome.applied) live.publishSnapshot(board.dir, board.key, rooms);
        return outcome.applied
          ? { ok: true, rooms }
          : { ok: false, reason: outcome.reason, message: REASON_TEXT[outcome.reason] ?? outcome.reason, rooms };
      } catch (cause) {
        const reason = (cause as { reason?: string }).reason ?? "failed";
        const message = REASON_TEXT[reason] ?? (cause instanceof Error ? cause.message : String(cause));
        return { ok: false, reason, message, rooms: await view(await readTeamBoard(board.dir), board.dir) };
      }
    },

    async postRoomMessage(params): Promise<TeamRoomPostResult> {
      scheduler.watch(params);
      const board = await boardOf(params);
      const body = params.body.trim();
      const before = await readTeamBoard(board.dir);
      const room = before.roomIndex.get(params.roomId);
      if (!room || room.archived) {
        return { ok: false, reason: "unknown_room", message: REASON_TEXT.unknown_room!, rooms: await view(before, board.dir) };
      }
      if (!body) {
        return { ok: false, reason: "invalid", message: "The message is empty.", rooms: await view(before, board.dir) };
      }
      const messageId = `msg_${randomUUID().slice(0, 8)}`;
      const commitThread = params.threadId?.trim() || undefined;
      const committed = await commitTeamBoardEvents(
        board.dir,
        { name: "user" },
        [{ type: "message.posted", message: { id: messageId, channel: room.channel, body, ...(commitThread ? { thread: commitThread } : {}) } }],
        Date.now,
        board.key,
      );
      const state = committed.state;
      const messages = roomParticipantMessages(room, state.messages.get(room.channel));
      const posted = messages.find((message) => message.id === messageId);
      if (!posted) {
        return { ok: false, reason: "failed", message: "The message could not be posted.", rooms: await view(state, board.dir) };
      }
      const liveRoom = state.roomIndex.get(room.id) ?? room;
      const profileOfName = (name: string) =>
        liveRoom.members.find(
          (member) => member.name.toLowerCase() === name.toLowerCase() || member.alias?.toLowerCase() === name.toLowerCase(),
        )?.profileId;
      const prior = messages.filter((message) => message.seq < posted.seq);
      const threads = roomThreadIndex(messages, { systemActor: SYSTEM_ACTOR, senderOf: (message) => roomMessageSender(liveRoom, message) });
      const thread = posted.thread;
      const targets = routeRoomMessage({
        room: liveRoom,
        sender: "user",
        body,
        lastAddressedProfileId: followUpTarget({
          room: liveRoom,
          messages: prior,
          threadOf: (message) => threads.get(message.id),
          thread,
          now: Date.now(),
          systemActor: SYSTEM_ACTOR,
          profileOfName,
        }),
      });
      const root = thread ?? posted.id;
      const command = parseRoomCommand(body, { room: liveRoom, working: approvals.liveProfiles(board.dir, room.id) });
      if (command && command.kind !== "handoff") {
        // A command's answer sits right under it: in the channel, or in the thread it was typed in.
        await postSystemLine(board.dir, board.key, room.channel, command.text, thread);
        const rooms = await view(await readTeamBoard(board.dir), board.dir);
        live.publishSnapshot(board.dir, board.key, rooms);
        return { ok: true, deliveredTo: [], messageId: posted.id, ...(thread ? { thread } : {}), rooms };
      }
      if (command) {
        const target = liveRoom.members.find((candidate) => candidate.profileId === command.to)!;
        const handoff = {
          ...posted,
          body: `The owner handed this work to you${command.note ? `: ${command.note}` : "."} The room's instructions, shared materials and everything said above are yours to continue from.`,
        };
        const sentTo = (await deliverOne(board, params, liveRoom, target, handoff, messages, "You handed this over. "))
          ? [target.profileId]
          : [];
        const rooms = await view(await readTeamBoard(board.dir), board.dir);
        live.publishSnapshot(board.dir, board.key, rooms);
        return { ok: true, deliveredTo: sentTo, messageId: posted.id, thread: root, rooms };
      }
      startDelivery(board, params, room.id, posted.seq);
      const deliveredTo: string[] = [];
      for (const profileId of targets) {
        const member = liveRoom.members.find((candidate) => candidate.profileId === profileId);
        if (!member) continue;
        if (await deliverOne(board, params, liveRoom, member, posted, messages)) deliveredTo.push(profileId);
      }
      const rooms = await view(await readTeamBoard(board.dir), board.dir);
      live.publishSnapshot(board.dir, board.key, rooms);
      return { ok: true, deliveredTo, messageId: posted.id, thread: root, rooms };
    },

    listRoomTemplates,

    async createRoomFromTemplate(params): Promise<TeamRoomChangeResult> {
      const board = await boardOf(params);
      const outcome = await startRoomFromTemplate(board, params);
      const rooms = await view(outcome.state ?? (await readTeamBoard(board.dir)), board.dir);
      if (outcome.ok) live.publishSnapshot(board.dir, board.key, rooms);
      return outcome.ok ? { ok: true, rooms } : { ok: false, reason: outcome.reason, message: REASON_TEXT[outcome.reason] ?? outcome.message, rooms };
    },

    async saveRoomAsTemplate(params) {
      const room = (await readTeamBoard((await boardOf(params)).dir)).roomIndex.get(params.roomId);
      return room ? saveRoomTemplate(room, params.name) : { ok: false, message: REASON_TEXT.unknown_room! };
    },

    async removeRoomTemplate(params) {
      await removeUserTemplate(params.templateId);
      return listRoomTemplates();
    },

    async answerRoomApproval(params): Promise<TeamRoomChangeResult> {
      const board = await boardOf(params);
      const room = (await readTeamBoard(board.dir)).roomIndex.get(params.roomId);
      const answered = await approvals.answer({ ...params, dir: board.dir });
      if (answered.ok && room) await postSystemLine(board.dir, board.key, room.channel, answered.line, taskRooms.get(params.taskId)?.thread);
      const rooms = await view(await readTeamBoard(board.dir), board.dir);
      if (answered.ok) live.publishSnapshot(board.dir, board.key, rooms);
      return answered.ok ? { ok: true, rooms } : { ok: false, reason: "stale_approval", message: answered.message, rooms };
    },
  };
  return service;
}

