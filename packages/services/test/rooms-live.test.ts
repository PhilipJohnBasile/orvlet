// Run with: pnpm exec tsx --test packages/services/test/rooms-live.test.ts
// Rooms, live mode (specs/model-rooms.md, "Live mode"): concurrent generations with different
// latencies, append in completion order, the max-concurrency cap, [pass], the per-minute cap, Stop
// during overlap (every request cancelled), budget accounting with overlap, the local lane,
// @mention first, mute, and what a speaker sees while others talk.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ModelSelection } from "@orvlet/shared";
import { ROOM_LIVE_DEFAULTS, type RoomConfig, type RoomLive, type RoomSnapshot, type RoomTurnResult } from "@orvlet/shared/model-rooms";
import type { RoomAgentPort, RoomTurnRequestParams } from "../src/rooms/app/ports.js";
import { createRoomService, type RoomEngine } from "../src/rooms/app/roomEngine.js";
import { createRoomStore } from "../src/rooms/adapters/roomStore.js";

interface Script {
  latencyMs: number;
  text?: (params: RoomTurnRequestParams, call: number) => string;
  tokens?: number;
}

function fakeAgent(scripts: Record<string, Script>, laneOf: (selection: ModelSelection) => string | null = () => null) {
  const calls: Array<{ participantId: string; transcriptSeqs: number[]; startedAt: number; aborted: boolean; done: boolean }> = [];
  let active = 0;
  let maxActive = 0;
  const port: RoomAgentPort = {
    async runTurn(request, { signal, onProgress }): Promise<RoomTurnResult> {
      const script = scripts[request.params.participantId]!;
      const call = { participantId: request.params.participantId, transcriptSeqs: request.params.transcript.map((entry) => entry.seq), startedAt: Date.now(), aborted: false, done: false };
      calls.push(call);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        const count = calls.filter((entry) => entry.participantId === call.participantId).length;
        const text = script.text?.(request.params, count) ?? `${request.params.participantId} says #${count} after ${script.latencyMs}ms`;
        onProgress({ operationId: request.operationId, kind: "delta", text: text.slice(0, 6) });
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, script.latencyMs);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            call.aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
        onProgress({ operationId: request.operationId, kind: "delta", text: text.slice(6) });
        call.done = true;
        const tokens = script.tokens ?? 10;
        return {
          text,
          finishReason: "stop",
          usage: { inputTokens: tokens, outputTokens: tokens, totalTokens: tokens * 2 },
          context: { shownMessages: request.params.transcript.length, omittedMessages: 0, promptProfile: "full" },
          requestCount: 1,
          toolCallCount: 0,
        };
      } finally {
        active -= 1;
      }
    },
    async answerApproval() {},
    async localLaneKey(selection) {
      return laneOf(selection);
    },
  };
  return { port, calls, maxActive: () => maxActive };
}

const sel = (providerId: string): ModelSelection => ({ providerId, modelId: "m" });

function liveConfig(ids: string[], live: Partial<RoomLive> = {}, limits: Partial<RoomConfig["limits"]> = {}): RoomConfig {
  return {
    title: "Live",
    topic: "Chat about tabs.",
    participants: ids.map((id, index) => ({ id, name: id.toUpperCase(), colorIndex: index, selection: sel(`cloud-${id}`), persona: "", role: "speaker" as const })),
    userParticipates: true,
    turnMode: "live",
    debateRounds: 1,
    limits: { maxTurns: 4, stopOnConsensus: false, loopDetection: false, ...limits },
    tools: { mode: "off", askEveryUse: true },
    scope: { kind: "global" },
    live: { ...ROOM_LIVE_DEFAULTS, minGapSeconds: 0, cooldownSeconds: 0, ...live },
  };
}

async function setup(scripts: Record<string, Script>, laneOf?: (selection: ModelSelection) => string | null) {
  const dir = await mkdtemp(join(tmpdir(), "rooms-live-"));
  const agent = fakeAgent(scripts, laneOf);
  const engine = createRoomService({ store: createRoomStore({ rootDir: () => dir }), agent: agent.port, defaultWorkspace: () => ({ workspacePath: "/tmp" }) });
  return { dir, agent, engine };
}

