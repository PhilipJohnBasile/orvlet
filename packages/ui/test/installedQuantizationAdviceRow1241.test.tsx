import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { OrvletEngineModel } from "@orvlet/shared";
import { recommendInstalledQuantizations } from "../src/settings/model-library/modelQuantizationRecommendation-v153-row-1241.js";
import { InstalledQuantizationRecommendation } from "../src/settings/model-library/InstalledQuantizationRecommendation.js";

const GIB = 1024 ** 3;
const profile = { totalMemoryBytes: 64 * GIB, logicalCoreCount: 12, thermalState: 0 };
function model(
  id: string,
  quantization: string,
  overrides: Partial<OrvletEngineModel> = {},
): OrvletEngineModel {
  return {
    id,
    name: id,
    path: `/models/${id}`,
    source: "orvlet",
    format: "mlx",
    kind: "chat",
    readiness: "Ready",
    sizeBytes: GIB,
    quantization,
    contextTokens: 131072,
    kvBytesPerToken: 128 * 1024,
    ...overrides,
  };
}
const models = [
  model("mlx4", "4-bit"),
  model("mlx6", "6-bit"),
  model("mlx8", "8-bit"),
  model("gguf4", "Q4_K_M", { format: "gguf" }),
  model("gguf6", "Q6_K", { format: "gguf" }),
];
const ids = (
  entries: readonly OrvletEngineModel[],
  thermalState = 0,
  context: 4096 | 131072 = 4096,
) =>
  recommendInstalledQuantizations(entries, { ...profile, thermalState }, context).map(
    ({ model: entry }) => entry.id,
  );

test("installed MLX and GGUF recommendations apply live thermal limits independently", () => {
  assert.deepEqual(ids(models), ["mlx6", "gguf6"]);
  assert.deepEqual(ids(models, 2), ["mlx4", "gguf4"]);
  assert.deepEqual(ids(models, 3), []);
  assert.deepEqual(
    recommendInstalledQuantizations(models, { ...profile, logicalCoreCount: undefined }, 4096),
    [],
  );
  assert.deepEqual(
    recommendInstalledQuantizations(models, { ...profile, thermalState: NaN }, 4096),
    [],
  );
});

test("missing shape/context/size, format mismatches and non-chat kinds never qualify", () => {
  const invalid = [
    model("shape", "4-bit", { kvBytesPerToken: undefined }),
    model("context", "4-bit", { contextTokens: undefined }),
    model("size", "4-bit", { sizeBytes: 0 }),
    model("format", "Q4_K_M"),
    model("reverse-format", "4-bit", { format: "gguf" }),
    model("image", "4-bit", { kind: "image" }),
    model("unknown", "custom"),
    model("zero-bit", "0-bit"),
    model("large", "4-bit", { sizeBytes: 60 * GIB }),
  ];
  // Explicit numeric context is known even without the trained limit; serving requires its window.
  assert.deepEqual(recommendInstalledQuantizations(invalid, profile, "serving"), []);
});

test("context fit and stable identity ordering supersede inventory order", () => {
  const entries = [
    model("z", "6-bit", { sizeBytes: 25 * GIB }),
    model("a", "6-bit", { sizeBytes: 25 * GIB }),
    model("fallback", "4-bit"),
  ];
  assert.deepEqual(ids(entries), ["a"]);
  assert.deepEqual(ids([...entries].reverse()), ["a"]);
  assert.deepEqual(ids(entries, 0, 131072), ["fallback"]);
});

test("mounted advice derives thermal, context, inventory and missing-fact changes without actions", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const render = async (entries = models, facts = profile) =>
    act(async () =>
      root.render(
        createElement(InstalledQuantizationRecommendation, {
          models: entries,
          memoryTotalBytes: facts.totalMemoryBytes,
        logicalCoreCount: facts.logicalCoreCount,
        engine: { process: "running", status: { conditions: { thermalState: facts.thermalState } } } as unknown as import("@orvlet/shared").OrvletEngineSupervisorState,
          estimateContext: 4096,
        }),
      ),
    );
  try {
    await render();
    assert.match(dom.window.document.body.textContent!, /mlx6/);
    assert.match(dom.window.document.body.textContent!, /gguf6/);
    assert.equal(dom.window.document.querySelectorAll("button").length, 0);
    await render(models, { ...profile, thermalState: 2 });
    assert.doesNotMatch(dom.window.document.body.textContent!, /mlx6|gguf6/);
    assert.match(dom.window.document.body.textContent!, /mlx4/);
    await render([]);
    assert.match(dom.window.document.body.textContent!, /No installed chat artifact/);
    await render(models, { ...profile, logicalCoreCount: 0 });
    assert.match(dom.window.document.body.textContent!, /Advice needs/);
    assert.doesNotMatch(dom.window.document.body.textContent!, /mlx6/);
    const { LibraryTab } = await import("../src/settings/model-library/LibraryTab.js");
    const { ServiceProvider } = await import("../src/hooks/useServices.js");
    // LibraryTab reads linked research papers through the platform (specs/model-lab-research-library.md);
    // a platform without trainAndExport lists none, as on a host that does not offer it.
    const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const platform = {} as unknown as import("@orvlet/shared").IPlatformService;
    const services = { providerSettingsService: new Proxy({}, { get: () => { throw new Error("Unexpected service action"); } }) } as unknown as import("@orvlet/services").IServiceAccessor;
    const engine = { process: "running", status: { conditions: { thermalState: 0 } } } as unknown as import("@orvlet/shared").OrvletEngineSupervisorState;
    const renderLibrary = async (running = true, logicalCoreCount: number | undefined = 12) => act(async () => root.render(createElement(OrvletIntlProvider, { children: createElement(PlatformProvider, { platform, children: createElement(ServiceProvider, { services, children: createElement(LibraryTab, {
      models, engine: running ? engine : undefined, logicalCoreCount, memoryTotalBytes: profile.totalMemoryBytes,
      apps: [], estimateContext: 4096, onEstimateContextChange: () => {}, onEngineChange: () => {}, onModelsChange: () => {}, onRefresh: () => {}, onReveal: () => {},
    }) }) }) })));
    await renderLibrary();
    const advice = () => dom.window.document.querySelector('[aria-label="Installed quantization advice"]')!.textContent!;
    assert.match(advice(), /mlx6/);
    assert.match(advice(), /gguf6/);
    await renderLibrary(false);
    assert.match(advice(), /Advice needs/);
    await renderLibrary(true, 0);
    assert.match(advice(), /Advice needs/);

  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = oldFetch;
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    dom.window.close();
  }
});
