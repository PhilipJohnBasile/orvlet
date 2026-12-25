// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/flintLowBitLibraryRows2124And2220.test.tsx
// Rows 2124 and 2220 (specs/orvlet-engine-flint-low-bit-experts-rows-2124-2220.md, "Library label"):
// a Flint build whose routed experts are narrower than its projections is marked "Reduced quality"
// in the library, and its fit follows this Mac's memory.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type { OrvletEngineModel, OrvletEngineSupervisorState } from "@orvlet/shared";
import { evaluateLibraryModels } from "../src/settings/model-library/modelLibrarySortFilter.js";

const GIB = 1024 ** 3;

// Sizes are the builds measured on 2026-12-11 (docs/parity-workstreams/receipts/2124-flint-lowbit-20261211/).
function flint(id: string, sizeBytes: number, reducedQuality: boolean | undefined): OrvletEngineModel {
  return {
    id,
    name: id,
    source: "library",
    format: "mlx",
    path: `/models/${id}`,
    sizeBytes,
    quantization: "4-bit",
    kind: "chat",
    readiness: "Ready",
    contextTokens: 131_072,
    capabilities: ["text", "tools"],
    deletable: true,
    ...(reducedQuality === undefined ? {} : { reducedQuality }),
  } as OrvletEngineModel;
}
const TWO_BIT = flint("library/flint-2bit/_root", 13_106_564_363, true);
const THREE_BIT = flint("library/flint-3bit/_root", 17_837_739_835, true);
const INT4 = flint("library/flint-int4/_root", 22_568_912_600, undefined);

function level(model: OrvletEngineModel, memoryGiB: number) {
  return evaluateLibraryModels({ models: [model], memoryTotalBytes: memoryGiB * GIB, estimateContext: 8_192, loadedId: undefined })[0]!.estimate.level;
}

test("the fit verdict follows the build's size and this Mac's memory", () => {
  // Row 2220: the 17.8 GB 3-bit build is offered on a 32 GB Mac and not on smaller ones.
  assert.notEqual(level(THREE_BIT, 32), "too-large");
  assert.equal(level(THREE_BIT, 16), "too-large");
  assert.equal(level(THREE_BIT, 18), "too-large");
  // Row 2124: the 13.1 GB 2-bit build against 16 and 24 GB.
  assert.notEqual(level(TWO_BIT, 24), "too-large");
  assert.equal(level(INT4, 16), "too-large");
  // The estimate grows with the weights, whatever the memory.
  const required = (model: OrvletEngineModel) =>
    evaluateLibraryModels({ models: [model], memoryTotalBytes: 32 * GIB, estimateContext: 8_192, loadedId: undefined })[0]!.estimate.requiredBytes ?? 0;
  assert.ok(required(TWO_BIT) < required(THREE_BIT) && required(THREE_BIT) < required(INT4));
});

test("the library row shows Reduced quality only for a low-bit expert build", async () => {
  const { createRoot } = await import("react-dom/client");
  const { LibraryTab } = await import("../src/settings/model-library/LibraryTab.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const platform = {} as unknown as import("@orvlet/shared").IPlatformService;
  const services = {
    providerSettingsService: new Proxy({}, { get: () => { throw new Error("Unexpected service call"); } }),
  } as unknown as import("@orvlet/services").IServiceAccessor;
  const engine = { process: "running", status: { state: "ready", conditions: { thermalState: 0 } } } as unknown as OrvletEngineSupervisorState;
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(OrvletIntlProvider, {
          children: createElement(PlatformProvider, {
            platform,
            children: createElement(ServiceProvider, {
              services,
              children: createElement(LibraryTab, {
                models: [TWO_BIT, THREE_BIT, INT4],
                logicalCoreCount: 12,
                engine,
                memoryTotalBytes: 32 * GIB,
                apps: [],
                estimateContext: 8_192,
                onEstimateContextChange: () => {},
                onEngineChange: () => {},
                onModelsChange: () => {},
                onRefresh: () => {},
                onReveal: () => {},
              }),
            }),
          }),
        }),
      );
    });
    const row = (id: string) => container.querySelector(`[data-testid="model-library-row"][data-model-id="${id}"]`);
    for (const model of [TWO_BIT, THREE_BIT]) {
      const badge = row(model.id)?.querySelector('[data-testid="model-library-reduced-quality"]');
      assert.ok(badge, `${model.id} shows the label`);
      assert.equal(badge.textContent, "Reduced quality");
      assert.match(badge.getAttribute("title") ?? "", /reduced-quality variant/u);
    }
    assert.ok(row(INT4.id), "the INT4 build is listed");
    assert.equal(row(INT4.id)?.querySelector('[data-testid="model-library-reduced-quality"]'), null);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
