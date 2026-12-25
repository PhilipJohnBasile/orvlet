// Linked places cards (specs/linked-places.md).
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerPlaces.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import {
  distanceKm,
  itineraryLegs,
  moveInItinerary,
  normalizePlacesState,
  placeOfferStale,
  projectPlaces,
  type PlacesComponent,
} from "../src/visualization/interactiveAnswerPlacesModel.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

const source = readFileSync(new URL("../../../tests/fixtures/learning-places.jsonl", import.meta.url), "utf8").trim();
const card = parseInteractiveAnswer(source).components[0] as PlacesComponent;

test("the fixture parses; invalid places are refused with their path", () => {
  assert.equal(card.type, "places");
  const base = JSON.parse(source) as { places: Array<Record<string, unknown>>; itinerary: string[] };
  const broken = (change: (copy: typeof base) => void) => {
    const copy = structuredClone(base);
    change(copy);
    return parseInteractiveAnswer(JSON.stringify(copy)).errors.join(" ");
  };
  assert.match(broken((copy) => { delete copy.places[0]!.lon; }), /both latitude and longitude/u);
  assert.match(broken((copy) => { copy.places[0]!.lat = 91; }), /places\.0\.lat/u);
  assert.match(broken((copy) => { copy.places[0]!.group = "d9"; }), /group that is not listed/u);
  assert.match(broken((copy) => { copy.places[0]!.images = [{ path: "https://x.example/a.png", alt: "a" }]; }), /links are not loaded/u);
  assert.match(broken((copy) => { copy.places[0]!.images = [{ path: "../a.png", alt: "a" }]; }), /relative path/u);
  assert.match(broken((copy) => { copy.places[0]!.images = [{ path: "a.svg", alt: "a" }]; }), /PNG, JPEG, WebP or GIF/u);
  assert.match(broken((copy) => { copy.itinerary = ["belem", "belem"]; }), /repeats a place/u);
  assert.match(broken((copy) => { copy.itinerary = ["nowhere"]; }), /unknown place/u);
  assert.match(broken((copy) => { copy.places[1]!.id = "belem"; }), /Duplicate place ID/u);
});

