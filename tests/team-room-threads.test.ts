// Run with: pnpm exec tsx --test tests/team-room-threads.test.ts
// specs/bot-rooms.md, "Threads": a posted message's `thread` joins its root's thread (a reply to a
// reply joins the same root; an unknown root leaves it top-level), a bot's posts are filed under the
// thread of its latest delivery, and an untagged owner message follows up with the bot last active
// in its thread, or in the channel only within five minutes.
import assert from "node:assert/strict";
import test from "node:test";
import { foldTeamBoardLog, type TeamBoardEvent, type TeamMessage } from "../packages/shared/src/team-board.ts";
import { roomThreads, threadRootOf } from "../packages/shared/src/team-room-threads.ts";
import type { TeamRoom } from "../packages/shared/src/team-rooms.ts";
import { CHANNEL_FOLLOW_UP_MS, followUpTarget } from "../packages/services/src/team/teamRoomBoard.ts";
import { deliveryHistory } from "../packages/services/src/team/teamRoomPrompt.ts";

const SYSTEM = "orvlet-rooms";
let seq = 0;
function post(id: string, body: string, actor = "user", thread?: string, at?: number): TeamBoardEvent {
  seq += 1;
  return {
    v: 1,
    id: `e${seq}`,
    at: at ?? seq,
    actor: { name: actor },
    type: "message.posted",
    message: { id, channel: "#room", body, ...(thread ? { thread } : {}) },
  } as TeamBoardEvent;
}
function fold(events: TeamBoardEvent[]): TeamMessage[] {
  return foldTeamBoardLog(events.map((event) => JSON.stringify(event)).join("\n")).messages.get("#room") ?? [];
}

test("a reply joins its root's thread, a reply to a reply the same root, an unknown root stays top-level", () => {
  const messages = fold([
    post("m1", "@coder fix the pricing bug"),
    post("m2", "it happens at checkout", "user", "m1"),
    post("m3", "only with coupons", "user", "m2"),
    post("m4", "orphan", "user", "missing"),
  ]);
  assert.deepEqual(
    messages.map((message) => [message.id, message.thread]),
    [
      ["m1", undefined],
      ["m2", "m1"],
      ["m3", "m1"],
      ["m4", undefined],
    ],
  );
});

test("a bot's posts are filed under its latest delivery's thread until a delivery outside threads", () => {
  const messages = fold([
    post("m1", "@coder fix it"),
    post("s1", "coder was briefed with: the room brief, the last message.", SYSTEM, "m1"),
    post("b1", "Reproduced it with a failing test.", "coder"),
    post("s2", "coder handed this to rev. rev was briefed with: the last 3 messages.", SYSTEM, "m1"),
    post("b2", "Root cause is right; one case is missing.", "rev"),
    post("m2", "@coder something else"),
    post("s3", "coder was briefed with: the room brief.", SYSTEM),
    post("b3", "On it.", "coder"),
  ]);
  const threads = roomThreads(messages, { systemActor: SYSTEM, senderOf: (message) => message.from });
  assert.equal(threads.index.get("b1"), "m1");
  assert.equal(threads.index.get("b2"), "m1");
  assert.equal(threads.index.get("b3"), undefined);
  assert.equal(threads.delivery.get("rev"), "m1");
  assert.equal(threads.delivery.has("coder"), false);
  assert.equal(threadRootOf({ id: "b3" }, threads.index), "b3");
  assert.equal(threadRootOf({ id: "b1" }, threads.index), "m1");
});

test("follow-ups: the bot last active in the thread; in the channel only within five minutes", () => {
  const room = {
    id: "r1",
    slug: "room",
    channel: "#room",
    title: "Room",
    archived: false,
    members: [
      { profileId: "coder", name: "coder" },
      { profileId: "reviewer", name: "reviewer", alias: "rev" },
    ],
    documents: [],
    references: [],
    roles: [],
    schedules: [],
  } as unknown as TeamRoom;
  const start = 1_000_000;
  const messages = fold([
    post("m1", "@coder fix it", "user", undefined, start),
    post("s1", "coder was briefed with: the room brief.", SYSTEM, "m1", start + 1),
    post("b1", "Fixed. Ready for @rev.", "coder", undefined, start + 2),
    post("m2", "@rev please review", "user", "m1", start + 3),
  ]);
  const threads = roomThreads(messages, { systemActor: SYSTEM, senderOf: (message) => message.from });
  const profileOfName = (name: string) => room.members.find((member) => member.name === name || member.alias === name)?.profileId;
  const target = (thread: string | undefined, now: number) =>
    followUpTarget({ room, messages, threadOf: (message) => threads.index.get(message.id), thread, now, systemActor: SYSTEM, profileOfName });
  assert.equal(target("m1", start + 10), "reviewer", "the bot last tagged in the thread");
  assert.equal(target(undefined, start + 10), "coder", "the channel follows up with the bot last addressed there");
  assert.equal(target(undefined, start + 2 + CHANNEL_FOLLOW_UP_MS), "coder", "still within five minutes of its last post");
  assert.equal(target(undefined, start + 3 + CHANNEL_FOLLOW_UP_MS), undefined, "not after five quiet minutes");

  // A bot's hand-off: the next bot was briefed in the thread but has not spoken yet; the owner's
  // untagged reply goes to it, not back to the bot that handed over.
  const handed = fold([
    post("h1", "@coder fix it", "user", undefined, start),
    post("h2", "coder was briefed with: the room brief.", SYSTEM, "h1", start + 1),
    post("h3", "Fixed. Ready for @rev.", "coder", undefined, start + 2),
    post("h4", "coder handed this to reviewer. reviewer was briefed with: the last 3 messages.", SYSTEM, "h1", start + 3),
  ]);
  const handedThreads = roomThreads(handed, { systemActor: SYSTEM, senderOf: (message) => message.from });
  assert.equal(
    followUpTarget({ room, messages: handed, threadOf: (message) => handedThreads.index.get(message.id), thread: "h1", now: start + 10, systemActor: SYSTEM, profileOfName }),
    "reviewer",
  );
});

test("a delivery reads its thread (root kept when cut), or recent channel messages while the thread is new", () => {
  const replies = Array.from({ length: 25 }, (_, index) => post(`r${index}`, `reply ${index}`, "coder"));
  const messages = fold([
    post("c1", "older top-level ask"),
    post("t1", "@coder fix the cart"),
    post("s1", "coder was briefed with: the room brief.", SYSTEM, "t1"),
    ...replies,
    post("c2", "@rev a new ask"),
    post("s2", "reviewer was briefed with: the room brief.", SYSTEM, "c2"),
  ]);
  const threads = roomThreads(messages, { systemActor: SYSTEM, senderOf: (message) => message.from });
  const threadOf = (message: TeamMessage) => threads.index.get(message.id);
  const inThread = deliveryHistory(messages, { incomingId: "r24", thread: "t1", threadOf, systemActor: SYSTEM });
  assert.equal(inThread.scope, "thread");
  assert.equal(inThread.messages.length, 20);
  assert.equal(inThread.messages[0]!.id, "t1", "the thread's first message is always kept");
  assert.equal(inThread.messages.at(-1)!.id, "r23");
  assert.ok(!inThread.messages.some((message) => message.id === "s1" || message.id === "c1"));
  const fresh = deliveryHistory(messages, { incomingId: "c2", thread: "c2", threadOf, systemActor: SYSTEM });
  assert.equal(fresh.scope, "channel");
  assert.deepEqual(fresh.messages.map((message) => message.id), ["c1", "t1"], "top-level messages only, no other thread's replies");
});
