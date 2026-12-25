// Run with: pnpm exec tsx --test tests/team-rooms.test.ts
// specs/bot-rooms.md: rooms are events in the workspace team log folded with the board; only the
// user actor may change a room; @mentions follow the Switch addressing table; unaddressed owner
// messages follow up with the last addressed bot (or the only bot); a sender never routes to itself.
import assert from "node:assert/strict";
import test from "node:test";
import { foldTeamBoardLog, type TeamBoardEvent } from "../packages/shared/src/team-board.ts";
import { parseRoomMentions, routeRoomMessage } from "../packages/shared/src/team-rooms.ts";

let seq = 0;
function event(partial: Record<string, unknown>, actor = "user"): TeamBoardEvent {
  seq += 1;
  return { v: 1, id: `e${seq}`, at: seq, actor: { name: actor }, ...partial } as TeamBoardEvent;
}

function log(events: TeamBoardEvent[]): string {
  return events.map((entry) => JSON.stringify(entry)).join("\n");
}

const createRoom = (overrides: Record<string, unknown> = {}) =>
  event({
    type: "room.created",
    room: {
      id: "r1",
      slug: "release",
      title: "Release room",
      members: [{ profileId: "custom:release-helper" }, { profileId: "reviewer", alias: "rev" }],
      ...overrides,
    },
  });

test("room events fold: create, rename, instructions, members, session, archive", () => {
  const created = createRoom({ instructions: "Ship carefully." });
  const renamed = event({ type: "room.renamed", roomId: "r1", title: "Release HQ" });
  const instructions = event({ type: "room.instructions", roomId: "r1", instructions: "Ship very carefully." });
  const joined = event({ type: "room.member", roomId: "r1", profileId: "custom:planner-bot", alias: "plan" });
  const session = event({ type: "room.session", roomId: "r1", profileId: "custom:release-helper", taskId: "task-1" });
  const left = event({ type: "room.memberRemoved", roomId: "r1", profileId: "reviewer" });
  const state = foldTeamBoardLog(log([created, renamed, instructions, joined, session, left]));
  for (const entry of [created, renamed, instructions, joined, session, left]) {
    assert.deepEqual(state.outcomes.get(entry.id), { applied: true }, entry.id);
  }
  assert.equal(state.rooms.length, 1);
  const room = state.rooms[0]!;
  assert.equal(room.slug, "release");
  assert.equal(room.channel, "#release");
  assert.equal(room.title, "Release HQ");
  assert.equal(room.instructions, "Ship very carefully.");
  assert.equal(room.archived, false);
  assert.deepEqual(
    room.members.map((member) => [member.profileId, member.name, member.alias, member.taskId]),
    [
      ["custom:release-helper", "release-helper", undefined, "task-1"],
      ["custom:planner-bot", "planner-bot", "plan", undefined],
    ],
  );

  const archived = event({ type: "room.archived", roomId: "r1" });
  const afterArchive = event({ type: "room.renamed", roomId: "r1", title: "Nope" });
  const state2 = foldTeamBoardLog(log([created, archived, afterArchive]));
  assert.equal(state2.rooms[0]!.archived, true);
  assert.deepEqual(state2.outcomes.get(afterArchive.id), { applied: false, reason: "unknown_room" });
});

test("only the user actor may change a room; duplicates and unknown rooms are refused", () => {
  const created = createRoom();
  const byBot = event({ type: "room.renamed", roomId: "r1", title: "Hijacked" }, "release-helper");
  const duplicateId = createRoom();
  const duplicateSlug = event({ type: "room.created", room: { id: "r2", slug: "release", title: "Again" } });
  const unknown = event({ type: "room.member", roomId: "nope", profileId: "reviewer" });
  const state = foldTeamBoardLog(log([created, byBot, duplicateId, duplicateSlug, unknown]));
  assert.deepEqual(state.outcomes.get(byBot.id), { applied: false, reason: "invalid" });
  assert.deepEqual(state.outcomes.get(duplicateId.id), { applied: false, reason: "duplicate_room" });
  assert.deepEqual(state.outcomes.get(duplicateSlug.id), { applied: false, reason: "duplicate_room" });
  assert.deepEqual(state.outcomes.get(unknown.id), { applied: false, reason: "unknown_room" });
  assert.equal(state.rooms[0]!.title, "Release room");
});

test("card and room events share one log without disturbing each other", () => {
  const created = createRoom();
  const card = event({ type: "card.created", card: { id: "c1", title: "Fix", detail: "", status: "todo" } }, "lead");
  const posted = event(
    { type: "message.posted", message: { id: "m1", channel: "#release", body: "hello room" } },
    "user",
  );
  const state = foldTeamBoardLog(log([created, card, posted]));
  assert.equal(state.rooms.length, 1);
  assert.equal(state.cards.length, 1);
  assert.equal(state.messages.get("#release")?.[0]?.body, "hello room");
});

function roomOf(events: TeamBoardEvent[]) {
  return foldTeamBoardLog(log(events)).rooms[0]!;
}

