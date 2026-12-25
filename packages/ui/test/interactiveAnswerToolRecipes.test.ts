// The AnswerCard tool description's recipes (specs/answer-tools.md, "Model guidance and the
// AnswerCard tool"): each compact recipe is a card the production parser accepts and the tools
// qualification scorer passes, so the guidance a model copies is known-good.
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerToolRecipes.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { ANSWER_CARD_TOOL_DESCRIPTION } from "@orvlet/shared/answer-card-tool";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import { gradeToolShape, type ToolShapeCheck } from "../src/visualization/interactiveAnswerToolsQualification.js";
import type { ToolCard } from "../src/visualization/interactiveAnswerToolModel.js";

const SHOPPING = {
  id: "shopping",
  type: "tool",
  title: "Shopping list",
  state: [
    { name: "items", value: [{ text: "milk", done: false }, { text: "bread", done: false }, { text: "apples", done: false }] },
    { name: "draft", value: "" },
  ],
  root: {
    kind: "stack",
    children: [
      { kind: "input", label: "New item", bind: "draft" },
      {
        kind: "button",
        label: "Add",
        actions: [{ set: "items", to: ["append", "$items", ["record", "text", "$draft", "done", false]] }, { set: "draft", to: "" }],
      },
      { kind: "list", bind: "items", text: "$item.text", check: "done", removable: true },
      { kind: "metric", label: "Left to buy", value: ["sub", ["len", "$items"], ["count", "$items", "done"]] },
    ],
  },
};
const PLANNER = {
  id: "planner",
  type: "tool",
  title: "Four-day trip",
  state: [{ name: "start", value: "2026-11-02" }],
  root: {
    kind: "stack",
    children: [
      { kind: "input", label: "Start date", bind: "start", inputType: "date" },
      {
        kind: "table",
        rows: ["range", 4],
        columns: [
          { label: "Day", value: ["concat", "Day ", ["add", "$index", 1]] },
          { label: "Date", value: ["formatDate", ["addDays", "$start", "$index"]] },
          { label: "Plan", value: ["concat", "Activity ", ["add", "$index", 1]] },
        ],
      },
    ],
  },
};
const BILL = {
  id: "bill",
  type: "tool",
  title: "Bill split",
  state: [
    { name: "tip", value: 15 },
    { name: "orders", value: [{ name: "Ana", amount: 18 }, { name: "Ben", amount: 32 }, { name: "Cy", amount: 12 }] },
  ],
  root: {
    kind: "stack",
    children: [
      { kind: "input", label: "Tip %", bind: "tip", inputType: "number" },
      {
        kind: "table",
        rows: "$orders",
        columns: [
          { label: "Person", value: "$item.name" },
          { label: "Pays", value: ["format", ["mul", "$item.amount", ["add", 1, ["div", "$tip", 100]]], 2] },
        ],
      },
    ],
  },
};
const WORKOUT = {
  id: "workout",
  type: "tool",
  title: "Interval workout",
  state: [{ name: "finished", value: false }],
  root: {
    kind: "stack",
    children: [
      { kind: "timer", label: "Intervals", mode: "interval", work: 40, rest: 20, rounds: 8, onDone: [{ set: "finished", to: true }] },
      { kind: "celebrate", when: "$finished", message: "Workout complete." },
      { kind: "button", label: "Start over", actions: [{ reset: "all" }] },
    ],
  },
};
const RECIPES: ReadonlyArray<[string, unknown, ToolShapeCheck]> = [
  ["shopping list", SHOPPING, { shape: "shoppingList", item: "Eggs" }],
  ["day planner", PLANNER, { shape: "dayPlanner", start: "2026-11-02", dates: ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"] }],
  ["bill split", BILL, { shape: "amounts", amounts: [20.7, 36.8, 13.8], input: "tip" }],
  ["interval timer", WORKOUT, { shape: "timer", mode: "interval", work: 40, rest: 20, rounds: 8 }],
];

test("every recipe in the tool description parses and passes its qualification check", () => {
  for (const [name, record, check] of RECIPES) {
    const parsed = parseInteractiveAnswer(JSON.stringify(record));
    assert.deepEqual(parsed.errors, [], name);
    const card = parsed.components[0] as ToolCard;
    assert.equal(card.type, "tool", name);
    assert.deepEqual(gradeToolShape(card, check), [], name);
  }
});

test("the tool description states the reference rule and carries every recipe", () => {
  for (const fragment of [
    "Every state reference starts with $",
    '["append","$items",["record","text","$draft","done",false]]',
    '["formatDate",["addDays","$start","$index"]]',
    '["mul","$item.amount",["add",1,["div","$tip",100]]]',
    'mode:"interval",work:40,rest:20,rounds:8',
  ])
    assert.ok(ANSWER_CARD_TOOL_DESCRIPTION.includes(fragment), fragment);
});
