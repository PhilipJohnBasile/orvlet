// Composable answer tools, timers and celebrations (specs/answer-tools.md).
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerTool.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { ANSWER_CARD_TOOL_INPUT_SCHEMA, answerCardFromToolInput } from "@orvlet/shared/answer-card-tool";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import {
  evaluateToolExpression,
  formatToolDuration,
  runToolActions,
  toolComponentSchema,
  toolDefaults,
  toolTimerView,
  toolValues,
  type ToolCard,
} from "../src/visualization/interactiveAnswerToolModel.js";
import { gradeToolShape } from "../src/visualization/interactiveAnswerToolsQualification.js";
import {
  INTERACTIVE_ANSWER_TOOLS_CASES,
  scoreQualificationAnswer,
} from "../src/visualization/interactiveAnswerQualification.js";
import { INTERACTIVE_ANSWERS_TEXT } from "../../shared/src/prompt-templates-interactive-answers.js";

const source = readFileSync(new URL("../../../tests/fixtures/answer-tools.jsonl", import.meta.url), "utf8").trim();
const lines = source.split("\n");
const raw = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
const [shoppingRaw, plannerRaw, billRaw, workoutRaw] = raw as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
const parse = (record: unknown) => parseInteractiveAnswer(JSON.stringify(record));
const card = (record: unknown) => {
  const parsed = parse(record);
  assert.deepEqual(parsed.errors, []);
  return parsed.components[0] as ToolCard;
};
const scope = { values: {}, seed: 1 };
const ev = (expression: unknown, values: Record<string, unknown> = {}) => evaluateToolExpression(expression, { ...scope, values: values as never });

test("the known-good tool cards parse and pass their qualification cases; broken variants fail with reasons", () => {
  const parsed = parseInteractiveAnswer(source);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.components.map((component) => component.type), ["tool", "tool", "tool", "tool"]);
  for (const [index, testCase] of INTERACTIVE_ANSWER_TOOLS_CASES.entries()) {
    const answer = `Here is a tool you can use right away; it works in this view.\n\n\`\`\`orvlet-ui\n${lines[index]}\n\`\`\`\n`;
    const score = scoreQualificationAnswer(testCase, [answer]);
    assert.equal(score.passed, true, `${testCase.id}: ${score.reasons.join(" ")}`);
  }
  const check = (index: number) => {
    const expectation = INTERACTIVE_ANSWER_TOOLS_CASES[index]!.expect;
    assert.ok(expectation.kind === "native" && expectation.check?.kind === "toolShape");
    return expectation.check.check;
  };
  // A list without remove, an Add button that never appends, a planner that ignores the date, a wrong tip and a short workout.
  const noRemove = card({ ...shoppingRaw, root: { kind: "list", bind: "items", text: "$item.text", check: "done" } });
  assert.deepEqual(gradeToolShape(noRemove, check(0)), ["The list's items cannot be removed.", 'Typing "Eggs" and pressing a button does not add it to the list.']);
  const fixedDates = card({ ...plannerRaw, root: { kind: "stack", children: [{ kind: "input", label: "Start", bind: "start", inputType: "date" }, { kind: "text", text: "Day 1: 2026-11-02" }] } });
  assert.match(gradeToolShape(fixedDates, check(1)).join(" "), /does not show 2026-11-03.*Changing the start date changes nothing/u);
  const flatTip = card({ ...billRaw, root: { kind: "slider", label: "Tip %", bind: "tip", min: 0, max: 30 } });
  assert.match(gradeToolShape(flatTip, check(2)).join(" "), /does not show 20.7, 36.8, 13.8/u);
  const short = card({ ...workoutRaw, root: { kind: "timer", label: "Intervals", mode: "interval", work: 30, rest: 20, rounds: 8 } });
  assert.deepEqual(gradeToolShape(short, check(3)), ["The timer's work is 30, not 40."]);
});

