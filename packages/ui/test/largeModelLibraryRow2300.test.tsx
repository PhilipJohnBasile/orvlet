// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/largeModelLibraryRow2300.test.tsx
// Ledger row 2300: the Model library recognises Muse Spark Open, shows its Muse Model License and
// states that its 3-bit build cannot run on this 128 GB Mac, before any download starts
// (specs/large-models-model-library-rows-2300-2301.md).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  MUSE_MODEL_LICENSE,
  MUSE_SPARK_OPEN_3BIT_BYTES,
  MUSE_SPARK_OPEN_REPOSITORY,
  RECOGNISED_LARGE_MODELS,
  recognisedLargeModel,
} from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";

const GIB = 1024 ** 3;

test("the catalogue names the real Muse Spark repository, its licence and the reported 3-bit size", () => {
  const entry = recognisedLargeModel("muse-spark-open");
  assert.ok(entry);
  assert.equal(entry.repository, "meta-models/Muse-Spark-Open-816B-A42B");
  assert.equal(entry.totalParameters, 816_000_000_000);
  assert.equal(entry.activeParameters, 42_000_000_000);
  assert.equal(entry.quantization, "3-bit");
  assert.equal(entry.totalBytes, 344 * GIB);
  assert.equal(entry.sizeReported, true);
  assert.match(entry.sizeSource, /community report, 2026-10-26/u);
  assert.equal(entry.license, MUSE_MODEL_LICENSE);
  assert.equal(entry.license.name, "Muse Model License");
  assert.equal(entry.license.category, "restrictive");
  assert.equal(entry.license.requiresAcceptance, true);
  assert.match(entry.license.summary, /not an OSI licence/u);
  assert.equal(MUSE_SPARK_OPEN_REPOSITORY, entry.repository);
  assert.equal(MUSE_SPARK_OPEN_3BIT_BYTES, 344 * GIB);
  assert.equal(RECOGNISED_LARGE_MODELS.length, 1, "only the documented build is listed");
});

async function renderCard(memoryTotalBytes: number | undefined) {
  let fetches = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const { LargeModelLibraryEntry } = await import("../src/settings/model-library/LargeModelLibraryEntry.js");
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(LargeModelLibraryEntry, {
        entry: RECOGNISED_LARGE_MODELS[0]!,
        memoryTotalBytes,
        freeDiskBytes: 116 * GIB,
      }),
    );
  });
  return {
    container,
    fetches: () => fetches,
    cleanup: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = priorFetch;
    },
  };
}

test("a 128 GB Mac sees the licence and that Muse Spark's 3-bit build cannot run here, with no download action", async () => {
  const view = await renderCard(128 * GIB);
  try {
    const card = view.container.querySelector<HTMLElement>('[data-testid="large-model-entry"]')!;
    assert.equal(card.dataset.model, "muse-spark-open");
    assert.equal(card.dataset.verdict, "cannot-run");
    const text = card.textContent ?? "";
    assert.match(text, /Muse Spark Open \(816B total, 42B active\)/u);
    assert.match(view.container.querySelector('[data-testid="large-model-license"]')!.textContent ?? "", /Muse Model License/u);
    assert.match(view.container.querySelector('[data-testid="large-model-license"]')!.textContent ?? "", /not an OSI licence/u);
    const verdict = view.container.querySelector('[data-testid="large-model-verdict"]')!.textContent ?? "";
    assert.match(verdict, /Cannot run on this Mac \(128 GB\)/u);
    assert.match(text, /About 344\.0 GB \(3-bit MLX\)/u, "the 3-bit build's size is shown");
    assert.match(verdict, /about 347 GB while loaded/u, "weights plus runtime overhead are compared with memory");
    assert.match(verdict, /271% of this Mac's 128 GB/u, "the size is compared with this Mac's memory");
    assert.match(text, /qualified only for Naive-N0\.5 JANGH packs/i);
    assert.match(text, /does not start a download or a request/u);
    assert.equal(view.container.querySelector('[data-testid="large-model-download"]'), null);
    assert.equal(view.container.querySelectorAll("button").length, 0, "a recognised build offers no action");
    assert.equal(view.fetches(), 0, "showing the card sends no request");
  } finally {
    await view.cleanup();
  }
});

test("without this Mac's memory the card refuses to guess a fit", async () => {
  const view = await renderCard(undefined);
  try {
    const card = view.container.querySelector<HTMLElement>('[data-testid="large-model-entry"]')!;
    assert.equal(card.dataset.verdict, "unknown", "missing memory is unknown, not a fit");
    assert.match(card.textContent ?? "", /This Mac's memory could not be read/u);
    assert.equal(view.fetches(), 0);
  } finally {
    await view.cleanup();
  }
});

test("Browse lists the recognised Muse Spark card above the search and sends nothing", async () => {
  let fetches = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const { BrowseTab } = await import("../src/settings/model-library/BrowseTab.js");
  const services = {
    providerSettingsService: {
      // The Library tab's model trio card reads the provider settings view; these tests do not exercise it.
      onDidChange: () => ({ dispose() {} }),
      getView: () => new Promise(() => {}),
      async startOrvletEngineDownload() {
        throw new Error("no download in this test");
      },
      async searchOrvletEngineModels() {
        return [];
      },
      async getOrvletEngineModelDetails() {
        throw new Error("no details in this test");
      },
    },
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(
          ServiceProvider,
          { services: services as never },
          createElement(BrowseTab, {
            models: [],
            downloads: [],
            memoryTotalBytes: 128 * GIB,
            freeDiskBytes: 104 * GIB,
            estimateContext: 4096,
            onEstimateContextChange: () => {},
            onDownloadStarted: () => {},
          }),
        ),
      );
    });
    const form = container.querySelector('[data-testid="model-library-search-input"]');
    assert.ok(form, "Browse puts the search input first");
    const specialistsTab = container.querySelector<HTMLButtonElement>('[data-testid="model-library-curated-specialists"]');
    assert.ok(specialistsTab, "Browse exposes the Frontier & Watchlist curated shelf");
    await act(async () => specialistsTab.click());
    const card = container.querySelector<HTMLElement>('[data-testid="large-model-entry"]');
    assert.ok(card, "Browse shows the recognised build in Frontier & Watchlist");
    assert.equal(card.dataset.model, "muse-spark-open");
    assert.equal(card.dataset.verdict, "cannot-run");
    assert.match(card.textContent ?? "", /Muse Model License/u);
    assert.equal(fetches, 0);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = priorFetch;
  }
});
