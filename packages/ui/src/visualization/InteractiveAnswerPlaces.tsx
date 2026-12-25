import { createContext, useCallback, useContext, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { useHtmlWidgetScope } from "./HtmlWidgetBlock.js";
import { useProjectImage } from "./useProjectImage.js";
import { PlacesBasemap, type BasemapTileService } from "./PlacesBasemap.js";
import { basemapAvailability, basemapSourceLabel } from "./placesBasemapModel.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import {
  MAP_HEIGHT,
  MAP_WIDTH,
  hasCoordinates,
  itineraryLegs,
  moveInItinerary,
  normalizePlacesState,
  placeOfferStale,
  projectPlaces,
  toggleItinerary,
  visiblePlaces,
  type Place,
  type PlacesComponent,
  type PlacesState,
} from "./interactiveAnswerPlacesModel.js";

// Linked places card (specs/linked-places.md). Selection, group filter, map size and itinerary live in
// the answer's interaction state. Images are project files read through the Local Host; nothing is
// fetched from the network, and the map has no tiles unless the user chose a basemap source
// (specs/places-basemap.md); then the card offers "Show map background" over the same points.

function detectWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

const loadBasemapLibrary = () => import("./placesBasemapLoader.js").then((module) => module.loadMapLibre());

/** How the map library is loaded; tests provide a stand-in, the app loads maplibre-gl lazily. */
export const PlacesBasemapLoaderContext = createContext<() => Promise<Awaited<ReturnType<typeof loadBasemapLibrary>>>>(loadBasemapLibrary);

/** Whether this card may offer the basemap, from the user's preference, the project and the platform. */
function useBasemap() {
  const settings = useOptionalSettingsSnapshot();
  const preference = normalizeAppearancePreferences(settings?.appearancePreferences).placesBasemap;
  const scope = useHtmlWidgetScope();
  const service = (useOptionalBaseWorkspaceServices()?.learningService ?? null) as BasemapTileService | null;
  const local =
    Boolean(service) &&
    Boolean(scope?.workspacePath) &&
    isLocalAuthoringTarget({ workspaceIdentity: scope?.workspaceIdentity, remoteSessionId: scope?.workspaceRemoteSessionId ?? null });
  const [webgl] = useState(detectWebGL);
  const availability = basemapAvailability({ preference, local, webgl });
  const load = useContext(PlacesBasemapLoaderContext);
  return { availability, service, load };
}

function PlaceImage({ image }: { image: NonNullable<Place["images"]>[number] }) {
  const url = useProjectImage(image.path);
  return (
    <li className="w-32 shrink-0 text-ui-xs text-foreground-subtle">
      {url ? (
        <img src={url} alt={image.alt} className="h-20 w-32 rounded object-cover" data-image-state="loaded" />
      ) : (
        <div className="flex h-20 w-32 items-center justify-center rounded border border-dashed border-border p-1 text-center" data-image-state={url === null ? "unavailable" : "loading"}>
          {url === null ? `Image unavailable: ${image.alt}` : "Loading…"}
        </div>
      )}
      {image.credit ? <span className="block truncate">{image.credit}</span> : null}
    </li>
  );
}

function PlaceImages({ place }: { place: Place }) {
  if (!place.images?.length) return null;
  return (
    <ul className="flex gap-2 overflow-x-auto pb-1" aria-label={`Images of ${place.name}`} data-places-images>
      {place.images.map((image) => (
        <PlaceImage key={image.path} image={image} />
      ))}
    </ul>
  );
}