test("invalid programs are refused with their field path; unknown components and functions name the alternatives", () => {
  const refusal = (root: unknown, extra: Record<string, unknown> = {}) => parse({ ...shoppingRaw, ...extra, root }).errors.join(" ");
  assert.match(refusal({ kind: "map" }), /at root\.kind: unknown component "map"; use one of stack, row, grid/u);
  assert.match(refusal({ kind: "stack", children: [{ kind: "text", text: ["eval", "x"] }] }), /root\.children\.0\.text: unknown function "eval"/u);
  assert.match(refusal({ kind: "text", text: "$missing" }), /\$missing names no state variable \(declared: items, draft\)/u);
  assert.match(refusal({ kind: "text", text: "$item.text" }), /\$item is only available inside a list or table row/u);
  assert.match(refusal({ kind: "toggle", label: "On", bind: "draft" }), /toggle binds a boolean variable, but draft is text/u);
  assert.match(refusal({ kind: "text", text: "x", onClick: "alert(1)" }), /unexpected "onClick" on text/u);
  assert.match(refusal({ kind: "button", label: "Go", actions: [{ fetch: "https://example.com" }] }), /root\.actions\.0: an action is set, reset, copy or followUp/u);
  assert.match(refusal({ kind: "text", text: ["add", 1] }), /add takes 2 arguments/u);
  let deep: unknown = { kind: "text", text: "x" };
  for (let level = 0; level < 11; level++) deep = { kind: "stack", children: [deep] };
  // The fallback shortens a long path; the tool error and the schema keep the whole message.
  const deepIssue = toolComponentSchema.safeParse({ ...shoppingRaw, root: deep });
  assert.ok(!deepIssue.success && deepIssue.error.issues[0]!.message === "components nest at most 10 deep");
  const many = { kind: "stack", children: Array.from({ length: 24 }, () => ({ kind: "stack", children: Array.from({ length: 6 }, () => ({ kind: "divider" })) })) };
  assert.match(refusal(many), /a tool has at most 120 components/u);
  assert.match(refusal({ kind: "divider" }, { state: [{ name: "item", value: 1 }] }), /item and index are reserved/u);
  assert.match(refusal({ kind: "divider" }, { state: [{ name: "a", value: 1 }, { name: "a", value: 2 }] }), /a is declared twice/u);
  assert.match(refusal({ kind: "timer", label: "T", mode: "countdown" }), /timer needs seconds/u);
  assert.match(refusal({ kind: "list", bind: "items", items: "$items", text: "$item.text" }), /exactly one of bind/u);
  assert.match(parse({ ...shoppingRaw, html: "<b>x</b>" }).errors.join(" "), /unexpected "html"/u);
});

