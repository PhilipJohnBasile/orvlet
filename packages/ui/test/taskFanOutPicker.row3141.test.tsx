// Row 3141 (specs/task-fan-out-row3141.md): Shift-click in the real model picker toggles the
// multi-selection and keeps the menu open; a plain click keeps single-model switching.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskFanOutPicker.row3141.test.tsx
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ModelSelectGroup } from "../src/ModelConfigSelect.js";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const doc = testDom.window.document;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeGroups(encodeCustomModelValue: (providerId: string, modelId: string) => string): ModelSelectGroup[] {
  return [
    {
      key: "anthropic",
      label: "Anthropic",
      directItems: true,
      items: [
        {
          key: "anthropic:opus",
          value: encodeCustomModelValue("anthropic", "opus"),
          name: "Opus",
        },
        {
          key: "openai:gpt-5",
          value: encodeCustomModelValue("openai", "gpt-5"),
          name: "GPT-5",
          providerLabel: "OpenAI",
        },
      ],
    },
  ];
}

function itemNode(value: string): HTMLElement {
  return [...doc.querySelectorAll<HTMLElement>('[data-testid^="chat-model-select-item"]')].find(
    (node) => node.getAttribute("data-testid")?.endsWith(value),
  )!;
}

test("Shift-click adds a model without switching the current one and keeps the picker open", async () => {
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { ModelConfigSelect } = await import("../src/ModelConfigSelect.js");
  const { encodeCustomModelValue } = await import("../src/lib/orvletCustomModelValue.js");
  const toggled: string[] = [];
  const switched: string[] = [];
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ModelConfigSelect
            modelGroups={makeGroups(encodeCustomModelValue)}
            normalizedValue={encodeCustomModelValue("anthropic", "opus")}
            triggerLabel="Opus"
            showManageModelsAction={false}
            lockReasonMessage=""
            isItemLocked={() => false}
            onValueChange={(value) => switched.push(value)}
            multiSelectValues={[encodeCustomModelValue("anthropic", "opus")]}
            onMultiSelectToggle={(value) => toggled.push(value)}
            multiSelectHint="Shift-click models to start one task for each."
            open
            focusSelectorOnClose={null}
          />
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    assert.ok(doc.querySelector("[data-model-multi-select-hint]"));
    assert.equal(
      itemNode(encodeCustomModelValue("anthropic", "opus")).getAttribute(
        "data-model-option-multi-selected",
      ),
      "true",
    );
    const target = itemNode(encodeCustomModelValue("openai", "gpt-5"));
    await act(async () => {
      target.dispatchEvent(
        new testDom.window.PointerEvent("pointerdown", { bubbles: true, shiftKey: true }),
      );
      target.click();
    });
    await flush();
    assert.deepEqual(toggled, [encodeCustomModelValue("openai", "gpt-5")]);
    assert.deepEqual(switched, [], "Shift-click never switches the single current model");
    assert.ok(itemNode(encodeCustomModelValue("openai", "gpt-5")), "the picker stays open");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a plain click keeps the existing single-model switch", async () => {
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { ModelConfigSelect } = await import("../src/ModelConfigSelect.js");
  const { encodeCustomModelValue } = await import("../src/lib/orvletCustomModelValue.js");
  const switched: string[] = [];
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ModelConfigSelect
            modelGroups={makeGroups(encodeCustomModelValue)}
            normalizedValue={encodeCustomModelValue("anthropic", "opus")}
            triggerLabel="Opus"
            showManageModelsAction={false}
            lockReasonMessage=""
            isItemLocked={() => false}
            onValueChange={(value) => switched.push(value)}
            multiSelectValues={[]}
            onMultiSelectToggle={() => undefined}
            open
            onOpenChange={() => undefined}
            focusSelectorOnClose={null}
          />
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    const target = itemNode(encodeCustomModelValue("openai", "gpt-5"));
    await act(async () => {
      target.dispatchEvent(
        new testDom.window.PointerEvent("pointerdown", { bubbles: true, shiftKey: false }),
      );
      target.click();
    });
    await flush();
    assert.deepEqual(switched, [encodeCustomModelValue("openai", "gpt-5")]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a locked model cannot enter a batch through Shift-click", async () => {
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { ModelConfigSelect } = await import("../src/ModelConfigSelect.js");
  const { encodeCustomModelValue: encode } = await import("../src/lib/orvletCustomModelValue.js");
  const toggled: string[] = [];
  const switched: string[] = [];
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () => root.render(<OrvletIntlProvider>
      <ModelConfigSelect modelGroups={makeGroups(encode)} normalizedValue={encode("anthropic", "opus")}
        triggerLabel="Opus" showManageModelsAction={false} lockReasonMessage="Model unavailable"
        isItemLocked={(value) => value === encode("openai", "gpt-5")}
        onValueChange={(value) => switched.push(value)} onMultiSelectToggle={(value) => toggled.push(value)}
        multiSelectValues={[]} open focusSelectorOnClose={null} />
    </OrvletIntlProvider>));
    await flush();
    const target = itemNode(encode("openai", "gpt-5"));
    await act(async () => {
      target.dispatchEvent(new testDom.window.PointerEvent("pointerdown", { bubbles: true, shiftKey: true }));
      target.click();
    });
    assert.deepEqual(toggled, []);
    assert.deepEqual(switched, []);
  } finally { await act(async () => root.unmount()); }
});


test("mounted picker retains twelve Shift-clicked model selections", async () => {
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { ModelConfigSelect } = await import("../src/ModelConfigSelect.js");
  const { encodeCustomModelValue: encode } = await import("../src/lib/orvletCustomModelValue.js");
  const { nextMultiModelSelection } = await import("../src/v4/fan-out/multiModelSelection.js");
  const values = Array.from({ length: 12 }, (_, i) => encode("fixture", `model-${i}`));
  const groups: ModelSelectGroup[] = [{ key: "fixture", label: "Fixture", directItems: true,
    items: values.map((value, i) => ({ key: `fixture:${i}`, value, name: `Model ${i}` })) }];
  let latest: string[] = [];
  function Picker() {
    const [selected, setSelected] = React.useState<string[]>([]);
    return <ModelConfigSelect modelGroups={groups} normalizedValue={values[0]!} triggerLabel="Model 0"
      showManageModelsAction={false} lockReasonMessage="" isItemLocked={() => false} onValueChange={() => {}}
      multiSelectValues={selected} onMultiSelectToggle={(clickedValue) => setSelected((previous) => {
        latest = nextMultiModelSelection({ selected: previous, currentModelValue: values[0]!, clickedValue, shift: true });
        return latest;
      })} open focusSelectorOnClose={null} />;
  }
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () => root.render(<OrvletIntlProvider><Picker /></OrvletIntlProvider>));
    for (const value of values.slice(1)) {
      const target = itemNode(value);
      await act(async () => {
        target.dispatchEvent(new testDom.window.PointerEvent("pointerdown", { bubbles: true, shiftKey: true }));
        target.click();
      });
    }
    assert.deepEqual(latest, values);
    for (const value of values) assert.equal(itemNode(value).getAttribute("data-model-option-multi-selected"), "true");
    assert.ok(itemNode(values[11]!), "picker stays open");
  } finally { await act(async () => root.unmount()); }
});
