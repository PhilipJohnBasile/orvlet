// Run with: pnpm exec tsx --test packages/services/test/rooms-scale.test.ts
// Rooms (specs/model-rooms.md, "Participants"): a 12-speaker room end to end with a fake agent
// port — round-robin order across all twelve, the turn budget stopping the run, and live mode's
// concurrency cap holding while twelve prompted speakers all get heard. No live model runs.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ROOM_COLOR_COUNT,
  ROOM_LIVE_DEFAULTS,
  type RoomConfig,
  type RoomSnapshot,
  type RoomTurnResult,
} from "@orvlet/shared/model-rooms";
import type { RoomAgentPort } from "../src/rooms/app/ports.js";
import { createRoomService, type RoomEngine } from "../src/rooms/app/roomEngine.js";
import { createRoomStore } from "../src/rooms/adapters/roomStore.js";

const IDS = Array.from({ length: 12 }, (_, index) => `p${index + 1}`);

function fakeAgent(latencyMs: (participantId: string) => number) {
  const calls: string[] = [];
  let active = 0;
  let maxActive = 0;
  const port: RoomAgentPort = {
    async runTurn(request, { signal, onProgress }): Promise<RoomTurnResult> {
      calls.push(request.params.participantId);
      const count = calls.filter((id) => id === request.params.participantId).length;
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        const text = `${request.params.participantId} speaks #${count} about tabs and spaces at length`;
        onProgress({ operationId: request.operationId, kind: "delta", text: text.slice(0, 8) });
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, latencyMs(request.params.participantId));
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
        signal.throwIfAborted();
        onProgress({ operationId: request.operationId, kind: "delta", text: text.slice(8) });
        return {
          text,
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          context: { shownMessages: request.params.transcript.length, omittedMessages: 0, promptProfile: "full" },
          requestCount: 1,
          toolCallCount: 0,
        };
      } finally {
        active -= 1;
      }
    },
    async answerApproval() {},
    async localLaneKey() {
      return null;
    },
  };
  return { port, calls, maxActive: () => maxActive };
}

function twelveSpeakers(overrides: Partial<RoomConfig> = {}): RoomConfig {
  return {
    title: "Twelve models",
    topic: "Tabs or spaces?",
    participants: IDS.map((id, index) => ({
      id,
      name: `Model ${index + 1}`,
      colorIndex: index % ROOM_COLOR_COUNT,
      // Mixed providers: half "local" lane-free fakes, half cloud-named — the port is fake either way.
      selection: { providerId: index % 2 ? `cloud-${index}` : `local-${index}`, modelId: "m" },
      persona: "",
      role: "speaker" as const,
    })),
    userParticipates: false,
    turnMode: "round-robin",
    debateRounds: 2,
    limits: { maxTurns: 24, stopOnConsensus: false, loopDetection: false },
    tools: { mode: "off", askEveryUse: true },
    scope: { kind: "global" },
    ...overrides,
  };
}

async function setup(latencyMs: (participantId: string) => number = () => 1) {
  const dir = await mkdtemp(join(tmpdir(), "rooms-scale-"));
  const agent = fakeAgent(latencyMs);
  const engine = createRoomService({
    store: createRoomStore({ rootDir: () => dir }),
    agent: agent.port,
    defaultWorkspace: () => ({ workspacePath: "/tmp" }),
  });
  return { dir, agent, engine };
}

function until(engine: RoomEngine, roomId: string, predicate: (room: RoomSnapshot) => boolean, timeoutMs = 8_000): Promise<RoomSnapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      void engine.getRoom({ roomId }).then((room) => reject(new Error(`timeout; status ${room?.run.status} turns ${room?.run.turnCount}`)));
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

test("round robin with 12 speakers cycles in exact order and stops at the turn budget", async () => {
  const { dir, agent, engine } = await setup();
  try {
    const room = await engine.createRoom({ config: twelveSpeakers() });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const done = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(done.run.stopReason, "max-turns");
    assert.deepEqual(agent.calls, [...IDS, ...IDS], "two full rounds in listed order");
    assert.deepEqual(done.stats.map((stats) => stats.turns), IDS.map(() => 2));
    assert.equal(done.messages.filter((message) => message.kind === "turn").length, 24);
  } finally {
    await engine.disposeAllAndWait();
    await rm(dir, { recursive: true, force: true });
  }
});

