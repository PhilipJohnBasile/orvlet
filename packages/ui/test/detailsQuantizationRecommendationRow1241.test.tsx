// Run from packages/ui with:
// pnpm exec tsx --test test/detailsQuantizationRecommendationRow1241.test.tsx
// specs/model-quantization-recommendations-v153-row-1241.md: Browse → Details marks the GGUF variant
// recommended for this Mac's memory, logical cores and Engine thermal state, defaults to it until the
// user picks a variant, never replaces the user's pick, and shows only a target for MLX.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type {
  IPlatformService,
  OrvletEngineModelDetails,
  OrvletEngineSearchResult,
  OrvletEngineSupervisorState,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { ModelDetailsDialog } from "../src/settings/model-library/ModelDetailsDialog.js";

const GIB = 1024 ** 3;
const license = { id: "apache-2.0", category: "permissive" as const, requiresAcceptance: false, summary: "Permissive." };

function variant(quantization: string, totalBytes: number) {
  const name = `model-${quantization}.gguf`;
  return { name, quantization, files: [{ path: name, size: totalBytes }], totalBytes };
}

// The live Hugging Face GGUF listing has no layer shape (real-app run 2026-10-14).
let listsNoShape = false;

function details(format: "gguf" | "mlx"): OrvletEngineModelDetails {
  return {
    source: "huggingface",
    id: format === "gguf" ? "example/model-GGUF" : "example/model-MLX-4bit",
    revision: "0123456789abcdef0123456789abcdef01234567",
    format,
    gated: "false",
    license,
    files: [],
    totalBytes: 40 * GIB,
    variants:
      format === "gguf"
        ? [variant("Q4_K_M", 5 * GIB), variant("Q5_K_M", 6 * GIB), variant("Q6_K", 7 * GIB), variant("Q8_0", 9 * GIB)]
        : [],
    weightBytes: 5 * GIB,
    contextTokens: 131_072,
    quantization: format === "mlx" ? "4-bit" : null,
    shape: listsNoShape ? null : { layers: 32, kvHeads: 8, headSize: 128 },
    capabilities: [],
  };
}

function result(format: "gguf" | "mlx"): OrvletEngineSearchResult {
  return {
    source: "huggingface",
    id: details(format).id,
    author: "example",
    format,
    downloads: 1,
    likes: 0,
    parameterCount: 8_000_000_000,
    license,
  } as unknown as OrvletEngineSearchResult;
}

function engine(thermalState: number, process: "running" | "stopped" = "running"): OrvletEngineSupervisorState {
  return { process, generation: 1, status: { conditions: { thermalState } } } as unknown as OrvletEngineSupervisorState;
}

async function mount(format: "gguf" | "mlx") {
  const downloads: Array<Record<string, unknown>> = [];
  let fetches = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const services = {
    providerSettingsService: {
      async getOrvletEngineModelDetails() {
        return details(format);
      },
      async startOrvletEngineDownload(request: Record<string, unknown>) {
        downloads.push(request);
      },
    },
  };
  const platform = { openExternal: () => {} } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (props: { logicalCoreCount?: number; engine?: OrvletEngineSupervisorState; estimateContext?: 4096 | 131072 }) =>
    act(async () => {
      root.render(
        createElement(PlatformProvider, {
          platform,
          children: createElement(ServiceProvider, {
            services: services as never,
            children: createElement(ModelDetailsDialog, {
              result: result(format),
              models: [],
              memoryTotalBytes: 64 * GIB,
              logicalCoreCount: props.logicalCoreCount,
              engine: props.engine,
              estimateContext: props.estimateContext ?? 4096,
              onClose: () => {},
              onDownloadStarted: () => {},
            }),
          }),
        }),
      );
    });
  const body = testDom.window.document.body;
  const checked = () => body.querySelector<HTMLInputElement>('input[name="gguf-variant"]:checked')?.value;
  const badged = () =>
    [...body.querySelectorAll('[data-testid="model-library-recommended-variant"]')].map(
      (badge) => badge.closest("label")?.querySelector<HTMLInputElement>("input")?.value,
    );
  const advice = () => body.querySelector('[data-testid="model-library-quantization-advice"]')?.textContent ?? "";
  const cleanup = async () => {
    await act(async () => root.unmount());
    globalThis.fetch = priorFetch;
  };
  return { render, checked, badged, advice, downloads, body, cleanup, fetches: () => fetches };
}

