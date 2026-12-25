import type { CSSProperties } from "react";
import { lampX, stationX, STATION_WIDTH } from "./timeline-geometry.js";

/**
 * Edge ledge geometry: compressed indicator lamps at scroll boundaries.
 *
 * When timeline content scrolls outside viewport bounds, out-of-view station indicator lamps
 * collapse into an edge ledge with gradient fade.
 */
export const LEDGE_LAMP = 10;
export const LEDGE_PITCH = 16;
export const LEDGE_PAD = 8;
export const LEDGE_FADE = 40;
export const LEDGE_MAX_LAMPS = 3;
/** Width of the "+n" overflow indicator on the ledge. */
const LEDGE_MORE = 26;
/** Rail segments at content edges shorter than threshold are omitted. */
const STUB_MIN = 6;
/** Minimum scrollbar thumb width. */
const THUMB_MIN = 24;

export interface TimelineFold {
  /** Out-of-view station indices to the left of the viewport (ascending order). */
  left: number[];
  /** Out-of-view station indices to the right of the viewport (ascending order). */
  right: number[];
}

export const NO_FOLD: TimelineFold = { left: [], right: [] };

/** The width of the side edge (including the inner padding of both sides; 0 lights = no side). */
export function ledgeWidth(count: number): number {
  if (count <= 0) return 0;
  const lamps = Math.min(count, LEDGE_MAX_LAMPS) * LEDGE_PITCH - (LEDGE_PITCH - LEDGE_LAMP);
  return LEDGE_PAD + lamps + (count > LEDGE_MAX_LAMPS ? LEDGE_MORE : 0) + LEDGE_PAD;
}

/**
 * Computes collapsed stations outside viewport boundaries.
 * `keep` preserves an in-flight target station during smooth scrolling animations.
 */
export function foldStations(
  count: number,
  scrollLeft: number,
  clientWidth: number,
  keep?: number,
  inset = 0,
): TimelineFold {
  if (count === 0 || clientWidth <= 0) return NO_FOLD;
  const xs = Array.from({ length: count }, (_, i) => lampX(i, inset) - scrollLeft);
  let left: number[] = [];
  let right: number[] = [];
  for (let pass = 0; pass < 8; pass += 1) {
    const lw = left.length === 0 ? 0 : ledgeWidth(left.length) + LEDGE_FADE;
    const rw = right.length === 0 ? 0 : ledgeWidth(right.length) + LEDGE_FADE;
    const nextLeft = xs.flatMap((x, i) => (x < lw && i !== keep ? [i] : []));
    const nextRight = xs.flatMap((x, i) =>
      x > clientWidth - rw && i !== keep && !nextLeft.includes(i) ? [i] : [],
    );
    if (nextLeft.length === left.length && nextRight.length === right.length) break;
    left = nextLeft;
    right = nextRight;
  }
  return left.length === 0 && right.length === 0 ? NO_FOLD : { left, right };
}

/** The lights shown at the edge (at most three, prioritized by the content end) and their count. */
export function ledgeLamps(
  indexes: readonly number[],
  side: "left" | "right",
): { shown: number[]; more: number } {
  const more = Math.max(0, indexes.length - LEDGE_MAX_LAMPS);
  const shown =
    more === 0
      ? [...indexes]
      : side === "left"
        ? indexes.slice(more)
        : indexes.slice(0, LEDGE_MAX_LAMPS);
  return { shown, more };
}

/**
 * The width of the short rail segment between the edge and the first open station: on the left, from the edge light to that station, 6px; on the right, from the last open
 * station **the edge** (not the light — otherwise it would cross its station header) to the inner edge of the shell; 6px is not painted.
 */
export function ledgeStubWidth(
  fold: TimelineFold,
  side: "left" | "right",
  scrollLeft: number,
  clientWidth: number,
  inset = 0,
): number {
  const indexes = side === "left" ? fold.left : fold.right;
  if (indexes.length === 0) return 0;
  const inner = ledgeWidth(indexes.length) - LEDGE_PAD;
  let width: number;
  if (side === "left") {
    const open = indexes[indexes.length - 1]! + 1;
    width = lampX(open, inset) - scrollLeft - STUB_MIN - inner;
  } else {
    const open = indexes[0]! - 1;
    width = clientWidth - inner - (stationX(open, inset) + STATION_WIDTH - scrollLeft);
  }
  return width < STUB_MIN ? 0 : Math.round(width);
}