test("the function library: lists, text, dates and numbers, seeded randomness and strict limits", () => {
  const items = [{ text: "Milk", done: true, price: 2 }, { text: "Bread", done: false, price: 3.5 }];
  assert.deepEqual(ev(["append", "$items", ["record", "text", "Eggs", "done", false]], { items }), [...items, { text: "Eggs", done: false }]);
  assert.deepEqual(ev(["remove", "$items", 0], { items }), [items[1]]);
  assert.deepEqual(ev(["toggle", "$items", 1, "done"], { items }), [items[0], { ...items[1], done: true }]);
  assert.equal(ev(["count", "$items", "done"], { items }), 1);
  assert.equal(ev(["sum", "$items", "price"], { items }), 5.5);
  assert.equal(ev(["join", "$items", ", ", "text"], { items }), "Milk, Bread");
  assert.deepEqual(ev(["pluck", ["sort", "$items", "price", "desc"], "text"], { items }), ["Bread", "Milk"]);
  assert.deepEqual(ev(["group", ["list", ["record", "k", "a"], ["record", "k", "b"], ["record", "k", "a"]], "k"]), [{ key: "a", count: 2 }, { key: "b", count: 1 }]);
  assert.equal(ev(["addDays", "2026-12-30", 3]), "2027-01-02");
  assert.equal(ev(["addMonths", "2026-01-31", 1]), "2026-02-28");
  assert.equal(ev(["daysBetween", "2026-11-02", "2026-11-05"]), 3);
  assert.equal(ev(["weekday", "2026-11-02"]), "Monday");
  assert.equal(ev(["formatDate", "2026-11-05"]), "Thu 5 Nov 2026");
  assert.equal(ev(["addDays", "2026-02-30", 1]), undefined, "an impossible date is unavailable");
  assert.equal(ev(["format", ["payment", 20000, 6, 60], 2]), "386.66");
  assert.equal(ev(["payment", 1200, 0, 12]), 100);
  assert.equal(ev(["currency", 1234.5, "EUR"]), "€1,234.50");
  assert.equal(ev(["plural", 1, "item", "items"]), "item");
  assert.equal(ev(["concat", "Total: ", ["round", 2.345, 2]]), "Total: 2.35");
  assert.equal(ev(["text", "$5"]), "$5");
  assert.equal(ev(["div", 1, 0]), undefined);
  // Seeded: the same card always gives the same values; a different salt or seed changes them.
  const shuffled = ev(["shuffle", ["range", 10], 1]);
  assert.deepEqual(ev(["shuffle", ["range", 10], 1]), shuffled);
  assert.notDeepEqual(ev(["shuffle", ["range", 10], 2]), shuffled);
  assert.deepEqual([...(shuffled as number[])].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(evaluateToolExpression(["random", 1], { values: {}, seed: 1 }), evaluateToolExpression(["random", 1], { values: {}, seed: 1 }));
  assert.notEqual(evaluateToolExpression(["random", 1], { values: {}, seed: 1 }), evaluateToolExpression(["random", 1], { values: {}, seed: 2 }));
  // Limits: 200 items, 2,000 characters, the step budget and missing fields give unavailable.
  assert.equal(ev(["range", 201]), undefined);
  assert.equal(ev(["append", ["range", 200], 1]), undefined);
  assert.equal(ev(["concat", "x".repeat(1_500), "y".repeat(600)]), undefined);
  assert.equal(evaluateToolExpression(["sum", ["range", 200]], scope, { remaining: 50 }), undefined);
  assert.equal(ev(["get", ["record", "a", 1], "b"]), undefined);
  assert.equal(ev(["get", ["record", "a", 1], "__proto__"]), undefined);
});

test("button actions run all-or-nothing; copy and follow-up are effects, never sends", () => {
  const shopping = card(shoppingRaw);
  const values = { ...toolDefaults(shopping), draft: " Eggs " };
  const add = runToolActions(shopping, values, [{ set: "items", to: ["append", "$items", ["record", "text", ["trim", "$draft"], "done", false]] }, { set: "draft", to: "" }]);
  assert.ok(add.ok);
  assert.equal((add.values.items as unknown[]).length, 4);
  assert.equal(add.values.draft, "");
  const wrongType = runToolActions(shopping, values, [{ set: "draft", to: "" }, { set: "items", to: 3 }]);
  assert.deepEqual(wrongType, { ok: false, reason: "That action could not run with these values." });
  const effects = runToolActions(shopping, values, [{ copy: ["join", "$items", "\n", "text"] }, { followUp: ["concat", "Suggest recipes using ", ["join", "$items", ", ", "text"]] }]);
  assert.ok(effects.ok);
  assert.deepEqual(effects.effects, [{ copy: "Milk\nBread\nApples" }, { followUp: "Suggest recipes using Milk, Bread, Apples" }]);
  assert.equal(runToolActions(shopping, values, [{ followUp: "https://example.com" }]).ok, false, "a follow-up starts with a letter or digit and has no links");
  // Stored state is re-validated against the declared kinds.
  assert.deepEqual(toolValues(shopping, { items: "not a list", draft: "kept", extra: 1 }), { items: toolDefaults(shopping).items, draft: "kept" });
});

test("timer views count down, alternate interval phases and finish", () => {
  const interval = { mode: "interval" as const, work: 40, rest: 20, rounds: 8 };
  assert.deepEqual(toolTimerView(interval, 0), { remainingMs: 40_000, elapsedMs: 0, done: false, phase: "Work", round: 1, rounds: 8 });
  assert.deepEqual(toolTimerView(interval, 45_000), { remainingMs: 15_000, elapsedMs: 45_000, done: false, phase: "Rest", round: 1, rounds: 8 });
  assert.equal(toolTimerView(interval, 60_000).round, 2);
  assert.equal(toolTimerView(interval, 8 * 40_000 + 7 * 20_000).done, true);
  assert.equal(toolTimerView({ mode: "countdown", seconds: 90 }, 30_500).remainingMs, 59_500);
  assert.equal(formatToolDuration(59_500), "1:00");
  assert.equal(formatToolDuration(3_725_000), "1:02:05");
});

test("the AnswerCard schema accepts every tool card, including the guidance example", () => {
  const example = INTERACTIVE_ANSWERS_TEXT.split("\n").find((line) => line.startsWith('- Example: {"id":"pack"'))!;
  const pack = JSON.parse(example.slice("- Example: ".length));
  assert.deepEqual(parse(pack).errors, []);
  for (const record of [...raw, pack]) {
    assert.ok(answerCardFromToolInput({ card: record }));
    assert.ok(JSON.stringify(ANSWER_CARD_TOOL_INPUT_SCHEMA).includes('"toolComponent"'));
  }
});

// ---- renderer ---------------------------------------------------------------------------------

function recordingPlatform() {
  const copies: string[] = [];
  const platform = new Proxy({}, {
    get(_target, key) {
      if (key !== "writeClipboardText") return undefined;
      return async (text: string) => { copies.push(text); };
    },
  }) as IPlatformService;
  return { platform, copies };
}

const settle = (ms = 0) => act(async () => await new Promise((resolve) => setTimeout(resolve, ms)));
function setValue(element: Element, value: string) {
  const view = testDom.window;
  Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new view.Event("input", { bubbles: true }));
}
const button = (container: HTMLElement, text: string) => {
  const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text);
  assert.ok(found, text);
  return found;
};
const byLabel = (container: HTMLElement, text: string) => {
  const label = [...container.querySelectorAll("label")].find((entry) => entry.textContent === text);
  assert.ok(label, text);
  return container.ownerDocument.getElementById(label.htmlFor)!;
};

