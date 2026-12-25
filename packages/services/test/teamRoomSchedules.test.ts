// Run with: pnpm exec tsx --test packages/services/test/teamRoomSchedules.test.ts
// specs/bot-rooms.md "Scheduled room work": a due schedule posts one system line and delivers the
// prompt to its target; missed ticks run once; a restart reads the last run from the log; disabled
// schedules stay quiet; `!schedules` lists them. Fake clock and timers, fake task port, real log.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setDataBaseDir } from "../src/paths.js";
import type { TeamBoardRef } from "../src/team/teamBoard.js";
import type { RoomSchedulerTimers } from "../src/team/teamRoomSchedules.js";
import { createTeamRoomsService, type TeamRoomsTaskPort } from "../src/team/teamRoomsService.js";

const MIN = 60_000;

function fakeClock(startsAt = Date.now()) {
  let now = startsAt;
  const repeating: Array<() => Promise<void> | void> = [];
  const once: Array<() => Promise<void> | void> = [];
  const timers: RoomSchedulerTimers = {
    now: () => now,
    every: (run) => (repeating.push(run), { stop() {} }),
    soon: (run) => void once.push(run),
  };
  return {
    timers,
    advance: (minutes: number) => void (now += minutes * MIN),
    /** Run the pending open-check, then one interval tick. */
    async tick() {
      for (const run of once.splice(0)) await run();
      for (const run of repeating) await run();
    },
    async open() {
      for (const run of once.splice(0)) await run();
    },
  };
}

function fakeTasks() {
  const sent: Array<{ taskId: string; content: string }> = [];
  let next = 0;
  const live = new Set<string>();
  const port: TeamRoomsTaskPort = {
    async createTask() {
      next += 1;
      live.add(`task-${next}`);
      return { taskId: `task-${next}` } as never;
    },
    async sendPrompt(params) {
      sent.push({ taskId: params.taskId, content: params.content });
    },
    async getTaskSnapshot(params) {
      return live.has(params.taskId) ? ({ taskId: params.taskId, runtime: { pendingPermissions: [] } } as never) : null;
    },
    async respondPermission() {
      return true;
    },
    onDynamicTaskTerminalOutcome: () => () => ({ dispose() {} }),
  };
  return { port, sent };
}

async function withProject(run: (ctx: { ref: TeamBoardRef }) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-sched-test-")));
  const workspacePath = join(base, "repo");
  await mkdir(workspacePath, { recursive: true });
  setDataBaseDir(join(base, "home"));
  try {
    await run({ ref: { workspacePath } });
  } finally {
    setDataBaseDir(null);
    await rm(base, { recursive: true, force: true });
  }
}

async function setup(ref: TeamBoardRef, clock: ReturnType<typeof fakeClock>, tasks = fakeTasks()) {
  const service = createTeamRoomsService({ tasks: tasks.port, timers: clock.timers });
  const created = await service.changeTeamRoom({
    ...ref,
    change: { kind: "create", slug: "ops", title: "Ops", members: [{ profileId: "custom:coder" }] },
  });
  assert.equal(created.ok, true);
  const roomId = created.rooms.rooms[0]!.id;
  const added = await service.changeTeamRoom({
    ...ref,
    change: { kind: "schedule", roomId, schedule: { id: "sc1", everyMinutes: 60, to: "coder", prompt: "check the build", enabled: true } },
  });
  assert.equal(added.ok, true);
  return { service, roomId, tasks };
}

const lines = async (service: ReturnType<typeof createTeamRoomsService>, ref: TeamBoardRef) =>
  (await service.getTeamRooms(ref)).rooms[0]!.messages.filter((message) => message.from === "orvlet-rooms").map((message) => message.body);

test("a schedule is shown in the snapshot and runs once when due, only then", async () => {
  await withProject(async ({ ref }) => {
    const clock = fakeClock();
    const { service, tasks } = await setup(ref, clock);
    assert.deepEqual((await service.getTeamRooms(ref)).rooms[0]!.schedules, [
      { id: "sc1", everyMinutes: 60, to: "coder", prompt: "check the build", enabled: true },
    ]);
    await clock.open();
    assert.equal(tasks.sent.length, 0, "not due yet");
    clock.advance(59);
    await clock.tick();
    assert.equal(tasks.sent.length, 0, "59 minutes is not due");
    clock.advance(2);
    await clock.tick();
    assert.equal(tasks.sent.length, 1);
    assert.match(tasks.sent[0]!.content, /scheduled job of the room/u);
    assert.match(tasks.sent[0]!.content, /check the build/u);
    const system = await lines(service, ref);
    assert.ok(system.includes("Scheduled (every 60 min) for @coder: check the build"));
    clock.advance(10);
    await clock.tick();
    assert.equal(tasks.sent.length, 1, "does not run again before the next cadence");
    clock.advance(55);
    await clock.tick();
    assert.equal(tasks.sent.length, 2);
  });
});

test("missed ticks run once on the next open; a restart reads the last run from the log", async () => {
  await withProject(async ({ ref }) => {
    const clock = fakeClock();
    const { service, tasks } = await setup(ref, clock);
    clock.advance(10 * 60);
    await service.getTeamRooms(ref);
    await clock.open();
    assert.equal(tasks.sent.length, 1, "ten missed cadences, one run");
    await clock.tick();
    assert.equal(tasks.sent.length, 1);

    // The app reopens 30 minutes after the run; the in-memory last run is gone, the log line is not.
    const restarted = fakeClock(Date.now() + (10 * 60 + 30) * MIN);
    const again = createTeamRoomsService({ tasks: tasks.port, timers: restarted.timers });
    await again.getTeamRooms(ref);
    await restarted.open();
    assert.equal(tasks.sent.length, 1, "the run line in the log prevents an immediate double run");
    restarted.advance(40);
    await restarted.tick();
    assert.equal(tasks.sent.length, 2, "and it is due again one cadence after the logged run");
  });
});

test("disabled schedules do not run, the cap holds, and !schedules lists them", async () => {
  await withProject(async ({ ref }) => {
    const clock = fakeClock();
    const { service, roomId, tasks } = await setup(ref, clock);
    await service.changeTeamRoom({
      ...ref,
      change: { kind: "schedule", roomId, schedule: { id: "sc1", everyMinutes: 60, to: "coder", prompt: "check the build", enabled: false } },
    });
    await service.getTeamRooms(ref);
    clock.advance(120);
    await clock.tick();
    assert.equal(tasks.sent.length, 0);
    const refused = await service.changeTeamRoom({
      ...ref,
      change: { kind: "schedule", roomId, schedule: { everyMinutes: 2, to: "coder", prompt: "x", enabled: true } },
    });
    assert.equal(refused.ok, false);
    const posted = await service.postRoomMessage({ ...ref, roomId, body: "!schedules" });
    assert.equal(posted.ok, true);
    assert.deepEqual(posted.ok && posted.deliveredTo, []);
    assert.ok((await lines(service, ref)).includes("Every 60 min for @coder (off): check the build"));
    const removed = await service.changeTeamRoom({ ...ref, change: { kind: "scheduleRemoved", roomId, scheduleId: "sc1" } });
    assert.deepEqual(removed.ok && removed.rooms.rooms[0]!.schedules, []);
  });
});
