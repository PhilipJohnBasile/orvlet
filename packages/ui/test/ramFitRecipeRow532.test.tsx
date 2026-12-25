import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { AppSettings, IPlatformService, OrvletEngineModel } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { ramFitRecipe } from "../src/settings/local-models/ramFitRecipe.js";

const GIB = 1024 ** 3;
function model(id: string, overrides: Partial<OrvletEngineModel> = {}): OrvletEngineModel {
  return {
    id,
    name: id,
    source: "orvlet",
    path: `/models/${id}`,
    kind: "chat",
    format: "mlx",
    readiness: "ready",
    sizeBytes: 2 * GIB,
    contextTokens: 32768,
    kvBytesPerToken: 128 * 1024,
    quantization: "4-bit",
    ...overrides,
  };
}
const small = model("small");
const larger = model("larger", { sizeBytes: 5 * GIB });

test("RAM recipes rank only complete comfortable installed fits and preserve caller inventory", () => {
  const inventory = [small, larger, model("too-large", { sizeBytes: 20 * GIB })];
  assert.equal(ramFitRecipe(inventory, 16 * GIB)?.model.id, "larger");
  assert.equal(ramFitRecipe(inventory, 8 * GIB), undefined);
  assert.deepEqual(
    inventory.map((entry) => entry.id),
    ["small", "larger", "too-large"],
  );
  const recipe = ramFitRecipe([model("a"), model("z")].reverse(), 16 * GIB)!;
  assert.equal(recipe.model.id, "a");
  assert.deepEqual(recipe.preset, {
    model: "a",
    alias: "ram-fit-16g",
    contextTokens: 4096,
    kvBits: 16,
  });
});

test("unknown RAM/KV/context/size, unsupported kinds and ambiguous IDs never create recipes", () => {
  assert.equal(ramFitRecipe([small], undefined), undefined);
  assert.equal(ramFitRecipe([small], NaN), undefined);
  assert.equal(ramFitRecipe([small, small], 16 * GIB), undefined);
  for (const overrides of [
    { kvBytesPerToken: undefined },
    { contextTokens: undefined },
    { contextTokens: 256 },
    { sizeBytes: 0 },
    { kind: "image" as const },
    { format: "other" },
  ]) {
    assert.equal(ramFitRecipe([model("invalid", overrides)], 16 * GIB), undefined);
  }
  assert.equal(
    ramFitRecipe([model("short", { contextTokens: 2048 })], 16 * GIB)?.preset.contextTokens,
    2048,
  );
});

test("real preset editor reviews and explicitly saves the recipe through the existing settings hook", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLInputElement",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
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
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const { createRoot } = await import("react-dom/client");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { OrvletEnginePresets } =
    await import("../src/settings/local-models/OrvletEnginePresets.js");
  const retained = { model: "existing", alias: "keep", contextTokens: 8192, temperature: 0.2 };
  let settings = {
    orvletEnginePresets: [retained],
    customSetting: "retain-me",
  } as unknown as AppSettings;
  const writes: Partial<AppSettings>[] = [],
    synced: Partial<AppSettings>[] = [];
  let fail = false;
  const services = {
    settingService: {
      get: async () => settings,
      update: async (patch: Partial<AppSettings>) => {
        if (fail) throw new Error("Preset disk write refused");
        writes.push(patch);
        settings = { ...settings, ...patch };
      },
    },
  } as unknown as IServiceAccessor;
  const platform = {
    syncAppSettings: (patch: Partial<AppSettings>) => synced.push(patch),
  } as unknown as IPlatformService;
  let root = createRoot(dom.window.document.getElementById("root")!);
  const render = async (
    models: readonly OrvletEngineModel[] = [small, larger],
    memory = 16 * GIB,
  ) =>
    act(async () =>
      root.render(
        createElement(ServiceProvider, {
          services,
          children: createElement(PlatformProvider, {
            platform,
            children: createElement(OrvletEnginePresets, { models, memoryTotalBytes: memory }),
          }),
        }),
      ),
    );
  const review = () =>
    [...dom.window.document.querySelectorAll("button")].find(
      (button) => button.textContent === "Review RAM-fit recipe",
    )!;
  const save = () =>
    dom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="orvlet-engine-preset-save"]',
    )!;
  try {
    await render();
    await act(async () => review().click());
    assert.equal(writes.length, 0);
    assert.equal(
      dom.window.document.querySelector<HTMLInputElement>(
        '[aria-label="Name (empty: the model\'s defaults)"]',
      )!.value,
      "ram-fit-16g",
    );
    assert.match(dom.window.document.querySelector('[aria-label="Model"]')!.textContent!, /larger/);
    assert.equal(review().disabled, true, "an existing draft cannot be replaced by recipe advice");
    await act(async () => save().click());
    assert.equal(writes.length, 1);
    assert.deepEqual(Object.keys(writes[0]!), ["orvletEnginePresets"]);
    assert.deepEqual(settings.orvletEnginePresets?.[0], retained);
    assert.deepEqual(settings.orvletEnginePresets?.[1], {
      model: "larger",
      alias: "ram-fit-16g",
      contextTokens: 4096,
    });
    assert.equal((settings as unknown as { customSetting: string }).customSetting, "retain-me");
    assert.deepEqual(synced, writes);
    await act(async () => root.unmount());
    root = createRoot(dom.window.document.getElementById("root")!);
    await render();
    assert.match(dom.window.document.body.textContent!, /ram-fit-16g → larger/);
    await act(async () => review().click());
    await act(async () => save().click());
    assert.equal(
      writes.length,
      1,
      "duplicate aliases use existing admission instead of overwriting",
    );
    assert.match(dom.window.document.body.textContent!, /Two presets are named/iu);
    await act(async () =>
      [...dom.window.document.querySelectorAll("button")]
        .find((button) => button.textContent === "Cancel")!
        .click(),
    );
    await render([model("short", { contextTokens: 2048 })], 24 * GIB);
    await act(async () => review().click());
    assert.match(
      dom.window.document.querySelector('[aria-label="Context"]')!.textContent!,
      /2048 tokens/,
    );
    fail = true;
    await act(async () => save().click());
    assert.match(dom.window.document.body.textContent!, /Preset disk write refused/);
    assert.ok(save(), "failed save retains the reviewable draft");
    assert.equal(writes.length, 1);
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
