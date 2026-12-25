// The `tool` answer card calling a plugin-declared function (specs/plugin-answer-functions.md,
// "Answer-tool path"; specs/answer-tools.md). Run with:
// pnpm exec tsx --test packages/shared/test/answerToolPluginFunction.row1955.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateToolExpression,
  runToolActions,
  toolComponentSchema,
  toolScope,
  toolValues,
} from "../src/answer-cards/tool-model.js";
import {
  pluginAnswerFunctionResolver,
  type PluginAnswerFunction,
} from "../src/plugin-answer-functions.js";

const discount: PluginAnswerFunction = {
  name: "discounted_total",
  description: "Total after a percentage discount.",
  arguments: [
    { name: "total", type: "number" },
    { name: "percent", type: "number" },
  ],
  returns: "number",
  body: ["mul", "$total", ["sub", 1, ["div", "$percent", 100]]],
};

const card = {
  id: "discount-card",
  type: "tool",
  title: "Discount",
  state: [{ name: "total", value: 200 }],
  root: {
    kind: "stack",
    children: [
      { kind: "text", text: ["plugin", "calc@market::discounted_total", "$total", 10] },
      {
        kind: "button",
        label: "Use the discounted total",
        actions: [{ set: "total", to: ["plugin", "calc@market::discounted_total", "$total", 25] }],
      },
    ],
  },
} as const;

test("a tool card parses a plugin call and renders it with the enabled table", () => {
  const parsed = toolComponentSchema.parse(card);
  const values = toolValues(parsed, undefined);
  const functions = pluginAnswerFunctionResolver([{ pluginId: "calc@market", functions: [discount] }]);
  assert.equal(evaluateToolExpression(["plugin", "calc@market::discounted_total", "$total", 10], toolScope(parsed, values, undefined, undefined, functions)), 180);
  assert.equal(evaluateToolExpression(parsed.root.children[0]!.text, toolScope(parsed, values, undefined, undefined, functions)), 180);
});

test("without the table (plugin disabled or absent) the same card is unavailable, not an error", () => {
  const parsed = toolComponentSchema.parse(card);
  const values = toolValues(parsed, undefined);
  assert.equal(evaluateToolExpression(parsed.root.children[0]!.text, toolScope(parsed, values)), undefined);
  const disabled = pluginAnswerFunctionResolver([]);
  assert.equal(evaluateToolExpression(parsed.root.children[0]!.text, toolScope(parsed, values, undefined, undefined, disabled)), undefined);
});

test("an action can store a plugin result, checked against the state type", () => {
  const parsed = toolComponentSchema.parse(card);
  const values = toolValues(parsed, undefined);
  const functions = pluginAnswerFunctionResolver([{ pluginId: "calc@market", functions: [discount] }]);
  const outcome = runToolActions(parsed, values, parsed.root.children[1]!.actions!, functions);
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.values.total, 150);
});

test("the parser refuses a non-literal reference, too many arguments and a nested plugin call in a declaration", () => {
  const dynamic = structuredClone(card) as { root: { children: Array<{ text?: unknown }> } };
  dynamic.root.children[0]!.text = ["plugin", ["concat", "calc", "::discounted_total"], "$total", 10];
  assert.equal(toolComponentSchema.safeParse(dynamic).success, false);

  const tooMany = structuredClone(card) as { root: { children: Array<{ text?: unknown }> } };
  tooMany.root.children[0]!.text = ["plugin", "calc@market::discounted_total", 1, 2, 3, 4, 5];
  assert.equal(toolComponentSchema.safeParse(tooMany).success, false);

  const nested = {
    name: "nested",
    description: "Calls another plugin.",
    arguments: [],
    returns: "number",
    body: ["add", 1, ["plugin", "x::y"]],
  };
  const table = pluginAnswerFunctionResolver([{ pluginId: "x", functions: [nested as PluginAnswerFunction] }]);
  assert.equal(table("x::nested", []), undefined);
});