test("the shopping list adds, ticks, removes, celebrates and copies through the platform only; state survives a remount", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const { platform, copies } = recordingPlatform();
  const fetches: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: unknown[]) => { fetches.push(args); throw new Error("no network"); }) as typeof fetch;
  testDom.window.document.documentElement.setAttribute("data-reduce-motion", "reduce");
  const view = (mounted: boolean) => (
    <PlatformProvider platform={platform}>
      <InteractiveAnswerStateProvider scopeKey="workspace:task">
        {mounted ? <InteractiveAnswerBlock source={lines[0]!} streaming={false} scopeKey="workspace:task:answer" /> : null}
      </InteractiveAnswerStateProvider>
    </PlatformProvider>
  );
  try {
    await act(async () => root.render(view(true)));
    const items = () => [...container.querySelectorAll("[data-answer-tool-item]")].map((entry) => entry.getAttribute("data-answer-tool-item"));
    const left = () => container.querySelector('[data-answer-tool-metric="Left to buy"]')!.textContent;
    assert.deepEqual(items(), ["Milk", "Bread", "Apples"]);
    assert.equal(left(), "3");
    await act(async () => setValue(byLabel(container, "New item"), "Eggs"));
    await act(async () => button(container, "Add item").click());
    assert.deepEqual(items(), ["Milk", "Bread", "Apples", "Eggs"]);
    assert.equal((byLabel(container, "New item") as HTMLInputElement).value, "", "the draft is cleared by the same click");
    await act(async () => (container.querySelector('[aria-label="Remove Bread"]') as HTMLButtonElement).click());
    assert.deepEqual(items(), ["Milk", "Apples", "Eggs"]);
    for (const name of ["Milk", "Apples", "Eggs"]) await act(async () => byLabel(container, name).click());
    assert.equal(left(), "0");
    const celebration = container.querySelector("[data-answer-celebrate]")!;
    assert.equal(celebration.getAttribute("data-answer-celebrate"), "static", "reduced motion shows a static badge");
    assert.equal(container.querySelector("[data-answer-confetti]"), null);
    assert.match(celebration.textContent ?? "", /Everything is in the basket/u);
    await act(async () => button(container, "Copy list").click());
    await settle();
    assert.deepEqual(copies, ["Milk\nApples\nEggs"]);
    // Virtualization unmounts and remounts the row; the interaction owner keeps the values.
    await act(async () => root.render(view(false)));
    await act(async () => root.render(view(true)));
    assert.deepEqual(items(), ["Milk", "Apples", "Eggs"]);
    await act(async () => button(container, "Reset tool").click());
    assert.deepEqual(items(), ["Milk", "Bread", "Apples"]);
    assert.deepEqual(fetches, []);
  } finally {
    globalThis.fetch = originalFetch;
    testDom.window.document.documentElement.removeAttribute("data-reduce-motion");
    await act(async () => root.unmount());
  }
});

