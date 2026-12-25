// Run with: pnpm exec tsx --test tests/quit-chord-row2202.test.ts
// specs/desktop-quit-chord.md (row 2202): held 1.2 s or pressed twice within 0.5 s quits; a single tap only hints.
import assert from "node:assert/strict";
import test from "node:test";
import { QUIT_CHORD_DOUBLE_PRESS_MS, QUIT_CHORD_HOLD_MS, createQuitChord } from "../packages/desktop/src/main/quitChord.ts";

function harness() {
  let now = 0;
  let timer: { at: number; run: () => void } | null = null;
  const events: string[] = [];
  const chord = createQuitChord({
    now: () => now,
    setTimer: (run, ms) => (timer = { at: now + ms, run }),
    clearTimer: () => (timer = null),
    onQuit: () => events.push("quit"),
    onHint: () => events.push("hint"),
  });
  const advance = (ms: number) => {
    now += ms;
    if (timer && timer.at <= now) {
      const { run } = timer;
      timer = null;
      run();
    }
  };
  return { chord, events, advance };
}

test("a single tap only shows the hint", () => {
  const { chord, events, advance } = harness();
  chord.keyDown(false);
  advance(80);
  chord.keyUp();
  advance(5_000);
  assert.deepEqual(events, ["hint"]);
});

test("holding for 1.2 seconds quits, auto-repeat events do not restart the hold", () => {
  const { chord, events, advance } = harness();
  chord.keyDown(false);
  for (let i = 0; i < 10; i += 1) {
    advance(100);
    chord.keyDown(true);
  }
  assert.deepEqual(events, ["hint"], "not yet at 1.0 s");
  advance(QUIT_CHORD_HOLD_MS - 1_000);
  assert.deepEqual(events, ["hint", "quit"]);
});

test("releasing before the hold completes cancels it", () => {
  const { chord, events, advance } = harness();
  chord.keyDown(false);
  advance(QUIT_CHORD_HOLD_MS - 100);
  chord.keyUp();
  advance(1_000);
  assert.deepEqual(events, ["hint"]);
});

test("a second press within 0.5 seconds quits; a slower one only hints again", () => {
  const fast = harness();
  fast.chord.keyDown(false);
  fast.advance(50);
  fast.chord.keyUp();
  fast.advance(QUIT_CHORD_DOUBLE_PRESS_MS - 150);
  fast.chord.keyDown(false);
  assert.deepEqual(fast.events, ["hint", "quit"]);

  const slow = harness();
  slow.chord.keyDown(false);
  slow.advance(50);
  slow.chord.keyUp();
  slow.advance(QUIT_CHORD_DOUBLE_PRESS_MS + 100);
  slow.chord.keyDown(false);
  slow.advance(50);
  slow.chord.keyUp();
  assert.deepEqual(slow.events, ["hint", "hint"]);
});