test("live mode with 12 speakers keeps the concurrency cap and hears everyone before the budget", async () => {
  const { dir, agent, engine } = await setup((id) => 2 + (Number(id.slice(1)) % 5) * 3);
  try {
    const room = await engine.createRoom({
      config: twelveSpeakers({
        userParticipates: true,
        turnMode: "live",
        limits: { maxTurns: 24, stopOnConsensus: false, loopDetection: false },
        live: { ...ROOM_LIVE_DEFAULTS, maxConcurrent: 2, minGapSeconds: 0, cooldownSeconds: 0, maxMessagesPerMinute: 60 },
      }),
    });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    await engine.postMessage({ roomId: room.roomId, text: "Everyone: tabs or spaces?" });
    const done = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(done.run.stopReason, "max-turns");
    assert.ok(agent.maxActive() <= 2, `concurrency cap held (saw ${agent.maxActive()})`);
    const heard = new Set(
      done.messages.flatMap((message) => (message.speaker?.kind === "model" ? [message.speaker.participantId] : [])),
    );
    assert.deepEqual([...heard].sort(), [...IDS].sort(), "all twelve speakers were heard");
  } finally {
    await engine.disposeAllAndWait();
    await rm(dir, { recursive: true, force: true });
  }
});

function speakers(count: number, overrides: Partial<RoomConfig> = {}): RoomConfig {
  return twelveSpeakers({
    title: `${count} models`,
    participants: Array.from({ length: count }, (_, index) => ({
      id: `p${index + 1}`,
      name: `Model ${index + 1}`,
      colorIndex: index % ROOM_COLOR_COUNT,
      selection: { providerId: index % 2 ? `cloud-${index}` : `local-${index}`, modelId: "m" },
      persona: "",
      role: "speaker" as const,
    })),
    ...overrides,
  });
}

// No participant cap (specs/model-rooms.md, "Participants"): a roster far past the retired 64
// bound is created, persisted and reread, and scheduling is bounded by turns, not head count.
test("a 100-speaker room persists through a fresh service and still stops at max-turns mid-round", async () => {
  const { dir, agent, engine } = await setup();
  let reader: RoomEngine | undefined;
  try {
    const room = await engine.createRoom({ config: speakers(100, { limits: { maxTurns: 30, stopOnConsensus: false, loopDetection: false } }) });
    assert.equal(room.config.participants.length, 100);
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const done = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(done.run.stopReason, "max-turns");
    assert.deepEqual(agent.calls, Array.from({ length: 30 }, (_, index) => `p${index + 1}`), "the first 30 seats in order, then the budget");
    await engine.disposeAllAndWait();
    reader = createRoomService({
      store: createRoomStore({ rootDir: () => dir }),
      agent: fakeAgent(() => 1).port,
      defaultWorkspace: () => ({ workspacePath: "/tmp" }),
    });
    const reread = await reader.getRoom({ roomId: room.roomId });
    assert.ok(reread);
    assert.equal(reread.config.participants.length, 100, "all 100 seats round-trip");
    assert.equal(reread.messages.filter((message) => message.kind === "turn").length, 30);
    assert.equal(reread.run.stopReason, "max-turns");
  } finally {
    await engine.disposeAllAndWait().catch(() => undefined);
    await reader?.disposeAllAndWait().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a 120-seat debate whose round exceeds max-turns goes to the judge at the budget", async () => {
  const { dir, agent, engine } = await setup();
  try {
    const config = speakers(120, { turnMode: "debate", debateRounds: 1, limits: { maxTurns: 40, stopOnConsensus: false, loopDetection: false } });
    config.participants[119] = { ...config.participants[119]!, role: "judge" };
    const room = await engine.createRoom({ config });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const done = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(done.run.stopReason, "verdict");
    assert.equal(agent.calls.at(-1), "p120", "the judge speaks last");
    assert.deepEqual(agent.calls.slice(0, -1), Array.from({ length: 40 }, (_, index) => `p${index + 1}`), "40 speaker turns in seated order");
  } finally {
    await engine.disposeAllAndWait();
    await rm(dir, { recursive: true, force: true });
  }
});
