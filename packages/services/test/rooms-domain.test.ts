// Run with: pnpm exec tsx --test packages/services/test/rooms-domain.test.ts
// Rooms (specs/model-rooms.md): turn scheduling for every mode, @mention override, the user's seat
// and interjections, the free-form monopoly cap, and the stop conditions (max turns, budgets,
// consensus, verdict, loop detection).
import assert from "node:assert/strict";
import test from "node:test";
import type { RoomConfig, RoomMessage, RoomParticipantStats, RoomRunState } from "@orvlet/shared/model-rooms";
import { advanceRotation, decideNextStep } from "../src/rooms/domain/scheduler.js";
import { budgetStop, consensusReached, isRepetition, stopAfterTurn, textSimilarity } from "../src/rooms/domain/stopConditions.js";

const sel = { providerId: "p", modelId: "m" };

function config(overrides: Partial<RoomConfig> = {}): RoomConfig {
  return {
    title: "Room",
    topic: "Topic",
    participants: [
      { id: "p1", name: "Ada", colorIndex: 0, selection: sel, persona: "", role: "speaker" },
      { id: "p2", name: "Bo", colorIndex: 1, selection: sel, persona: "", role: "speaker" },
    ],
    userParticipates: false,
    turnMode: "round-robin",
    debateRounds: 2,
    limits: { maxTurns: 12, stopOnConsensus: false, loopDetection: true },
    tools: { mode: "off", askEveryUse: true },
    scope: { kind: "global" },
    ...overrides,
  };
}

const three = [
  { id: "p1", name: "Ada", colorIndex: 0, selection: sel, persona: "", role: "speaker" as const },
  { id: "p2", name: "Bo", colorIndex: 1, selection: sel, persona: "", role: "speaker" as const },
  { id: "p3", name: "Cy", colorIndex: 2, selection: sel, persona: "", role: "speaker" as const },
];

let seq = 0;
function turn(speaker: string, text = `hello from ${speaker}`, kind: RoomMessage["kind"] = "turn"): RoomMessage {
  seq += 1;
  return {
    id: `m${seq}`,
    seq,
    kind,
    speaker: speaker === "user" ? { kind: "user" } : { kind: "model", participantId: speaker },
    text,
    createdAt: seq,
    status: "done",
  };
}

function run(overrides: Partial<RoomRunState> = {}): RoomRunState {
  return { status: "running", turnCount: 0, turnBudget: 12, repetitionStrikes: 0, ...overrides };
}

test("round robin cycles the speakers in order", () => {
  const c = config();
  assert.deepEqual(decideNextStep(c, [], run()), { kind: "speak", participantId: "p1", via: "order" });
  assert.equal((decideNextStep(c, [turn("p1")], run()) as { participantId: string }).participantId, "p2");
  assert.equal((decideNextStep(c, [turn("p1"), turn("p2")], run()) as { participantId: string }).participantId, "p1");
});

test("round robin gives the participating user the last seat; a user interjection does not skip a model", () => {
  const c = config({ userParticipates: true });
  assert.deepEqual(decideNextStep(c, [turn("p1"), turn("p2")], run()), { kind: "wait-user", reason: "user-turn" });
  assert.equal((decideNextStep(c, [turn("p1"), turn("p2"), turn("user")], run()) as { participantId: string }).participantId, "p1");
  // Interjection after Ada: Bo still speaks next.
  assert.equal((decideNextStep(c, [turn("p1"), turn("user")], run()) as { participantId: string }).participantId, "p2");
  // A skipped turn counts as the user's seat.
  const skip: RoomMessage = { ...turn("user", "You skipped your turn."), kind: "notice" };
  assert.equal((decideNextStep(c, [turn("p1"), turn("p2"), skip], run()) as { participantId: string }).participantId, "p1");
});

test("round robin follows its rotation; out-of-order turns and interjections do not move it", () => {
  const c = config({ userParticipates: true });
  assert.deepEqual(decideNextStep(c, [], run({ rotation: 0 })), { kind: "speak", participantId: "p1", via: "order" });
  assert.equal(advanceRotation(c, run({ rotation: 0 })), 1);
  assert.deepEqual(decideNextStep(c, [turn("p1"), turn("p2")], run({ rotation: 2 })), { kind: "wait-user", reason: "user-turn" });
  assert.equal(advanceRotation(c, run({ rotation: 2 })), 0, "after the user's seat, the first speaker");
  // A mention answered out of order leaves the rotation where it was.
  assert.deepEqual(decideNextStep(c, [turn("user", "@Bo?")], run({ rotation: 0, pendingMentionId: "p2" })), { kind: "speak", participantId: "p2", via: "mention" });
  assert.deepEqual(decideNextStep(c, [turn("user", "@Bo?"), turn("p2")], run({ rotation: 0 })), { kind: "speak", participantId: "p1", via: "order" });
});

test("a user @mention overrides the order once, in every mode", () => {
  for (const turnMode of ["round-robin", "free-form", "moderated"] as const) {
    const c = config({ turnMode, participants: three });
    const step = decideNextStep(c, [turn("p1")], run({ pendingMentionId: "p3" }));
    assert.deepEqual(step, { kind: "speak", participantId: "p3", via: "mention" }, turnMode);
  }
});