test("the planner follows its date input and the bill split follows its tip", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={`${lines[1]}\n${lines[2]}`} streaming={false} scopeKey="w:t:a" />));
    const cells = () => [...container.querySelectorAll("td")].map((cell) => cell.textContent);
    assert.deepEqual(cells().slice(0, 3), ["Day 1", "Mon 2 Nov 2026", "Arrival"]);
    await act(async () => setValue(byLabel(container, "Start date"), "2026-12-30"));
    assert.deepEqual(cells().slice(3, 5), ["Day 2", "Thu 31 Dec 2026"]);
    assert.equal(cells()[7], "Fri 1 Jan 2027");
    assert.ok(cells().includes("20.70") && cells().includes("36.80") && cells().includes("13.80"));
    await act(async () => setValue(byLabel(container, "Tip %"), "20"));
    assert.ok(cells().includes("21.60"), cells().join(","));
    assert.equal(container.querySelector('[data-answer-tool-metric="Total with tip"]')!.textContent, "74.40");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a timer starts, pauses, resets and finishes once with onDone; motion plays confetti", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  const animations: unknown[] = [];
  const proto = testDom.window.HTMLElement.prototype as unknown as { animate?: (...args: unknown[]) => unknown };
  const originalAnimate = proto.animate;
  proto.animate = function (...args: unknown[]) {
    animations.push(args);
    return { cancel() {} };
  };
  const countdown = JSON.stringify({ ...workoutRaw, root: { kind: "stack", children: [{ kind: "timer", label: "Steep", mode: "countdown", seconds: 3, onDone: [{ set: "finished", to: true }] }, { kind: "celebrate", when: "$finished", message: "Tea is ready." }] } });
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={countdown} streaming={false} scopeKey="w:t:timer" />));
    const value = () => container.querySelector("[data-answer-timer-value]")!.textContent;
    const status = () => container.querySelector('[data-answer-timer] [role="status"]')!.textContent;
    assert.equal(value(), "0:03");
    assert.equal(container.querySelector('[role="timer"]')!.getAttribute("aria-live"), "off", "ticks are not announced");
    await act(async () => button(container, "Start").click());
    assert.equal(status(), "Steep: started.");
    now += 1_200;
    await settle(300);
    assert.equal(value(), "0:02");
    await act(async () => button(container, "Pause").click());
    now += 10_000;
    await settle(300);
    assert.equal(value(), "0:02", "a paused timer does not count");
    await act(async () => button(container, "Resume").click());
    now += 2_000;
    await settle(300);
    assert.equal(value(), "Done");
    assert.equal(status(), "Steep: done.");
    assert.match(container.querySelector("[data-answer-celebrate]")!.textContent ?? "", /Tea is ready/u);
    assert.equal(container.querySelector("[data-answer-celebrate]")!.getAttribute("data-answer-celebrate"), "motion");
    assert.ok(container.querySelector("[data-answer-confetti]"), "the confetti layer is drawn");
    assert.ok(animations.length > 0 && animations.length <= 24, `a bounded confetti burst plays (${animations.length})`);
    await act(async () => button(container, "Reset").click());
    assert.equal(value(), "0:03");
  } finally {
    Date.now = realNow;
    proto.animate = originalAnimate;
    await act(async () => root.unmount());
  }
});
