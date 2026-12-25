// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/selectedTextAiActionReview.test.ts
// Row 1409 (specs/selected-text-ai-actions-v153-row-1409.md): one request at a time; the result is
// shown for review and returned to Main only after Replace selection. Every other ending answers
// with nothing, so the other app's selection stays unchanged.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  SelectedTextAiActionCompletion,
  SelectedTextAiActionRequest,
} from "@orvlet/shared/selected-text-ai-actions";
import {
  replaceUnavailableMessage,
  SelectedTextAiActionSession,
  type SelectedTextAiActionView,
} from "../src/root/selectedTextAiActionSession.js";

const action = { id: "1c9e0712-f147-4f79-913a-276014a6c8a9", name: "Rewrite", prompt: "Rewrite clearly." };
const request = (
  n: number,
  selectedText = "Some selected text",
  replaceTarget: SelectedTextAiActionRequest["replaceTarget"] = { available: true, appName: "TextEdit" },
): SelectedTextAiActionRequest => ({
  requestId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  action,
  selectedText,
  ...(replaceTarget ? { replaceTarget } : {}),
});

function harness(options: { ready?: boolean; enabled?: boolean } = {}) {
  const completions: SelectedTextAiActionCompletion[] = [];
  const views: Array<SelectedTextAiActionView | null> = [];
  const notices: string[] = [];
  const generations: Array<{
    request: SelectedTextAiActionRequest;
    signal: AbortSignal;
    resolve: (text: string) => void;
    reject: (error: Error) => void;
  }> = [];
  const timers: Array<() => void> = [];
  let ready = options.ready ?? true;
  const session = new SelectedTextAiActionSession({
    complete: (completion) => completions.push(completion),
    generate: (generationRequest, signal) =>
      new Promise((resolve, reject) => generations.push({ request: generationRequest, signal, resolve, reject })),
    isEnabled: () => options.enabled ?? true,
    isReady: () => ready,
    notify: (message) => notices.push(message),
    onChange: (view) => views.push(view),
    setTimer: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimer: () => undefined,
  });
  return {
    session,
    completions,
    views,
    notices,
    generations,
    timers,
    setReady(value: boolean) {
      ready = value;
    },
    last: () => views.at(-1),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the result is reviewed first and returned only after Replace selection", async () => {
  const h = harness();
  h.session.receive(request(1));
  assert.equal(h.last()?.phase, "generating");
  assert.equal(h.generations.length, 1);
  h.generations[0]!.resolve("Rewritten text");
  await settle();
  assert.deepEqual(h.last(), { request: request(1), phase: "review", result: "Rewritten text" });
  assert.deepEqual(h.completions, [], "nothing is returned while the user reviews");
  h.session.replace(request(1).requestId);
  assert.deepEqual(h.completions, [{ requestId: request(1).requestId, result: "Rewritten text" }]);
  assert.equal(h.last()?.phase, "replacing", "the dialog waits for Main to confirm the selection");
  h.session.replaceOutcome({ requestId: request(1).requestId, replaced: true, appName: "TextEdit" });
  assert.equal(h.last(), null);
  h.session.replace(request(1).requestId);
  h.session.decline(request(1).requestId);
  assert.equal(h.completions.length, 1, "a second click does nothing");
});

test("Don't replace and Cancel return nothing and stop the model request", async () => {
  const declined = harness();
  declined.session.receive(request(2));
  declined.generations[0]!.resolve("Unwanted");
  await settle();
  declined.session.decline(request(2).requestId);
  assert.deepEqual(declined.completions, [{ requestId: request(2).requestId, result: null }]);

  const cancelled = harness();
  cancelled.session.receive(request(3));
  const generation = cancelled.generations[0]!;
  cancelled.session.decline(request(3).requestId);
  assert.equal(generation.signal.aborted, true, "the running generation is cancelled");
  assert.deepEqual(cancelled.completions, [{ requestId: request(3).requestId, result: null }]);
  generation.resolve("Arrived after cancel");
  await settle();
  assert.equal(cancelled.last(), null, "a late result is never shown");
  assert.equal(cancelled.completions.length, 1);
});

test("Replace selection is not possible before the result exists", () => {
  const h = harness();
  h.session.receive(request(4));
  h.session.replace(request(4).requestId);
  assert.deepEqual(h.completions, []);
  assert.equal(h.last()?.phase, "generating");
});

