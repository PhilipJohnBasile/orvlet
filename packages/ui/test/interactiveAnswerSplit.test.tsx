// Row 1470 (specs/intelligent-answers.md, "Bill splits with guest and item lists", and the guest
// scaling case of "Forms, checklists and explicit local actions").
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerSplit.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import { answerFormResult, answerFormValues, type FormComponent } from "../src/visualization/interactiveAnswerFormModel.js";
import {
  allocateCents,
  answerSplitResult,
  answerSplitState,
  answerSplitText,
  splitDefaultState,
  type SplitComponent,
  type SplitState,
} from "../src/visualization/interactiveAnswerSplitModel.js";
import { parseSplitAmount } from "../src/visualization/InteractiveAnswerSplit.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";

const source = readFileSync(new URL("../../../tests/fixtures/interactive-answer-split.jsonl", import.meta.url), "utf8").trim();
const raw = JSON.parse(source) as Record<string, unknown> & { items: Array<Record<string, unknown>>; people: Array<Record<string, unknown>> };
const bill = parseInteractiveAnswer(source).components[0] as SplitComponent;
const sharesOf = (state: SplitState) => answerSplitResult(state).shares.map((share) => share.shareCents);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

test("split records validate people, items, shares, tax and tip; unexpected keys and bad references fail closed", () => {
  assert.equal(bill.type, "split");
  const cases: Array<[unknown, RegExp]> = [
    [{ ...raw, submit: "https://pay.example.com" }, /unexpected "submit"/u],
    [{ ...raw, people: [] }, /at people/u],
    [{ ...raw, people: [...raw.people, raw.people[0]] }, /Duplicate person ID/u],
    [{ ...raw, items: [{ ...raw.items[1], shares: ["zoe"] }] }, /Shares name existing, distinct people/u],
    [{ ...raw, items: [{ ...raw.items[1], shares: ["ana", "ana"] }] }, /Shares name existing, distinct people/u],
    [{ ...raw, items: [{ ...raw.items[1], id: "ana" }] }, /Duplicate item ID/u],
    [{ ...raw, items: [{ ...raw.items[1], price: -1 }] }, /items.0.price/u],
    [{ ...raw, items: [{ ...raw.items[1], price: "12" }] }, /items.0.price/u],
    [{ ...raw, tip: { mode: "percent", value: 101 } }, /Percent is at most 100/u],
    [{ ...raw, tax: { mode: "share", value: 1 } }, /tax.mode/u],
    [{ ...raw, people: Array.from({ length: 21 }, (_, i) => ({ id: `p${i}`, name: `P${i}` })) }, /at people/u],
  ];
  for (const [record, error] of cases) {
    const parsed = parseInteractiveAnswer(JSON.stringify(record));
    assert.equal(parsed.components.length, 0, JSON.stringify(record).slice(0, 120));
    assert.match(parsed.errors[0]!, error);
  }
});

test("the recorded bill: 20% tip on 99.00 with 8.78 tax totals exactly 127.58, and the five shares add up to it", () => {
  const state = { ...splitDefaultState(bill), tip: { mode: "percent" as const, value: 20 } };
  const result = answerSplitResult(state);
  assert.equal(result.itemsCents, 9_900);
  assert.equal(result.taxCents, 878);
  assert.equal(result.tipCents, 1_980);
  assert.equal(result.totalCents, 12_758);
  assert.deepEqual(result.shares.map((share) => share.itemsCents), [1_880, 1_880, 2_080, 2_180, 1_880]);
  assert.deepEqual(sharesOf(state), [2_423, 2_423, 2_680, 2_809, 2_423]);
  assert.equal(sum(sharesOf(state)), result.totalCents);
  assert.equal(
    answerSplitText(bill, state),
    "Dinner bill\nItems: $99.00\nTax: $8.78\nTip (20%): $19.80\nTotal: $127.58\n\n- Ana: $24.23\n- Ben: $24.23\n- Cleo: $26.80\n- Dev: $28.09\n- Eli: $24.23",
  );
});

