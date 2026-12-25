// Hide and pin models; grouped picker with model-plus-effort typing (specs/model-picker-visibility.md,
// row 2081): the pure model, the Settings list and the real picker menu with its search field.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelPickerVisibility.row2081.test.tsx
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  isModelHidden,
  isModelPinned,
  modelPickerVisibilityToSetting,
  normalizeModelPickerVisibility,
  setModelHidden,
  setModelPinned,
} from "@orvlet/shared/model-picker-visibility";
import {
  applyModelPickerVisibility,
  decodeTypedModelValue,
  encodeTypedModelValue,
  isRecentVisible,
  parseTypedModelSelections,
  searchModelGroups,
} from "../src/lib/modelPickerModel.js";
import { encodeCustomModelValue } from "../src/lib/orvletCustomModelValue.js";
import type { ModelSelectGroup } from "../src/ModelConfigSelect.js";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const item = (providerId: string, modelId: string, name: string) => ({
  key: `${providerId}:${modelId}`,
  value: encodeCustomModelValue(providerId, modelId),
  name,
});
const groups: ModelSelectGroup[] = [
  { key: "anthropic", label: "Anthropic", items: [item("anthropic", "claude-haiku", "Haiku"), item("anthropic", "claude-opus", "Opus"), item("anthropic", "claude-sonnet", "Sonnet")] },
  { key: "openai", label: "OpenAI", items: [item("openai", "gpt-5", "GPT-5"), item("openai", "gpt-5-mini", "GPT-5 mini")] },
];
const ref = (providerId: string, modelId: string) => ({ providerId, modelId });
const LEVELS: Record<string, string[]> = { "claude-opus": ["default", "low", "medium", "high"], "claude-sonnet": ["default", "low", "high"], "gpt-5": ["default", "medium", "high"] };
const levelsFor = (r: { modelId: string }) => LEVELS[r.modelId] ?? [];

test("visibility reads damaged values as nothing hidden or pinned and toggles refs once", () => {
  assert.deepEqual(normalizeModelPickerVisibility("junk"), { hidden: [], pinned: [] });
  assert.deepEqual(normalizeModelPickerVisibility({ hidden: [{ providerId: "a", modelId: "b" }, { providerId: "a", modelId: "b" }, { nope: 1 }], pinned: 5 }), { hidden: [ref("a", "b")], pinned: [] });
  let visibility = normalizeModelPickerVisibility(undefined);
  visibility = setModelHidden(visibility, ref("openai", "gpt-5"), true);
  visibility = setModelPinned(visibility, ref("anthropic", "claude-opus"), true);
  assert.equal(isModelHidden(visibility, ref("openai", "gpt-5")), true);
  assert.equal(isModelPinned(visibility, ref("anthropic", "claude-opus")), true);
  assert.deepEqual(modelPickerVisibilityToSetting(visibility), { hidden: [ref("openai", "gpt-5")], pinned: [ref("anthropic", "claude-opus")] });
  assert.equal(modelPickerVisibilityToSetting(setModelPinned(setModelHidden(visibility, ref("openai", "gpt-5"), false), ref("anthropic", "claude-opus"), false)), undefined);
});

test("hidden models leave the groups but the current one stays; pinned models come first; empty groups go", () => {
  let visibility = normalizeModelPickerVisibility(undefined);
  visibility = setModelHidden(visibility, ref("anthropic", "claude-haiku"), true);
  visibility = setModelHidden(visibility, ref("openai", "gpt-5"), true);
  visibility = setModelHidden(visibility, ref("openai", "gpt-5-mini"), true);
  visibility = setModelPinned(visibility, ref("anthropic", "claude-sonnet"), true);
  const current = encodeCustomModelValue("openai", "gpt-5");
  const applied = applyModelPickerVisibility(groups, visibility, current);
  assert.deepEqual(applied.map((group) => group.items.map((entry) => entry.name)), [["Sonnet", "Opus"], ["GPT-5"]]);
  const noCurrent = applyModelPickerVisibility(groups, visibility, "");
  assert.deepEqual(noCurrent.map((group) => group.key), ["anthropic"], "an emptied group disappears");
  assert.equal(isRecentVisible(ref("anthropic", "claude-haiku"), visibility, null), false);
  assert.equal(isRecentVisible(ref("anthropic", "claude-haiku"), visibility, ref("anthropic", "claude-haiku")), true);
  assert.equal(isRecentVisible(ref("anthropic", "claude-opus"), visibility, null), true);
});