test("moderated: the moderator model decides, its pick is used, and without a moderator the user picks", () => {
  const withModerator = config({
    turnMode: "moderated",
    participants: [...three.slice(0, 2), { id: "p9", name: "Mod", colorIndex: 3, selection: sel, persona: "", role: "moderator" }],
  });
  assert.deepEqual(decideNextStep(withModerator, [], run()), { kind: "moderate", moderatorId: "p9" });
  assert.deepEqual(decideNextStep(withModerator, [], run({ nextSpeakerId: "p2" })), { kind: "speak", participantId: "p2", via: "pick" });
  assert.deepEqual(decideNextStep(config({ turnMode: "moderated" }), [], run()), { kind: "wait-user", reason: "user-pick" });
});

test("free-form: @Name hands over, [yield] falls back to the least recently heard, and nobody monopolises", () => {
  const c = config({ turnMode: "free-form", participants: three });
  assert.equal((decideNextStep(c, [turn("p1", "Over to you @Cy")], run()) as { participantId: string }).participantId, "p3");
  assert.equal((decideNextStep(c, [turn("p1", "I pass. [yield] @Cy")], run()) as { participantId: string }).participantId, "p2");
  // Ada and Bo keep addressing each other; after the cap Cy gets the turn.
  const pingPong = [turn("p1", "@Bo"), turn("p2", "@Ada"), turn("p1", "@Bo"), turn("p2", "@Ada"), turn("p1", "@Bo"), turn("p2", "@Ada")];
  const step = decideNextStep(c, pingPong, run()) as { participantId: string; via: string };
  assert.equal(step.participantId, "p3");
  assert.equal(step.via, "fallback");
  // Nobody speaks twice in a row, even when addressing themselves.
  assert.notEqual((decideNextStep(c, [turn("p1", "@Ada again")], run()) as { participantId: string }).participantId, "p1");
  // Addressing the participating user waits for the user.
  const withUser = config({ turnMode: "free-form", participants: three, userParticipates: true });
  assert.deepEqual(decideNextStep(withUser, [turn("p1", "What do you think, @You?")], run()), { kind: "wait-user", reason: "user-turn" });
});

test("debate: speakers alternate for N rounds, then the judge, then the verdict ends the room", () => {
  const c = config({
    turnMode: "debate",
    debateRounds: 2,
    participants: [...three.slice(0, 2), { id: "p9", name: "Judge", colorIndex: 4, selection: sel, persona: "", role: "judge" }],
  });
  const messages: RoomMessage[] = [];
  const order: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    const step = decideNextStep(c, messages, run({ turnCount: index })) as { participantId: string };
    order.push(step.participantId);
    messages.push(turn(step.participantId));
  }
  assert.deepEqual(order, ["p1", "p2", "p1", "p2"]);
  assert.deepEqual(decideNextStep(c, messages, run({ turnCount: 4 })), { kind: "judge", judgeId: "p9" });
  messages.push(turn("p9", "VERDICT: Pro", "verdict"));
  assert.equal(decideNextStep(c, messages, run({ turnCount: 4 })).kind, "finish");
});

test("max turns finishes the run; budgets, consensus and the loop detector stop it", () => {
  const c = config({ limits: { maxTurns: 2, stopOnConsensus: true, loopDetection: true, maxTotalTokens: 1000, maxCostUsd: 0.5 } });
  assert.equal(decideNextStep(c, [turn("p1"), turn("p2")], run({ turnCount: 2, turnBudget: 2 })).kind, "finish");
  const stats = (tokens: number, cost: number | null): RoomParticipantStats[] => [
    { participantId: "p1", turns: 1, inputTokens: tokens, outputTokens: 0, costUsd: cost, status: "done" },
    { participantId: "p2", turns: 1, inputTokens: 0, outputTokens: 0, costUsd: null, status: "done" },
  ];
  assert.equal(budgetStop(c, stats(999, null)), null);
  assert.equal(budgetStop(c, stats(1000, null))?.reason, "token-budget");
  assert.equal(budgetStop(c, stats(10, 0.6))?.reason, "cost-budget");
  assert.equal(budgetStop(config(), stats(10_000_000, 99)), null, "no budget, no stop");

  assert.ok(consensusReached(c, [turn("p1", "Fine.\nCONSENSUS"), turn("p2", "Agreed.\n\nCONSENSUS")]));
  assert.ok(!consensusReached(c, [turn("p1", "Fine.\nCONSENSUS"), turn("p2", "Not yet.")]));
  assert.ok(!consensusReached(config(), [turn("p1", "CONSENSUS"), turn("p2", "CONSENSUS")]), "off unless enabled");

  const sentence = "I think we should use spaces because they render the same in every editor and tool.";
  const a = turn("p1", sentence);
  const b = turn("p2", `${sentence}`);
  assert.ok(textSimilarity(a.text, b.text) >= 0.85);
  assert.ok(isRepetition([a, b], b));
  assert.ok(!isRepetition([a, turn("p2", "Completely different content about tabs and alignment rules.")], turn("p2", "x y z")));
  const stop = stopAfterTurn({ config: config(), messages: [a, b], stats: stats(1, null), turnCount: 2, turnBudget: 10, repetitionStrikes: 2 });
  assert.equal(stop?.reason, "loop");
});