test("shared context folds: documents and references upsert, remove, clip and stop at limits", () => {
  const created = createRoom();
  const doc = event({
    type: "room.document",
    roomId: "r1",
    document: { id: "d1", name: "Release runbook", description: "How we ship", instructions: "Follow it in order.", content: "Step 1: freeze." },
  });
  const docEdit = event({
    type: "room.document",
    roomId: "r1",
    document: { id: "d1", name: "Release runbook v2", content: "Step 1: freeze harder." },
  });
  const ref = event({
    type: "room.reference",
    roomId: "r1",
    reference: { id: "ref1", label: "Deploy board", target: "docs/deploy.md", instructions: "Check before shipping." },
  });
  const byBot = event(
    { type: "room.document", roomId: "r1", document: { id: "d2", name: "Bot doc", content: "no" } },
    "release-helper",
  );
  const state = foldTeamBoardLog(log([created, doc, docEdit, ref, byBot]));
  const room = state.rooms[0]!;
  assert.deepEqual(room.documents, [
    { id: "d1", name: "Release runbook v2", content: "Step 1: freeze harder." },
  ]);
  assert.deepEqual(room.references, [
    { id: "ref1", label: "Deploy board", target: "docs/deploy.md", instructions: "Check before shipping." },
  ]);
  assert.deepEqual(state.outcomes.get(byBot.id), { applied: false, reason: "invalid" }, "bots never write documents");

  const docRemoved = event({ type: "room.documentRemoved", roomId: "r1", documentId: "d1" });
  const refRemoved = event({ type: "room.referenceRemoved", roomId: "r1", referenceId: "ref1" });
  const removeMissing = event({ type: "room.documentRemoved", roomId: "r1", documentId: "gone" });
  const state2 = foldTeamBoardLog(log([created, doc, ref, docRemoved, refRemoved, removeMissing]));
  assert.deepEqual(state2.rooms[0]!.documents, []);
  assert.deepEqual(state2.rooms[0]!.references, []);
  assert.deepEqual(state2.outcomes.get(removeMissing.id), { applied: false, reason: "invalid" });

  // Limits: the 17th distinct document is refused; an upsert at the cap still applies.
  const many: TeamBoardEvent[] = [createRoom()];
  for (let i = 0; i < 17; i += 1) {
    many.push(event({ type: "room.document", roomId: "r1", document: { id: `md${i}`, name: `Doc ${i}`, content: "x" } }));
  }
  const overCap = many[many.length - 1]!;
  const state3 = foldTeamBoardLog(log(many));
  assert.equal(state3.rooms[0]!.documents.length, 16);
  assert.deepEqual(state3.outcomes.get(overCap.id), { applied: false, reason: "room_limit" });
});

test("mentions follow the addressing table: case, punctuation, periods, longest name", () => {
  const room = roomOf([
    createRoom({
      members: [
        { profileId: "custom:release-helper" },
        { profileId: "custom:release-helper-2" },
        { profileId: "reviewer", alias: "rev" },
      ],
    }),
  ]);
  assert.deepEqual(parseRoomMentions("@Release-Helper please look", room, "user"), ["custom:release-helper"]);
  assert.deepEqual(parseRoomMentions("@release-helper, thanks", room, "user"), ["custom:release-helper"]);
  assert.deepEqual(parseRoomMentions("@release-helper: go", room, "user"), ["custom:release-helper"]);
  assert.deepEqual(parseRoomMentions("@release-helper. done", room, "user"), []);
  assert.deepEqual(parseRoomMentions("@release-helper-2 go", room, "user"), ["custom:release-helper-2"]);
  assert.deepEqual(parseRoomMentions("`@rev` checking", room, "user"), ["reviewer"]);
  assert.deepEqual(parseRoomMentions("@rev and @release-helper-2 and @rev again", room, "user"), [
    "reviewer",
    "custom:release-helper-2",
  ]);
  assert.deepEqual(parseRoomMentions("@nobody here", room, "user"), []);
  assert.deepEqual(parseRoomMentions("no mention at all", room, "user"), []);
  // A bot never addresses itself.
  assert.deepEqual(parseRoomMentions("@release-helper note to self", room, "custom:release-helper"), []);
  // Workspace @file paths with `/` never accidentally wake a bot named after a directory segment.
  assert.deepEqual(parseRoomMentions("check @rev/notes.md and @release-helper/index.ts", room, "user"), []);
  assert.deepEqual(parseRoomMentions("@rev please review @rev/notes.md", room, "user"), ["reviewer"]);
});