test("amount and percent modes, zero and awkward totals always allocate whole cents that add up exactly", () => {
  const base = splitDefaultState(bill);
  const taxPercent = { ...base, tax: { mode: "percent" as const, value: 8.875 }, tip: { mode: "amount" as const, value: 10 } };
  const result = answerSplitResult(taxPercent);
  assert.equal(result.taxCents, Math.round(9_900 * 8.875 / 100));
  assert.equal(result.tipCents, 1_000);
  assert.equal(sum(sharesOf(taxPercent)), result.totalCents);

  const zero = { ...base, items: base.items.map((item) => ({ ...item, price: 0 })), tax: { mode: "amount" as const, value: 0 }, tip: { mode: "percent" as const, value: 0 } };
  assert.deepEqual(sharesOf(zero), [0, 0, 0, 0, 0]);
  assert.equal(answerSplitResult(zero).totalCents, 0);
  const zeroFoodWithTip = { ...zero, tip: { mode: "amount" as const, value: 10 } };
  assert.deepEqual(sharesOf(zeroFoodWithTip), [200, 200, 200, 200, 200], "with no items, a fixed tip is split evenly");
  const noItems = { ...base, items: [], tax: { mode: "amount" as const, value: 1 } };
  assert.deepEqual(sharesOf(noItems), [20, 20, 20, 20, 20]);

  const thirds = { ...base, people: base.people.slice(0, 3), items: [{ id: "x", label: "X", price: 10, shares: ["ana", "ben", "cleo"] }], tax: { mode: "amount" as const, value: 0 }, tip: { mode: "percent" as const, value: 0 } };
  assert.deepEqual(sharesOf(thirds), [334, 333, 333]);
  assert.deepEqual(allocateCents(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocateCents(7, [0, 0]), [4, 3]);
  assert.deepEqual(allocateCents(0, []), []);
  for (const total of [1, 99, 12_758, 99_999_999])
    assert.equal(sum(allocateCents(total, [3, 7, 11, 0, 5])), total, String(total));

  const unassigned = { ...base, items: [{ ...base.items[0]!, shares: [] }] };
  assert.deepEqual(answerSplitResult(unassigned).unassigned, ["Shared starter"]);
  assert.equal(sum(sharesOf(unassigned)), answerSplitResult(unassigned).totalCents);

  assert.equal(parseSplitAmount("8.78", 1_000_000), 8.78);
  assert.equal(parseSplitAmount(" 20 ", 100), 20);
  for (const bad of ["", "-1", "1.234", "abc", "1e3", "101", "NaN", "Infinity", "1,000"])
    assert.equal(parseSplitAmount(bad, 100), null, bad);
});

test("stored state is re-validated: removed guests leave no stale shares, and malformed entries fall back", () => {
  const base = splitDefaultState(bill);
  const removed = answerSplitState(bill, { ...base, people: base.people.filter((person) => person.id !== "dev") });
  assert.ok(removed.items.every((item) => !item.shares.includes("dev")), "no allocation names the removed guest");
  assert.deepEqual(removed.items.find((item) => item.id === "fish")!.shares, []);
  assert.equal(sum(sharesOf(removed)), answerSplitResult(removed).totalCents);
  assert.equal(answerSplitResult(removed).shares.length, 4);

  const hostile = answerSplitState(bill, {
    people: [{ id: "ana", name: "Ana\nline" }, { id: "ana", name: "Dup" }, { id: "1bad", name: "X" }, { id: "zed", name: 4 }],
    items: [
      { id: "a", label: "A", price: -5, shares: ["ana"] },
      { id: "b", label: "B", price: 1e9, shares: ["ana"] },
      { id: "c", label: "C", price: 2.345, shares: ["ana", "ghost", "ana"] },
      { id: "ana", label: "Clash", price: 1, shares: [] },
    ],
    tax: { mode: "percent", value: 500 },
    tip: { mode: "bribe", value: 5 },
    next: -3,
  });
  assert.deepEqual(hostile.people, [{ id: "ana", name: "Ana line" }]);
  assert.deepEqual(hostile.items, [{ id: "c", label: "C", price: 2.35, shares: ["ana"] }]);
  assert.deepEqual(hostile.tax, base.tax);
  assert.deepEqual(hostile.tip, base.tip);
  assert.equal(hostile.next, 1);
  assert.deepEqual(answerSplitState(bill, { people: [] }), base, "a split always keeps at least one guest");
});

test("the recorded roast case: guests 5 to 6 scales lamb 2.0 to 2.4 kg and potatoes 1500 to 1800 g, with whole items rounded up", () => {
  const roast = parseInteractiveAnswer(JSON.stringify({
    id: "roast", type: "form", title: "Sunday roast",
    fields: [{ id: "guests", kind: "range", label: "Guests", value: 5, min: 1, max: 12, step: 1 }],
    outputs: [
      { label: "Lamb", expression: ["mul", "guests", 0.4], suffix: " kg", precision: 1 },
      { label: "Potatoes", expression: ["mul", "guests", 300], suffix: " g", precision: 0 },
      { label: "Yorkshire puddings", expression: ["ceil", ["mul", "guests", 1.5]], precision: 0 },
    ],
  })).components[0] as FormComponent;
  const at = (guests: number) => answerFormResult(roast, answerFormValues(roast, { guests })).map((line) => line.value);
  assert.deepEqual(at(5), ["2.0 kg", "1,500 g", "8"]);
  assert.deepEqual(at(6), ["2.4 kg", "1,800 g", "9"]);
  assert.deepEqual(at(7), ["2.8 kg", "2,100 g", "11"]);
});

function recordingPlatform(write: (text: string) => Promise<void> = async () => {}) {
  const accessed: string[] = [];
  const copies: string[] = [];
  const platform = new Proxy({}, {
    get(_target, key) {
      if (typeof key === "symbol") return undefined;
      accessed.push(key);
      if (key !== "writeClipboardText") return undefined;
      return async (text: string) => {
        copies.push(text);
        await write(text);
      };
    },
  }) as IPlatformService;
  return { platform, accessed, copies };
}
const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
function setInput(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype = element instanceof testDom.window.HTMLSelectElement ? testDom.window.HTMLSelectElement.prototype : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event(element instanceof testDom.window.HTMLSelectElement ? "change" : "input", { bubbles: true }));
}
const button = (container: HTMLElement, label: string) => {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (entry) => entry.textContent === label || entry.getAttribute("aria-label") === label,
  );
  assert.ok(found, label);
  return found;
};
const shares = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-split-share]")].map((entry) => entry.textContent);
const total = (container: HTMLElement) => container.querySelector('[data-split-total="Total"]')!.textContent;

