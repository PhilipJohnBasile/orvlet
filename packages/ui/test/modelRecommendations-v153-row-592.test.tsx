// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelRecommendations-v153-row-592.test.tsx
// Recommendations are derived from explicit search results and the selected fit context.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { estimateModelFit, type OrvletEngineSearchResult } from "@orvlet/shared";
import { ModelRecommendationChips } from "../src/settings/model-library/ModelRecommendationChips-v153-row-592.js";
import { modelSearchRecommendations } from "../src/settings/model-library/modelRecommendations-v153-row-592.js";
import { recommendSearchResults, searchFitInput } from "../src/settings/model-library/modelLibraryShared.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

const GIB = 1024 ** 3;
const memoryTotalBytes = 16 * GIB;
const license: OrvletEngineSearchResult["license"] = {
  category: "permissive",
  requiresAcceptance: false,
  summary: "Test license",
};

function result(overrides: Partial<OrvletEngineSearchResult>): OrvletEngineSearchResult {
  return {
    source: "huggingface",
    id: "test/model",
    author: "test",
    format: "mlx",
    downloads: 1,
    likes: 0,
    gated: "false",
    license,
    tags: [],
    ...overrides,
  };
}

const small = result({
  id: "small/model",
  weightBytes: GIB,
  parameterCount: 2_000_000_000,
  contextTokens: 32_768,
  quantization: "4-bit",
});
const medium = result({
  id: "medium/model",
  source: "modelscope",
  weightBytes: 4 * GIB,
  parameterCount: 8_000_000_000,
  contextTokens: 32_768,
  downloads: 5,
  quantization: "4-bit",
});
const mediumHuggingFace = result({
  ...medium,
  id: "medium-hf/model",
  source: "huggingface",
});
const tight = result({
  id: "tight/model",
  weightBytes: 7 * GIB,
  parameterCount: 8_000_000_000,
  contextTokens: 4_096,
  quantization: "4-bit",
});
const tooLarge = result({
  id: "large/model",
  weightBytes: 11 * GIB,
  parameterCount: 8_000_000_000,
  contextTokens: 4_096,
  quantization: "4-bit",
});
const unknownKv = result({
  id: "unknown-kv/model",
  weightBytes: GIB,
  parameterCount: null,
  contextTokens: 4_096,
  quantization: "4-bit",
});

test("recommendations use only current search results and rank actual comfortable fits", () => {
  const results = [small, medium, tooLarge, unknownKv];
  const expected = recommendSearchResults(results, memoryTotalBytes, 4_096);
  const actual = modelSearchRecommendations(results, memoryTotalBytes, 4_096);

  assert.deepEqual(actual.map(({ result: entry }) => entry), expected);
  assert.deepEqual(actual.map(({ result: entry }) => entry.id), ["medium/model", "small/model"]);
  assert.equal(
    estimateModelFit(searchFitInput(medium, memoryTotalBytes, 4_096)).level,
    "fits",
    "the selected context leaves the live result within the comfortable-fit threshold",
  );
  assert.equal(
    estimateModelFit(searchFitInput(medium, memoryTotalBytes, 32_768)).level,
    "tight",
    "the same result is omitted when the selected context makes its estimate tight",
  );
  assert.deepEqual(modelSearchRecommendations(results, memoryTotalBytes, 32_768).map(({ result: entry }) => entry.id), ["small/model"]);
});

test("no chips are created before a search, without memory evidence, or without fitting results", () => {
  assert.deepEqual(modelSearchRecommendations(null, memoryTotalBytes, 4_096), []);
  assert.deepEqual(modelSearchRecommendations([medium], undefined, 4_096), []);
  assert.deepEqual(modelSearchRecommendations([tooLarge, unknownKv], memoryTotalBytes, 4_096), []);
});

