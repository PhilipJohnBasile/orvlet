// Run with: pnpm exec tsx --test tests/model-rooms-scale.test.ts
// Rooms (specs/model-rooms.md, "Participants"): the participant count is the user's choice. The
// schema has no participant cap (owner decision 2026-10-20, row 1599), large rooms get honest
// non-blocking notices, runtime admission refuses a context window too small for the framing
// with a named reason, and generated participant names stay valid and distinct at any count.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ROOM_COLOR_COUNT,
  ROOM_FRAMING_NOTICE_TOKENS,
  ROOM_LARGE_ROOM_PARTICIPANTS,
  ROOM_MAX_TURNS,
  RoomContextTooSmallError,
  buildRoomTurnMessages,
  largestRoomFramingTokens,
  nextParticipantName,
  nextRoomParticipantId,
  roomConfigProblems,
  roomConfigSchema,
  roomScaleNotices,
  roomTurnRoomOf,
  type RoomConfig,
  type RoomParticipant,
  type RoomTurnParams,
} from "../packages/shared/src/model-rooms/index.ts";

function participants(count: number): RoomParticipant[] {
  const made: RoomParticipant[] = [];
  for (let index = 0; index < count; index += 1) {
    made.push({
      id: nextRoomParticipantId(made),
      name: nextParticipantName(made, made.length),
      colorIndex: index % ROOM_COLOR_COUNT,
      selection: { providerId: index % 2 ? "cloud" : "local", modelId: `m${index % 3}` },
      persona: "",
      role: "speaker",
    });
  }
  return made;
}

function config(count: number): RoomConfig {
  return {
    title: "Big debate",
    topic: "Tabs or spaces, at scale?",
    participants: participants(count),
    userParticipates: false,
    turnMode: "round-robin",
    debateRounds: 2,
    limits: { maxTurns: 24, stopOnConsensus: false, loopDetection: true },
    tools: { mode: "off", askEveryUse: true },
    scope: { kind: "global" },
  };
}

test("the schema accepts 12 participants (the old ceiling was 6) with no config problems", () => {
  const parsed = roomConfigSchema.safeParse(config(12));
  assert.equal(parsed.success, true, parsed.success ? "" : String(parsed.error));
  assert.deepEqual(roomConfigProblems(config(12)), []);
});

test("there is no participant cap: 65, 200 and 1,000 participants validate with no config problems", () => {
  for (const count of [65, 200, 1_000]) {
    const parsed = roomConfigSchema.safeParse(config(count));
    assert.equal(parsed.success, true, `${count}: ${parsed.success ? "" : String(parsed.error)}`);
    assert.deepEqual(roomConfigProblems(config(count)), [], `${count} participants have no config problems`);
  }
});

test("a large room gets honest, non-blocking scale notices; a small one gets none", () => {
  assert.deepEqual(roomScaleNotices(config(ROOM_LARGE_ROOM_PARTICIPANTS - 1)), []);
  const big = config(80);
  const notices = roomScaleNotices(big);
  const large = notices.find((notice) => notice.id === "large-room");
  assert.ok(large, "the large-room notice names the roster");
  assert.match(large.text, /80 models in this room: one full round is 80 turns/u);
  const budget = notices.find((notice) => notice.id === "turn-budget");
  assert.ok(budget, "max turns 24 is shorter than one round of 80");
  assert.match(budget.text, /Max turns 24 is shorter than one round of 80 speakers/u);
  // Notices never turn into configuration problems.
  assert.deepEqual(roomConfigProblems(big), []);
});

test("a debate whose rounds exceed the turn budget says so, including the room's turn ceiling", () => {
  const base = config(260);
  const debate: RoomConfig = { ...base, turnMode: "debate", debateRounds: 1, limits: { ...base.limits, maxTurns: ROOM_MAX_TURNS } };
  debate.participants[debate.participants.length - 1] = { ...debate.participants[debate.participants.length - 1]!, role: "judge" };
  assert.deepEqual(roomConfigProblems(debate), []);
  const budget = roomScaleNotices(debate).find((notice) => notice.id === "turn-budget");
  assert.ok(budget);
  assert.match(budget.text, /needs 259 speaker turns \(259 speakers × 1 round\); max turns 200 ends it early/u);
  assert.match(budget.text, /at most 200 turns/u);
});

test("framing grows with the roster: a notice for a very large room, and runtime admission refuses a window too small", () => {
  const small = largestRoomFramingTokens(config(12));
  const huge = config(1_500);
  const hugeTokens = largestRoomFramingTokens(huge);
  assert.ok(hugeTokens > small * 10, `framing for 1,500 (${hugeTokens}) dwarfs framing for 12 (${small})`);
  assert.ok(hugeTokens > ROOM_FRAMING_NOTICE_TOKENS);
  assert.ok(roomScaleNotices(huge).some((notice) => notice.id === "framing"), "the framing notice appears for a very large roster");
  assert.ok(!roomScaleNotices(config(65)).some((notice) => notice.id === "framing"), "65 participants still fit comfortably");

  const params: RoomTurnParams = {
    workspace: { workspacePath: "/tmp" },
    operationId: "room",
    selection: huge.participants[0]!.selection,
    purpose: "turn",
    participantId: huge.participants[0]!.id,
    room: roomTurnRoomOf(huge),
    transcript: [],
    tools: { mode: "off", askEveryUse: true },
  };
  assert.throws(
    () => buildRoomTurnMessages(params, { contextWindow: 4_096, maxOutputTokens: 1_024 }),
    (error: unknown) =>
      error instanceof RoomContextTooSmallError &&
      error.participantCount === 1_500 &&
      /naming all 1500 participants\) do not fit this model's 4,096-token context window/u.test(error.message),
  );
  // The same roster on a model with a large window is admitted and keeps the full framing.
  const built = buildRoomTurnMessages(params, { contextWindow: 262_144, maxOutputTokens: 1_024 });
  assert.match(built.messages[0]!.content, /Model 1500/u);
});

test("generated names stay valid, distinct and lettered then numbered past Z", () => {
  const many = participants(40);
  assert.equal(new Set(many.map((p) => p.name.toLowerCase())).size, 40, "names are unique ignoring case");
  assert.equal(new Set(many.map((p) => p.id)).size, 40, "ids are unique");
  assert.equal(many[0]!.name, "Model A");
  assert.equal(many[25]!.name, "Model Z");
  assert.equal(many[26]!.name, "Model 27");
  assert.equal(many[39]!.name, "Model 40");
  // Every generated config passes the participant schema (name pattern, colour range).
  assert.equal(roomConfigSchema.safeParse(config(40)).success, true);
});

test("a taken generated name is skipped, never duplicated", () => {
  const existing = [{ name: "Model B" }, { name: "model c" }];
  assert.equal(nextParticipantName(existing, 1), "Model D");
});

test("colours repeat deterministically past the nine-colour palette", () => {
  const many = participants(12);
  assert.deepEqual(
    many.map((p) => p.colorIndex),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 0, 1, 2],
  );
});
