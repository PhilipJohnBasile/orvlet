// Row 1970: streaming voice tool-call gating, driven by a scripted transcript stream (no microphone).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoiceCallGate, type VoiceCallRisk } from "../packages/ui/src/lib/voiceCallGate.ts";

function harness() {
  let now = 0;
  const timers: { at: number; run: () => void; live: boolean }[] = [];
  const gate = createVoiceCallGate({
    timers: {
      setTimeout: (run, ms) => {
        const t = { at: now + ms, run, live: true };
        timers.push(t);
        return t;
      },
      clearTimeout: (h) => {
        (h as { live: boolean }).live = false;
      },
    },
  });
  const log: string[] = [];
  const call = (id: string, risk: VoiceCallRisk, basis: string, final = false) => ({
    id, risk, basis, final,
    run: () => log.push(`run:${id}`),
    onCancelled: () => log.push(`cancel:${id}`),
    onStale: () => log.push(`stale:${id}`),
  });
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers) if (t.live && t.at <= now) { t.live = false; t.run(); }
  };
  return { gate, log, call, advance };
}

test("partials then the same final: the call waits and runs once after the final", () => {
  const h = harness();
  h.gate.onPartial("start a task to fix");
  assert.equal(h.gate.submit(h.call("a", "reversible", "start a task to fix the bug")), "pending");
  h.gate.onPartial("start a task to fix the bug");
  h.advance(300);
  assert.deepEqual(h.log, []);
  h.gate.onFinal("Start a task to fix the bug.");
  assert.deepEqual(h.log, ["run:a"]);
  h.advance(2000);
  assert.deepEqual(h.log, ["run:a"]);
});

test("a correction in the final cancels the pending call", () => {
  const h = harness();
  h.gate.submit(h.call("a", "reversible", "delete the staging folder"));
  h.gate.onPartial("delete the staging folder no wait");
  h.gate.onFinal("delete the staging folder no wait keep it");
  assert.deepEqual(h.log, ["cancel:a"]);
});

test("a stable quiet window releases a reversible call; a changed partial cancels it", () => {
  const h = harness();
  h.gate.submit(h.call("a", "reversible", "tell the docs task to update"));
  h.advance(699);
  assert.deepEqual(h.log, []);
  h.advance(2);
  assert.deepEqual(h.log, ["run:a"]);
  h.gate.onFinal("tell the docs task to update the readme");
  assert.deepEqual(h.log, ["run:a", "stale:a"]);

  const g = harness();
  g.gate.submit(g.call("b", "reversible", "start a task to refactor"));
  g.gate.onPartial("start a task to refactor nothing");
  g.advance(800);
  assert.deepEqual(g.log, ["cancel:b"]);
});

test("irreversible calls never run from a partial, even after the quiet window", () => {
  const h = harness();
  h.gate.submit(h.call("a", "irreversible", "approve"));
  h.advance(5000);
  assert.deepEqual(h.log, []);
  assert.equal(h.gate.pendingCount(), 1);
  h.gate.onFinal("approve");
  assert.deepEqual(h.log, ["run:a"]);
});

test("read-only calls run immediately; final-basis calls run immediately; cancelAll drops pending", () => {
  const h = harness();
  assert.equal(h.gate.submit(h.call("r", "read_only", "which tasks are running")), "ran");
  assert.equal(h.gate.submit(h.call("f", "irreversible", "approve", true)), "ran");
  h.gate.submit(h.call("p", "reversible", "start a task"));
  h.gate.cancelAll();
  h.advance(2000);
  assert.deepEqual(h.log, ["run:r", "run:f", "cancel:p"]);
});
