// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Zero-dependency interactive SVG coordinate basemap with Apple Maps handoff
// (specs/places-basemap.md, specs/macos-native-preview-and-ui-diet.md).

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { PlacesBasemapPreference } from "@orvlet/shared/appearance-preferences";
import { cn } from "@/components/lib/utils.js";
import { basemapFailureReason, type BasemapTileType } from "./placesBasemapModel.js";

export interface BasemapTileService {
  describeMapTilePack(params: { path: string }): Promise<{
    tileType: BasemapTileType;
    attribution: string;
    minZoom: number;
    maxZoom: number;
  }>;
  readMapTile(params: {
    source: { kind: "pack"; path: string } | { kind: "url"; template: string; consent: boolean };
    z: number;
    x: number;
    y: number;
  }): Promise<{ data: string | null; contentType: string }>;
}

export interface BasemapPoint {
  id: string;
  name: string;
  lat: number;
  lon: number;
  /** Shown under the current filter (focusable); otherwise drawn faded. */
  shown: boolean;
  selected: boolean;
  /** 0-based itinerary position, or -1. */
  stop: number;
}

const PAD_X = 12;
const PAD_Y = 16;

function projectPointsToPercent(
  points: readonly BasemapPoint[],
): ReadonlyMap<string, { x: number; y: number }> {
  const projected = new Map<string, { x: number; y: number }>();
  if (points.length === 0) return projected;
  if (points.length === 1) {
    projected.set(points[0]!.id, { x: 50, y: 50 });
    return projected;
  }

  const lons = points.map((point) => point.lon);
  const directSpan = Math.max(...lons) - Math.min(...lons);
  const shiftedLons = lons.map((lon) => (lon < 0 ? lon + 360 : lon));
  const useShifted = Math.max(...shiftedLons) - Math.min(...shiftedLons) < directSpan;
  const unwrapLon = (lon: number) => (useShifted && lon < 0 ? lon + 360 : lon);

  const meanLat = points.reduce((sum, point) => sum + point.lat, 0) / points.length;
  const cosLat = Math.max(0.15, Math.cos((meanLat * Math.PI) / 180));
  const xs = points.map((point) => unwrapLon(point.lon) * cosLat);
  const ys = points.map((point) => point.lat);

  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = Math.max(maxX - minX, 1e-6);
  const spanY = Math.max(maxY - minY, 1e-6);
  const availW = 100 - 2 * PAD_X;
  const availH = 100 - 2 * PAD_Y;
  const scale = Math.min(availW / spanX, availH / spanY);
  const offsetX = (100 - spanX * scale) / 2;
  const offsetY = (100 - spanY * scale) / 2;

  for (const point of points) {
    const x = offsetX + (unwrapLon(point.lon) * cosLat - minX) * scale;
    const y = offsetY + (maxY - point.lat) * scale;
    projected.set(point.id, {
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
    });
  }
  return projected;
}

export function buildAppleMapsHref(point: Pick<BasemapPoint, "lat" | "lon" | "name">): string {
  return `https://maps.apple.com/?ll=${point.lat},${point.lon}&q=${encodeURIComponent(point.name)}`;
}