test("Details marks and defaults to the recommended GGUF variant and never replaces the user's pick", async () => {
  const view = await mount("gguf");
  try {
    await view.render({ logicalCoreCount: 12, engine: engine(0) });
    assert.match(view.advice(), /Target: MLX 6-bit \/ GGUF Q6_K/);
    assert.match(view.advice(), /64 GB of unified memory, 12 logical cores, and nominal thermal state/);
    assert.deepEqual(view.badged(), ["model-Q6_K.gguf"]);
    assert.equal(view.checked(), "model-Q6_K.gguf", "the recommendation is the default until the user picks");

    // A serious thermal reading lowers the target; the default follows while the user has not picked.
    await view.render({ logicalCoreCount: 12, engine: engine(2) });
    assert.deepEqual(view.badged(), ["model-Q4_K_M.gguf"]);
    assert.equal(view.checked(), "model-Q4_K_M.gguf");
    // Four logical cores also target 4-bit at a nominal reading.
    await view.render({ logicalCoreCount: 4, engine: engine(0) });
    assert.deepEqual(view.badged(), ["model-Q4_K_M.gguf"]);

    // The user's pick stays when the recommendation changes again.
    const q5 = view.body.querySelector<HTMLInputElement>('input[value="model-Q5_K_M.gguf"]')!;
    await act(async () => q5.click());
    assert.equal(view.checked(), "model-Q5_K_M.gguf");
    await view.render({ logicalCoreCount: 12, engine: engine(0) });
    assert.deepEqual(view.badged(), ["model-Q6_K.gguf"]);
    assert.equal(view.checked(), "model-Q5_K_M.gguf");

    // Download stays explicit and carries the user's choice.
    assert.equal(view.downloads.length, 0, "recommending starts no download");
    const download = view.body.querySelector<HTMLButtonElement>('[data-testid="model-library-download"]')!;
    await act(async () => download.click());
    assert.equal(view.downloads.length, 1);
    assert.equal(view.downloads[0]!.variant, "model-Q5_K_M.gguf");
    assert.equal(view.fetches(), 0);
  } finally {
    await view.cleanup();
  }
});

test("missing hardware facts show the recommendation as unavailable and keep the existing default", async () => {
  const view = await mount("gguf");
  try {
    await view.render({ logicalCoreCount: 12, engine: engine(0, "stopped") });
    assert.match(view.advice(), /Unavailable: the recommendation needs/);
    assert.deepEqual(view.badged(), []);
    assert.equal(view.checked(), "model-Q4_K_M.gguf");
    await view.render({ logicalCoreCount: undefined, engine: engine(0) });
    assert.match(view.advice(), /Unavailable/);
    assert.deepEqual(view.badged(), []);
    // Once every fact is present the recommendation appears and, with no pick yet, becomes the default.
    // At 128K, Q6_K (7 GB weights + 16 GB KV cache + 3 GB overhead) is still a comfortable fit on 64 GB.
    await view.render({ logicalCoreCount: 12, engine: engine(0), estimateContext: 131072 });
    assert.deepEqual(view.badged(), ["model-Q6_K.gguf"]);
    assert.equal(view.checked(), "model-Q6_K.gguf");
    assert.equal(view.fetches(), 0);
  } finally {
    await view.cleanup();
  }
});

test("MLX Details shows the target beside the repository's quantization without substituting it", async () => {
  const view = await mount("mlx");
  try {
    await view.render({ logicalCoreCount: 12, engine: engine(1) });
    assert.match(view.advice(), /Target: MLX 5-bit \/ GGUF Q5_K_M/);
    assert.match(view.advice(), /This repository is 4-bit; the MLX target for this Mac is 5-bit/);
    assert.deepEqual(view.badged(), []);
    assert.equal(view.body.querySelectorAll('input[name="gguf-variant"]').length, 0);
    assert.equal(view.downloads.length, 0);
  } finally {
    await view.cleanup();
  }
});

test("a shape-less GGUF repository still gets a recommendation with the KV cache said to be assumed", async () => {
  listsNoShape = true;
  const view = await mount("gguf");
  try {
    await view.render({ logicalCoreCount: 12, engine: engine(0) });
    assert.deepEqual(view.badged(), ["model-Q6_K.gguf"]);
    assert.equal(view.checked(), "model-Q6_K.gguf");
    assert.match(view.advice(), /KV cache assumed from typical models of this size because the repository lists no layer shape/);
    assert.equal(view.fetches(), 0);
  } finally {
    listsNoShape = false;
    await view.cleanup();
  }
});
