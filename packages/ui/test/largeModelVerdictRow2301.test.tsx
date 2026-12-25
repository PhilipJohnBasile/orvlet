// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/largeModelVerdictRow2301.test.tsx
// Ledger row 2301: the Model library states before download whether a build fits fully in memory,
// only with SSD expert paging (with a measured rate when one exists), or not at all
// (specs/large-models-model-library-rows-2300-2301.md).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, OrvletEngineModelDetails, OrvletEngineSearchResult, RecognisedLargeModel } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { LargeModelLibraryEntry } from "../src/settings/model-library/LargeModelLibraryEntry.js";
import { ModelDetailsDialog } from "../src/settings/model-library/ModelDetailsDialog.js";

const GIB = 1024 ** 3;
const license = { id: "apache-2.0", category: "permissive" as const, requiresAcceptance: false, summary: "Permissive." };

function pagingEntry(): RecognisedLargeModel {
  return {
    id: "jangh-size-fixture",
    repository: "example/jangh-pack",
    name: "JANGH2 pack (size fixture)",
    vendor: "Example",
    totalParameters: 100_000_000_000,
    activeParameters: 10_000_000_000,
    format: "MLX",
    quantization: "JANGH2",
    totalBytes: 200 * GIB,
    routedExpertBytes: 180 * GIB,
    pagedResidentBytes: 40 * GIB,
    expertPaging: "jangh",
    license,
    sizeReported: false,
    sizeSource: "Fixture for the paging verdict.",
    measuredPagingSpeed: {
      tokensPerSecond: 0.23,
      machine: "this Mac, 128 GB",
      note: "48 tokens in 213 s at a 40 GiB budget",
    },
    summary: "A mixture-of-experts pack used to render the paging verdict.",
  };
}

function details(weightGiB: number): OrvletEngineModelDetails {
  return {
    source: "huggingface",
    id: `example/model-${weightGiB}gib`,
    revision: "0123456789abcdef0123456789abcdef01234567",
    format: "mlx",
    gated: "false",
    license,
    files: [{ path: "model.safetensors", size: weightGiB * GIB }],
    totalBytes: weightGiB * GIB,
    variants: [],
    weightBytes: weightGiB * GIB,
    contextTokens: 131_072,
    quantization: "4-bit",
    shape: { layers: 32, kvHeads: 8, headSize: 128 },
    capabilities: ["text"],
  } as OrvletEngineModelDetails;
}

function result(id: string): OrvletEngineSearchResult {
  return { source: "huggingface", id, author: "example", format: "mlx", downloads: 1, likes: 0, license, tags: [] } as unknown as OrvletEngineSearchResult;
}

test("a build that needs paging shows that verdict and its measured rate, not a silent fit", async () => {
  let fetches = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(LargeModelLibraryEntry, {
          entry: pagingEntry(),
          memoryTotalBytes: 128 * GIB,
          freeDiskBytes: 500 * GIB,
        }),
      );
    });
    const verdict = container.querySelector<HTMLElement>('[data-testid="large-model-verdict"]')!;
    assert.equal(verdict.dataset.verdict, "ssd-paging");
    const text = verdict.textContent ?? "";
    assert.match(text, /Runs only with SSD expert paging/u);
    assert.match(text, /about 43 GB stays in memory/u);
    assert.match(text, /180 GB of routed experts page from the SSD/u);
    assert.match(text, /About 0\.23 tokens\/s measured with SSD paging on this Mac, 128 GB/u);
    assert.equal(viewButtons(container).length, 0, "the recognised build still offers no download");
    assert.equal(fetches, 0);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = priorFetch;
  }
});

function viewButtons(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>("button")];
}

async function mountDetails(weightGiB: number, returnedWeightGiB = weightGiB) {
  let fetches = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const downloads: Array<Record<string, unknown>> = [];
  const services = {
    providerSettingsService: {
      async getOrvletEngineModelDetails() {
        return details(returnedWeightGiB);
      },
      async startOrvletEngineDownload(request: Record<string, unknown>) {
        downloads.push(request);
      },
    },
  };
  const platform = { openExternal: () => {} } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(PlatformProvider, {
        platform,
        children: createElement(ServiceProvider, {
          services: services as never,
          children: createElement(ModelDetailsDialog, {
            result: result(`example/model-${weightGiB}gib`),
            models: [],
            memoryTotalBytes: 128 * GIB,
            freeDiskBytes: 116 * GIB,
            estimateContext: 4096,
            onClose: () => {},
            onDownloadStarted: () => {},
          }),
        }),
      }),
    );
  });
  const body = testDom.window.document.body;
  return {
    body,
    downloads,
    fetches: () => fetches,
    cleanup: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = priorFetch;
    },
  };
}

test("Details states a small model fits fully in memory before Download", async () => {
  const view = await mountDetails(2);
  try {
    const verdict = view.body.querySelector<HTMLElement>('[data-testid="model-library-run-plan"]')!;
    assert.equal(verdict.dataset.residency, "resident");
    assert.match(verdict.textContent ?? "", /Runs fully in memory/u);
    assert.match(verdict.textContent ?? "", /2\.0 GiB of selected files plus 10 GiB disk headroom/u);
    const download = view.body.querySelector<HTMLButtonElement>('[data-testid="model-library-download"]')!;
    assert.equal(download.disabled, false);
    assert.equal(view.downloads.length, 0, "showing the verdict starts no download");
    assert.equal(view.fetches(), 0);
  } finally {
    await view.cleanup();
  }
});

test("Details states a 200 GB model cannot run and cannot be downloaded here", async () => {
  const view = await mountDetails(200);
  try {
    const verdict = view.body.querySelector<HTMLElement>('[data-testid="model-library-run-plan"]')!;
    assert.equal(verdict.dataset.residency, "cannot-run");
    const text = verdict.textContent ?? "";
    assert.match(text, /Cannot be downloaded with the reserved headroom: 210 GiB is needed and 116 GiB is free/u);
    assert.match(text, /target weights 200 GiB/u);
    assert.equal(view.downloads.length, 0);
    assert.equal(view.fetches(), 0);
  } finally {
    await view.cleanup();
  }
});

test("a mismatched details response ends loading and keeps Download disabled", async () => {
  const view = await mountDetails(2, 200);
  try {
    assert.match(view.body.textContent ?? "", /returned details do not match the selected model/u);
    assert.equal(view.body.querySelector<HTMLButtonElement>('[data-testid="model-library-download"]')?.disabled, true);
    assert.equal(view.downloads.length, 0);
  } finally {
    await view.cleanup();
  }
});
