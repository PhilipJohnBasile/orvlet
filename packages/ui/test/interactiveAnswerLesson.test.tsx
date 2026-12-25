// Guided lesson cards (specs/guided-study.md, "Lesson cards").
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerLesson.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { STUDY_STYLE_PROMPT } from "@orvlet/shared/learning";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import {
  applyLessonAction,
  lessonCanReveal,
  normalizeLessonState,
  type LessonAction,
  type LessonComponent,
  type LessonState,
} from "../src/visualization/interactiveAnswerLessonModel.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const source = readFileSync(new URL("../../../tests/fixtures/learning-lesson.jsonl", import.meta.url), "utf8").trim();
const lesson = parseInteractiveAnswer(source).components[0] as LessonComponent;
const run = (actions: LessonAction[], start?: LessonState) =>
  actions.reduce<LessonState | undefined>((state, action) => applyLessonAction(lesson, state, action), start)!;

test("the fixture and the Study style example parse; invalid lessons are refused with their path", () => {
  assert.equal(lesson.type, "lesson");
  const example = /Example: (\{.*\})$/mu.exec(STUDY_STYLE_PROMPT)![1]!;
  assert.deepEqual(parseInteractiveAnswer(example).errors, []);
  const base = JSON.parse(source) as { steps: Array<Record<string, unknown>> };
  const broken = (change: (copy: typeof base) => void) => {
    const copy = structuredClone(base);
    change(copy);
    return parseInteractiveAnswer(JSON.stringify(copy)).errors.join(" ");
  };
  assert.match(broken((copy) => { copy.steps[0]!.answer = 3; }), /steps\.0\.answer/u);
  assert.match(broken((copy) => { copy.steps[0]!.next = { wrong: "nowhere" }; }), /names no step/u);
  assert.match(broken((copy) => { copy.steps[0]!.next = { wrong: "q1" }; }), /own step/u);
  assert.match(broken((copy) => { copy.steps[1]!.id = "q1"; }), /Duplicate step ID/u);
  assert.match(broken((copy) => { copy.steps[0]!.hints = []; }), /steps\.0\.hints/u);
  assert.match(broken((copy) => { copy.steps[0]!.hints = ["a", "b", "c", "d", "e"]; }), /steps\.0\.hints/u);
  assert.match(broken((copy) => { (copy.steps[0] as Record<string, unknown>).url = "x"; }), /unexpected "url"/u);
  assert.match(broken((copy) => { copy.steps = Array.from({ length: 13 }, (_, index) => ({ ...base.steps[2]!, id: `s${index}` })); }), /steps/u);
});

test("a right answer branches forward; a wrong one keeps the step open and offers the easier step", () => {
  const right = run([{ kind: "choose", option: 1 }, { kind: "check" }]);
  assert.equal(right.outcome, "correct");
  assert.equal(run([{ kind: "continue" }], right).step, "q2", "next.correct");

  const wrong = run([{ kind: "choose", option: 0 }, { kind: "check" }]);
  assert.equal(wrong.outcome, null);
  assert.equal(wrong.misses, 1);
  assert.equal(wrong.choice, null, "the learner chooses again");
  const easier = run([{ kind: "continue" }], wrong);
  assert.equal(easier.step, "basics", "next.wrong");
  assert.deepEqual(easier.history, [{ step: "q1", outcome: "missed", misses: 1, hints: 0 }]);
  // The easier step leads back to the original question.
  const back = run([{ kind: "choose", option: 0 }, { kind: "check" }, { kind: "continue" }], easier);
  assert.equal(back.step, "q1");
  // Without a miss there is no early way to the easier step.
  assert.equal(run([{ kind: "continue" }]).step, "q1");
});

test("hints come one at a time and the answer can be revealed only after every hint", () => {
  let state = run([]);
  assert.equal(lessonCanReveal(lesson, normalizeLessonState(lesson, state)), false);
  assert.equal(run([{ kind: "reveal" }]).outcome ?? null, null, "reveal before hints does nothing");
  state = run([{ kind: "hint" }]);
  assert.equal(state.hints, 1);
  assert.equal(run([{ kind: "reveal" }], state).outcome, null, "one of two hints is not enough");
  state = run([{ kind: "hint" }, { kind: "hint" }], state);
  assert.equal(state.hints, 2, "never more than the step has");
  state = run([{ kind: "reveal" }], state);
  assert.equal(state.outcome, "revealed");
  assert.equal(state.choice, 1, "the answer is shown");
  assert.equal(run([{ kind: "choose", option: 0 }], state).choice, 1, "a settled step cannot change");
  assert.equal(run([{ kind: "continue" }], state).step, "basics", "a revealed answer takes the easier branch");
});

