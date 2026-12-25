// Plugin answer-card functions (specs/plugin-answer-functions.md, row 1955).
// Run with: pnpm exec tsx --test packages/shared/test/pluginAnswerFunctions.row1955.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  callPluginAnswerFunction,
  pluginAnswerFunctionReference,
  pluginAnswerFunctionResolver,
  pluginAnswerFunctionText,
  readPluginAnswerFunctionTable,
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
  format: "currency",
  body: ["mul", "$total", ["sub", 1, ["div", "$percent", 100]]],
};

const label: PluginAnswerFunction = {
  name: "item_label",
  description: "A bounded label for one item.",
  arguments: [
    { name: "name", type: "text" },
    { name: "count", type: "number" },
  ],
  returns: "text",
  body: ["concat", "$name", " × ", "$count"],
};

test("a valid table is read as data and evaluated deterministically", () => {
  const table = readPluginAnswerFunctionTable([discount, label]);
  assert.deepEqual(table.problems, []);
  assert.deepEqual(table.functions.map((entry) => entry.name), ["discounted_total", "item_label"]);

  const priced = callPluginAnswerFunction(discount, [200, 10]);
  assert.equal(priced.ok, true);
  if (priced.ok) {
    assert.equal(priced.result.value, 180);
    assert.equal(priced.result.text, "180");
    assert.equal(pluginAnswerFunctionText(discount, 180), "180");
  }

  const labelled = callPluginAnswerFunction(label, ["Marker", 3]);
  assert.equal(labelled.ok, true);
  if (labelled.ok) assert.equal(labelled.result.value, "Marker × 3");
});

test("a percent result uses the declared format", () => {
  const entry: PluginAnswerFunction = {
    name: "share",
    description: "Part of the whole.",
    arguments: [{ name: "part", type: "number" }, { name: "whole", type: "number" }],
    returns: "number",
    format: "percent",
    body: ["div", "$part", "$whole"],
  };
  const result = callPluginAnswerFunction(entry, [1, 8]);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.result.text, "12.5%");
});

test("wrong argument types, missing arguments and result type mismatches are refused", () => {
  assert.deepEqual(callPluginAnswerFunction(discount, [200]), {
    ok: false,
    reason: "discounted_total takes 2 arguments.",
  });
  assert.deepEqual(callPluginAnswerFunction(discount, ["200", 10]), {
    ok: false,
    reason: "discounted_total expects a number for total.",
  });
  const broken: PluginAnswerFunction = { ...discount, returns: "text" };
  assert.deepEqual(callPluginAnswerFunction(broken, [200, 10]), {
    ok: false,
    reason: "discounted_total returned number, not text.",
  });
  const unavailable: PluginAnswerFunction = { ...discount, body: ["div", "$total", 0] };
  assert.deepEqual(callPluginAnswerFunction(unavailable, [200, 10]), {
    ok: false,
    reason: "discounted_total could not run with these values.",
  });
});

test("invalid entries are listed with their first error and are not callable", () => {
  const table = readPluginAnswerFunctionTable([
    discount,
    label,
    { ...discount, name: "discounted_total" },
    { ...label, name: "Bad Name" },
    { ...label, name: "wrong_type", returns: "number", format: "date" },
    { ...label, name: "js", body: { source: "return process.env" } },
    { ...label, name: "nested", body: ["plugin", "x::y", 1] },
    { ...label, name: "item_ref", body: "$item.name" },
    { ...label, name: "unknown_fn", body: ["eval", "x"] },
    { ...label, name: "extra", format: "currency", body: ["text", "x"] },
    { unknown: true },
  ]);
  assert.deepEqual(table.functions.map((entry) => entry.name), ["discounted_total", "item_label"]);
  const errors = table.problems.map((problem) => problem.error).join("\n");
  assert.match(errors, /declared twice/u);
  assert.match(errors, /Invalid string/u);
  assert.match(errors, /date needs a text result/u);
  assert.match(errors, /unknown function "eval"/u);
  assert.match(errors, /cannot call another plugin function/u);
  assert.match(errors, /\$item is only available/u);
  assert.match(errors, /currency needs a number result/u);
  assert.match(errors, /expected string, received undefined/u);
});

test("the table is bounded and unknown fields are refused", () => {
  const seventeen = Array.from({ length: 17 }, (_, index) => ({ ...label, name: `f${index}` }));
  const table = readPluginAnswerFunctionTable(seventeen);
  assert.equal(table.functions.length, 16);
  assert.match(table.problems.at(-1)?.error ?? "", /at most 16/u);

  const extra = readPluginAnswerFunctionTable([{ ...label, run: "code" }]);
  assert.equal(extra.functions.length, 0);
  assert.match(extra.problems[0]?.error ?? "", /Unrecognized key/u);
});

test("only enabled plugin functions resolve, by their unique reference", () => {
  const enabled = pluginAnswerFunctionResolver([
    { pluginId: "calc@market", functions: [discount] },
  ]);
  assert.equal(enabled(pluginAnswerFunctionReference("calc@market", "discounted_total"), [200, 10]), 180);
  assert.equal(enabled(pluginAnswerFunctionReference("other@market", "discounted_total"), [200, 10]), undefined);
  assert.equal(enabled("calc@market::missing", [200, 10]), undefined);
  // A disabled plugin is simply absent; the same reference then has no result.
  assert.equal(pluginAnswerFunctionResolver([])("calc@market::discounted_total", [200, 10]), undefined);
  assert.equal(enabled("calc@market::discounted_total", ["no"]), undefined);
});