test("routing: mentions win, then follow-up, then the only bot in the room", () => {
  const room = roomOf([createRoom()]);
  assert.deepEqual(
    routeRoomMessage({ room, sender: "user", body: "@rev check this", lastAddressedProfileId: "custom:release-helper" }),
    ["reviewer"],
  );
  assert.deepEqual(
    routeRoomMessage({ room, sender: "user", body: "and then?", lastAddressedProfileId: "custom:release-helper" }),
    ["custom:release-helper"],
  );
  assert.deepEqual(routeRoomMessage({ room, sender: "user", body: "anyone?" }), []);
  // A follow-up to a bot that left the room reaches nobody.
  assert.deepEqual(
    routeRoomMessage({ room, sender: "user", body: "still there?", lastAddressedProfileId: "custom:gone" }),
    [],
  );
  // Bot-to-bot: a bot's mention of another member routes; its unaddressed post does not self-route.
  assert.deepEqual(
    routeRoomMessage({ room, sender: "custom:release-helper", body: "@rev please review" }),
    ["reviewer"],
  );
  assert.deepEqual(
    routeRoomMessage({
      room,
      sender: "custom:release-helper",
      body: "status update",
      lastAddressedProfileId: "custom:release-helper",
    }),
    [],
  );

  const solo = roomOf([createRoom({ slug: "solo", members: [{ profileId: "custom:release-helper" }] })]);
  assert.deepEqual(routeRoomMessage({ room: solo, sender: "user", body: "morning" }), ["custom:release-helper"]);
  assert.deepEqual(routeRoomMessage({ room: solo, sender: "custom:release-helper", body: "done" }), []);
});

test("a per-room tool limit folds onto the member, resets its session, and is cleared by null (row 2347)", () => {
  const created = createRoom();
  const session = event({ type: "room.session", roomId: "r1", profileId: "reviewer", taskId: "task-9" });
  const limited = event({ type: "room.member", roomId: "r1", profileId: "reviewer", tools: ["Read", "Grep", "Read"] });
  let state = foldTeamBoardLog(log([created, session, limited]));
  let member = state.rooms[0]!.members.find((m) => m.profileId === "reviewer")!;
  assert.deepEqual(member.tools, ["Read", "Grep"]);
  assert.equal(member.taskId, undefined, "a new limit starts a new session");
  const again = event({ type: "room.member", roomId: "r1", profileId: "reviewer", tools: ["Read", "Grep"] });
  const session2 = event({ type: "room.session", roomId: "r1", profileId: "reviewer", taskId: "task-10" });
  state = foldTeamBoardLog(log([created, session, limited, session2, again]));
  member = state.rooms[0]!.members.find((m) => m.profileId === "reviewer")!;
  assert.equal(member.taskId, "task-10", "an unchanged limit keeps the session");
  const cleared = event({ type: "room.member", roomId: "r1", profileId: "reviewer", tools: null });
  state = foldTeamBoardLog(log([created, limited, cleared]));
  assert.equal(state.rooms[0]!.members.find((m) => m.profileId === "reviewer")!.tools, undefined);
  const bad = event({ type: "room.member", roomId: "r1", profileId: "reviewer", tools: ["../etc"] });
  state = foldTeamBoardLog(log([created, bad]));
  assert.equal(state.rooms[0]!.members.find((m) => m.profileId === "reviewer")!.tools, undefined, "a malformed tool name is refused");
});

test("inbox notes version, delivery records what a bot read, the acknowledgement attaches, and a new edit is stale again (row 2832)", () => {
  const created = createRoom();
  const note1 = event({ type: "room.member", roomId: "r1", profileId: "reviewer", inbox: "  Use British spelling.  " });
  let state = foldTeamBoardLog(log([created, note1]));
  let member = state.rooms[0]!.members.find((m) => m.profileId === "reviewer")!;
  assert.deepEqual(member.inbox, { text: "Use British spelling.", version: 1 });
  assert.equal(member.inboxRead, undefined, "not read yet");
  const read1 = event({ type: "room.inboxRead", roomId: "r1", profileId: "reviewer", inbox: 1, brief: 1 });
  const ack = event({ type: "room.inboxRead", roomId: "r1", profileId: "reviewer", inbox: 1, brief: 1, ack: "Switched to British spelling" });
  state = foldTeamBoardLog(log([created, note1, read1, ack]));
  member = state.rooms[0]!.members.find((m) => m.profileId === "reviewer")!;
  assert.equal(member.inboxRead?.inbox, 1);
  assert.equal(member.inboxRead?.ack, "Switched to British spelling");
  const same = event({ type: "room.member", roomId: "r1", profileId: "reviewer", inbox: "Use British spelling." });
  const note2 = event({ type: "room.member", roomId: "r1", profileId: "reviewer", inbox: "Use American spelling." });
  state = foldTeamBoardLog(log([created, note1, read1, ack, same, note2]));
  member = state.rooms[0]!.members.find((m) => m.profileId === "reviewer")!;
  assert.equal(member.inbox?.version, 2, "an identical text keeps the version; a changed one bumps it");
  assert.equal(member.inboxRead?.inbox, 1, "the bot has only read version 1 so far");
  const brief = event({ type: "room.instructions", roomId: "r1", instructions: "New brief." });
  state = foldTeamBoardLog(log([created, brief]));
  assert.equal(state.rooms[0]!.briefVersion, 2);
  const cleared = event({ type: "room.member", roomId: "r1", profileId: "reviewer", inbox: null });
  state = foldTeamBoardLog(log([created, note1, cleared]));
  assert.equal(state.rooms[0]!.members.find((m) => m.profileId === "reviewer")!.inbox, undefined);
});