export function PlacesBasemap({
  preference,
  service,
  points,
  route,
  height,
  label,
  onSelect,
  onFail,
  onReady,
  load: _load,
}: {
  preference: PlacesBasemapPreference;
  service: BasemapTileService;
  points: BasemapPoint[];
  /** Itinerary place ids with coordinates, in order. */
  route: string[];
  height: number;
  label: string;
  onSelect: (placeId: string) => void;
  /** The basemap cannot be shown; the card returns to the schematic with this reason. */
  onFail: (reason: string) => void;
  /** Basemap is ready; `attribution` is the text the footer shows. */
  onReady: (attribution: string) => void;
  load?: () => Promise<unknown>;
}) {
  const [ready, setReady] = useState(false);
  const pointRefs = useRef(new Map<string, HTMLButtonElement>());
  const callbacksRef = useRef({ onFail, onReady });
  callbacksRef.current = { onFail, onReady };
  const preferenceKey = JSON.stringify(preference);

  useEffect(() => {
    let cancelled = false;
    setReady(false);

    if (preference.kind === "pack" && typeof service?.describeMapTilePack === "function") {
      void service
        .describeMapTilePack({ path: preference.path })
        .then((description) => {
          if (cancelled) return;
          const attribution =
            description.attribution || `${preference.name} (no attribution stated in the pack)`;
          setReady(true);
          callbacksRef.current.onReady(attribution);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          callbacksRef.current.onFail(
            basemapFailureReason(preference, error instanceof Error ? error.message : undefined),
          );
        });
    } else {
      const attribution =
        preference.kind === "url" ? preference.attribution : preference.name;
      setReady(true);
      callbacksRef.current.onReady(attribution);
    }

    return () => {
      cancelled = true;
    };
  }, [preferenceKey, service]);

  const positions = useMemo(() => projectPointsToPercent(points), [points]);
  const routePoints = useMemo(
    () =>
      route
        .map((id) => positions.get(id))
        .filter((pos): pos is { x: number; y: number } => Boolean(pos)),
    [positions, route],
  );
  const focusable = useMemo(() => points.filter((point) => point.shown), [points]);
  const appleMapsTarget = useMemo(
    () => points.find((point) => point.selected) ?? points.find((point) => point.shown) ?? points[0] ?? null,
    [points],
  );

  const onKey = (event: KeyboardEvent<HTMLButtonElement>, placeId: string) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" || focusable.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const index = focusable.findIndex((point) => point.id === placeId);
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = focusable[(index + step + focusable.length) % focusable.length];
    if (next) pointRefs.current.get(next.id)?.focus();
  };

  return (
    <div
      className="relative w-full overflow-hidden rounded-t-lg bg-surface"
      style={{ height }}
      data-places-basemap={ready ? "ready" : "loading"}
    >
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="pointer-events-none absolute inset-0 h-full w-full"
        role="img"
        aria-label={`Map background for ${label}`}
      >
        {[25, 50, 75].map((grid) => (
          <g key={grid} className="text-border" stroke="currentColor" strokeOpacity={0.65} strokeWidth={1}>
            <line x1={grid} y1={0} x2={grid} y2={100} vectorEffect="non-scaling-stroke" />
            <line x1={0} y1={grid} x2={100} y2={grid} vectorEffect="non-scaling-stroke" />
          </g>
        ))}
        {ready && routePoints.length > 1 ? (
          <polyline
            points={routePoints.map((point) => `${point.x},${point.y}`).join(" ")}
            fill="none"
            stroke="currentColor"
            className="text-foreground"
            strokeOpacity={0.6}
            strokeWidth={2.5}
            strokeDasharray="6 4"
            vectorEffect="non-scaling-stroke"
            data-places-route={route.join(",")}
          />
        ) : null}
      </svg>

      {!ready ? (
        <p className="absolute inset-x-0 top-2 text-center text-ui-xs text-foreground-subtle" role="status">
          Loading map background…
        </p>
      ) : null}

      {ready ? (
        <>
          <div role="group" aria-label={`Map of ${label}`}>
            {points.map((point) => {
              const position = positions.get(point.id);
              if (!position) return null;
              return (
                <button
                  key={point.id}
                  type="button"
                  ref={(element) => {
                    if (element) pointRefs.current.set(point.id, element);
                    else pointRefs.current.delete(point.id);
                  }}
                  tabIndex={point.shown ? 0 : -1}
                  aria-pressed={point.selected}
                  aria-label={`${point.name}${point.stop >= 0 ? `, stop ${point.stop + 1}` : ""}${point.shown ? "" : ", hidden by the filter"}`}
                  data-places-point={point.id}
                  className={cn(
                    "absolute flex -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-background text-ui-xs font-medium",
                    point.selected
                      ? "size-6 bg-primary text-primary-foreground"
                      : "size-5 bg-foreground text-background",
                    !point.shown && "opacity-40",
                  )}
                  style={{ left: `${position.x}%`, top: `${position.y}%` }}
                  onClick={() => onSelect(point.id)}
                  onKeyDown={(event) => onKey(event, point.id)}
                >
                  {point.stop >= 0 ? point.stop + 1 : ""}
                </button>
              );
            })}
          </div>

          {appleMapsTarget ? (
            <a
              href={buildAppleMapsHref(appleMapsTarget)}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="places-open-apple-maps"
              className="absolute right-2 bottom-2 inline-flex h-6 items-center rounded-md border border-border bg-card px-2 text-ui-xs font-medium text-foreground transition-colors hover:bg-hover"
            >
              Open in Apple Maps
            </a>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