test("the card edits guests, items, allocations, tax and tip locally; invalid amounts block the result and copy; copy is explicit", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const recorder = recordingPlatform();
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw new Error("Unexpected request");
  };
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={recorder.platform}>
          <InteractiveAnswerStateProvider scopeKey="w:t">
            <InteractiveAnswerBlock source={source} streaming={false} scopeKey="w:t:r" />
          </InteractiveAnswerStateProvider>
        </PlatformProvider>,
      ),
    );
    assert.equal(container.querySelector("form"), null, "no form element, so Enter never submits");
    assert.equal(total(container), "$125.60", "18% default tip: 99.00 + 8.78 + 17.82");
    await act(async () => button(container, "20%").click());
    assert.equal(total(container), "$127.58");
    assert.deepEqual(shares(container), ["Ana$24.23", "Ben$24.23", "Cleo$26.80", "Dev$28.09", "Eli$24.23"]);
    assert.equal(button(container, "20%").getAttribute("aria-pressed"), "true");
    assert.deepEqual(recorder.copies, [], "nothing is copied on change");

    await act(async () => button(container, "Copy split").click());
    await settle();
    assert.deepEqual(recorder.copies, [answerSplitText(bill, { ...splitDefaultState(bill), tip: { mode: "percent", value: 20 } })]);
    assert.equal(container.querySelector("[data-answer-copy-status]")!.textContent, "Copied.");

    // Add a guest, give them the starter, and check the starter is now split six ways.
    await act(async () => button(container, "Add guest").click());
    const names = container.querySelectorAll<HTMLInputElement>('[data-split-person] input');
    assert.equal(names.length, 6);
    await act(async () => setInput(names[5]!, "Fay"));
    const fayStarter = container.querySelector<HTMLButtonElement>('[data-split-item="starter"] [role="group"] div:nth-child(6) button')!;
    await act(async () => fayStarter.click());
    assert.equal(total(container), "$127.58", "a new guest changes shares, not the total");
    const six = shares(container);
    assert.equal(six.length, 6);
    assert.equal(sum(six.map((text) => Math.round(Number(text!.replace(/^\D+/u, "")) * 100))), 12_758);

    // Remove Dev: the fish becomes nobody's and is split evenly, and no allocation names Dev.
    await act(async () => button(container, "Remove Dev").click());
    assert.equal(container.querySelectorAll("[data-split-person]").length, 5);
    assert.match(container.querySelector("[data-split-unassigned]")!.textContent!, /Grilled fish/u);
    assert.equal(total(container), "$127.58");

    // Add an item with a price, then remove it.
    await act(async () => button(container, "Add item").click());
    const priceInputs = container.querySelectorAll<HTMLInputElement>('[data-split-item] input[inputmode="decimal"]');
    await act(async () => setInput(priceInputs[priceInputs.length - 1]!, "10"));
    assert.equal(total(container), "$139.58", "items 109.00 + tax 8.78 + 20% tip 21.80");
    await act(async () => setInput(priceInputs[priceInputs.length - 1]!, "1.234"));
    assert.ok(container.querySelector("[data-split-invalid]"), "an invalid price hides the result");
    assert.equal(button(container, "Copy split").disabled, true);
    await act(async () => button(container, "Remove Item 7").click());
    assert.equal(container.querySelector("[data-split-invalid]"), null, "removing the item drops its draft");
    assert.equal(total(container), "$127.58");

    // Tax as a percent; switching mode starts from zero.
    const taxMode = container.querySelector('[data-slot="select-trigger"][aria-label="Tax as"]') as HTMLElement;
    assert.ok(taxMode, "tax mode select trigger present");
    await act(async () => taxMode.click());
    const percentItem = [...testDom.window.document.body.querySelectorAll('[data-slot="select-item"]')].find((entry) => entry.textContent === "Percent");
    assert.ok(percentItem, "Percent item present");
    await act(async () => (percentItem as HTMLElement).click());
    assert.equal(container.querySelector('[data-split-total="Tax"]')!.textContent, "$0.00");
    const taxInput = container.querySelector<HTMLInputElement>('[role="group"][aria-label="Tax"] input')!;
    await act(async () => setInput(taxInput, "10"));
    assert.equal(container.querySelector('[data-split-total="Tax"]')!.textContent, "$9.90");
    await act(async () => setInput(taxInput, "150"));
    assert.ok(container.querySelector("[data-split-invalid]"), "a percent over 100 is invalid");

    await act(async () => button(container, "Reset split").click());
    assert.equal(container.querySelectorAll("[data-split-person]").length, 5);
    assert.equal(total(container), "$125.60");
    assert.deepEqual([...new Set(recorder.accessed)], ["writeClipboardText"], "no other platform operation");
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => root.unmount());
  }
});