test("search keeps the groups that match, with a count for each", () => {
  const found = searchModelGroups(groups, "gpt");
  assert.deepEqual(found.map((entry) => [entry.group.key, entry.matchCount]), [["openai", 2]]);
  assert.deepEqual(searchModelGroups(groups, "anthropic opus").map((entry) => entry.items.map((i) => i.name)), [["Opus"]]);
  assert.deepEqual(searchModelGroups(groups, "zzz"), []);
  assert.deepEqual(searchModelGroups(groups, "   "), []);
});

test("a model word plus a level word selects both; an unknown level or an ambiguous model does not", () => {
  const typed = parseTypedModelSelections(groups, "opus high", levelsFor);
  assert.deepEqual(typed.map((entry) => [entry.name, entry.level]), [["Opus", "high"]]);
  assert.deepEqual(decodeTypedModelValue(typed[0]!.value), { modelValue: encodeCustomModelValue("anthropic", "claude-opus"), level: "high" });
  assert.deepEqual(parseTypedModelSelections(groups, "opus hi", levelsFor).map((entry) => entry.level), ["high"], "a unique prefix of a level");
  assert.deepEqual(parseTypedModelSelections(groups, "opus ultra", levelsFor), []);
  assert.deepEqual(parseTypedModelSelections(groups, "opus", levelsFor), [], "one word is a plain search");
  assert.deepEqual(parseTypedModelSelections(groups, "gpt-5 high", levelsFor).map((entry) => entry.name), ["GPT-5"]);
  assert.deepEqual(parseTypedModelSelections(groups, "haiku high", levelsFor), [], "a model without that level");
  assert.equal(decodeTypedModelValue("anthropic/claude"), null);
  assert.equal(decodeTypedModelValue(encodeTypedModelValue("m", "high"))?.level, "high");
});

const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
const { ModelConfigSelect } = await import("../src/ModelConfigSelect.js");
const { VisibleModelsSettings } = await import("../src/settings/model-provider-section/VisibleModelsSettings.js");

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const doc = testDom.window.document;

test("the picker menu filters by typing and offers the typed model and level", async () => {
  const picked: string[] = [];
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ModelConfigSelect
            modelGroups={groups}
            normalizedValue={encodeCustomModelValue("anthropic", "claude-haiku")}
            triggerLabel="Haiku"
            showManageModelsAction={false}
            lockReasonMessage=""
            isItemLocked={() => false}
            onValueChange={(value) => picked.push(value)}
            open
            enableSearch
            levelsFor={levelsFor}
            focusSelectorOnClose={null}
          />
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    const input = doc.querySelector<HTMLInputElement>("[data-testid='model-picker-search']");
    assert.ok(input, "the search field is in the menu");
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input!.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      });
      await flush();
    };
    await type("gpt");
    assert.deepEqual([...doc.querySelectorAll("[data-model-search-group]")].map((node) => node.textContent), ["OpenAI2"], "a provider heading with its match count");
    await type("opus high");
    const typedEntry = doc.querySelector<HTMLElement>("[data-model-typed-selection]");
    assert.ok(typedEntry);
    assert.match(typedEntry!.textContent ?? "", /Opus · high/);
    await act(async () => typedEntry!.click());
    assert.equal(picked.length, 1);
    assert.deepEqual(decodeTypedModelValue(picked[0]!), { modelValue: encodeCustomModelValue("anthropic", "claude-opus"), level: "high" });
  } finally {
    await act(async () => root.unmount());
  }
});

