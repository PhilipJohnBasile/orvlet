// Pure parts of the optional places-card basemap (specs/places-basemap.md): whether a card may offer
// it, the reason it falls back to the schematic, the tile protocol URLs and a token-colored style.
// No DOM, network or map library here.
import type { PlacesBasemapPreference } from "@orvlet/shared/appearance-preferences";

export const BASEMAP_PROTOCOL = "orvlet-map-tile";

export type BasemapTileType = "png" | "jpeg" | "webp" | "mvt";

export type BasemapAvailability =
  | { kind: "off" }
  | { kind: "available"; preference: PlacesBasemapPreference }
  | { kind: "unavailable"; preference: PlacesBasemapPreference; reason: string };

export const BASEMAP_REASON_NO_WEBGL = "The map background needs WebGL, which is not available here.";
export const BASEMAP_REASON_NOT_LOCAL = "The map background is shown for local projects only.";

/** Whether a card offers "Show map background", and why not when it cannot. */
export function basemapAvailability(input: {
  preference: PlacesBasemapPreference | undefined;
  local: boolean;
  webgl: boolean;
}): BasemapAvailability {
  if (!input.preference) return { kind: "off" };
  if (!input.local) return { kind: "unavailable", preference: input.preference, reason: BASEMAP_REASON_NOT_LOCAL };
  if (!input.webgl) return { kind: "unavailable", preference: input.preference, reason: BASEMAP_REASON_NO_WEBGL };
  return { kind: "available", preference: input.preference };
}

/** The host a tile URL template names, for messages; never the full URL. */
export function basemapTemplateHost(template: string): string {
  try {
    return new URL(template.replace(/\{[zxy]\}/gu, "0")).host;
  } catch {
    return "the tile host";
  }
}

/** What the footer says the tiles are: the pack's file name or the tile host. */
export function basemapSourceLabel(preference: PlacesBasemapPreference): string {
  return preference.kind === "pack" ? preference.name : basemapTemplateHost(preference.template);
}

export function basemapFailureReason(preference: PlacesBasemapPreference, detail?: string): string {
  return preference.kind === "pack"
    ? `The tile pack could not be read${detail ? `: ${detail.replace(/\.$/u, "")}` : ""}.`
    : `Tiles from ${basemapTemplateHost(preference.template)} could not be loaded.`;
}

export function basemapTileUrlTemplate(sourceKey: string): string {
  return `${BASEMAP_PROTOCOL}://${sourceKey}/{z}/{x}/{y}`;
}

/** The source key and coordinates of a protocol tile URL, or null when it is not one. */
export function parseBasemapTileUrl(url: string): { sourceKey: string; z: number; x: number; y: number } | null {
  const match = new RegExp(`^${BASEMAP_PROTOCOL}://([A-Za-z0-9_-]{1,64})/(\\d{1,2})/(\\d{1,8})/(\\d{1,8})$`, "u").exec(url);
  if (!match) return null;
  return { sourceKey: match[1]!, z: Number(match[2]), x: Number(match[3]), y: Number(match[4]) };
}

export interface BasemapColors {
  background: string;
  land: string;
  water: string;
  park: string;
  building: string;
  road: string;
  roadMajor: string;
  boundary: string;
}

type Layer = Record<string, unknown>;

/**
 * The map style: one raster layer, or fill and line layers for the OpenMapTiles and Protomaps vector
 * schemas (a layer whose source-layer a pack lacks draws nothing). No symbols, glyphs or sprites.
 */
export function buildBasemapStyle(input: {
  tileType: BasemapTileType;
  tiles: string;
  minZoom: number;
  maxZoom: number;
  attribution: string;
  colors: BasemapColors;
}): Record<string, unknown> {
  const { colors } = input;
  const source =
    input.tileType === "mvt"
      ? { type: "vector", tiles: [input.tiles], minzoom: input.minZoom, maxzoom: input.maxZoom }
      : { type: "raster", tiles: [input.tiles], tileSize: 256, minzoom: input.minZoom, maxzoom: input.maxZoom };
  const layers: Layer[] = [{ id: "background", type: "background", paint: { "background-color": colors.background } }];
  if (input.tileType !== "mvt") {
    layers.push({ id: "tiles", type: "raster", source: "basemap" });
  } else {
    const fill = (id: string, sourceLayer: string, color: string, filter?: unknown[]) => ({
      id,
      type: "fill",
      source: "basemap",
      "source-layer": sourceLayer,
      ...(filter ? { filter } : {}),
      paint: { "fill-color": color },
    });
    const line = (id: string, sourceLayer: string, color: string, width: number, filter?: unknown[]) => ({
      id,
      type: "line",
      source: "basemap",
      "source-layer": sourceLayer,
      ...(filter ? { filter } : {}),
      paint: { "line-color": color, "line-width": ["interpolate", ["linear"], ["zoom"], 8, width * 0.4, 16, width * 2] },
    });
    const major = ["match", ["get", "class"], ["motorway", "trunk", "primary"], true, false];
    layers.push(
      // Protomaps basemap layers
      fill("pm-earth", "earth", colors.land),
      fill("pm-landuse", "landuse", colors.park),
      fill("pm-water", "water", colors.water),
      fill("pm-buildings", "buildings", colors.building),
      line("pm-roads", "roads", colors.road, 1),
      line("pm-boundaries", "boundaries", colors.boundary, 0.6),
      // OpenMapTiles layers
      fill("omt-landcover", "landcover", colors.park),
      fill("omt-park", "park", colors.park),
      fill("omt-water", "water", colors.water),
      fill("omt-building", "building", colors.building),
      line("omt-roads", "transportation", colors.road, 1, ["!", major]),
      line("omt-roads-major", "transportation", colors.roadMajor, 1.6, major),
      line("omt-boundary", "boundary", colors.boundary, 0.6),
    );
  }
  return {
    version: 8,
    sources: { basemap: { ...source, attribution: input.attribution } },
    layers,
  };
}

/** Longitude/latitude bounds of the points, padded for a single point; null without points. */
export function basemapFitBounds(points: ReadonlyArray<{ lat: number; lon: number }>): [[number, number], [number, number]] | null {
  if (points.length === 0) return null;
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (const point of points) {
    west = Math.min(west, point.lon);
    east = Math.max(east, point.lon);
    south = Math.min(south, point.lat);
    north = Math.max(north, point.lat);
  }
  const pad = 0.005;
  if (east - west < pad) {
    west -= pad;
    east += pad;
  }
  if (north - south < pad) {
    south -= pad;
    north += pad;
  }
  return [
    [west, south],
    [east, north],
  ];
}
