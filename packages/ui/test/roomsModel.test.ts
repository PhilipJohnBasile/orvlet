// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/roomsModel.test.ts
// Rooms (specs/model-rooms.md, "Interface"): status labels, live totals, speaker labels and the
// "Continue this as a task" prompt (prefilled, never sent).
import assert from "node:assert/strict";
import test from "node:test";
import type { RoomSnapshot } from "@orvlet/shared/model-rooms";
import { continueAsTaskPrompt, formatCost, roomStatusLabel, roomTotals, speakerLabel } from "../src/rooms/roomsModel.ts";

const room: RoomSnapshot = {
  version: 1,
  roomId: "0f0e0d0c-0b0a-4908-8706-050403020100",
  createdAt: 1,
  updatedAt: 2,
  config: {
    title: "Tabs",
    topic: "Tabs or spaces?",
    participants: [
      { id: "p1", name: "Pro", colorIndex: 0, selection: { providerId: "a", modelId: "x" }, persona: "", role: "speaker" },
      { id: "p2", name: "Con", colorIndex: 1, selection: { providerId: "b", modelId: "y" }, persona: "", role: "speaker" },
      { id: "p3", name: "Judge", colorIndex: 2, selection: { providerId: "a", modelId: "x" }, persona: "", role: "judge" },
    ],
    userParticipates: false,
    turnMode: "debate",
    debateRounds: 1,
    limits: { maxTurns: 4, stopOnConsensus: false, loopDetection: true },
    tools: { mode: "off", askEveryUse: true },
    scope: { kind: "global" },
  },
  messages: [
    { id: "m1", seq: 1, kind: "turn", speaker: { kind: "model", participantId: "p1" }, text: "Tabs for accessibility.", createdAt: 1, status: "done" },
    { id: "m2", seq: 2, kind: "turn", speaker: { kind: "model", participantId: "p2" }, text: "Spaces for consistency.", createdAt: 2, status: "done" },
    { id: "m3", seq: 3, kind: "verdict", speaker: { kind: "model", participantId: "p3" }, text: "VERDICT: Pro", createdAt: 3, status: "done" },
  ],
  run: { status: "finished", stopReason: "verdict", turnCount: 2, turnBudget: 4, repetitionStrikes: 0 },
  stats: [
    { participantId: "p1", turns: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.002, status: "waiting" },
    { participantId: "p2", turns: 1, inputTokens: 120, outputTokens: 30, costUsd: null, status: "waiting" },
    { participantId: "p3", turns: 0, inputTokens: 200, outputTokens: 40, costUsd: null, status: "waiting" },
  ],
  verdict: "Pro",
};

test("labels, totals and the continue-as-task prompt", () => {
  assert.equal(roomStatusLabel("finished", "verdict"), "The judge decided");
  assert.equal(roomStatusLabel("waiting-for-user"), "Waiting for you");
  const totals = roomTotals(room);
  assert.equal(totals.tokens, 510);
  assert.equal(totals.cost, 0.002);
  assert.equal(totals.unpriced, true, "Con spoke without a price");
  assert.equal(formatCost(0.002), "$0.0020");
  assert.equal(formatCost(null), null);
  assert.deepEqual(speakerLabel(room.config, room.messages[1]!), { name: "Con", color: "#F19D38" });
  assert.deepEqual(speakerLabel(room.config, { ...room.messages[0]!, speaker: { kind: "user" } }), { name: "You", color: null });
  const prompt = continueAsTaskPrompt(room);
  assert.match(prompt, /^Continue from the room "Tabs"\./u);
  assert.match(prompt, /Verdict: Pro/u);
  assert.match(prompt, /- Pro: Tabs for accessibility\./u);
  assert.match(prompt, /- Con: Spaces for consistency\./u);
});