test("a failed generation returns nothing and says the selection was left unchanged", async () => {
  const h = harness();
  h.session.receive(request(5));
  h.generations[0]!.reject(new Error("provider down"));
  await settle();
  assert.deepEqual(h.completions, [{ requestId: request(5).requestId, result: null }]);
  assert.match(h.notices[0] ?? "", /original selection was left unchanged/u);
});

test("a second request while one is open, or with the feature off, is answered with nothing", () => {
  const busy = harness();
  busy.session.receive(request(6));
  busy.session.receive(request(7));
  assert.deepEqual(busy.completions, [{ requestId: request(7).requestId, result: null }]);
  assert.equal(busy.generations.length, 1);

  const off = harness({ enabled: false });
  off.session.receive(request(8));
  assert.deepEqual(off.completions, [{ requestId: request(8).requestId, result: null }]);
  assert.equal(off.generations.length, 0);
});

test("a cold start waits for a ready workspace, and gives up without replacing", async () => {
  const waits = harness({ ready: false });
  waits.session.receive(request(9));
  assert.equal(waits.last()?.phase, "waiting");
  assert.equal(waits.generations.length, 0);
  waits.setReady(true);
  waits.session.readinessChanged();
  assert.equal(waits.last()?.phase, "generating");
  assert.equal(waits.generations.length, 1);

  const never = harness({ ready: false });
  never.session.receive(request(10));
  never.timers[0]!();
  assert.deepEqual(never.completions, [{ requestId: request(10).requestId, result: null }]);
  assert.match(never.notices[0] ?? "", /ready workspace/u);
});

test("when Main stops waiting the review closes and nothing is sent", async () => {
  const h = harness();
  h.session.receive(request(11));
  h.generations[0]!.resolve("Too late");
  await settle();
  h.session.cancelledByMain(request(11).requestId);
  assert.equal(h.last(), null);
  assert.deepEqual(h.completions, []);
  assert.match(h.notices[0] ?? "", /Nothing was replaced/u);
  h.session.replace(request(11).requestId);
  assert.deepEqual(h.completions, []);
});

test("disposing the intake answers an open request with nothing", () => {
  const h = harness();
  h.session.receive(request(12));
  h.session.dispose();
  assert.deepEqual(h.completions, [{ requestId: request(12).requestId, result: null }]);
  assert.equal(h.generations[0]!.signal.aborted, true);
});

test("when Main finds the selection changed, the dialog says so, keeps the result and answers only once", async () => {
  const h = harness();
  h.session.receive(request(13));
  h.generations[0]!.resolve("Reviewed result");
  await settle();
  h.session.replace(request(13).requestId);
  h.session.replaceOutcome({ requestId: request(14).requestId, replaced: false, reason: "selection_changed" });
  assert.equal(h.last()?.phase, "replacing", "another request's outcome is ignored");
  h.session.replaceOutcome({ requestId: request(13).requestId, replaced: false, reason: "selection_changed", appName: "TextEdit" });
  assert.equal(h.last()?.phase, "notReplaced");
  assert.equal(h.last()?.result, "Reviewed result", "the result stays available to copy");
  assert.equal(h.last()?.notice, "The selection in TextEdit changed after you chose the action, so nothing was replaced.");
  h.session.decline(request(13).requestId);
  assert.equal(h.last(), null);
  assert.equal(h.completions.length, 1, "closing sends no second answer");
});

test("without a witnessed selection Replace is not possible and the reason is in English", async () => {
  const h = harness();
  const unavailable = request(15, "Selected", { available: false, reason: "accessibility_missing", appName: "TextEdit" });
  h.session.receive(unavailable);
  h.generations[0]!.resolve("Result to copy");
  await settle();
  h.session.replace(unavailable.requestId);
  assert.equal(h.last()?.phase, "review");
  assert.deepEqual(h.completions, []);
  assert.match(replaceUnavailableMessage(unavailable.replaceTarget), /Allow Orvlet under Accessibility in Computer Use settings/u);
  assert.match(replaceUnavailableMessage(undefined), /could not confirm the selection in the other app/u);
  assert.match(replaceUnavailableMessage({ available: false, reason: "orvlet_frontmost" }), /started from Orvlet itself/u);
  h.session.decline(unavailable.requestId);
  assert.deepEqual(h.completions, [{ requestId: unavailable.requestId, result: null }]);
});