test("finishing tallies the outcomes; restart starts over; stored state is re-validated", () => {
  const done = run([
    { kind: "choose", option: 1 }, { kind: "check" }, { kind: "continue" },
    { kind: "hint" }, { kind: "choose", option: 0 }, { kind: "check" }, { kind: "continue" },
  ]);
  assert.equal(done.done, true);
  assert.deepEqual(done.history!.map((entry) => entry.step), ["q1", "q2"]);
  assert.deepEqual(run([{ kind: "hint" }], done), normalizeLessonState(lesson, done), "a finished lesson ignores step actions");
  assert.deepEqual(normalizeLessonState(lesson, run([{ kind: "restart" }], done)), normalizeLessonState(lesson, undefined));
  const hostile = normalizeLessonState(lesson, {
    step: "gone", choice: 99, hints: 50, misses: -3, outcome: "won" as never, history: [{ step: "gone", outcome: "correct", misses: 0, hints: 0 }],
  });
  assert.deepEqual(hostile, { step: "q1", choice: null, misses: 0, hints: 2, outcome: null, history: [], done: false });
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("the card in the real answer block: check, hints, reveal gate, branch and finish", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const fetches: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((...args: unknown[]) => { fetches.push(args); return Promise.reject(new Error("no network")); }) as typeof fetch;
  const button = (text: string | RegExp) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) =>
      typeof text === "string" ? entry.textContent === text : text.test(entry.textContent ?? ""),
    )!;
  const card = () => container.querySelector<HTMLElement>('[data-answer-component="lesson"] [data-lesson-step]')!;
  try {
    await act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey="owner">
          <InteractiveAnswerBlock source={source} streaming={false} scopeKey="workspace:task:answer" />
        </InteractiveAnswerStateProvider>,
      ),
    );
    await settle();
    assert.equal(card().dataset.lessonStep, "q1");
    assert.equal(button("Check answer").disabled, true, "nothing chosen yet");
    assert.equal(button("Reveal answer").disabled, true, "no hint opened yet");
    await act(async () => button("4").click());
    await act(async () => button("Check answer").click());
    const lessonCard = () => container.querySelector<HTMLElement>('[data-answer-component="lesson"] [data-lesson-step]')!.textContent!;
    assert.match(lessonCard(), /Not yet\./u);
    assert.doesNotMatch(lessonCard(), /Rise 4 over run 2/u, "the explanation stays hidden on the card");
    await act(async () => button("Show a hint").click());
    assert.match(container.textContent!, /rise over run/u);
    assert.equal(button("Reveal answer").disabled, true, "one of two hints");
    await act(async () => button(/^Next hint/u).click());
    assert.equal(button("Reveal answer").disabled, false);
    await act(async () => button("Try an easier question").click());
    assert.equal(card().dataset.lessonStep, "basics");
    await act(async () => button("4").click());
    await act(async () => button("Check answer").click());
    assert.equal(card().dataset.lessonOutcome, "correct");
    assert.match(container.textContent!, /Correct\. 5 - 1 = 4/u);
    await act(async () => button("Continue").click());
    assert.equal(card().dataset.lessonStep, "q1");
    await act(async () => button("2").click());
    await act(async () => button("Check answer").click());
    await act(async () => button("Continue").click());
    assert.equal(card().dataset.lessonStep, "q2");
    await act(async () => button("Show a hint").click());
    await act(async () => button("Reveal answer").click());
    assert.match(container.textContent!, /Answer: 2\. 6 \/ 3 = 2\./u);
    await act(async () => button("Finish lesson").click());
    const done = container.querySelector('[data-lesson-done="true"]')!;
    assert.match(done.textContent!, /Right on the first try: 2/u);
    assert.match(done.textContent!, /Right after a hint or another try: 0/u);
    assert.match(done.textContent!, /Answer revealed or easier step taken: 2/u);
    assert.deepEqual(fetches, [], "no network request from any control");
    assert.equal(container.querySelector("form"), null);
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});
