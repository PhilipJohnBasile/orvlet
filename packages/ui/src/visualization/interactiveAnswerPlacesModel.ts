import { z } from "zod";
import { answerComponentBase as base, answerId as id, answerLabel as label } from "./interactiveAnswerPrimitives.js";

// Linked places cards (specs/linked-places.md). Validated points with place details, groups, an
// itinerary the user edits locally and straight-line legs between itinerary stops. The map is drawn
// from coordinates only: no tiles, no routing service and no network request.

export const PLACES_MAX = 40;
export const PLACES_MAX_GROUPS = 8;
export const PLACES_MAX_IMAGES = 6;
const text = z.string().max(2_000);
const relativePath = z
  .string()
  .max(500)
  .refine(
    (value) =>
      value.length > 0 &&
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !/^[a-zA-Z]:/u.test(value) &&
      !value.includes("://") &&
      value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    "An image is a relative path to a file in the project; links are not loaded.",
  )
  .refine((value) => /\.(png|jpe?g|webp|gif)$/iu.test(value), "An image is a PNG, JPEG, WebP or GIF file.");

const attribution = z.strictObject({
  label: label,
  /** A link or a note; shown as text and never fetched. */
  reference: z.string().max(500).optional(),
  checkedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
});

const placeSchema = z.strictObject({
  id,
  name: label,
  /** Absent coordinates are an explicit gap: the place is listed but not drawn. */
  lat: z.number().finite().min(-90).max(90).optional(),
  lon: z.number().finite().min(-180).max(180).optional(),
  group: id.optional(),
  summary: text.optional(),
  details: z.array(z.strictObject({ label, value: z.string().max(300) })).max(12).optional(),
  images: z.array(z.strictObject({ path: relativePath, alt: label, credit: label.optional() })).max(PLACES_MAX_IMAGES).optional(),
  source: attribution.optional(),
  /** A price or availability the answer quotes; shown with its source and time, never refreshed. */
  offer: z.strictObject({ text: z.string().max(120), checkedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u) }).optional(),
});

export const placesComponentSchema = z
  .strictObject({
    ...base,
    type: z.literal("places"),
    groups: z.array(z.strictObject({ id, label })).max(PLACES_MAX_GROUPS).optional(),
    places: z.array(placeSchema).min(1).max(PLACES_MAX),
    /** The starting itinerary, in visiting order. */
    itinerary: z.array(id).max(PLACES_MAX).optional(),
  })
  .superRefine((value, context) => {
    const groups = new Set<string>();
    for (const [index, group] of (value.groups ?? []).entries()) {
      if (groups.has(group.id)) context.addIssue({ code: "custom", path: ["groups", index, "id"], message: "Duplicate group ID." });
      groups.add(group.id);
    }
    const places = new Set<string>();
    for (const [index, place] of value.places.entries()) {
      if (places.has(place.id)) context.addIssue({ code: "custom", path: ["places", index, "id"], message: "Duplicate place ID." });
      places.add(place.id);
      if ((place.lat === undefined) !== (place.lon === undefined))
        context.addIssue({ code: "custom", path: ["places", index], message: "Give both latitude and longitude, or neither." });
      if (place.group !== undefined && !groups.has(place.group))
        context.addIssue({ code: "custom", path: ["places", index, "group"], message: "A place names a group that is not listed." });
    }
    const seen = new Set<string>();
    for (const [index, entry] of (value.itinerary ?? []).entries()) {
      if (!places.has(entry)) context.addIssue({ code: "custom", path: ["itinerary", index], message: "The itinerary names an unknown place." });
      if (seen.has(entry)) context.addIssue({ code: "custom", path: ["itinerary", index], message: "The itinerary repeats a place." });
      seen.add(entry);
    }
  });

export type PlacesComponent = z.infer<typeof placesComponentSchema>;
export type Place = PlacesComponent["places"][number];

export interface PlacesState {
  selected?: string | null;
  /** The group filter; absent or null shows every group. */
  group?: string | null;
  itinerary?: string[];
  /** Whether the map is shown larger. */
  expanded?: boolean;
  /** Whether the user turned on the optional basemap for this card (specs/places-basemap.md). */
  basemap?: boolean;
}

export function normalizePlacesState(component: PlacesComponent, state: PlacesState | undefined): Required<PlacesState> {
  const ids = new Set(component.places.map((place) => place.id));
  const groups = new Set((component.groups ?? []).map((group) => group.id));
  const source = state?.itinerary ?? component.itinerary ?? [];
  const itinerary = [...new Set(source.filter((entry) => ids.has(entry)))];
  return {
    selected: typeof state?.selected === "string" && ids.has(state.selected) ? state.selected : null,
    group: typeof state?.group === "string" && groups.has(state.group) ? state.group : null,
    itinerary,
    expanded: state?.expanded === true,
    basemap: state?.basemap === true,
  };
}

