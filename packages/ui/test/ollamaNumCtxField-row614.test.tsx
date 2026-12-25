// Row 614, spec acceptance item 1 (specs/ollama-per-request-context.md): the model editor's per-request
// Ollama context length is shown only for local Ollama providers, rejects invalid values, and clearing
// it removes the stored option so no `options.num_ctx` is sent.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/ollamaNumCtxField-row614.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, ProviderSettingsView } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import type { ProviderSettingsFormModel } from "../src/lib/providerSettingsFormTypes.js";
import { OllamaNumCtxField } from "../src/settings/model-provider-section/OllamaNumCtxField.js";
import {
  createProviderModelDraftValues,
  resolveProviderModelDraftCommit,
} from "../src/settings/model-provider-section/ProviderModelMetadata.js";
import { parseOllamaNumCtxDraft } from "../src/settings/model-provider-section/ollamaNumCtxDraft.js";

const ERROR = "Enter a positive whole number within the safe integer range.";

const view = {
  revision: 1,
  providers: [
    { providerId: "ollama-template", templateId: "ollama", effectiveConfig: { api: { baseUrl: "http://127.0.0.1:11499/v1" } } },
    { providerId: "ollama-default-port", templateId: "local-openai-compatible", effectiveConfig: { api: { baseUrl: "http://localhost:11434/v1" } } },
    { providerId: "ollama-cloud", templateId: "ollama", effectiveConfig: { api: { baseUrl: "https://ollama.com/v1" } } },
    { providerId: "lm-studio", templateId: "lm-studio", effectiveConfig: { api: { baseUrl: "http://127.0.0.1:1234/v1" } } },
  ],
} as unknown as ProviderSettingsView;

const services = {
  providerSettingsService: {
    getView: async () => view,
    onDidChange: () => ({ dispose() {} }),
  },
} as unknown as IServiceAccessor;

async function flush() {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
}