test("the Settings list shows every model with a switch, a pin and the group counts, and saves a hidden model", async () => {
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  let settings: Record<string, unknown> = {};
  const services = {
    settingService: {
      get: async () => ({ ...settings }),
      update: async (patch: Record<string, unknown>) => {
        settings = { ...settings, ...patch };
      },
    },
    broadcastService: { send: async () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
  } as never;
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <PlatformProvider platform={{} as never}>
            <OrvletIntlProvider>
              <VisibleModelsSettings modelGroups={groups} />
            </OrvletIntlProvider>
          </PlatformProvider>
        </ServiceProvider>,
      ),
    );
    await flush();
    assert.equal(doc.querySelectorAll("[data-visible-model]").length, 5);
    assert.deepEqual([...doc.querySelectorAll("[data-visible-models-count]")].map((node) => node.textContent), ["3", "2"]);
    const search = doc.querySelector<HTMLInputElement>("[data-testid='visible-models-search']")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(search, "mini");
      search.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    assert.deepEqual([...doc.querySelectorAll("[data-visible-model]")].map((node) => node.getAttribute("data-visible-model")), [encodeCustomModelValue("openai", "gpt-5-mini")]);
    assert.deepEqual([...doc.querySelectorAll("[data-visible-models-count]")].map((node) => node.textContent), ["1 of 2"]);
    // Turning the model off stores it as hidden; pinning another stores it as pinned.
    await act(async () => doc.querySelector<HTMLElement>("[aria-label='Show GPT-5 mini in the model picker']")!.click());
    await flush();
    assert.deepEqual(settings.modelPickerVisibility, { hidden: [{ providerId: "openai", modelId: "gpt-5-mini" }] });
    await act(async () => doc.querySelector<HTMLElement>("[aria-label='Pin GPT-5 mini']")!.click());
    await flush();
    assert.deepEqual(settings.modelPickerVisibility, { hidden: [{ providerId: "openai", modelId: "gpt-5-mini" }], pinned: [{ providerId: "openai", modelId: "gpt-5-mini" }] });
  } finally {
    await act(async () => root.unmount());
  }
});

test("every provider group and model row carries a provider or family mark", async () => {
  const markedGroups: ModelSelectGroup[] = [
    {
      key: "fixture-direct",
      label: "Fixture",
      directItems: true,
      items: [
        item("fixture", "fixture-model", "Fixture-model"),
        item("anthropic", "claude-sonnet", "Claude Sonnet"),
      ],
    },
    {
      key: "harness-direct",
      label: "External harnesses",
      directItems: true,
      items: [item("harness", "harness-model", "Harness model")],
    },
  ];
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ModelConfigSelect
            modelGroups={markedGroups}
            normalizedValue={encodeCustomModelValue("fixture", "fixture-model")}
            triggerLabel="Fixture-model"
            showManageModelsAction={false}
            lockReasonMessage=""
            isItemLocked={() => false}
            onValueChange={() => undefined}
            open
            focusSelectorOnClose={null}
          />
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    const groupNodes = [...doc.querySelectorAll<HTMLElement>('[data-testid^="chat-model-select-group"]')];
    const itemNodes = [...doc.querySelectorAll<HTMLElement>('[data-testid^="chat-model-select-item"]')];
    assert.ok(groupNodes.length >= 1, "the provider group renders");
    assert.ok(itemNodes.length >= 2, "both model rows render");
    for (const node of [...groupNodes, ...itemNodes]) {
      assert.ok(
        node.querySelector("[data-model-mark], [data-provider-mark]"),
        `${node.getAttribute("data-testid")} carries a provider or model mark`,
      );
    }
    assert.ok(
      doc.querySelector('[data-model-mark="fixture"]'),
      "a fixture model without a bundled brand gets the SVG monogram fallback",
    );
  } finally {
    await act(async () => root.unmount());
  }
});
