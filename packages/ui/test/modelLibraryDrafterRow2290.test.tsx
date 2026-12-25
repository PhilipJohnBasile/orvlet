// Run from packages/ui with:
// pnpm exec tsx --test test/modelLibraryDrafterRow2290.test.tsx
// specs/orvlet-engine-companion-drafter-download-row-2290.md: Details shows the companion
// drafter's size and the combined download size before anything starts.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, OrvletEngineModelDetails, OrvletEngineSearchResult } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { ModelDetailsDialog } from "../src/settings/model-library/ModelDetailsDialog.js";

const GIB = 1024 ** 3;
const license = { id: "apache-2.0", category: "permissive" as const, requiresAcceptance: false, summary: "Permissive." };
const drafterBytes = 300 * 1024 ** 2;

function details(): OrvletEngineModelDetails {
  return {
    source: "huggingface",
    id: "example/model-MLX-4bit",
    revision: "0123456789abcdef0123456789abcdef01234567",
    format: "mlx",
    gated: "false",
    license,
    files: [
      { path: "config.json", size: 1024 },
      { path: "model.safetensors", size: 2 * GIB - 1024 },
    ],
    totalBytes: 2 * GIB,
    variants: [],
    weightBytes: 2 * GIB,
    contextTokens: 131_072,
    quantization: "4-bit",
    shape: { layers: 32, kvHeads: 8, headSize: 128 },
    capabilities: ["text"],
    drafter: {
      kind: "dflash2",
      files: [
        { path: "draft/config.json", size: 1024 },
        { path: "draft/model.safetensors", size: drafterBytes - 1024 },
      ],
      totalBytes: drafterBytes,
    },
  } as OrvletEngineModelDetails;
}

function result(): OrvletEngineSearchResult {
  return {
    source: "huggingface",
    id: details().id,
    author: "example",
    format: "mlx",
    downloads: 1,
    likes: 0,
    license,
    tags: [],
  } as unknown as OrvletEngineSearchResult;
}

async function mount(companionTerms?: NonNullable<OrvletEngineModelDetails["drafter"]>["licenseEvidence"]) {
  let fetches = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const downloads: Array<Record<string, unknown>> = [];
  const services = {
    providerSettingsService: {
      async getOrvletEngineModelDetails(repository?: string) {
        if (repository && repository !== details().id) return new Promise<OrvletEngineModelDetails>(() => {});
        const value = details();
        if (companionTerms && value.drafter) value.drafter.licenseEvidence = companionTerms;
        return value;
      },
      async startOrvletEngineDownload(request: Record<string, unknown>) {
        downloads.push(request);
      },
    },
  };
  const platform = { openExternal: () => {} } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = async (selectedResult = result()) => {
    await act(async () => {
    root.render(
      createElement(PlatformProvider, {
        platform,
        children: createElement(ServiceProvider, {
          services: services as never,
          children: createElement(ModelDetailsDialog, {
            result: selectedResult,
            models: [],
            memoryTotalBytes: undefined,
            estimateContext: 4096,
            onClose: () => {},
            onDownloadStarted: () => {},
          }),
        }),
      }),
    );
    });
  };
  await render();
  const body = testDom.window.document.body;
  const text = (testId: string) => body.querySelector(`[data-testid="${testId}"]`)?.textContent ?? "";
  const cleanup = async () => {
    await act(async () => root.unmount());
    globalThis.fetch = priorFetch;
  };
  return { body, text, downloads, cleanup, show: render, fetches: () => fetches };
}

test("Details shows the drafter size and the combined download before the user starts", async () => {
  const view = await mount();
  try {
    assert.match(view.text("model-library-drafter-size"), /Includes its companion drafter \(300 MB\); combined download 2\.3 GB\./);
    const download = view.body.querySelector<HTMLButtonElement>('[data-testid="model-library-download"]')!;
    assert.match(download.textContent ?? "", /Download 2\.3 GB/);
    assert.equal(download.disabled, true, "an older Engine without companion license evidence cannot admit a new companion download");
    assert.equal(view.downloads.length, 0, "showing the size starts no download");
    assert.equal(view.fetches(), 0);
  } finally {
    await view.cleanup();
  }
});


test("companion acceptance gates Download and the request binds its terms and exact preview revision", async () => {
  const acceptanceKey = "a".repeat(64);
  const view = await mount({source:"huggingface",repository:details().id,revision:details().revision,
    scope:"companion-card",license:{id:"cc-by-nc-4.0",category:"non-commercial",requiresAcceptance:true,summary:"Companion terms."},
    evidenceFiles:[],acceptanceKey});
  try {
    const download = view.body.querySelector<HTMLButtonElement>('[data-testid="model-library-download"]')!;
    assert.equal(download.disabled, true);
    assert.match(view.text("model-library-companion-license"), /companion's own model card/u);
    assert.match(view.text("model-library-companion-license"), /DFlash 2/u);
    assert.match(view.text("model-library-companion-license"), /Runtime compatibility, correctness and speed remain unverified/u);
    const accept = view.body.querySelector<HTMLButtonElement>('[data-testid="model-library-accept-companion-license"]')!;
    await act(async () => accept.click()); assert.equal(download.disabled, false);
    await act(async () => download.click());
    assert.equal(view.downloads.length, 1);
    assert.equal(view.downloads[0]?.acceptCompanionLicense, acceptanceKey);
    assert.equal(view.downloads[0]?.revision, details().revision);
    assert.equal(view.downloads[0]?.expectedRevision, details().revision);
    assert.equal(view.fetches(), 0);
  } finally { await view.cleanup(); }
});


test("a pending new selection cannot use the old details or companion consent", async () => {
  const view = await mount({source:"huggingface",repository:details().id,revision:details().revision,
    scope:"companion-card",license:{id:"other",category:"restrictive",requiresAcceptance:true,summary:"Review terms."},
    evidenceFiles:[],acceptanceKey:"a".repeat(64)});
  try {
    const accept = view.body.querySelector<HTMLButtonElement>('[data-testid="model-library-accept-companion-license"]')!;
    await act(async () => accept.click());
    assert.equal(view.body.querySelector<HTMLButtonElement>('[data-testid="model-library-download"]')!.disabled, false);
    await view.show({...result(),id:"other/pending-model"});
    assert.equal(view.body.querySelector('[data-testid="model-library-companion-license"]'), null);
    assert.equal(view.body.querySelector<HTMLButtonElement>('[data-testid="model-library-download"]')?.disabled ?? true, true);
    assert.equal(view.downloads.length,0);
  } finally { await view.cleanup(); }
});