export const hasCoordinates = (place: Place): place is Place & { lat: number; lon: number } =>
  place.lat !== undefined && place.lon !== undefined;

/** The places drawn and listed under the filter; the selection is kept even when filtered out. */
export function visiblePlaces(component: PlacesComponent, state: Required<PlacesState>): Place[] {
  return component.places.filter((place) => state.group === null || place.group === state.group);
}

/** Great-circle distance in kilometres (haversine, mean Earth radius). */
export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = (value: number) => (value * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371.0088 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface ItineraryLeg {
  from: string;
  to: string;
  /** Null when either stop has no coordinates: the gap is shown, never estimated. */
  km: number | null;
}

/** The legs between consecutive itinerary stops, in order. */
export function itineraryLegs(component: PlacesComponent, itinerary: readonly string[]): ItineraryLeg[] {
  const byId = new Map(component.places.map((place) => [place.id, place]));
  const legs: ItineraryLeg[] = [];
  for (let index = 1; index < itinerary.length; index++) {
    const from = byId.get(itinerary[index - 1]!)!;
    const to = byId.get(itinerary[index]!)!;
    legs.push({ from: from.id, to: to.id, km: hasCoordinates(from) && hasCoordinates(to) ? distanceKm(from, to) : null });
  }
  return legs;
}

export function toggleItinerary(state: Required<PlacesState>, placeId: string): string[] {
  return state.itinerary.includes(placeId) ? state.itinerary.filter((entry) => entry !== placeId) : [...state.itinerary, placeId];
}

export function moveInItinerary(itinerary: readonly string[], placeId: string, delta: -1 | 1): string[] {
  const index = itinerary.indexOf(placeId);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= itinerary.length) return [...itinerary];
  const next = [...itinerary];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/** A quoted offer older than this is flagged as possibly out of date. */
export const PLACE_OFFER_STALE_DAYS = 7;

/** Whether a quoted offer's check date is more than a week before `now`. */
export function placeOfferStale(offer: { checkedOn: string }, now: number): boolean {
  return now - Date.parse(`${offer.checkedOn}T00:00:00Z`) > PLACE_OFFER_STALE_DAYS * 86_400_000;
}

export const MAP_WIDTH = 640;
export const MAP_HEIGHT = 360;
const PADDING = 32;

/**
 * Projects coordinates onto the card's canvas: equirectangular with the longitude scaled by the
 * cosine of the mean latitude, fitted to the drawn places with padding. Places without coordinates
 * are left out. Longitudes are unwrapped across the antimeridian when that makes the span smaller.
 */
export function projectPlaces(places: readonly Place[]): Map<string, { x: number; y: number }> {
  const drawn = places.filter(hasCoordinates);
  const result = new Map<string, { x: number; y: number }>();
  if (drawn.length === 0) return result;
  const lons = drawn.map((place) => place.lon);
  const span = Math.max(...lons) - Math.min(...lons);
  const shifted = lons.map((lon) => (lon < 0 ? lon + 360 : lon));
  const useShifted = Math.max(...shifted) - Math.min(...shifted) < span;
  const lonOf = (place: { lon: number }) => (useShifted && place.lon < 0 ? place.lon + 360 : place.lon);
  const meanLat = drawn.reduce((sum, place) => sum + place.lat, 0) / drawn.length;
  const kx = Math.cos((meanLat * Math.PI) / 180);
  const xs = drawn.map((place) => lonOf(place) * kx);
  const ys = drawn.map((place) => place.lat);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const width = Math.max(maxX - minX, 1e-6);
  const height = Math.max(maxY - minY, 1e-6);
  const scale = Math.min((MAP_WIDTH - 2 * PADDING) / width, (MAP_HEIGHT - 2 * PADDING) / height);
  const offsetX = (MAP_WIDTH - width * scale) / 2;
  const offsetY = (MAP_HEIGHT - height * scale) / 2;
  for (const place of drawn) {
    const x = drawn.length === 1 ? MAP_WIDTH / 2 : offsetX + (lonOf(place) * kx - minX) * scale;
    const y = drawn.length === 1 ? MAP_HEIGHT / 2 : offsetY + (maxY - place.lat) * scale;
    result.set(place.id, { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 });
  }
  return result;
}
