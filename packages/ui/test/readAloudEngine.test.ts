// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/readAloudEngine.test.ts
// specs/task-quick-actions.md §7: Read aloud with an Orvlet Engine voice (render, play in order,
// pause, stop, failures) with a fake renderer and player; no audio device is used.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGINE_READ_ALOUD_CHUNK_CHARS,
  isReadingAloud,
  pauseReadAloud,
  resumeReadAloud,
  splitSpeechChunks,
  startEngineReadAloud,
  stopReadAloud,
  type ReadAloudPlayer,
} from "../src/v4/readAloud.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const log: string[] = [];
  const players: Array<{ label: string; finish(): void; fail(): void; paused: boolean }> = [];
  const renders: Array<{ text: string; resolve(ok: boolean): void }> = [];
  const render = (text: string) =>
    new Promise<{ ok: true; audio: Uint8Array } | { ok: false; message: string }>((resolve) => {
      log.push(`render:${text.slice(0, 12)}`);
      renders.push({
        text,
        resolve: (ok) => resolve(ok ? { ok: true, audio: new TextEncoder().encode(text) } : { ok: false, message: "engine said no" }),
      });
    });
  const createPlayer = (audio: Uint8Array): ReadAloudPlayer => {
    const label = new TextDecoder().decode(audio).slice(0, 12);
    let done: () => void = () => {};
    let failed: (error: Error) => void = () => {};
    const entry = { label, paused: false, finish: () => done(), fail: () => failed(new Error("device gone")) };
    players.push(entry);
    return {
      play: () =>
        new Promise<void>((resolve, reject) => {
          log.push(`play:${label}`);
          done = resolve;
          failed = reject;
        }),
      pause: () => {
        entry.paused = true;
      },
      resume: () => {
        entry.paused = false;
      },
      stop: () => {
        log.push(`stop:${label}`);
        done();
      },
    };
  };
  return { log, players, renders, render, createPlayer };
}

test("engine chunks are rendered ahead and played in order, then reading ends", async () => {
  const h = harness();
  const errors: string[] = [];
  const text = `First sentence. ${"x".repeat(ENGINE_READ_ALOUD_CHUNK_CHARS - 20)}. Second sentence that follows.`;
  const chunks = splitSpeechChunks(text, ENGINE_READ_ALOUD_CHUNK_CHARS);
  assert.ok(chunks.length >= 2);
  assert.equal(startEngineReadAloud("row:1", text, { render: h.render, onError: (m) => errors.push(m), createPlayer: h.createPlayer }), true);
  assert.equal(isReadingAloud("row:1"), true);
  await tick();
  h.renders[0]!.resolve(true);
  await tick();
  for (let index = 0; index < chunks.length; index += 1) {
    // While chunk `index` plays, the next one is already rendering.
    assert.equal(h.players.length, index + 1);
    assert.equal(h.renders.length, Math.min(index + 2, chunks.length));
    h.renders[index + 1]?.resolve(true);
    h.players[index]!.finish();
    await tick();
  }
  assert.deepEqual(
    h.renders.map((entry) => entry.text),
    chunks,
  );
  assert.equal(isReadingAloud("row:1"), false);
  assert.deepEqual(errors, []);
});

test("a failed render stops reading and reports the engine's message", async () => {
  const h = harness();
  const errors: string[] = [];
  startEngineReadAloud("row:2", "Only one chunk.", { render: h.render, onError: (m) => errors.push(m), createPlayer: h.createPlayer });
  await tick();
  h.renders[0]!.resolve(false);
  await tick();
  assert.deepEqual(errors, ["engine said no"]);
  assert.equal(isReadingAloud("row:2"), false);
  assert.equal(h.players.length, 0);
});

test("pause holds the player, a chunk rendered while paused waits for resume, and stop ends it", async () => {
  const h = harness();
  const errors: string[] = [];
  const text = `${"a".repeat(ENGINE_READ_ALOUD_CHUNK_CHARS - 5)}. ${"b".repeat(20)}.`;
  startEngineReadAloud("row:3", text, { render: h.render, onError: (m) => errors.push(m), createPlayer: h.createPlayer });
  await tick();
  h.renders[0]!.resolve(true);
  await tick();
  pauseReadAloud();
  assert.equal(h.players[0]!.paused, true);
  h.renders[1]!.resolve(true);
  h.players[0]!.finish();
  await tick();
  // Paused: the next chunk is not played yet.
  assert.equal(h.players.length, 1);
  resumeReadAloud();
  await tick();
  assert.equal(h.players.length, 2);
  stopReadAloud();
  await tick();
  assert.equal(isReadingAloud("row:3"), false);
  assert.ok(h.log.includes(`stop:${"b".repeat(12)}`) || h.log.some((line) => line.startsWith("stop:")));
  assert.deepEqual(errors, []);
});

test("starting another turn stops the first; a player failure is reported", async () => {
  const h = harness();
  const errors: string[] = [];
  startEngineReadAloud("row:4", "First turn.", { render: h.render, onError: (m) => errors.push(m), createPlayer: h.createPlayer });
  await tick();
  startEngineReadAloud("row:5", "Second turn.", { render: h.render, onError: (m) => errors.push(m), createPlayer: h.createPlayer });
  h.renders[0]!.resolve(true);
  h.renders[1]!.resolve(true);
  await tick();
  // Only the second turn plays.
  assert.deepEqual(h.players.map((player) => player.label), ["Second turn."]);
  assert.equal(isReadingAloud("row:5"), true);
  h.players[0]!.fail();
  await tick();
  assert.deepEqual(errors, ["device gone"]);
  assert.equal(isReadingAloud("row:5"), false);
  assert.equal(startEngineReadAloud("row:6", "   ", { render: h.render, onError: () => undefined }), false);
});
