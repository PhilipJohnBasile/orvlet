import { arcLaneCount } from "./timeline-bands.js";
import type { TimelineArc, TimelineBand, TimelineStation } from "./timeline-model.js";

/**
 * Geometric constants for the horizontal timeline.
 * Station width 168px, gap 24px, indicator lamp at offset +17px.
 * Keeps pure geometry calculations decoupled from UI components.
 */
export const STATION_WIDTH = 168;
export const STATION_GAP = 24;
export const STATION_PITCH = STATION_WIDTH + STATION_GAP;
/** Offset from left of station to indicator lamp center: padding 12px + radius 5px. */
export const MARK_X = 17;

/** Rail height. */
export const RAIL_ROW = 24;
/** Vertical distance between stacked arc lanes. */
export const ARC_LANE = 14;
/** Minimum clearance above rail centerline for the lowest arc lane. */
export const ARC_BASE = 26;
/** Horizontal separation between arc endpoints converging at the same station. */
export const TERMINAL_PITCH = 10;
export const PILL_HEIGHT = 32;
export const PILL_GAP = 6;

/**
 * Station caption row height.
 */
export const PLATFORM_ROW = 24;
/** Left inset for station caption aligned with indicator lamp. */
export const CAPTION_X = 12;
/** Horizontal offset from preceding station for branch rail fork. */
export const FORK_BACK = 16;
/** Horizontal offset from join station for branch rail merge. */
export const MERGE_BACK = 10;
/** Stubs and tail lengths for unjoined branch tracks. */
export const TAIL = 4;
export const STUB = 6;

export function timelineWidth(count: number, inset = 0): number {
  return count === 0 ? 0 : (count - 1) * STATION_PITCH + STATION_WIDTH + inset;
}

/** Left x-coordinate of the i-th station. */
export function stationX(index: number, inset = 0): number {
  return index * STATION_PITCH + inset;
}

/** Indicator lamp center x-coordinate of the i-th station. */
export function lampX(index: number, inset = 0): number {
  return stationX(index, inset) + MARK_X;
}

/** Fork point x-coordinate on the main line for a branch band. */
export function bandForkX(band: Pick<TimelineBand, "from">, inset = 0): number {
  return band.from === 0 ? TAIL : stationX(band.from, inset) - FORK_BACK;
}

/** Merge point x-coordinate on the main line for a branch band. */
export function bandMergeX(band: Pick<TimelineBand, "join" | "to">, inset = 0): number {
  return band.join === undefined
    ? stationX(band.to, inset) + STATION_WIDTH + STUB
    : stationX(band.join, inset) - MERGE_BACK;
}

/** Finds the execution band spanning station index, if any. */
export function bandAt(bands: readonly TimelineBand[], index: number): TimelineBand | undefined {
  return bands.find((band) => band.from <= index && index <= band.to);
}

/**
 * Resolves attachment mode for arc endpoints:
 * whether the arc runs within a track or spans across execution bands.
 */
export interface ArcEnds {
  inTrack: boolean;
  fromBand: boolean;
  toBand: boolean;
}

export function arcEnds(
  arc: Pick<TimelineArc, "air" | "from" | "to">,
  bands: readonly TimelineBand[],
  stations: readonly Pick<TimelineStation, "track">[],
): ArcEnds {
  const source = bandAt(bands, arc.from);
  const target = bandAt(bands, arc.to);
  const trackOf = (index: number): number => stations[index]?.track ?? 0;
  const inTrack =
    source !== undefined &&
    source === target &&
    trackOf(arc.from) === arc.air &&
    trackOf(arc.to) === arc.air;
  return {
    fromBand: !inTrack && source !== undefined,
    inTrack,
    toBand: !inTrack && target !== undefined,
  };
}

/**
 * Calculates horizontal offsets for arc endpoints at stations.
 * When multiple arcs depart or arrive at the same station, spreads endpoints
 * across `TERMINAL_PITCH` intervals to prevent line overlaps.
 */
export function arcTerminalOffsets(
  arcs: readonly Pick<TimelineArc, "air" | "from" | "lane" | "to">[],
  bands: readonly TimelineBand[],
  stations: readonly Pick<TimelineStation, "track">[],
): { takeoff: number[]; landing: number[] } {
  const takeoff = arcs.map(() => 0);
  const landing = arcs.map(() => 0);
  interface Terminal {
    arc: number;
    end: "takeoff" | "landing";
    /** Direction: -1 for leftward, 1 for rightward. */
    side: -1 | 1;
    lane: number;
  }
  const byStation = new Map<number, Terminal[]>();
  const add = (station: number, terminal: Terminal): void => {
    const list = byStation.get(station) ?? [];
    list.push(terminal);
    byStation.set(station, list);
  };
  arcs.forEach((arc, j) => {
    const ends = arcEnds(arc, bands, stations);
    if (!ends.fromBand) {
      add(arc.from, { arc: j, end: "takeoff", lane: arc.lane, side: arc.to > arc.from ? 1 : -1 });
    }
    if (!ends.toBand) {
      add(arc.to, { arc: j, end: "landing", lane: arc.lane, side: arc.from > arc.to ? 1 : -1 });
    }
  });
  for (const list of byStation.values()) {
    // Sort terminals consistently by direction and lane to ensure visual separation without crossings.
    list.sort(
      (left, right) =>
        left.side - right.side || (left.side < 0 ? left.lane - right.lane : right.lane - left.lane),
    );
    list.forEach((terminal, k) => {
      const offset = (k - (list.length - 1) / 2) * TERMINAL_PITCH;
      if (terminal.end === "takeoff") takeoff[terminal.arc] = offset;
      else landing[terminal.arc] = offset;
    });
  }
  return { landing, takeoff };
}

/** Computed vertical layout coordinates for timeline tracks, captions, and pills. */
export interface TimelineLayout {
  /** Vertical center coordinate y for each track index; `rowY[0]` is the primary trunk. */
  rowY: number[];
  /** Vertical center coordinate for station captions. */
  capY: number;
  /** Top y coordinate for participant pills container. */
  pillsTop: number;
  /** Left inset to accommodate branch track forks. */
  inset: number;
  /** Whether the timeline contains execution bands. */
  banded: boolean;
}

/**
 * Calculates vertical layout dimensions and positions for tracks and arc clearance.
 * Iterates tracks from top to bottom, computing vertical offsets needed for arc clearance.
 */
export function timelineLayout(
  arcs: readonly TimelineArc[],
  bands: readonly TimelineBand[],
): TimelineLayout {
  const banded = bands.length > 0;
  const tracks = banded ? Math.max(2, ...bands.map((band) => band.tracks.length)) : 1;
  const rowY: number[] = [];
  let y = 0;
  for (let t = tracks - 1; t >= 0; t -= 1) {
    const lanes = arcLaneCount(arcs.filter((arc) => arc.air === t));
    const air =
      lanes === 0
        ? t === tracks - 1
          ? 6
          : 0
        : 8 + ARC_BASE - RAIL_ROW / 2 + ARC_LANE * (lanes - 1);
    y += air;
    rowY[t] = y + RAIL_ROW / 2;
    y += RAIL_ROW;
  }
  const capY = banded ? y + PLATFORM_ROW / 2 : rowY[0]!;
  if (banded) y += PLATFORM_ROW;
  return {
    banded,
    capY,
    inset: banded && bands.some((band) => band.from === 0) ? CAPTION_X : 0,
    pillsTop: y + 8,
    rowY,
  };
}