async function render(element: React.ReactElement) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ServiceProvider services={services}>{element}</ServiceProvider>));
  await flush();
  return {
    container,
    field: () => container.querySelector("[data-model-ollama-num-ctx='true']"),
    input: () => container.querySelector<HTMLInputElement>("[data-model-ollama-num-ctx='true'] input"),
    alert: () => container.querySelector("[role='alert']")?.textContent ?? null,
    async rerender(next: React.ReactElement) {
      await act(async () => root.render(<ServiceProvider services={services}>{next}</ServiceProvider>));
      await flush();
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("the field is shown only for a local Ollama provider while editing a saved model", async () => {
  const cases: Array<[string | undefined, boolean, boolean]> = [
    ["ollama-template", true, true],
    ["ollama-default-port", true, true],
    ["ollama-template", false, false],
    ["ollama-cloud", true, false],
    ["lm-studio", true, false],
    [undefined, true, false],
  ];
  for (const [providerId, visible, shown] of cases) {
    const ui = await render(
      <OllamaNumCtxField {...(providerId ? { providerId } : {})} value="" visible={visible} onChange={() => {}} />,
    );
    assert.equal(ui.field() !== null, shown, `${providerId ?? "no provider"} (visible=${visible})`);
    if (shown) assert.match(ui.container.textContent ?? "", /Context length per request \(Ollama\)/u);
    await ui.unmount();
  }
});

test("invalid values show the message after a save attempt; valid and empty values do not", async () => {
  for (const value of ["abc", "1.5", "0", "-3", "4096 tokens", "9007199254740993"]) {
    assert.equal(parseOllamaNumCtxDraft(value), null, value);
    const view = await render(
      <OllamaNumCtxField providerId="ollama-template" value={value} validationAttempt={1} onChange={() => {}} />,
    );
    assert.equal(view.alert(), ERROR, value);
    assert.equal(view.input()?.getAttribute("aria-invalid"), "true", value);
    await view.unmount();
  }
  for (const value of ["8192", " 2048 ", ""]) {
    const view = await render(
      <OllamaNumCtxField providerId="ollama-template" value={value} validationAttempt={1} onChange={() => {}} />,
    );
    assert.equal(view.alert(), null, JSON.stringify(value));
    await view.unmount();
  }
  const before = await render(
    <OllamaNumCtxField providerId="ollama-template" value="abc" validationAttempt={0} onChange={() => {}} />,
  );
  assert.equal(before.alert(), null, "no message before the user tries to save");
  await before.unmount();
});

test("typing updates the draft through onChange", async () => {
  function Harness({ seen }: { seen: string[] }) {
    const [value, setValue] = useState("8192");
    return (
      <OllamaNumCtxField
        providerId="ollama-template"
        value={value}
        onChange={(next) => {
          seen.push(next);
          setValue(next);
        }}
      />
    );
  }
  const seen: string[] = [];
  const view = await render(<Harness seen={seen} />);
  const input = view.input()!;
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, "");
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  assert.deepEqual(seen, [""]);
  assert.equal(view.input()?.value, "");
  await view.unmount();
});

function savedModel(ollamaNumCtx?: number): ProviderSettingsFormModel {
  // A fixed personal configuration: every value the editor commits comes from the user's own entries.
  const config = {
    properties: { contextWindow: 40_960, ...(ollamaNumCtx === undefined ? {} : { ollamaNumCtx }) },
    optionSpecs: { maxOutputTokens: { max: 4_096 }, reasoningLevel: { values: ["default"], map: "{}" } },
  };
  return {
    kind: "candidate",
    modelId: "qwen3:0.6b",
    builtin: false,
    personalConfig: structuredClone(config),
    config,
    hasPersonalConfig: true,
    useRecommendedConfig: false,
    executable: true,
    selectable: true,
  };
}

test("the editor stores a valid value, refuses an invalid one and clearing removes only this option", () => {
  const current = savedModel(8192);
  const draft = createProviderModelDraftValues(current);
  assert.equal(draft.ollamaNumCtxValue, "8192", "the editor opens with the saved value");

  const changed = resolveProviderModelDraftCommit({ currentModel: current, draft: { ...draft, ollamaNumCtxValue: "2048" } });
  assert.equal(changed.status, "commit", JSON.stringify(changed));
  if (changed.status !== "commit") return;
  assert.equal(changed.model.personalConfig.properties?.ollamaNumCtx, 2048);
  assert.equal(changed.model.config.properties?.ollamaNumCtx, 2048);

  for (const invalid of ["0", "abc", "9007199254740993"]) {
    const refused = resolveProviderModelDraftCommit({ currentModel: current, draft: { ...draft, ollamaNumCtxValue: invalid } });
    assert.deepEqual(refused, { status: "invalid", field: "contextWindow" }, invalid);
  }

  const cleared = resolveProviderModelDraftCommit({ currentModel: current, draft: { ...draft, ollamaNumCtxValue: "" } });
  assert.equal(cleared.status, "commit", JSON.stringify(cleared));
  if (cleared.status !== "commit") return;
  // A fixed configuration copies effective properties, so the key may remain with no value in memory;
  // the saved (JSON) personal configuration carries no ollamaNumCtx.
  assert.equal(cleared.model.personalConfig.properties?.ollamaNumCtx, undefined, "the personal option is removed");
  const saved = JSON.parse(JSON.stringify(cleared.model.personalConfig)) as { properties?: Record<string, unknown> };
  assert.equal("ollamaNumCtx" in (saved.properties ?? {}), false, "the saved configuration has no ollamaNumCtx");
  assert.equal(cleared.model.config.properties?.ollamaNumCtx, undefined, "the effective model sends no num_ctx");
  assert.equal(cleared.model.config.properties?.contextWindow, 40_960, "other model settings are kept");
  assert.equal(cleared.model.config.optionSpecs?.maxOutputTokens?.max, 4_096);
  assert.deepEqual(cleared.model.config.optionSpecs?.reasoningLevel?.values, ["default"]);
});
