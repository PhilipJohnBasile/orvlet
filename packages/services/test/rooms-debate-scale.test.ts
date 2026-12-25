// Run with: pnpm exec tsx --test packages/services/test/rooms-debate-scale.test.ts
// Rooms (specs/model-rooms.md, "Debate with a judge"; row 1599): a debate end to end at scale
// with a fake agent port — 12 speakers plus a judge, local-lane and cloud selections mixed, the
// judge's VERDICT finishing the room, and a fresh Host service reading the room back from disk.
// Fake providers only: this proves scale mechanics, identity, lanes and persistence, not a real
// local+cloud model mix.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ROOM_COLOR_COUNT,
  roomConfigProblems,
  roomConfigSchema,
  type RoomConfig,
  type RoomSnapshot,
  type RoomTurnResult,
} from "@orvlet/shared/model-rooms";
import type { RoomAgentPort } from "../src/rooms/app/ports.js";
import { createRoomService, type RoomEngine } from "../src/rooms/app/roomEngine.js";
import { createRoomStore } from "../src/rooms/adapters/roomStore.js";

const SPEAKERS = Array.from({ length: 12 }, (_, index) => `s${index + 1}`);
const JUDGE = "judge";
const DECISION = "Tabs, narrowly";

function fakeDebateAgent() {
  const calls: Array<{ participantId: string; purpose: string; providerId: string }> = [];
  const port: RoomAgentPort = {
    async runTurn(request, { signal, onProgress }): Promise<RoomTurnResult> {
      const { participantId, purpose, selection } = request.params;
      calls.push({ participantId, purpose, providerId: selection.providerId });
      const count = calls.filter((call) => call.participantId === participantId).length;
      await new Promise((resolve) => setTimeout(resolve, 1));
      signal.throwIfAborted();
      const text =
        purpose === "judge"
          ? `Both sides were heard across every round.\nVERDICT: ${DECISION}`
          : `${participantId} argues its case in turn ${count}: consistent indentation beats personal taste`;
      onProgress({ operationId: request.operationId, kind: "delta", text });
      return {
        text,
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        context: {
          shownMessages: request.params.transcript.length,
          omittedMessages: 0,
          promptProfile: "full",
        },
        requestCount: 1,
        toolCallCount: 0,
      };
    },
    async answerApproval() {},
    // Even-numbered models sit on one local server (one lane); odd ones are cloud (no lane).
    async localLaneKey(selection) {
      return selection.providerId.startsWith("local-") ? "http://127.0.0.1:11434" : null;
    },
  };
  return { port, calls };
}

function debateConfig(): RoomConfig {
  const config: RoomConfig = {
    title: "Twelve debaters",
    topic: "Tabs or spaces?",
    participants: [
      ...SPEAKERS.map((id, index) => ({
        id,
        name: `Debater ${index + 1}`,
        colorIndex: index % ROOM_COLOR_COUNT,
        selection: { providerId: index % 2 ? `cloud-${index}` : `local-${index}`, modelId: "m" },
        persona: index % 2 ? "Argue for spaces." : "Argue for tabs.",
        role: "speaker" as const,
      })),
      {
        id: JUDGE,
        name: "Judge",
        colorIndex: 0,
        selection: { providerId: "cloud-judge", modelId: "m" },
        persona: "Decide fairly.",
        role: "judge" as const,
      },
    ],
    userParticipates: false,
    turnMode: "debate",
    debateRounds: 2,
    limits: { maxTurns: 100, stopOnConsensus: false, loopDetection: false },
    tools: { mode: "off", askEveryUse: true },
    scope: { kind: "global" },
  };
  assert.equal(roomConfigSchema.safeParse(config).success, true);
  assert.deepEqual(roomConfigProblems(config), []);
  return config;
}

function until(
  engine: RoomEngine,
  roomId: string,
  predicate: (room: RoomSnapshot) => boolean,
  timeoutMs = 10_000,
): Promise<RoomSnapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      void engine
        .getRoom({ roomId })
        .then((room) =>
          reject(new Error(`timeout; status ${room?.run.status} turns ${room?.run.turnCount}`)),
        );
    }, timeoutMs);
    const check = (room: RoomSnapshot) => {
      if (room.roomId === roomId && predicate(room)) {
        clearTimeout(timer);
        subscription.dispose();
        resolve(room);
      }
    };
    const subscription = engine.onDidChangeRoom(check);
    void engine.getRoom({ roomId }).then((room) => room && check(room));
  });
}

test("debate at scale: 12 mixed local/cloud speakers, judge verdict, persistence across Host services", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rooms-debate-scale-"));
  const agent = fakeDebateAgent();
  const engine = createRoomService({
    store: createRoomStore({ rootDir: () => dir }),
    agent: agent.port,
    defaultWorkspace: () => ({ workspacePath: "/tmp" }),
  });
  try {
    const room = await engine.createRoom({ config: debateConfig() });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const done = await until(engine, room.roomId, (current) => current.run.status === "finished");

    // Two full rounds in listed order, then exactly one judge turn with the judge's own identity.
    assert.equal(done.run.stopReason, "verdict");
    assert.equal(done.verdict, DECISION);
    assert.deepEqual(
      agent.calls.map((call) => call.participantId),
      [...SPEAKERS, ...SPEAKERS, JUDGE],
    );
    assert.deepEqual(
      agent.calls.map((call) => call.purpose),
      [...SPEAKERS.flatMap(() => ["turn", "turn"]), "judge"],
    );
    // Identity: every request carried the participant's own configured provider.
    for (const call of agent.calls.slice(0, 12)) {
      const index = SPEAKERS.indexOf(call.participantId);
      assert.equal(call.providerId, index % 2 ? `cloud-${index}` : `local-${index}`);
    }
    // The six local-lane participants are named as local; cloud and judge are not.
    assert.deepEqual(
      [...(done.run.localParticipantIds ?? [])].sort(),
      SPEAKERS.filter((_, index) => index % 2 === 0).sort(),
    );
    assert.equal(done.messages.filter((message) => message.kind === "turn").length, 24);
    assert.equal(done.messages.filter((message) => message.kind === "verdict").length, 1);
    assert.deepEqual(
      done.stats.filter((stats) => stats.participantId !== JUDGE).map((stats) => stats.turns),
      SPEAKERS.map(() => 2),
    );

    // Persistence: a fresh Host service over the same files reads roster, verdict and counts back.
    await engine.disposeAllAndWait();
    const next = createRoomService({
      store: createRoomStore({ rootDir: () => dir }),
      agent: fakeDebateAgent().port,
      defaultWorkspace: () => ({ workspacePath: "/tmp" }),
    });
    try {
      const listed = await next.listRooms({ query: "Twelve debaters" });
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.participantNames.length, 13);
      assert.equal(listed[0]!.status, "finished");
      const reloaded = await next.getRoom({ roomId: room.roomId });
      assert.ok(reloaded);
      assert.equal(reloaded.verdict, DECISION);
      assert.equal(reloaded.run.stopReason, "verdict");
      assert.equal(reloaded.config.participants.length, 13);
      assert.equal(reloaded.config.participants.filter((p) => p.role === "judge").length, 1);
      assert.equal(reloaded.messages.filter((message) => message.kind === "turn").length, 24);
    } finally {
      await next.disposeAllAndWait();
    }
  } finally {
    await engine.disposeAllAndWait().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
