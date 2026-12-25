// The optional places-card basemap (specs/places-basemap.md, specs/macos-native-preview-and-ui-diet.md):
// the preference, the pure model, schematic default and fallbacks, and the zero-dependency SVG
// coordinate basemap with Host pack attribution and Apple Maps handoff.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/placesBasemap.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import {
  appearancePreferencesPatchSchema,
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
  normalizePlacesBasemap,
} from "@orvlet/shared/appearance-preferences";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import {
  basemapAvailability,
  basemapFitBounds,
  buildBasemapStyle,
  parseBasemapTileUrl,
  BASEMAP_REASON_NO_WEBGL,
  BASEMAP_REASON_NOT_LOCAL,
} from "../src/visualization/placesBasemapModel.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

const source = readFileSync(new URL("../../../tests/fixtures/learning-places.jsonl", import.meta.url), "utf8").trim();
const PACK = { kind: "pack", path: "/Users/me/maps/lisbon.mbtiles", name: "lisbon.mbtiles" } as const;
const URL_CHOICE = {
  kind: "url",
  template: "https://tiles.example/{z}/{x}/{y}.png",
  attribution: "© Example contributors",
  consentedAt: "2026-10-20T10:00:00.000Z",
} as const;

test("the preference is absent by default, normalized field by field and refused when invalid", () => {
  assert.equal(normalizeAppearancePreferences(undefined).placesBasemap, undefined);
  assert.equal("placesBasemap" in normalizeAppearancePreferences({}), false, "defaults carry no basemap");
  assert.deepEqual(normalizePlacesBasemap(PACK), PACK);
  assert.deepEqual(normalizePlacesBasemap(URL_CHOICE), URL_CHOICE);
  assert.deepEqual(normalizePlacesBasemap({ ...URL_CHOICE, template: "http://localhost:8080/{z}/{x}/{y}.png" })?.kind, "url");
  for (const invalid of [
    null,
    "pack",
    { kind: "pack", path: "maps/lisbon.mbtiles", name: "x" },
    { kind: "pack", path: "/maps/lisbon.zip", name: "x" },
    { kind: "pack", path: "/maps/lisbon.pmtiles", name: " " },
    { ...URL_CHOICE, consentedAt: undefined },
    { ...URL_CHOICE, consentedAt: "yesterday" },
    { ...URL_CHOICE, attribution: "" },
    { ...URL_CHOICE, template: "http://tiles.example/{z}/{x}/{y}.png" },
    { ...URL_CHOICE, template: "https://u:p@tiles.example/{z}/{x}/{y}.png" },
    { ...URL_CHOICE, template: "https://tiles.example/{z}/{x}.png" },
    { ...URL_CHOICE, template: "ftp://tiles.example/{z}/{x}/{y}.png" },
    { kind: "osm" },
  ])
    assert.equal(normalizePlacesBasemap(invalid), undefined, JSON.stringify(invalid));
  const kept = normalizeAppearancePreferences({ ...DEFAULT_APPEARANCE_PREFERENCES, accent: "green", placesBasemap: { kind: "url", template: "x" } });
  assert.equal(kept.accent, "green");
  assert.equal(kept.placesBasemap, undefined);
  assert.equal(normalizeAppearancePreferences({ accent: "pink", placesBasemap: PACK }).placesBasemap?.kind, "pack");
  assert.equal(appearancePreferencesPatchSchema.safeParse({ ...DEFAULT_APPEARANCE_PREFERENCES, placesBasemap: PACK }).success, true);
  assert.equal(appearancePreferencesPatchSchema.safeParse({ ...DEFAULT_APPEARANCE_PREFERENCES }).success, true);
  assert.equal(appearancePreferencesPatchSchema.safeParse({ ...DEFAULT_APPEARANCE_PREFERENCES, placesBasemap: { kind: "url", template: "x" } }).success, false);
});