test("a live source-tagged chip only selects its searched result and renders its fit estimate", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const oldFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const selected: OrvletEngineSearchResult[] = [];
  try {
    await act(async () => root.render(createElement(ModelRecommendationChips, {
      results: null,
      memoryTotalBytes,
      estimateContext: 4_096,
      onSelect: (entry) => selected.push(entry),
    })));
    assert.equal(dom.window.document.querySelectorAll('[data-testid="model-recommendation-chip"]').length, 0);

    await act(async () => root.render(createElement(ModelRecommendationChips, {
      results: [small, medium, tooLarge, unknownKv],
      memoryTotalBytes,
      estimateContext: 4_096,
      onSelect: (entry) => selected.push(entry),
    })));
    const chips = dom.window.document.querySelectorAll<HTMLButtonElement>('[data-testid="model-recommendation-chip"]');
    assert.equal(chips.length, 2);
    assert.equal(chips[0]?.dataset.repository, "medium/model");
    assert.equal(chips[0]?.dataset.modelSource, "modelscope");
    // A searched result is labeled with its hub, never with a Library source such as the HF cache.
    assert.match(chips[0]?.textContent ?? "", /ModelScope · MLX/u);
    assert.match(chips[1]?.textContent ?? "", /Hugging Face · MLX/u);
    assert.doesNotMatch(chips[1]?.textContent ?? "", /cache/u);
    assert.equal(dom.window.document.querySelectorAll('[data-testid="model-estimate-row"][data-fit="fits"]').length, 2);
    assert.match(dom.window.document.body.textContent ?? "", /KV cache .*4K/u);
    assert.equal(fetches, 0);
    assert.deepEqual(selected, []);

    await act(async () => chips[0]!.click());
    assert.deepEqual(selected, [medium], "the chip returns the original searched result, including its source identity");
    assert.equal(fetches, 0, "the chip component has no search or network path");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    globalThis.fetch = oldFetch;
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test("Browse chips follow explicit search, Size and Fits filters without extra requests", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "Element",
    "Node",
    "DocumentFragment",
    "KeyboardEvent",
    "MouseEvent",
    "customElements",
    "MutationObserver",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const oldFetch = globalThis.fetch;
  const oldResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  const oldRequestAnimationFrame = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  const oldCancelAnimationFrame = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  class InertResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: InertResizeObserver });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: clearTimeout });
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    hasPointerCapture: { configurable: true, value: () => false },
    setPointerCapture: { configurable: true, value: () => {} },
    releasePointerCapture: { configurable: true, value: () => {} },
    scrollIntoView: { configurable: true, value: () => {} },
  });
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  });
  const { createRoot } = await import("react-dom/client");
  const { BrowseTab } = await import("../src/settings/model-library/BrowseTab.js");
  const calls: Array<Record<string, unknown>> = [];
  const detailsCalls: Array<unknown[]> = [];
  const services = {
    providerSettingsService: {
      // The Library tab's model trio card reads the provider settings view; these tests do not exercise it.
      onDidChange: () => ({ dispose() {} }),
      getView: () => new Promise(() => {}),
      async searchOrvletEngineModels(request: Record<string, unknown>) {
        calls.push(request);
        return [small, mediumHuggingFace, tight, tooLarge, unknownKv];
      },
      async getOrvletEngineModelDetails(...request: unknown[]) {
        detailsCalls.push(request);
        throw new Error("Details fixture");
      },
    },
  };
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        createElement(
          ServiceProvider,
          { services: services as never },
          createElement(BrowseTab, {
            models: [],
            downloads: [],
            memoryTotalBytes,
            onDownloadStarted: () => {},
            estimateContext: 4_096,
            onEstimateContextChange: () => {},
          }),
        ),
      ),
    );
    assert.equal(calls.length, 0, "opening Browse does not search");
    assert.equal(detailsCalls.length, 0, "opening Browse does not read model details");
    assert.equal(dom.window.document.querySelectorAll('[data-testid="model-recommendation-chip"]').length, 0);
    assert.equal(fetches, 0);

    await act(async () =>
      (dom.window.document.querySelector('[data-testid="model-library-search"]') as HTMLButtonElement).click(),
    );
    assert.equal(calls.length, 1, "the explicit Search action supplies the result list");
    assert.deepEqual(calls[0], {
      source: "huggingface",
      query: "",
      format: "mlx",
      task: "text-generation",
      sort: "downloads",
    });
    assert.equal(dom.window.document.querySelectorAll('[data-testid="model-recommendation-chip"]').length, 2);
    assert.equal(detailsCalls.length, 0, "rendering chips does not read model details");
    assert.equal(fetches, 0, "rendering recommendations sends no additional request");

    const chooseSize = async (label: string) => {
      const trigger = dom.window.document.querySelector<HTMLButtonElement>('[aria-label="Size"]');
      assert.ok(trigger);
      await act(async () => {
        trigger.dispatchEvent(new dom.window.MouseEvent("pointerdown", { button: 0, bubbles: true }));
        trigger.click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const option = [...dom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (candidate) => candidate.textContent?.trim() === label,
      );
      assert.ok(option, `size option ${label} is rendered`);
      await act(async () => option.click());
    };

    await chooseSize("Up to 2 GB");
    assert.deepEqual(
      [...dom.window.document.querySelectorAll<HTMLElement>('[data-testid="model-recommendation-chip"]')].map(
        (item) => item.dataset.repository,
      ),
      [small.id],
      "the recommendation chips exclude models removed by the active size filter",
    );
    assert.deepEqual(
      [...dom.window.document.querySelectorAll<HTMLElement>('[data-testid="model-library-result"]')].map(
        (item) => item.dataset.repository,
      ),
      [small.id],
    );

    await chooseSize("Any size");
    const checkboxes = [...dom.window.document.querySelectorAll<HTMLButtonElement>('[data-slot="checkbox"]')];
    const fits = checkboxes[0]!;
    const recommendedBox = dom.window.document.querySelector<HTMLButtonElement>('[data-testid="model-library-recommended"]');
    assert.ok(recommendedBox);
    // Row 2454: Browse opens on quantized models that load on this Mac, best fit first.
    assert.equal(fits.getAttribute("aria-checked"), "true", "the Fits filter starts on");
    assert.equal(recommendedBox.getAttribute("aria-checked"), "true", "recommendations start on");
    assert.deepEqual(
      [...dom.window.document.querySelectorAll<HTMLElement>('[data-testid="model-library-result"]')].map(
        (item) => item.dataset.repository,
      ),
      [mediumHuggingFace.id, small.id],
      "the list opens on the recommended quantized fits",
    );
    await act(async () => recommendedBox.click());
    assert.deepEqual(
      [...dom.window.document.querySelectorAll<HTMLElement>('[data-testid="model-library-result"]')].map(
        (item) => item.dataset.repository,
      ),
      [small.id, mediumHuggingFace.id, tight.id],
      "without recommendations the Fits filter still controls the rendered result list",
    );
    await act(async () => fits.click());
    assert.equal(fits.getAttribute("aria-checked"), "false");
    assert.deepEqual(
      [...dom.window.document.querySelectorAll<HTMLElement>('[data-testid="model-library-result"]')].map(
        (item) => item.dataset.repository,
      ),
      [small.id, mediumHuggingFace.id, tight.id, tooLarge.id, unknownKv.id],
      "turning the Fits filter off shows every quantized result",
    );
    await act(async () => fits.click());
    assert.equal(fits.getAttribute("aria-checked"), "true");
    await act(async () => recommendedBox.click());
    assert.deepEqual(
      [...dom.window.document.querySelectorAll<HTMLElement>('[data-testid="model-recommendation-chip"]')].map(
        (item) => item.dataset.repository,
      ),
      [mediumHuggingFace.id, small.id],
      "the chips recommend only comfortable fits from the filtered results",
    );
    assert.deepEqual(
      [...dom.window.document.querySelectorAll<HTMLElement>('[data-testid="model-library-result"]')].map(
        (item) => item.dataset.repository,
      ),
      [mediumHuggingFace.id, small.id],
      "with recommendations back on the list is the recommended pair again",
    );
    assert.equal(detailsCalls.length, 0, "filter changes do not read model details");
    assert.equal(calls.length, 1, "filter changes do not submit another search");
    assert.equal(fetches, 0, "filter changes make no request");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    globalThis.fetch = oldFetch;
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    if (oldResizeObserver) Object.defineProperty(globalThis, "ResizeObserver", oldResizeObserver);
    else Reflect.deleteProperty(globalThis, "ResizeObserver");
    if (oldRequestAnimationFrame) Object.defineProperty(globalThis, "requestAnimationFrame", oldRequestAnimationFrame);
    else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    if (oldCancelAnimationFrame) Object.defineProperty(globalThis, "cancelAnimationFrame", oldCancelAnimationFrame);
    else Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
  }
});
