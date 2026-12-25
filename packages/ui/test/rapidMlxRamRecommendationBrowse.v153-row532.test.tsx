// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/rapidMlxRamRecommendationBrowse.v153-row532.test.tsx
// Row 532: recommendations stay inside the explicit Browse search and qualify memory only when
// the selected context has a KV working-set estimate.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { OrvletEngineModel, OrvletEngineSearchResult } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { BrowseTab } from "../src/settings/model-library/BrowseTab.js";

const GIB = 1024 ** 3;
const licenses: OrvletEngineSearchResult["license"] = {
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
    license: licenses,
    tags: [],
    // Row 2454: Browse opens on quantized models only; these results are quantized MLX builds.
    quantization: "4-bit",
    ...overrides,
  };
}

test("Browse makes no request until submit and Recommended shows only comfortable, KV-estimated results", async () => {
  const calls: Array<{ source?: string }> = [];
  const results = [
    result({ id: "test/comfortable", weightBytes: 4 * GIB, parameterCount: 8_000_000_000, contextTokens: 32_768 }),
    result({ id: "test/tight", weightBytes: 7 * GIB, parameterCount: 8_000_000_000, contextTokens: 32_768 }),
    result({ id: "test/too-large", weightBytes: 12 * GIB, parameterCount: 8_000_000_000, contextTokens: 32_768 }),
    result({ id: "test/missing-kv", weightBytes: 2 * GIB, parameterCount: null, contextTokens: 32_768 }),
  ];
  const services = {
    providerSettingsService: {
      // The Library tab's model trio card reads the provider settings view; these tests do not exercise it.
      onDidChange: () => ({ dispose() {} }),
      getView: () => new Promise(() => {}),
      async searchOrvletEngineModels(request: { source?: string }) {
        calls.push(request);
        return results;
      },
    },
  } as unknown as IServiceAccessor;
  const models: readonly OrvletEngineModel[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        createElement(
          ServiceProvider,
          { services },
          createElement(BrowseTab, {
            models,
            downloads: [],
            memoryTotalBytes: 16 * GIB,
            onDownloadStarted: () => undefined,
            estimateContext: 8_192,
            onEstimateContextChange: () => undefined,
          }),
        ),
      ),
    );

    assert.equal(calls.length, 0, "opening Browse does not query a hub");
    assert.equal(container.querySelectorAll('[data-testid="model-library-result"]').length, 0);

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="model-library-search"]')!.click());
    assert.equal(calls.length, 1, "Search is the only request in this flow");
    assert.equal(calls[0]?.source, "huggingface");
    // Row 2454: Fits this Mac, Quantized only and Recommended start on, so the search already
    // opens on the one comfortable, KV-estimated result.
    assert.deepEqual(
      [...container.querySelectorAll<HTMLElement>('[data-testid="model-library-result"]')].map((row) => row.dataset.repository),
      ["test/comfortable"],
    );

    // Turning the three default filters off shows the whole result page, still without a request.
    const boxByLabel = (label: string) => {
      const entry = [...container.querySelectorAll("label")].find((candidate) => candidate.textContent?.includes(label));
      const box = entry?.querySelector<HTMLButtonElement>('[data-slot="checkbox"]');
      assert.ok(box, `the ${label} filter checkbox is shown`);
      return box;
    };
    for (const label of ["Fits this Mac", "Quantized only", "Recommended for this Mac"]) {
      const box = boxByLabel(label);
      assert.equal(box.getAttribute("aria-checked"), "true", `the ${label} filter starts on (row 2454)`);
      await act(async () => box.click());
    }
    assert.equal(container.querySelectorAll('[data-testid="model-library-result"]').length, results.length);
    assert.equal(calls.length, 1, "changing the filters reuses the current result page");

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="model-library-recommended"]')!.click());
    assert.equal(calls.length, 1, "selecting the recommendation filter reuses the current result page");
    const visible = [...container.querySelectorAll<HTMLElement>('[data-testid="model-library-result"]')];
    assert.deepEqual(visible.map((row) => row.dataset.repository), ["test/comfortable"]);
    assert.equal(visible[0]?.querySelector('[data-testid="model-fit-badge"]')?.getAttribute("data-fit"), "fits");
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
