import type { ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import type { TimelineRail, TimelineStation } from "./timeline-model.js";
import {
  CAPTION_X,
  PLATFORM_ROW,
  RAIL_ROW,
  STATION_PITCH,
  STATION_WIDTH,
  stationX,
  type TimelineLayout,
} from "./timeline-geometry.js";
import { railKey } from "./timeline-ledge.js";
import type { TypewriterState } from "./use-typewriter.js";
import { StationMeta } from "./WorkflowStationMeta.js";
import { stationLampClass } from "./WorkflowTimelineLedge.js";

/**
 * Head of: the name + data with no background
 * pill. When it is not hovered it sits on the orbit line, to the right of the light; when hovered it moves to the station line,
 * while the light remains on its own track — the two points are exactly the same, which is why `WorkflowTimeline.tsx` splits the responsibility.
 *
 * The reason it cannot be a `button` but a `span`: the browser does not dispatch clicks to disabled controls,
 * so the whole switch receives nothing; a `span` has no such state and clicks as usual.
 */
export function StationHead({
  caret,
  foldClass,
  name,
  onSelect,
  station,
  title,
}: {
  station: TimelineStation;
  name: string;
  /** Written when text is present; null the rest of the time. */
  caret: ReactNode;
  foldClass: string;
  title: string;
  /** Its absence is not the control — clicking the bulb goes to the host (the whole toggle of the round summary). */
  onSelect?: () => void;
}) {
  const pending = station.status === undefined || station.status === "pending";
  const head = (
    <>
      <span
        className={cn(
          "truncate text-ui-caption font-medium",
          pending ? "text-foreground-subtle" : "text-foreground",
        )}
      >
        {name}
        {caret}
      </span>
      <StationMeta station={station} />
    </>
  );
  return onSelect === undefined ? (
    <span
      className={cn(
        "wf-station flex h-6 min-w-0 shrink items-center gap-2 rounded-md text-left",
        foldClass,
      )}
      data-testid="workflow-timeline-station-head"
      title={title}
    >
      {head}
    </span>
  ) : (
    <button
      className={cn(
        "wf-station wf-station-open flex h-6 min-w-0 shrink cursor-pointer items-center gap-2 rounded-md text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
        foldClass,
      )}
      onClick={onSelect}
      title={title}
      type="button"
    >
      {head}
    </button>
  );
}

interface RowProps {
  stations: readonly TimelineStation[];
  /** The station's full name, shown on click; the draft pen only writes the first few words. */
  fullNames: readonly string[];
  folded: ReadonlySet<number>;
  titleOf: (station: TimelineStation) => string;
  onSelectStation?: (station: TimelineStation) => void;
}

/**
 * Trail line (no time): the station (light + name + metadata) plus the orbit segment to the next station, one station one
 * orbital segment; the pill bar is not intact (user revision: symmetry on both sides) — they merely rounded off and hid the real eye boundaries.
 */
export function WorkflowStationRow({
  draft,
  folded,
  fullNames,
  onSelectStation,
  pen,
  rails,
  stations,
  titleOf,
  top,
  width,
}: RowProps & {
  /** The trail between two stations, keyed by `railKey`. */
  rails: ReadonlyMap<string, TimelineRail>;
  draft: boolean;
  pen: TypewriterState;
  top: number;
  width: number;
}) {
  const n = stations.length;
  return (
    <div className="absolute left-0 flex" style={{ height: RAIL_ROW, top, width }}>
      {stations.map((station, i) => {
        const rail = rails.get(railKey(i, i + 1));
        const full = fullNames[i]!;
        const name = draft ? full.slice(0, pen.shown[i] ?? 0) : full;
        const penHere = draft && i === n - 1;
        const foldClass = cn("wf-foldable", folded.has(i) && "wf-folded");
        return (
          <div
            className="flex h-6 min-w-0 items-center"
            data-station-folded={folded.has(i) ? "true" : undefined}
            data-station-status={station.status ?? "pending"}
            data-testid="workflow-timeline-station"
            key={station.id}
            style={{ width: i < n - 1 ? STATION_PITCH : STATION_WIDTH }}
          >
            <span
              aria-hidden
              className={cn(
                stationLampClass(station.status),
                "mx-3",
                foldClass,
                draft && "wf-land",
              )}
              data-lamp={station.status ?? "pending"}
            />
            <StationHead
              caret={
                penHere ? (
                  // The light marker follows the pen: steady while writing, flashing while following the flow.
                  <span
                    aria-hidden
                    className={cn(
                      "ml-px inline-block h-3 w-px bg-foreground align-[-1px]",
                      pen.idle && "wf-caret",
                    )}
                    data-pen={pen.idle ? "idle" : "writing"}
                    data-testid="workflow-timeline-caret"
                  />
                ) : null
              }
              foldClass={foldClass}
              name={name}
              station={station}
              title={titleOf(station)}
              {...(onSelectStation === undefined
                ? {}
                : { onSelect: () => onSelectStation(station) })}
            />
            {i < n - 1 ? (
              <span
                aria-hidden
                className={cn(
                  "wf-ink relative h-0 min-w-3 flex-1 rounded-full border-t border-foreground-subtlest",
                  draft && "wf-rail-grow",
                  rail === undefined && "invisible",
                  // The marching line is usually drawn below, and the light stays still (`.wf-rail-march::after`): lit toward the light.
                  rail?.ink === "march" && "wf-rail-march",
                )}
                data-rail-from={i}
                data-rail-ink={rail?.ink ?? "none"}
                data-rail-to={i + 1}
                data-testid="workflow-timeline-rail"
                style={{ marginLeft: 10, marginRight: -6 }}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Stage line: with time, move the head to the trail below
 * this line; the light remains on its own orbit, and the branch orbit stations receive the name back via a dotted line — the main line is not needed, its light is on
 * the name above. The draft is never carried, so no pen is needed here.
 */
export function WorkflowStationPlatform({
  folded,
  fullNames,
  layout,
  onSelectStation,
  stations,
  titleOf,
}: RowProps & { layout: TimelineLayout }) {
  return (
    <>
      {stations.map((station, i) => (
        <div
          className="absolute flex h-6 min-w-0 items-center"
          data-station-folded={folded.has(i) ? "true" : undefined}
          data-station-status={station.status ?? "pending"}
          data-station-track={station.track}
          data-testid="workflow-timeline-station"
          key={station.id}
          style={{
            left: stationX(i, layout.inset) + CAPTION_X,
            top: layout.capY - PLATFORM_ROW / 2,
            width: STATION_WIDTH - CAPTION_X,
          }}
        >
          <StationHead
            caret={null}
            foldClass={cn("wf-foldable", folded.has(i) && "wf-folded")}
            name={fullNames[i]!}
            station={station}
            title={titleOf(station)}
            {...(onSelectStation === undefined ? {} : { onSelect: () => onSelectStation(station) })}
          />
        </div>
      ))}
    </>
  );
}
