// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// UI test for Hub GGUF picker Unsloth Dynamic V3.1 badges, Apple Silicon alignment hints,
// and MoE Over-Quantization Crossover Warning banners (row 3274).
// Run from packages/ui with: pnpm exec tsx --test test/quantAdvisorV3Picker.row3274.test.tsx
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
import { BrowseInspectorDownloadCard } from "../src/settings/model-library/BrowseInspectorDownloadCard.js";
import { ModelDetailsDialog } from "../src/settings/model-library/ModelDetailsDialog.js";

const GIB = 1024 ** 3;
const LICENSE = { id: "apache-2.0", category: "permissive" as const, requiresAcceptance: false, summary: "Permissive." };

const LARGE_MOE_DETAILS: OrvletEngineModelDetails = {
  source: "huggingface",
  id: "unsloth/Qwen3-235B-A22B-GGUF",
  revision: "0123456789abcdef0123456789abcdef01234567",
  format: "gguf",
  gated: "false",
  license: LICENSE,
  files: [],
  totalBytes: 180 * GIB,
  variants: [
    { name: "Qwen3-235B-A22B-UD-IQ1_S.gguf", quantization: "UD-IQ1_S", files: [{ path: "Qwen3-235B-A22B-UD-IQ1_S.gguf", size: 52 * GIB }], totalBytes: 52 * GIB },
    { name: "Qwen3-235B-A22B-UD-Q4_K_XL.gguf", quantization: "UD-Q4_K_XL", files: [{ path: "Qwen3-235B-A22B-UD-Q4_K_XL.gguf", size: 132 * GIB }], totalBytes: 132 * GIB },
    { name: "Qwen3-235B-A22B-Q4_0.gguf", quantization: "Q4_0", files: [{ path: "Qwen3-235B-A22B-Q4_0.gguf", size: 125 * GIB }], totalBytes: 125 * GIB },
  ],
  parameterCount: 235_000_000_000,
  architecture: "qwen3_moe",
  contextTokens: 131_072,
  shape: { layers: 94, kvHeads: 4, headSize: 128 },
  capabilities: ["tools", "reasoning"],
  card: "Unsloth Dynamic V3.1 GGUFs.\n--tensor-type token_embd.weight=Q8_0 --tensor-type output.weight=Q8_0",
};

const SEARCH_RESULT = {
  source: "huggingface",
  id: LARGE_MOE_DETAILS.id,
  author: "unsloth",
  format: "gguf",
  downloads: 1000,
  likes: 50,
  parameterCount: 235_000_000_000,
  architecture: "qwen3_moe",
  license: LICENSE,
} as unknown as OrvletEngineSearchResult;

const ENGINE = {
  process: "running",
  generation: 1,
  status: { conditions: { thermalState: 0 }, memory: { budgetBytes: 80 * GIB } },
} as unknown as OrvletEngineSupervisorState;

test("ModelDetailsDialog displays Dynamic V3.1 badges, MoE crossover warning for UD-IQ1_S, and Apple Silicon Q4_0 alignment", async () => {
  let fetches = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;

  const services = {
    providerSettingsService: {
      async getOrvletEngineModelDetails() {
        return LARGE_MOE_DETAILS;
      },
      async startOrvletEngineDownload() {},
    },
  };
  const platform = { openExternal: () => {} } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(PlatformProvider, {
          platform,
          children: createElement(ServiceProvider, {
            services: services as never,
            children: createElement(ModelDetailsDialog, {
              result: SEARCH_RESULT,
              models: [],
              memoryTotalBytes: 96 * GIB,
              logicalCoreCount: 16,
              engine: ENGINE,
              estimateContext: 4096,
              onClose: () => {},
              onDownloadStarted: () => {},
            }),
          }),
        }),
      );
    });

    const body = testDom.window.document.body;
    // Dynamic V3.1 inline badges appear for UD-IQ1_S and UD-Q4_K_XL variants.
    const badges = [...body.querySelectorAll('[data-testid="quant-v3-unsloth-badge"]')];
    assert.equal(badges.length, 2);
    assert.equal(badges[0]?.textContent, "Dynamic V3.1");

    // On 96 GB Mac, UD-IQ1_S (52 GB) fits comfortably and is selected by default -> crossover warning fires.
    const warning = body.querySelector('[data-testid="quant-v3-moe-crossover-warning"]');
    assert.ok(warning, "MoE over-quantization crossover warning banner renders for UD-IQ1_S on 235B MoE");
    assert.match(warning.textContent ?? "", /Over-quantization crossover warning/u);
    assert.match(warning.textContent ?? "", /27B–35B/u);
    const dynamicCard = body.querySelector('[data-testid="quant-v3-unsloth-card"]');
    assert.match(dynamicCard?.textContent ?? "", /token_embd\.weight -> Q8_0/u);

    // Switching to Q4_0 removes the crossover warning and shows Apple Silicon uniform-block alignment.
    const q40Radio = body.querySelector<HTMLInputElement>('input[value="Qwen3-235B-A22B-Q4_0.gguf"]')!;
    await act(async () => q40Radio.click());
    assert.equal(body.querySelector('[data-testid="quant-v3-moe-crossover-warning"]'), null);
    const alignment = body.querySelector('[data-testid="quant-v3-apple-alignment"]');
    assert.equal(alignment?.getAttribute("data-alignment"), "aligned");
    assert.match(alignment?.textContent ?? "", /uniform 32-weight blocks/u);
    assert.equal(fetches, 0);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = priorFetch;
  }
});

test("BrowseInspectorDownloadCard renders Dynamic V3.1 metadata and MoE crossover warning offline", async () => {
  const services = {
    providerSettingsService: { async startOrvletEngineDownload() {} },
  };
  const platform = { openExternal: () => {} } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(PlatformProvider, {
          platform,
          children: createElement(ServiceProvider, {
            services: services as never,
            children: createElement(BrowseInspectorDownloadCard, {
              repositoryId: LARGE_MOE_DETAILS.id,
              source: "huggingface",
              format: "gguf",
              previewFitInput: { totalMemoryBytes: 96 * GIB, weightsBytes: 52 * GIB },
              details: LARGE_MOE_DETAILS,
              loadingDetails: false,
              detailsError: null,
              models: [],
              memoryTotalBytes: 96 * GIB,
              logicalCoreCount: 16,
              engine: ENGINE,
              estimateContext: 4096,
              parameterCount: LARGE_MOE_DETAILS.parameterCount,
              onDetailsUpdated: () => {},
              onRequestLiveDetails: () => {},
              onDownloadStarted: () => {},
            }),
          }),
        }),
      );
    });

    assert.ok(container.querySelector('[data-testid="quant-v3-moe-crossover-warning"]'));
    assert.ok(container.querySelector('[data-testid="model-library-quantization-advice"]'));
    assert.match(container.querySelector('[data-testid="quant-v3-unsloth-card"]')?.textContent ?? "", /Dynamic V3\.1/u);
    assert.equal(container.querySelector('[data-testid="quant-v3-apple-alignment"]')?.getAttribute("data-alignment"), "irregular-superblock");
  } finally {
    await act(async () => root.unmount());
  }
});
