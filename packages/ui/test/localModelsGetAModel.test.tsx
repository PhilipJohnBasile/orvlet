// Settings > Local models leads to getting a model (specs/settings-structure.md, Basics, "Local models"):
// with no local server detected the page shows Get a model and Add a cloud provider, and the empty state
// says the built-in engine needs no other server. Only the Host services are fakes.
//
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/localModelsGetAModel.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { LocalModelsSection, type LocalModelsTargetView } from "../src/settings/LocalModelsSection.js";

after(() => testDom.window.close());
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

const services = {
  providerSettingsService: {
    getView: async () => {
      throw new Error("Provider settings are not part of this test.");
    },
    onDidChange: () => ({ dispose() {} }),
    listLocalRuntimes: async () => [],
    listLocalRuntimeApps: async () => [],
    getLocalMachineMemory: async () => ({ totalBytes: 16 * 1024 ** 3 }),
    onDidChangeLocalModelPull: () => ({ dispose() {} }),
    listLocalModelPulls: async () => [],
    getOrvletEngineState: async () => ({ process: "unavailable", detail: "No engine in this test.", generation: 0 }),
  },
} as unknown as IServiceAccessor;

/** A platform with none of the optional local-model APIs (no Ollama server, managed engines or components). */
const platform = {} as unknown as IPlatformService;

async function flush(run?: () => void) {
  await act(async () => {
    run?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId<T extends HTMLElement = HTMLElement>(testId: string): T {
  const element = testDom.window.document.querySelector<T>(`[data-testid="${testId}"]`);
  assert.ok(element, `missing ${testId}`);
  return element;
}

test("no detected runtime: both header buttons, the built-in engine sentence, and each button opens its page", async () => {
  const opened: LocalModelsTargetView[] = [];
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <OrvletIntlProvider>
          <PlatformProvider platform={platform}>
            <LocalModelsSection onOpenModelView={(view) => opened.push(view)} />
          </PlatformProvider>
        </OrvletIntlProvider>
      </ServiceProvider>,
    ),
  );
  try {
    for (let round = 0; round < 6; round += 1) await flush();
    const getModel = byTestId<HTMLButtonElement>("local-models-get-model");
    const addProvider = byTestId<HTMLButtonElement>("local-models-add-cloud-provider");
    assert.equal(getModel.textContent, "Get a model");
    assert.equal(addProvider.textContent, "Add a cloud provider");
    assert.match(container.textContent ?? "", /No local model server is running/u);
    assert.match(container.textContent ?? "", /The built-in Orvlet Engine above needs no other server/u);

    await flush(() => getModel.click());
    await flush(() => addProvider.click());
    assert.deepEqual(opened, ["library", "providers"]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("without a page callback the header shows no links", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <OrvletIntlProvider>
          <PlatformProvider platform={platform}>
            <LocalModelsSection />
          </PlatformProvider>
        </OrvletIntlProvider>
      </ServiceProvider>,
    ),
  );
  try {
    for (let round = 0; round < 6; round += 1) await flush();
    assert.equal(testDom.window.document.querySelector('[data-testid="local-models-get-model"]'), null);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
