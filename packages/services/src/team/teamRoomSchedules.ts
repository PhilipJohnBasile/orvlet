// Scheduled room work (specs/bot-rooms.md, "Scheduled room work"). A schedule runs only while the
// project is open in this Local Host: timers start lazily when a workspace's rooms are first read
// or posted to. A due schedule posts one system line and delivers its prompt to the target like an
// owner message. Missed ticks run at most once; the last run is also read back from the log.
import { randomUUID } from "node:crypto";
import { readTeamBoard } from "@orvlet/shared/team-board-node";
import type { TeamMessage } from "@orvlet/shared/team-board";
import { routeRoomMessage, type TeamRoom, type TeamRoomMember } from "@orvlet/shared/team-rooms";
import { scheduleRunLine, type TeamRoomSchedule } from "@orvlet/shared/team-room-schedules";
import type { TeamBoardRef } from "./teamBoard.js";
import { boardOf, type RoomBoard } from "./teamRoomBoard.js";

export interface RoomSchedulerTimers {
  now(): number;
  /** Repeat `run` every `ms`; the returned handle stops it. */
  every(run: () => Promise<void> | void, ms: number): { stop(): void };
  /** Run once, soon (the missed-while-closed check on open). */
  soon(run: () => Promise<void> | void): void;
}

export const SCHEDULER_TICK_MS = 30_000;

export const realSchedulerTimers: RoomSchedulerTimers = {
  now: Date.now,
  every(run, ms) {
    const handle = setInterval(() => void run(), ms);
    handle.unref?.();
    return { stop: () => clearInterval(handle) };
  },
  soon(run) {
    setTimeout(() => void run(), 0).unref?.();
  },
};

export interface RoomSchedulerDeps {
  timers: RoomSchedulerTimers;
  postSystemLine(dir: string, key: string, channel: string, body: string): Promise<void>;
  deliver(board: RoomBoard, ref: TeamBoardRef, room: TeamRoom, member: TeamRoomMember, incoming: TeamMessage, transcript: readonly TeamMessage[]): Promise<boolean>;
  /** Registers cascade state so bot-to-bot hand-offs from the scheduled turn route normally. */
  beginDelivery(board: RoomBoard, ref: TeamBoardRef, roomId: string, seq: number): void;
  warn(message: string, cause: unknown): void;
}

/** The latest time this schedule's run line appears in the room, or 0. */
function lastRunInLog(messages: readonly TeamMessage[], schedule: TeamRoomSchedule): number {
  const line = scheduleRunLine(schedule);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.from === "orvlet-rooms" && message.body === line) return message.at;
  }
  return 0;
}

export function createRoomScheduler(deps: RoomSchedulerDeps): { watch(ref: TeamBoardRef): void } {
  const watched = new Map<string, { stop(): void }>();
  const busy = new Set<string>();
  const lastRun = new Map<string, number>();

  async function runSchedule(board: RoomBoard, ref: TeamBoardRef, room: TeamRoom, schedule: TeamRoomSchedule): Promise<void> {
    const line = scheduleRunLine(schedule);
    await deps.postSystemLine(board.dir, board.key, room.channel, line);
    const state = await readTeamBoard(board.dir);
    const live = state.roomIndex.get(room.id);
    const transcript = state.messages.get(room.channel) ?? [];
    const posted = transcript[transcript.length - 1];
    if (!live || !posted) return;
    const [profileId] = routeRoomMessage({ room: live, sender: "user", body: `@${schedule.to}` });
    const member = live.members.find((candidate) => candidate.profileId === profileId);
    if (!member) {
      await deps.postSystemLine(board.dir, board.key, room.channel, `Scheduled work for @${schedule.to} was skipped: nobody answers to that address now.`);
      return;
    }
    // The run's work lives in a thread under its scheduled line (specs/bot-rooms.md, "Threads").
    const incoming: TeamMessage = {
      ...posted,
      id: `msg_${randomUUID().slice(0, 8)}`,
      thread: posted.id,
      from: "user",
      body: `This is a scheduled job of the room (every ${schedule.everyMinutes} min), not a new owner message. The owner asked for this to run on a schedule: ${schedule.prompt}`,
    };
    deps.beginDelivery(board, ref, room.id, posted.seq);
    await deps.deliver(board, ref, live, member, incoming, transcript);
  }

  async function tick(ref: TeamBoardRef): Promise<void> {
    const board = await boardOf(ref).catch(() => undefined);
    if (!board || busy.has(board.dir)) return;
    busy.add(board.dir);
    try {
      const state = await readTeamBoard(board.dir);
      const now = deps.timers.now();
      for (const room of state.rooms) {
        if (room.archived) continue;
        const messages = state.messages.get(room.channel) ?? [];
        for (const schedule of room.schedules) {
          if (!schedule.enabled) continue;
          const id = `${board.dir}\u0000${room.id}\u0000${schedule.id}`;
          const last = Math.max(schedule.since, lastRun.get(id) ?? 0, lastRunInLog(messages, schedule));
          if (now - last < schedule.everyMinutes * 60_000) continue;
          lastRun.set(id, now);
          await runSchedule(board, ref, room, schedule).catch((cause: unknown) => deps.warn("scheduled room work failed", cause));
        }
      }
    } catch (cause) {
      deps.warn("scheduler tick failed", cause);
    } finally {
      busy.delete(board.dir);
    }
  }

  return {
    watch(ref) {
      boardOf(ref)
        .then((board) => {
          if (watched.has(board.dir)) return;
          watched.set(board.dir, deps.timers.every(() => tick(ref), SCHEDULER_TICK_MS));
          deps.timers.soon(() => tick(ref));
        })
        .catch((cause: unknown) => deps.warn("scheduler could not watch project", cause));
    },
  };
}
