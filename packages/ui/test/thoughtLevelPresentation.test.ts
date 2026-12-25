import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { OrvletConfigOption } from "@orvlet/shared";
import {
  formatFixedThoughtLevelLabel,
  getFixedThoughtLevelEntry,
} from "../src/chat-input-toolbar/thoughtLevelOptions.js";
import { fixedModelDefaultThoughtOption } from "../src/lib/modelThoughtOption.js";
import enUS from "../src/i18n/locales/en-US.js";

const messages = enUS as Record<string, string>;

/** Minimal formatMessage over the shipped English catalog (simple `{name}` arguments only). */
const intl = {
  formatMessage: ({ id }: { id: string }, values?: Record<string, unknown>) => {
    const message = messages[id];
    assert.ok(message !== undefined, `missing message ${id}`);
    return message.replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name] ?? ""));
  },
} as Parameters<typeof formatFixedThoughtLevelLabel>[0];

function thoughtOption(values: string[], currentValue = ""): OrvletConfigOption {
  return {
    id: "thought_level",
    name: "Thought Level",
    category: "thought_level",
    type: "select",
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  };
}

test("a model with exactly one declared reasoning level is fixed, never hidden", () => {
  // Apple on-device declares only "disabled"; the composer leaves currentValue empty until chosen.
  assert.equal(getFixedThoughtLevelEntry(thoughtOption(["disabled"]))?.value, "disabled");
  assert.equal(getFixedThoughtLevelEntry(thoughtOption(["disabled"], "disabled"))?.value, "disabled");
  assert.equal(getFixedThoughtLevelEntry(thoughtOption(["default"]))?.value, "default");
  assert.equal(getFixedThoughtLevelEntry(thoughtOption(["enabled"]))?.value, "enabled");
  assert.equal(getFixedThoughtLevelEntry(thoughtOption(["max"]))?.value, "max");
});

test("adjustable and empty level lists are not fixed", () => {
  assert.equal(getFixedThoughtLevelEntry(thoughtOption(["disabled", "enabled"])), null);
  assert.equal(getFixedThoughtLevelEntry(thoughtOption(["low", "medium", "high"])), null);
  assert.equal(getFixedThoughtLevelEntry(thoughtOption([])), null);
  assert.equal(getFixedThoughtLevelEntry({ ...thoughtOption(["disabled"]), type: "boolean" }), null);
  assert.equal(getFixedThoughtLevelEntry({ ...thoughtOption(["disabled"]), options: undefined }), null);
});

test("fixed label names the level and says it cannot be adjusted", () => {
  assert.equal(
    formatFixedThoughtLevelLabel(intl, "Off"),
    "Thinking: Off. This model does not offer adjustable reasoning levels.",
  );
  assert.equal(
    formatFixedThoughtLevelLabel(intl, "Model default"),
    "Thinking: Model default. This model does not offer adjustable reasoning levels.",
  );
});

test("a model with no reasoning spec gets the fixed model-default presentation", () => {
  const option = fixedModelDefaultThoughtOption();
  assert.equal(option.currentValue, "default");
  assert.deepEqual(option.options, [{ value: "default", name: "default" }]);
  assert.equal(getFixedThoughtLevelEntry(option)?.value, "default");
});

test("the control renders the fixed state instead of returning nothing for one level", async () => {
  const source = await readFile(
    new URL("../src/chat-input-toolbar/ThoughtLevelCycleControl.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(source.includes("getFixedThoughtLevelEntry"), "control resolves the fixed entry");
  assert.ok(source.includes('data-thought-level-fixed="true"'), "fixed state keeps its test marker");
  assert.ok(!source.includes("entries.length < 2"), "one level must not be treated as no control");
});