test("projection, legs and itinerary helpers", () => {
  const positions = projectPlaces(card.places);
  assert.equal(positions.has("fado"), false, "no coordinates, not drawn");
  const belem = positions.get("belem")!;
  const alfama = positions.get("alfama")!;
  assert.ok(belem.x < alfama.x, "west is left");
  assert.ok(belem.y > alfama.y, "south is lower");
  for (const point of positions.values()) assert.ok(point.x >= 0 && point.x <= 640 && point.y >= 0 && point.y <= 360);
  const single = projectPlaces([card.places[0]!]);
  assert.deepEqual(single.get("belem"), { x: 320, y: 180 });
  const wrapped = projectPlaces([
    { id: "a", name: "A", lat: 0, lon: 179 },
    { id: "b", name: "B", lat: 0, lon: -179 },
  ]);
  assert.ok(Math.abs(wrapped.get("a")!.x - wrapped.get("b")!.x) < 640, "the antimeridian is crossed the short way");
  assert.ok(Math.abs(distanceKm({ lat: 38.6916, lon: -9.216 }, { lat: 38.6979, lon: -9.2068 }) - 1.05) < 0.05);
  const legs = itineraryLegs(card, ["belem", "jeronimos", "fado"]);
  assert.equal(legs[1]!.km, null, "a stop without coordinates has an unknown leg");
  assert.equal(placeOfferStale({ checkedOn: "2026-10-01" }, Date.parse("2026-10-05T00:00:00Z")), false);
  assert.equal(placeOfferStale({ checkedOn: "2026-10-01" }, Date.parse("2026-10-09T00:00:01Z")), true);
  assert.deepEqual(moveInItinerary(["a", "b", "c"], "c", -1), ["a", "c", "b"]);
  assert.deepEqual(moveInItinerary(["a", "b"], "a", -1), ["a", "b"]);
  assert.deepEqual(normalizePlacesState(card, { selected: "gone", group: "d9", itinerary: ["belem", "belem", "x"] }), {
    selected: null,
    group: null,
    itinerary: ["belem"],
    expanded: false,
    basemap: false,
  });
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("the card: selection by mouse and keyboard, filter and expansion keep state, itinerary drives route and list", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const reads: string[] = [];
  const learningService = {
    readProjectImage: async ({ path }: { path: string }) => {
      reads.push(path);
      if (path === "photos/belem.png") return { dataUrl: "data:image/png;base64,iVBORw0KGgo=" };
      throw new Error("The image file is missing.");
    },
  };
  const fetches: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((...args: unknown[]) => { fetches.push(args); return Promise.reject(new Error("no network")); }) as typeof fetch;
  const wrapper = () => container.querySelector<HTMLElement>("[data-places-selected]")!;
  const point = (id: string) => container.querySelector<SVGGElement>(`[data-places-point="${id}"]`)!;
  const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent === text)!;
  const pressKey = (element: Element, key: string) =>
    element.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key, bubbles: true }));
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ learningService } as unknown as IServiceAccessor}>
          <InteractiveAnswerStateProvider scopeKey="owner">
            <HtmlWidgetScopeContext.Provider value={{ workspaceKey: "/p", taskId: "t", responseKey: "1", workspacePath: "/p" }}>
              <InteractiveAnswerBlock source={source} streaming={false} scopeKey="workspace:task:answer" />
            </HtmlWidgetScopeContext.Provider>
          </InteractiveAnswerStateProvider>
        </ServiceProvider>,
      ),
    );
    await settle();
    assert.equal(wrapper().dataset.placesItinerary, "belem,jeronimos");
    assert.equal(container.querySelector("[data-places-route]")!.getAttribute("data-places-route"), "belem,jeronimos");
    assert.match(container.querySelector("[data-places-missing]")!.textContent!, /Evening fado venue/u);

    await act(async () => point("belem").dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await settle();
    assert.equal(wrapper().dataset.placesSelected, "belem");
    assert.equal(container.querySelectorAll("[data-places-card]").length, 1);
    assert.equal(container.querySelector("[data-places-card]")!.getAttribute("data-places-card"), "belem");
    assert.match(container.querySelector("[data-places-source]")!.textContent!, /Visitor notes \(notes\/lisbon\.md\), checked 2026-10-01/u);
    assert.match(container.querySelector("[data-places-offer]")!.textContent!, /Ticket 8 EUR .*not refreshed, no booking/u);
    // The fixture's quote is from 2026-10-01; later than a week after that it is flagged.
    if (Date.now() > Date.parse("2026-10-08T00:00:00Z"))
      assert.match(container.querySelector('[data-places-offer][data-offer-stale="true"]')!.textContent!, /may be out of date/u);
    assert.equal(container.querySelector('[data-image-state="loaded"]')!.getAttribute("alt"), "Tower by the river");

    await act(async () => pressKey(point("alfama"), "Enter"));
    assert.equal(wrapper().dataset.placesSelected, "alfama", "Enter selects the focused point only");
    await act(async () => pressKey(point("castle"), " "));
    assert.equal(wrapper().dataset.placesSelected, "castle");
    assert.equal(point("castle").getAttribute("aria-pressed"), "true");
    assert.equal(point("alfama").getAttribute("aria-pressed"), "false");

    await act(async () => button("Add to itinerary").click());
    assert.equal(wrapper().dataset.placesItinerary, "belem,jeronimos,castle");
    assert.equal(container.querySelector("[data-places-route]")!.getAttribute("data-places-route"), "belem,jeronimos,castle");
    assert.equal(container.querySelectorAll("[data-itinerary-stop]").length, 3);
    assert.ok(Number(container.querySelector('[data-itinerary-stop="castle"] [data-itinerary-leg]')!.getAttribute("data-itinerary-leg")) > 5);

    await act(async () => button("Day 1").click());
    assert.equal(wrapper().dataset.placesGroup, "d1");
    assert.equal(wrapper().dataset.placesSelected, "castle", "the filter keeps the selection");
    assert.equal(wrapper().dataset.placesItinerary, "belem,jeronimos,castle", "and the itinerary");
    assert.match(container.querySelector("[data-places-card]")!.textContent!, /hidden by the current filter/u);
    assert.equal(point("castle").getAttribute("tabindex"), "-1");
    assert.equal(point("alfama"), null, "an unselected place outside the filter is not drawn");
    assert.equal(container.querySelector('[data-places-list-item="castle"]'), null);

    await act(async () => button("Larger map").click());
    assert.equal(container.querySelector("[data-places-map]")!.getAttribute("data-places-map"), "expanded");
    assert.equal(wrapper().dataset.placesSelected, "castle");
    await act(async () => button("Collapse").click());
    await act(async () => button("Open interactive answer").click());
    assert.equal(wrapper().dataset.placesSelected, "castle", "collapse and expand keep the selection");
    assert.equal(wrapper().dataset.placesItinerary, "belem,jeronimos,castle");

    await act(async () => button("All").click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove Jerónimos Monastery from itinerary"]')!.click());
    assert.equal(wrapper().dataset.placesItinerary, "belem,castle");
    assert.equal(container.querySelector("[data-places-route]")!.getAttribute("data-places-route"), "belem,castle");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-places-list-item="fado"]')!.click());
    await act(async () => button("Add to itinerary").click());
    assert.match(container.querySelector('[data-itinerary-stop="fado"]')!.textContent!, /Distance unknown \(missing coordinates\)/u);
    assert.match(container.querySelector("[data-itinerary-total]")!.textContent!, /Total unknown/u);

    await act(async () => point("jeronimos").dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await settle();
    assert.match(container.querySelector('[data-image-state="unavailable"]')!.textContent!, /Image unavailable: Monastery cloister/u);
    assert.deepEqual([...new Set(reads)].sort(), ["photos/belem.png", "photos/missing.png"]);
    assert.deepEqual(fetches, []);
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});