function until(engine: RoomEngine, roomId: string, predicate: (room: RoomSnapshot) => boolean, timeoutMs = 4_000): Promise<RoomSnapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      void engine.getRoom({ roomId }).then((room) => reject(new Error(`timeout; ${room?.run.status} ${room?.run.detail ?? ""} messages ${room?.messages.length}`)));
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

async function done(dir: string, engine: RoomEngine) {
  await engine.disposeAllAndWait();
  await rm(dir, { recursive: true, force: true });
}

const speakers = (room: RoomSnapshot) =>
  room.messages.filter((message) => message.kind === "turn").map((message) => (message.speaker?.kind === "model" ? message.speaker.participantId : "user"));

test("two speakers generate at once and are appended in the order they complete", async () => {
  const { dir, agent, engine } = await setup({ a: { latencyMs: 200 }, b: { latencyMs: 40 } });
  try {
    let maxTyping = 0;
    engine.onDidChangeRoom((room) => (maxTyping = Math.max(maxTyping, room.run.typing?.length ?? 0)));
    const room = await engine.createRoom({ config: liveConfig(["a", "b"], {}, { maxTurns: 2 }) });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const finished = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(finished.run.stopReason, "max-turns");
    assert.deepEqual(speakers(finished), ["b", "a"], "b finished first although both started together");
    assert.equal(maxTyping, 2, "both were typing at the same time");
    assert.ok(Math.abs(agent.calls[0]!.startedAt - agent.calls[1]!.startedAt) < 50, "the requests overlapped");
    assert.deepEqual(finished.messages.map((message) => message.seq), [1, 2]);
    assert.equal(finished.run.typing?.length ?? 0, 0);
  } finally {
    await done(dir, engine);
  }
});

test("never more requests at once than Max speakers at once", async () => {
  const { dir, agent, engine } = await setup({ a: { latencyMs: 60 }, b: { latencyMs: 60 }, c: { latencyMs: 60 } });
  try {
    const room = await engine.createRoom({ config: liveConfig(["a", "b", "c"], { maxConcurrent: 2 }, { maxTurns: 6 }) });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(agent.maxActive(), 2);
  } finally {
    await done(dir, engine);
  }
});

test("[pass] adds nothing, is counted, and the speaker is asked again only after something new", async () => {
  const { dir, agent, engine } = await setup({ a: { latencyMs: 20 }, b: { latencyMs: 30 }, c: { latencyMs: 10, text: () => "[pass]" } });
  try {
    const room = await engine.createRoom({ config: liveConfig(["a", "b", "c"], { maxConcurrent: 3 }, { maxTurns: 4 }) });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const finished = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.ok(!speakers(finished).includes("c"));
    const passes = finished.stats.find((stats) => stats.participantId === "c")?.passes ?? 0;
    assert.ok(passes >= 1);
    assert.equal(passes, agent.calls.filter((call) => call.participantId === "c" && call.done).length);
    assert.equal(finished.run.turnCount, 4);
  } finally {
    await done(dir, engine);
  }
});

test("the per-minute cap holds back further messages", async () => {
  const { dir, agent, engine } = await setup({ a: { latencyMs: 5 }, b: { latencyMs: 5 } });
  try {
    const room = await engine.createRoom({ config: liveConfig(["a", "b"], { maxMessagesPerMinute: 3 }, { maxTurns: 20 }) });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(agent.calls.length, 3);
    const current = await engine.getRoom({ roomId: room.roomId });
    assert.equal(current?.run.status, "running");
    assert.equal(current?.run.detail, "Waiting for the pace limit.");
  } finally {
    await done(dir, engine);
  }
});