test("the model: availability, protocol URLs, styles and bounds", () => {
  assert.deepEqual(basemapAvailability({ preference: undefined, local: true, webgl: true }), { kind: "off" });
  assert.deepEqual(basemapAvailability({ preference: PACK, local: false, webgl: true }), { kind: "unavailable", preference: PACK, reason: BASEMAP_REASON_NOT_LOCAL });
  assert.deepEqual(basemapAvailability({ preference: PACK, local: true, webgl: false }), { kind: "unavailable", preference: PACK, reason: BASEMAP_REASON_NO_WEBGL });
  assert.equal(basemapAvailability({ preference: PACK, local: true, webgl: true }).kind, "available");
  assert.deepEqual(parseBasemapTileUrl("orvlet-map-tile://s1/3/2/1"), { sourceKey: "s1", z: 3, x: 2, y: 1 });
  assert.equal(parseBasemapTileUrl("https://tiles.example/3/2/1"), null);
  assert.equal(parseBasemapTileUrl("orvlet-map-tile://s1/3/2"), null);
  const colors = { background: "#fff", land: "#fff", water: "#00f", park: "#0f0", building: "#ccc", road: "#999", roadMajor: "#666", boundary: "#333" };
  const raster = buildBasemapStyle({ tileType: "png", tiles: "orvlet-map-tile://s1/{z}/{x}/{y}", minZoom: 0, maxZoom: 5, attribution: "A", colors });
  assert.deepEqual((raster.layers as Array<{ type: string }>).map((layer) => layer.type), ["background", "raster"]);
  assert.equal((raster.sources as { basemap: { type: string; attribution: string } }).basemap.type, "raster");
  const vector = buildBasemapStyle({ tileType: "mvt", tiles: "orvlet-map-tile://s1/{z}/{x}/{y}", minZoom: 0, maxZoom: 14, attribution: "A", colors });
  const layers = vector.layers as Array<{ type: string; "source-layer"?: string }>;
  assert.ok(layers.every((layer) => ["background", "fill", "line"].includes(layer.type)), "no symbol layers, so no glyphs or sprites");
  for (const name of ["water", "earth", "roads", "transportation", "building", "buildings"])
    assert.ok(layers.some((layer) => layer["source-layer"] === name), name);
  assert.equal("glyphs" in vector || "sprite" in vector, false);
  assert.deepEqual(basemapFitBounds([]), null);
  const single = basemapFitBounds([{ lat: 38.7, lon: -9.1 }])!;
  assert.ok(single[1][0] - single[0][0] > 0 && single[1][1] - single[0][1] > 0, "a single point is padded");
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

async function renderCard(options: {
  preference?: unknown;
  service?: Record<string, unknown>;
  scope?: Record<string, unknown>;
  webgl: boolean;
}) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const settingService = {
    get: async () => ({ appearancePreferences: { ...DEFAULT_APPEARANCE_PREFERENCES, ...(options.preference ? { placesBasemap: options.preference } : {}) } }),
  };
  const prototype = testDom.window.HTMLCanvasElement.prototype as unknown as { getContext: unknown };
  const originalGetContext = prototype.getContext;
  prototype.getContext = function (kind: string) {
    if (kind === "webgl2" || kind === "webgl") return options.webgl ? {} : null;
    return null;
  };
  const fetches: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((...args: unknown[]) => {
    fetches.push(args);
    return Promise.reject(new Error("no network"));
  }) as typeof fetch;
  await act(async () =>
    root.render(
      <ServiceProvider services={{ learningService: options.service ?? {}, settingService } as unknown as IServiceAccessor}>
        <InteractiveAnswerStateProvider scopeKey="owner">
          <HtmlWidgetScopeContext.Provider value={(options.scope ?? { workspaceKey: "/p", taskId: "t", responseKey: "1", workspacePath: "/p" }) as never}>
            <InteractiveAnswerBlock source={source} streaming={false} scopeKey="workspace:task:answer" />
          </HtmlWidgetScopeContext.Provider>
        </InteractiveAnswerStateProvider>
      </ServiceProvider>,
    ),
  );
  await settle();
  await settle();
  const toggle = () => container.querySelector<HTMLButtonElement>("[data-places-basemap-toggle]");
  const mode = () => container.querySelector("[data-places-basemap-mode]")!.getAttribute("data-places-basemap-mode");
  return {
    container,
    toggle,
    mode,
    fetches,
    async cleanup() {
      prototype.getContext = originalGetContext;
      globalThis.fetch = originalFetch;
      await act(async () => root.unmount());
    },
  };
}

test("without a preference the card is the schematic card with no toggle and no request", async () => {
  const calls: unknown[] = [];
  const card = await renderCard({ webgl: true, service: { describeMapTilePack: async () => calls.push("describe"), readMapTile: async () => calls.push("tile") } });
  try {
    assert.equal(card.toggle(), null);
    assert.equal(card.mode(), "schematic");
    assert.match(card.container.textContent!, /No map tiles: points are placed from their coordinates/u);
    assert.deepEqual(calls, []);
    assert.deepEqual(card.fetches, []);
  } finally {
    await card.cleanup();
  }
});

test("with a preference the toggle starts off; no WebGL and a remote project fall back honestly", async () => {
  const noWebgl = await renderCard({ webgl: false, preference: PACK, service: { describeMapTilePack: async () => assert.fail("not described") } });
  try {
    assert.equal(noWebgl.toggle()!.getAttribute("aria-pressed"), "false");
    assert.equal(noWebgl.mode(), "schematic");
    assert.equal(noWebgl.container.querySelector("[data-places-basemap-fallback]"), null, "nothing is said until the user asks");
    await act(async () => noWebgl.toggle()!.click());
    assert.equal(noWebgl.mode(), "schematic");
    assert.match(noWebgl.container.querySelector("[data-places-basemap-fallback]")!.textContent!, /needs WebGL.*Showing the schematic map/u);
  } finally {
    await noWebgl.cleanup();
  }
  const remote = await renderCard({
    webgl: true,
    preference: PACK,
    scope: { workspaceKey: "r", taskId: "t", responseKey: "1", workspacePath: "/p", workspaceIdentity: "remote:ssh://host/p", workspaceRemoteSessionId: "s" },
  });
  try {
    await act(async () => remote.toggle()!.click());
    assert.match(remote.container.querySelector("[data-places-basemap-fallback]")!.textContent!, /local projects only/u);
    assert.equal(remote.mode(), "schematic");
  } finally {
    await remote.cleanup();
  }
});

test("an unreadable pack returns to the schematic with the Host's reason", async () => {
  const card = await renderCard({
    webgl: true,
    preference: PACK,
    service: { describeMapTilePack: async () => { throw new Error("The file is not an MBTiles (SQLite) pack."); } },
  });
  try {
    await act(async () => card.toggle()!.click());
    await settle();
    await settle();
    assert.equal(card.mode(), "schematic");
    assert.match(card.container.querySelector("[data-places-basemap-fallback]")!.textContent!, /The tile pack could not be read: The file is not an MBTiles \(SQLite\) pack\. Showing/u);
  } finally {
    await card.cleanup();
  }
});

test("the zero-dependency SVG basemap: Host pack attribution, points, route, keyboard focus, Apple Maps link, zero network", async () => {
  const card = await renderCard({
    webgl: true,
    preference: PACK,
    service: {
      describeMapTilePack: async ({ path }: { path: string }) => {
        assert.equal(path, PACK.path);
        return { format: "mbtiles", tileType: "png", name: "Lisbon", attribution: "© Fixture contributors", minZoom: 0, maxZoom: 3 };
      },
      readMapTile: async () => ({ data: null, contentType: "image/png" }),
    },
  });
  try {
    await act(async () => card.toggle()!.click());
    await settle();
    await settle();
    assert.equal(card.mode(), "basemap");
    assert.equal(card.container.querySelector("[data-places-basemap]")!.getAttribute("data-places-basemap"), "ready");
    assert.match(card.container.querySelector("[data-places-attribution]")!.textContent!, /Map tiles: lisbon\.mbtiles · © Fixture contributors\. Legs are straight-line distances; no routing\./u);

    const points = [...card.container.querySelectorAll<HTMLButtonElement>("button[data-places-point]")];
    assert.ok(points.length >= 3, "the places are buttons on the map");
    assert.equal(card.container.querySelector("[data-places-route]")!.getAttribute("data-places-route"), "belem,jeronimos");

    const appleMapsLink = card.container.querySelector<HTMLAnchorElement>('[data-testid="places-open-apple-maps"]')!;
    assert.ok(appleMapsLink, "renders Open in Apple Maps link");
    assert.match(appleMapsLink.getAttribute("href") ?? "", /^https:\/\/maps\.apple\.com\/\?ll=[-0-9.]+,[-0-9.]+&q=/u);
    assert.equal(appleMapsLink.getAttribute("target"), "_blank");
    assert.equal(appleMapsLink.getAttribute("rel"), "noopener noreferrer");

    await act(async () => points.find((point) => point.dataset.placesPoint === "castle")!.click());
    const wrapper = card.container.querySelector<HTMLElement>("[data-places-selected]")!;
    assert.equal(wrapper.dataset.placesSelected, "castle");
    assert.equal(card.container.querySelector('button[data-places-point="castle"]')!.getAttribute("aria-pressed"), "true");

    // Arrow keys move focus between the visible points.
    const first = card.container.querySelector<HTMLButtonElement>("button[data-places-point]")!;
    first.focus();
    await act(async () => first.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    assert.notEqual(testDom.window.document.activeElement, first);
    assert.equal((testDom.window.document.activeElement as HTMLElement).dataset.placesPoint !== undefined, true);

    // Turning it off restores the schematic and keeps the selection.
    await act(async () => card.toggle()!.click());
    assert.equal(card.mode(), "schematic");
    assert.equal(wrapper.dataset.placesSelected, "castle");
    assert.deepEqual(card.fetches, [], "the renderer fetched nothing");
  } finally {
    await card.cleanup();
  }
});
