// Row 3141 (specs/task-fan-out-row3141.md): Shift-click gestures and the frozen model entries.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskFanOutSelection.row3141.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelSelectionView } from "@orvlet/services";
import {
  buildFanOutModelEntries,
  fanOutEntryId,
  nextMultiModelSelection,
  selectedModelsForSend,
} from "../src/v4/fan-out/multiModelSelection.js";

const current = "anthropic/opus";

test("a plain click keeps single-model behavior and clears the selection", () => {
  assert.deepEqual(
    nextMultiModelSelection({
      selected: ["anthropic/opus", "openai/gpt-5"],
      currentModelValue: current,
      clickedValue: "google/gemini",
      shift: false,
    }),
    [],
  );
});

test("the first Shift-click seeds the current model and the second adds a third", () => {
  const first = nextMultiModelSelection({
    selected: [],
    currentModelValue: current,
    clickedValue: "openai/gpt-5",
    shift: true,
  });
  assert.deepEqual(first, ["anthropic/opus", "openai/gpt-5"]);
  const second = nextMultiModelSelection({
    selected: first,
    currentModelValue: current,
    clickedValue: "google/gemini",
    shift: true,
  });
  assert.deepEqual(second, ["anthropic/opus", "openai/gpt-5", "google/gemini"]);
  assert.equal(selectedModelsForSend(second).length, 3);
  assert.deepEqual(selectedModelsForSend(first), first);
});

test("Shift-clicking a selected model removes it, and one remaining model leaves multi-select", () => {
  const selected = ["anthropic/opus", "openai/gpt-5", "google/gemini"];
  assert.deepEqual(
    nextMultiModelSelection({
      selected,
      currentModelValue: current,
      clickedValue: "openai/gpt-5",
      shift: true,
    }),
    ["anthropic/opus", "google/gemini"],
  );
  assert.deepEqual(
    nextMultiModelSelection({
      selected: ["anthropic/opus", "openai/gpt-5"],
      currentModelValue: current,
      clickedValue: "openai/gpt-5",
      shift: true,
    }),
    [],
  );
});

test("the selection exceeds eight and never duplicates the current model", () => {
  const selected = Array.from({ length: 11 }, (_, index) => `p/m${index}`);
  assert.deepEqual(
    nextMultiModelSelection({
      selected,
      currentModelValue: current,
      clickedValue: "p/extra",
      shift: true,
    }),
    [...selected, "p/extra"],
  );
  assert.deepEqual(
    nextMultiModelSelection({
      selected: [],
      currentModelValue: "openai/gpt-5",
      clickedValue: "openai/gpt-5",
      shift: true,
    }),
    [],
    "seeding with the clicked model alone would not be a fan-out",
  );
  assert.deepEqual(
    nextMultiModelSelection({
      selected: [],
      currentModelValue: current,
      clickedValue: current,
      shift: true,
    }),
    [],
  );
});

const view = {
  revision: 1,
  providers: [
    {
      providerId: "anthropic",
      config: {},
      models: [
        {
          modelId: "opus",
          config: { optionSpecs: { reasoningLevel: { values: ["default", "high"] } } },
        },
        {
          modelId: "haiku",
          config: { optionSpecs: { reasoningLevel: { values: [] } } },
        },
      ],
    },
    {
      providerId: "openai",
      config: {},
      models: [
        {
          modelId: "gpt-5",
          config: { optionSpecs: { reasoningLevel: { values: ["default", "medium"] } } },
        },
      ],
    },
    {
      providerId: "hidden",
      config: { visibility: "hidden" },
      models: [
        {
          modelId: "secret",
          config: { optionSpecs: { reasoningLevel: { values: ["default"] } } },
        },
      ],
    },
  ],
} as unknown as ModelSelectionView;

test("each selected model becomes a stable, fully completed task binding", () => {
  const built = buildFanOutModelEntries(view, [
    "anthropic/opus",
    "openai/gpt-5",
    "anthropic/opus",
  ]);
  assert.equal(built.entries.length, 2, "the duplicate model is ignored");
  assert.deepEqual(built.entries.map((entry) => entry.entryId), [
    fanOutEntryId("anthropic", "opus"),
    fanOutEntryId("openai", "gpt-5"),
  ]);
  assert.equal(fanOutEntryId("anthropic", "opus"), built.entries[0]?.entryId);
  assert.deepEqual(built.entries[0]?.modelSelection.options, { reasoningLevel: "high" });
  assert.deepEqual(built.entries[1]?.modelSelection.options, { reasoningLevel: "medium" });
  assert.equal(built.unavailable.length, 0);
});

test("hidden, missing and level-less models are reported and never become tasks", () => {
  const built = buildFanOutModelEntries(view, [
    "hidden/secret",
    "anthropic/missing",
    "anthropic/haiku",
    "openai/gpt-5",
  ]);
  assert.deepEqual(built.entries.map((entry) => entry.modelSelection.modelId), ["gpt-5"]);
  assert.equal(built.unavailable.length, 3);
  assert.ok(built.unavailable.every((model) => model.reason.length > 0));
});