/** Each side of the viewport has content outside it (left: scrolled; right: not scrolled to the end). */
export interface EdgeOverflow {
  left: boolean;
  right: boolean;
}

/**
 * The scrolling mask layers, split into **two parts** (user-modified: the pill fades only at the real boundary, with the lights of its own station:
 *   - the rail band (arc of air + the track, height `railBand`): the shell edge is fully faded, and again 40px is unclear — to fade
 *     cleanly at the bottom; untouched but flowing side from the viewport edge 40px is not hard (the word is not hard).
 *   - the pill band (the rest of the height): only at the viewport edge 40px is it slowly hidden, and only on that side is there really content outside. the pill does not overlap with the light
 *     (both sides are parallel), fading down, always fading to the border.
 * Two mask layers, each with a band no-repeat, cut according to position / size, default add synthesized = the two sides are not covered.
 */
export function timelineMaskStyle(
  fold: TimelineFold,
  railBand: number,
  edges: EdgeOverflow,
): CSSProperties | undefined {
  if (!edges.left && !edges.right) return undefined;
  const edgeLeft = edges.left ? `transparent 0px, #000 ${LEDGE_FADE}px` : "#000 0px";
  const edgeRight = edges.right
    ? `#000 calc(100% - ${LEDGE_FADE}px), transparent 100%`
    : "#000 100%";
  const railLeft =
    fold.left.length > 0
      ? `transparent ${ledgeWidth(fold.left.length) + LEDGE_PAD}px, #000 ${ledgeWidth(fold.left.length) + LEDGE_PAD + LEDGE_FADE}px`
      : edgeLeft;
  const railRight =
    fold.right.length > 0
      ? `#000 calc(100% - ${ledgeWidth(fold.right.length) + LEDGE_PAD + LEDGE_FADE}px), transparent calc(100% - ${ledgeWidth(fold.right.length) + LEDGE_PAD}px)`
      : edgeRight;
  const image = `linear-gradient(90deg, ${railLeft}, ${railRight}), linear-gradient(90deg, ${edgeLeft}, ${edgeRight})`;
  const size = `100% ${railBand}px, 100% calc(100% - ${railBand}px)`;
  const position = `0 0, 0 ${railBand}px`;
  return {
    WebkitMaskImage: image,
    WebkitMaskPosition: position,
    WebkitMaskRepeat: "no-repeat, no-repeat",
    WebkitMaskSize: size,
    maskImage: image,
    maskPosition: position,
    maskRepeat: "no-repeat, no-repeat",
    maskSize: size,
  };
}

/** Computes scrollbar thumb geometry based on viewport and content dimensions. */
export function scrollbarThumb(
  scrollLeft: number,
  clientWidth: number,
  scrollWidth: number,
): { left: number; width: number } | undefined {
  if (clientWidth <= 0 || scrollWidth <= clientWidth) return undefined;
  const width = Math.max(THUMB_MIN, (clientWidth * clientWidth) / scrollWidth);
  const range = scrollWidth - clientWidth;
  const left = ((clientWidth - width) * Math.min(Math.max(scrollLeft, 0), range)) / range;
  return { left: Math.round(left), width: Math.round(width) };
}

/**
 * Tracks an active smooth scroll animation to a target station index.
 */
export interface CameraFlight {
  index: number;
  /** Clamped target scrollLeft position. */
  target: number;
  from: number;
}

/**
 * Updates or cancels camera flight tracking after a scroll event.
 * Terminates if within 1px of target or if user scrolling deviates from the trajectory.
 */
export function flightAfterScroll(
  flight: CameraFlight | undefined,
  scrollLeft: number,
): CameraFlight | undefined {
  if (flight === undefined) return undefined;
  const distance = Math.abs(scrollLeft - flight.target);
  if (distance <= 1) return undefined;
  if (distance > Math.abs(flight.from - flight.target) + 1) return undefined;
  return scrollLeft === flight.from ? flight : { ...flight, from: scrollLeft };
}

/** Calculates target scrollLeft to center a given station in the viewport. */
export function stationCameraLeft(index: number, clientWidth: number, inset = 0): number {
  return Math.max(0, stationX(index, inset) - (clientWidth - STATION_WIDTH) / 2);
}

/** Key identifying a rail segment connecting two stations. */
export function railKey(from: number, to: number): string {
  return `${from}>${to}`;
}
