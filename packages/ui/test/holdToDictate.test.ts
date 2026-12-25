// Hold-to-dictate gesture rules (specs/voice-hold-to-dictate-row2674.md): pure, no DOM, fake timers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createHoldGesture,
  HOLD_TO_DICTATE_MS,
  isHoldDictationTarget,
  type HoldPress,
} from "../src/lib/holdToDictate.js";

function harness() {
  const events: string[] = [];
  let next = 1;
  const pending = new Map<number, { cb: () => void; ms: number }>();
  const gesture = createHoldGesture(
    { onHold: () => events.push("hold"), onRelease: () => events.push("release"), onAbort: () => events.push("abort") },
    {
      set: (cb, ms) => {
        const id = next++;
        pending.set(id, { cb, ms });
        return id;
      },
      clear: (handle) => void pending.delete(handle as number),
    },
  );
  const fire = () => {
    for (const [id, timer] of [...pending]) {
      pending.delete(id);
      timer.cb();
    }
  };
  return { gesture, events, pending, fire };
}
const press = (over: Partial<HoldPress> = {}): HoldPress => ({
  button: 0, x: 10, y: 10, eligible: true, composing: false, modified: false, ...over,
});

test("a still primary press that reaches the threshold holds, and releasing stops", () => {
  const h = harness();
  h.gesture.press(press());
  assert.equal(h.gesture.phase, "pending");
  assert.equal([...h.pending.values()][0]!.ms, HOLD_TO_DICTATE_MS);
  h.fire();
  assert.deepEqual(h.events, ["hold"]);
  assert.equal(h.gesture.phase, "held");
  h.gesture.release();
  assert.deepEqual(h.events, ["hold", "release"]);
  assert.equal(h.gesture.phase, "idle");
});

test("a normal click (release before the threshold) never holds", () => {
  const h = harness();
  h.gesture.press(press());
  h.gesture.release();
  assert.equal(h.pending.size, 0, "the timer is cleared");
  h.fire();
  assert.deepEqual(h.events, []);
});

test("movement beyond the tolerance (drag-select) cancels; tiny jitter does not", () => {
  const h = harness();
  h.gesture.press(press());
  h.gesture.move(12, 11);
  assert.equal(h.gesture.phase, "pending");
  h.gesture.move(30, 10);
  assert.equal(h.gesture.phase, "idle");
  h.fire();
  assert.deepEqual(h.events, []);
});

test("movement after the hold started does not cancel it", () => {
  const h = harness();
  h.gesture.press(press());
  h.fire();
  h.gesture.move(200, 200);
  assert.equal(h.gesture.phase, "held");
  h.gesture.release();
  assert.deepEqual(h.events, ["hold", "release"]);
});

test("non-primary buttons, ineligible targets, IME composition and modifier chords never start", () => {
  for (const over of [{ button: 2 }, { button: 1 }, { eligible: false }, { composing: true }, { modified: true }]) {
    const h = harness();
    h.gesture.press(press(over));
    assert.equal(h.gesture.phase, "idle", JSON.stringify(over));
    assert.equal(h.pending.size, 0);
    h.fire();
    assert.deepEqual(h.events, []);
  }
});

test("cancel while held aborts without releasing; cancel while pending is silent", () => {
  const h = harness();
  h.gesture.press(press());
  h.gesture.cancel();
  h.fire();
  assert.deepEqual(h.events, []);
  h.gesture.press(press());
  h.fire();
  h.gesture.cancel();
  assert.deepEqual(h.events, ["hold", "abort"]);
  assert.equal(h.gesture.phase, "idle");
});

test("a new press while held aborts the old hold first", () => {
  const h = harness();
  h.gesture.press(press());
  h.fire();
  h.gesture.press(press());
  assert.deepEqual(h.events, ["hold", "abort"]);
});

test("only enabled, writable, non-password text fields are targets", () => {
  assert.equal(isHoldDictationTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(isHoldDictationTarget({ tagName: "INPUT", type: "text" }), true);
  assert.equal(isHoldDictationTarget({ tagName: "INPUT", type: "search" }), true);
  assert.equal(isHoldDictationTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isHoldDictationTarget({ tagName: "INPUT", type: "password" }), false);
  assert.equal(isHoldDictationTarget({ tagName: "INPUT", type: "checkbox" }), false);
  assert.equal(isHoldDictationTarget({ tagName: "INPUT", type: "number" }), false);
  assert.equal(isHoldDictationTarget({ tagName: "TEXTAREA", disabled: true }), false);
  assert.equal(isHoldDictationTarget({ tagName: "TEXTAREA", readOnly: true }), false);
  assert.equal(isHoldDictationTarget({ tagName: "TEXTAREA", optedOut: true }), false);
  assert.equal(isHoldDictationTarget({ tagName: "DIV" }), false);
  assert.equal(isHoldDictationTarget(null), false);
});
