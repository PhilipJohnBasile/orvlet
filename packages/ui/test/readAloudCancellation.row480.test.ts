// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/readAloudCancellation.row480.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createEngineSpeechBackend } from "../src/lib/voiceSpeaker.js";
import { startEngineReadAloud, stopReadAloud, type ReadAloudPlayer } from "../src/v4/readAloud.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function playerFactory() {
  let created = 0;
  const createPlayer = (_audio: Uint8Array): ReadAloudPlayer => {
    created += 1;
    return { play: async () => undefined, pause() {}, resume() {}, stop() {} };
  };
  return { createPlayer, get created() { return created; } };
}

test("stopping Read aloud aborts synthesis and discards its late result", async () => {
  let signal: AbortSignal | undefined;
  let resolveRender: ((result: { ok: true; audio: Uint8Array }) => void) | undefined;
  const players = playerFactory();
  const errors: string[] = [];
  startEngineReadAloud("row480:read-aloud", "Stop this local speech render.", {
    render: (_text, _speed, renderSignal) => new Promise((resolve) => {
      signal = renderSignal;
      resolveRender = resolve;
    }),
    onError: (message) => errors.push(message),
    createPlayer: players.createPlayer,
  });
  await tick();
  assert.ok(signal);
  stopReadAloud();
  assert.equal(signal.aborted, true);
  resolveRender?.({ ok: true, audio: new Uint8Array([1]) });
  await tick();
  assert.equal(players.created, 0);
  assert.deepEqual(errors, []);
});

test("replacing Read aloud cancels its pending render and keeps the newer run", async () => {
  const signals: AbortSignal[] = [];
  const resolvers: Array<(result: { ok: true; audio: Uint8Array }) => void> = [];
  const players = playerFactory();
  const errors: string[] = [];
  const render = (_text: string, _speed: number, signal?: AbortSignal) => new Promise<{ ok: true; audio: Uint8Array }>((resolve) => {
    assert.ok(signal);
    signals.push(signal);
    resolvers.push(resolve);
  });
  startEngineReadAloud("row480:first", "First local render.", { render, onError: (message) => errors.push(message), createPlayer: players.createPlayer });
  await tick();
  startEngineReadAloud("row480:second", "Second local render.", { render, onError: (message) => errors.push(message), createPlayer: players.createPlayer });
  await tick();
  assert.equal(signals.length, 2);
  assert.equal(signals[0]!.aborted, true);
  assert.equal(signals[1]!.aborted, false);
  resolvers[0]!({ ok: true, audio: new Uint8Array([1]) });
  resolvers[1]!({ ok: true, audio: new Uint8Array([2]) });
  await tick();
  await tick();
  assert.equal(players.created, 1);
  assert.deepEqual(errors, []);
  stopReadAloud();
});

test("voice-mode Stop aborts the pending engine speech render", async () => {
  const players = playerFactory();
  let signal: AbortSignal | undefined;
  const backend = createEngineSpeechBackend(
    (_text, _speed, renderSignal) => new Promise<{ ok: true; audio: Uint8Array } | { ok: false; message: string }>((_resolve, reject) => {
      signal = renderSignal;
      renderSignal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true });
    }),
    players.createPlayer,
  );
  const speaking = backend.speak("Stop this local reply.");
  await tick();
  assert.ok(signal);
  backend.stop();
  assert.equal(signal.aborted, true);
  await assert.rejects(speaking, { name: "AbortError" });
  assert.equal(players.created, 0);
});