export function AnswerPlaces({ component, stateKey }: { component: PlacesComponent; stateKey: string }) {
  const [interaction, update] = useAnswerInteractionState(stateKey);
  const state = normalizePlacesState(component, interaction.places);
  const set = useCallback(
    (change: (current: Required<PlacesState>) => Partial<PlacesState>) =>
      update((current) => {
        const normalized = normalizePlacesState(component, current.places);
        return { ...current, places: { ...normalized, ...change(normalized) } };
      }),
    [component, update],
  );
  const positions = useMemo(() => projectPlaces(component.places), [component.places]);
  const visible = visiblePlaces(component, state);
  const visibleIds = new Set(visible.map((place) => place.id));
  const byId = new Map(component.places.map((place) => [place.id, place]));
  const selected = state.selected ? byId.get(state.selected) ?? null : null;
  const legs = itineraryLegs(component, state.itinerary);
  const groupLabel = (id?: string) => component.groups?.find((group) => group.id === id)?.label;
  const pointRefs = useRef(new Map<string, SVGGElement>());
  const drawnVisible = visible.filter(hasCoordinates);
  const missing = component.places.filter((place) => !hasCoordinates(place));

  const onPointKey = (event: KeyboardEvent<SVGGElement>, placeId: string) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      set(() => ({ selected: placeId }));
      return;
    }
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const index = drawnVisible.findIndex((place) => place.id === placeId);
    const next = drawnVisible[(index + (event.key === "ArrowRight" ? 1 : -1) + drawnVisible.length) % drawnVisible.length];
    if (next) pointRefs.current.get(next.id)?.focus();
  };

  const route = state.itinerary.map((id) => byId.get(id)!).filter(hasCoordinates).map((place) => positions.get(place.id)!);
  const height = state.expanded ? MAP_HEIGHT : Math.round(MAP_HEIGHT * 0.6);
  const { availability, service, load } = useBasemap();
  const preferenceKey = availability.kind === "off" ? "" : JSON.stringify(availability.preference);
  const [basemapResult, setBasemapResult] = useState<{ key: string; failure?: string; attribution?: string } | null>(null);
  const result = basemapResult?.key === preferenceKey ? basemapResult : null;
  const basemapFailure = availability.kind === "unavailable" ? availability.reason : result?.failure;
  const showBasemap = state.basemap && availability.kind === "available" && service !== null && !result?.failure;
  const basemapPoints = component.places
    .filter(hasCoordinates)
    .map((place) => ({
      id: place.id,
      name: place.name,
      lat: place.lat,
      lon: place.lon,
      shown: visibleIds.has(place.id),
      selected: state.selected === place.id,
      stop: state.itinerary.indexOf(place.id),
    }))
    .filter((point) => point.shown || point.selected || point.stop >= 0);

  return (
    <div className="flex flex-col gap-3" data-places-selected={state.selected ?? ""} data-places-group={state.group ?? ""} data-places-itinerary={state.itinerary.join(",")}>
      {component.groups?.length ? (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter places">
          <Button size="xs" variant={state.group === null ? "secondary" : "outline"} aria-pressed={state.group === null} onClick={() => set(() => ({ group: null }))}>
            All
          </Button>
          {component.groups.map((group) => (
            <Button key={group.id} size="xs" variant={state.group === group.id ? "secondary" : "outline"} aria-pressed={state.group === group.id} onClick={() => set(() => ({ group: group.id }))}>
              {group.label}
            </Button>
          ))}
        </div>
      ) : null}
      <div className="relative rounded-lg border border-border bg-card" data-places-basemap-mode={showBasemap ? "basemap" : "schematic"}>
        {showBasemap && availability.kind === "available" && service ? (
          <PlacesBasemap
            preference={availability.preference}
            service={service}
            points={basemapPoints}
            route={state.itinerary.filter((id) => hasCoordinates(byId.get(id)!))}
            height={height}
            label={component.title}
            load={load}
            onSelect={(placeId) => set(() => ({ selected: placeId }))}
            onFail={(reason) => setBasemapResult({ key: preferenceKey, failure: reason })}
            onReady={(attribution) => setBasemapResult({ key: preferenceKey, attribution })}
          />
        ) : (
        <svg
          viewBox={`0 0 ${MAP_WIDTH} ${MAP_HEIGHT}`}
          preserveAspectRatio="xMidYMid meet"
          className="block w-full"
          style={{ height }}
          role="group"
          aria-label={`Map of ${component.title}: positions from coordinates, no map tiles`}
          data-places-map={state.expanded ? "expanded" : "compact"}
        >
          {route.length > 1 ? (
            <polyline
              points={route.map((point) => `${point.x},${point.y}`).join(" ")}
              fill="none"
              stroke="currentColor"
              strokeOpacity={0.45}
              strokeWidth={2}
              strokeDasharray="6 4"
              data-places-route={state.itinerary.filter((id) => hasCoordinates(byId.get(id)!)).join(",")}
            />
          ) : null}
          {component.places.filter(hasCoordinates).map((place) => {
            const point = positions.get(place.id)!;
            const shown = visibleIds.has(place.id);
            const isSelected = state.selected === place.id;
            const stop = state.itinerary.indexOf(place.id);
            if (!shown && !isSelected && stop < 0) return null;
            return (
              <g
                key={place.id}
                ref={(element) => {
                  if (element) pointRefs.current.set(place.id, element);
                  else pointRefs.current.delete(place.id);
                }}
                transform={`translate(${point.x} ${point.y})`}
                role="button"
                tabIndex={shown ? 0 : -1}
                aria-label={`${place.name}${stop >= 0 ? `, stop ${stop + 1}` : ""}${shown ? "" : ", hidden by the filter"}`}
                aria-pressed={isSelected}
                data-places-point={place.id}
                className={cn("cursor-pointer outline-none", !shown && "opacity-40")}
                onClick={() => set(() => ({ selected: place.id }))}
                onKeyDown={(event) => onPointKey(event, place.id)}
              >
                <circle r={isSelected ? 10 : 7} className={isSelected ? "fill-primary" : "fill-foreground"} fillOpacity={isSelected ? 1 : 0.7} stroke="var(--background, white)" strokeWidth={2} />
                {stop >= 0 ? (
                  <text y={-12} textAnchor="middle" className="fill-foreground text-ui-sm">
                    {stop + 1}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-1 text-ui-xs text-foreground-subtle">
          {showBasemap && availability.kind === "available" ? (
            <span data-places-attribution>
              Map tiles: {basemapSourceLabel(availability.preference)}
              {result?.attribution ? ` · ${result.attribution}` : ""}. Legs are straight-line distances; no routing.
            </span>
          ) : (
            <span>No map tiles: points are placed from their coordinates; legs are straight-line distances.</span>
          )}
          <span className="flex flex-wrap items-center gap-1">
            {availability.kind !== "off" ? (
              <Button
                size="xs"
                variant={state.basemap ? "secondary" : "ghost"}
                aria-pressed={state.basemap}
                data-places-basemap-toggle
                onClick={() => {
                  setBasemapResult(null);
                  set((current) => ({ basemap: !current.basemap }));
                }}
              >
                Show map background
              </Button>
            ) : null}
            <Button size="xs" variant="ghost" aria-expanded={state.expanded} onClick={() => set((current) => ({ expanded: !current.expanded }))}>
              {state.expanded ? "Smaller map" : "Larger map"}
            </Button>
          </span>
        </div>
        {state.basemap && basemapFailure ? (
          <p className="px-2 pb-1 text-ui-xs text-foreground-subtle" role="status" data-places-basemap-fallback>
            {basemapFailure} Showing the schematic map.
          </p>
        ) : null}
      </div>
      {missing.length ? (
        <p className="text-ui-caption text-foreground-subtle" data-places-missing={missing.map((place) => place.id).join(",")}>
          Not on the map (no coordinates): {missing.map((place) => place.name).join(", ")}.
        </p>
      ) : null}

      {selected ? (
        <section className="flex flex-col gap-2 rounded-lg border border-border p-3" aria-label={`Details: ${selected.name}`} data-places-card={selected.id}>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h4 className="break-words text-ui-base font-medium">{selected.name}</h4>
              <p className="text-ui-xs text-foreground-subtle">
                {groupLabel(selected.group) ?? "No group"}
                {!visibleIds.has(selected.id) ? " · hidden by the current filter" : ""}
                {!hasCoordinates(selected) ? " · no coordinates" : ""}
              </p>
            </div>
            <Button size="xs" variant="outline" aria-pressed={state.itinerary.includes(selected.id)} data-places-toggle={selected.id} onClick={() => set((current) => ({ itinerary: toggleItinerary(current, selected.id) }))}>
              {state.itinerary.includes(selected.id) ? "Remove from itinerary" : "Add to itinerary"}
            </Button>
          </div>
          {selected.summary ? <p className="whitespace-pre-wrap break-words text-ui-caption">{selected.summary}</p> : null}
          {selected.details?.length ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-ui-caption">
              {selected.details.map((detail, index) => (
                <div key={index} className="contents">
                  <dt className="text-foreground-subtle">{detail.label}</dt>
                  <dd className="break-words">{detail.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {selected.offer ? (
            <p className="text-ui-caption" data-places-offer data-offer-stale={placeOfferStale(selected.offer, Date.now()) ? "true" : "false"}>
              {selected.offer.text} <span className="text-foreground-subtle">(as quoted on {selected.offer.checkedOn}; not refreshed, no booking)</span>
              {placeOfferStale(selected.offer, Date.now()) ? <span className="block text-warning">Quoted more than a week ago; it may be out of date.</span> : null}
            </p>
          ) : null}
          <PlaceImages key={selected.id} place={selected} />
          <p className="text-ui-xs text-foreground-subtle" data-places-source>
            {selected.source
              ? `Source: ${selected.source.label}${selected.source.reference ? ` (${selected.source.reference})` : ""}${selected.source.checkedOn ? `, checked ${selected.source.checkedOn}` : ""}`
              : "No source given for this place."}
          </p>
        </section>
      ) : (
        <p className="text-ui-caption text-foreground-subtle">Select a place on the map or in the list.</p>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <section aria-label="Places">
          <h4 className="mb-1 text-ui-sm font-medium">Places{state.group ? ` · ${groupLabel(state.group)}` : ""}</h4>
          <ul className="flex flex-col gap-1">
            {visible.map((place) => (
              <li key={place.id}>
                <button
                  type="button"
                  className={cn("w-full rounded px-2 py-1 text-left text-ui-caption hover:bg-surface-hover", state.selected === place.id && "bg-surface-hover font-medium")}
                  aria-pressed={state.selected === place.id}
                  data-places-list-item={place.id}
                  onClick={() => set(() => ({ selected: place.id }))}
                >
                  {place.name}
                  {state.itinerary.includes(place.id) ? ` · stop ${state.itinerary.indexOf(place.id) + 1}` : ""}
                  {!hasCoordinates(place) ? " · no coordinates" : ""}
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section aria-label="Itinerary" data-places-itinerary-list>
          <h4 className="mb-1 text-ui-sm font-medium">Itinerary ({state.itinerary.length})</h4>
          {state.itinerary.length === 0 ? <p className="text-ui-caption text-foreground-subtle">No stops yet.</p> : null}
          <ol className="flex flex-col gap-1">
            {state.itinerary.map((id, index) => {
              const place = byId.get(id)!;
              const leg = index > 0 ? legs[index - 1] : null;
              return (
                <li key={id} className="text-ui-caption" data-itinerary-stop={id}>
                  {leg ? (
                    <span className="block text-ui-xs text-foreground-subtle" data-itinerary-leg={leg.km === null ? "unknown" : leg.km.toFixed(1)}>
                      {leg.km === null ? "Distance unknown (missing coordinates)" : `${leg.km.toFixed(1)} km straight line`}
                    </span>
                  ) : null}
                  <span className="flex items-center gap-1">
                    <span className="min-w-0 flex-1 break-words">
                      {index + 1}. {place.name}
                    </span>
                    <Button size="xs" variant="ghost" aria-label={`Move ${place.name} earlier`} disabled={index === 0} onClick={() => set((current) => ({ itinerary: moveInItinerary(current.itinerary, id, -1) }))}>
                      ↑
                    </Button>
                    <Button size="xs" variant="ghost" aria-label={`Move ${place.name} later`} disabled={index === state.itinerary.length - 1} onClick={() => set((current) => ({ itinerary: moveInItinerary(current.itinerary, id, 1) }))}>
                      ↓
                    </Button>
                    <Button size="xs" variant="ghost" aria-label={`Remove ${place.name} from itinerary`} onClick={() => set((current) => ({ itinerary: current.itinerary.filter((entry) => entry !== id) }))}>
                      ×
                    </Button>
                  </span>
                </li>
              );
            })}
          </ol>
          {legs.length ? (
            <p className="mt-1 text-ui-xs text-foreground-subtle" data-itinerary-total>
              Total {legs.every((leg) => leg.km !== null) ? `${legs.reduce((sum, leg) => sum + leg.km!, 0).toFixed(1)} km` : "unknown"} straight line
            </p>
          ) : null}
        </section>
      </div>
    </div>
  );
}