test("split edits survive completion, collapse and history remount, and are isolated by scope", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = async (scope: string, options: { streaming?: boolean; collapsed?: boolean; remount?: string } = {}) =>
    act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey={scope}>
          <InteractiveAnswerBlock key={options.remount ?? "live"} source={source} scopeKey={`${scope}:row`}
            streaming={options.streaming ?? true} collapsedByDefault={options.collapsed ?? false} />
        </InteractiveAnswerStateProvider>,
      ),
    );
  try {
    await render("remote-a:w:t");
    await act(async () => button(container, "20%").click());
    await act(async () => button(container, "Remove Eli").click());
    await render("remote-a:w:t", { streaming: false });
    await render("remote-a:w:t", { collapsed: true });
    assert.equal(container.querySelector("[data-split-person]"), null);
    await render("remote-a:w:t", { streaming: false, remount: "history" });
    assert.equal(container.querySelectorAll("[data-split-person]").length, 4);
    assert.equal(total(container), "$127.58");
    await render("remote-b:w:t", { streaming: false });
    assert.equal(container.querySelectorAll("[data-split-person]").length, 5);
    assert.equal(total(container), "$125.60");
  } finally {
    await act(async () => root.unmount());
  }
});

test("Full guidance documents split with a parsed example", () => {
  const full = promptTemplateDefault("desktop_context");
  const examples = [...full.matchAll(/Example: (\{.*\})$/gmu)].map((match) => parseInteractiveAnswer(match[1]!));
  for (const parsed of examples) assert.deepEqual(parsed.errors, []);
  assert.ok(examples.some((parsed) => parsed.components[0]?.type === "split"));
});
