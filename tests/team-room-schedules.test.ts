// Run with: pnpm exec tsx --test tests/team-room-schedules.test.ts
// specs/bot-rooms.md "Scheduled room work": room.schedule / room.scheduleRemoved fold rules.
import assert from "node:assert/strict";
import test from "node:test";
import { foldTeamBoardLog, type TeamBoardEvent } from "../packages/shared/src/team-board.ts";
import { scheduleRunLine, TEAM_ROOM_SCHEDULE_LIMITS } from "../packages/shared/src/team-room-schedules.ts";

let seq = 0;
function event(partial: Record<string, unknown>, actor = "user"): TeamBoardEvent {
  seq += 1;
  return { v: 1, id: `s${seq}`, at: 1000 + seq, actor: { name: actor }, ...partial } as TeamBoardEvent;
}
const log = (events: TeamBoardEvent[]) => events.map((entry) => JSON.stringify(entry)).join("\n");
const room = event({
  type: "room.created",
  room: { id: "r1", slug: "ops", title: "Ops", members: [{ profileId: "custom:coder", alias: "c" }] },
});
const role = event({ type: "room.role", roomId: "r1", role: { id: "ro1", name: "triage", holder: "custom:coder" } });
const schedule = (over: Record<string, unknown> = {}, actor = "user") =>
  event({ type: "room.schedule", roomId: "r1", schedule: { id: "sc1", everyMinutes: 60, to: "coder", prompt: "check build", enabled: true, ...over } }, actor);

function outcome(entry: TeamBoardEvent, ...before: TeamBoardEvent[]) {
  return foldTeamBoardLog(log([room, role, ...before, entry])).outcomes.get(entry.id);
}

test("a schedule upserts by id, to a member name, alias or role, and restarts its cadence", () => {
  const first = schedule();
  const edit = schedule({ everyMinutes: 30, to: "triage", enabled: false, prompt: "  new  " });
  const aliased = schedule({ id: "sc2", to: "c" });
  const state = foldTeamBoardLog(log([room, role, first, edit, aliased]));
  for (const entry of [first, edit, aliased]) assert.deepEqual(state.outcomes.get(entry.id), { applied: true });
  const schedules = state.rooms[0]!.schedules;
  assert.equal(schedules.length, 2);
  assert.deepEqual(schedules[0], { id: "sc1", everyMinutes: 30, to: "triage", prompt: "new", enabled: false, since: edit.at });
});

test("a schedule is refused for bad cadence, prompt, target, non-owner actor or unknown room", () => {
  const { minMinutes, maxMinutes, prompt } = TEAM_ROOM_SCHEDULE_LIMITS;
  for (const over of [
    { everyMinutes: minMinutes - 1 },
    { everyMinutes: maxMinutes + 1 },
    { everyMinutes: 7.5 },
    { prompt: "   " },
    { prompt: "x".repeat(prompt + 1) },
    { to: "nobody" },
    { to: "bad name" },
  ]) {
    assert.deepEqual(outcome(schedule(over)), { applied: false, reason: "invalid" }, JSON.stringify(over).slice(0, 40));
  }
  assert.deepEqual(outcome(schedule({}, "coder")), { applied: false, reason: "invalid" });
  const stray = event({ type: "room.schedule", roomId: "nope", schedule: { id: "x", everyMinutes: 5, to: "coder", prompt: "p", enabled: true } });
  assert.deepEqual(outcome(stray), { applied: false, reason: "unknown_room" });
  const malformed = event({ type: "room.schedule", roomId: "r1", schedule: { id: "x", everyMinutes: "5" } });
  assert.equal(outcome(malformed)?.applied ?? false, false);
});

test("at most eight schedules per room; removal frees a slot and unknown removal is invalid", () => {
  const eight = Array.from({ length: 8 }, (_, index) => schedule({ id: `s${index}` }));
  const ninth = schedule({ id: "s8" });
  assert.deepEqual(outcome(ninth, ...eight), { applied: false, reason: "room_limit" });
  const removed = event({ type: "room.scheduleRemoved", roomId: "r1", scheduleId: "s0" });
  const state = foldTeamBoardLog(log([room, role, ...eight, removed, ninth]));
  assert.deepEqual(state.outcomes.get(removed.id), { applied: true });
  assert.deepEqual(state.outcomes.get(ninth.id), { applied: true });
  assert.equal(state.rooms[0]!.schedules.length, 8);
  const missing = event({ type: "room.scheduleRemoved", roomId: "r1", scheduleId: "ghost" });
  assert.deepEqual(outcome(missing), { applied: false, reason: "invalid" });
});

test("the run line clips the prompt to 200 characters", () => {
  assert.equal(scheduleRunLine({ everyMinutes: 60, to: "coder", prompt: "go" }), "Scheduled (every 60 min) for @coder: go");
  assert.equal(scheduleRunLine({ everyMinutes: 5, to: "c", prompt: "x".repeat(300) }).length, "Scheduled (every 5 min) for @c: ".length + 201);
});