test("Stop during overlap cancels every request in flight and keeps the partial text", async () => {
  const { dir, agent, engine } = await setup({ a: { latencyMs: 5_000 }, b: { latencyMs: 5_000 } });
  try {
    const room = await engine.createRoom({ config: liveConfig(["a", "b"]) });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    await until(engine, room.roomId, (current) => (current.run.typing?.length ?? 0) === 2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await engine.controlRoom({ roomId: room.roomId, action: "stop" });
    const stopped = await until(engine, room.roomId, (current) => current.messages.length === 2);
    assert.equal(stopped.run.status, "stopped");
    assert.ok(agent.calls.every((call) => call.aborted), "every request was cancelled");
    assert.deepEqual(stopped.messages.map((message) => message.status), ["stopped", "stopped"]);
    assert.ok(stopped.messages.every((message) => message.text.length > 0));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(agent.calls.length, 2, "nothing started after Stop");
  } finally {
    await done(dir, engine);
  }
});

test("budgets count every overlapping request and cancel the rest when reached", async () => {
  const { dir, agent, engine } = await setup({ a: { latencyMs: 20, tokens: 100 }, b: { latencyMs: 150, tokens: 100 } });
  try {
    const room = await engine.createRoom({ config: liveConfig(["a", "b"], {}, { maxTurns: 50, maxTotalTokens: 600 }) });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const finished = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(finished.run.stopReason, "token-budget");
    const total = finished.stats.reduce((sum, stats) => sum + stats.inputTokens + stats.outputTokens, 0);
    assert.equal(total, agent.calls.filter((call) => call.done).length * 200, "every finished request is counted once");
    assert.ok(total >= 600);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(agent.calls.every((call) => call.done || call.aborted), "no request is left running");
  } finally {
    await done(dir, engine);
  }
});

test("participants on one local model server take turns; the room says so", async () => {
  const { dir, agent, engine } = await setup({ a: { latencyMs: 40 }, b: { latencyMs: 40 } }, () => "http://127.0.0.1:1234");
  try {
    const room = await engine.createRoom({ config: liveConfig(["a", "b"], {}, { maxTurns: 4 }) });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const finished = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(agent.maxActive(), 1);
    assert.deepEqual(finished.run.localParticipantIds, ["a", "b"]);
  } finally {
    await done(dir, engine);
  }
});

test("participants on different local servers overlap like cloud models", async () => {
  const { dir, agent, engine } = await setup({ a: { latencyMs: 80 }, b: { latencyMs: 80 } }, (selection) => `http://127.0.0.1:${selection.providerId === "cloud-a" ? 1 : 2}`);
  try {
    const room = await engine.createRoom({ config: liveConfig(["a", "b"], {}, { maxTurns: 2 }) });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const finished = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(agent.maxActive(), 2);
    assert.equal(finished.run.localParticipantIds, undefined);
  } finally {
    await done(dir, engine);
  }
});

test("an @mention goes first, a muted speaker is never asked, and a speaker sees the room as of its start", async () => {
  const { dir, agent, engine } = await setup({ a: { latencyMs: 10 }, b: { latencyMs: 120 }, c: { latencyMs: 10 } });
  try {
    const room = await engine.createRoom({ config: liveConfig(["a", "b", "c"], { maxConcurrent: 2 }, { maxTurns: 5 }) });
    await engine.controlRoom({ roomId: room.roomId, action: "mute", participantId: "a" });
    await engine.postMessage({ roomId: room.roomId, text: "@C you first please" });
    await engine.controlRoom({ roomId: room.roomId, action: "run" });
    const finished = await until(engine, room.roomId, (current) => current.run.status === "finished");
    assert.equal(agent.calls[0]!.participantId, "c", "the mentioned speaker starts first");
    assert.ok(!agent.calls.some((call) => call.participantId === "a"), "the muted speaker is never asked");
    // b's first request started before c's reply existed; its next request includes it.
    const bCalls = agent.calls.filter((call) => call.participantId === "b");
    const cFirstSeq = finished.messages.find((message) => message.speaker?.kind === "model" && message.speaker.participantId === "c")!.seq;
    assert.ok(!bCalls[0]!.transcriptSeqs.includes(cFirstSeq));
    assert.ok(bCalls[1]?.transcriptSeqs.includes(cFirstSeq));
  } finally {
    await done(dir, engine);
  }
});
