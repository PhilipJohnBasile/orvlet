// Menu bar extra template image (specs/native-desktop-edges.md, "Menu bar extra"): the Orvlet mark
// from build/icon-source.svg (open orbit ring, orbit dot, terminal caret and underscore) drawn as a
// monochrome glyph. Only the alpha channel matters for a template image, so the mark is rasterized
// from its geometry here instead of shipping extra image files. Pure; returns premultiplied BGRA.

import type { DesktopTrayStatusState } from "./trayStatusState.js";

interface Point {
  x: number;
  y: number;
}

// Geometry in the 1024-unit space of icon-source.svg.
const RING_CENTER: Point = { x: 512, y: 512 };
const RING_RADIUS = 300;
const RING_HALF_STROKE = 48;
// The ring is open between these angles (y down), where the orbit dot sits.
const RING_GAP_START = Math.atan2(213.2 - 512, 538.1 - 512);
const RING_GAP_END = Math.atan2(319.2 - 512, 741.8 - 512);
const RING_ENDS: readonly Point[] = [
  { x: 538.1, y: 213.2 },
  { x: 741.8, y: 319.2 },
];
const DOT_CENTER: Point = { x: 654, y: 247 };
const DOT_RADIUS = 70;
const CARET: readonly Point[] = [
  { x: 392, y: 404 },
  { x: 486, y: 512 },
  { x: 392, y: 620 },
];
const UNDERSCORE: readonly Point[] = [
  { x: 556, y: 620 },
  { x: 640, y: 620 },
];
const LINE_HALF_STROKE = 37;
// The mark spans about 164..860; a small margin keeps it off the menu bar edges.
const VIEW_MIN = 140;
const VIEW_SIZE = 744;
const SUBSAMPLES = 4;

function distanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t =
    lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

function isInsideMark(point: Point): boolean {
  const angle = Math.atan2(point.y - RING_CENTER.y, point.x - RING_CENTER.x);
  const inGap = angle > RING_GAP_START && angle < RING_GAP_END;
  if (!inGap) {
    const ringDistance = Math.abs(Math.hypot(point.x - RING_CENTER.x, point.y - RING_CENTER.y) - RING_RADIUS);
    if (ringDistance <= RING_HALF_STROKE) return true;
  }
  // Round caps at both ends of the ring.
  if (RING_ENDS.some((end) => Math.hypot(point.x - end.x, point.y - end.y) <= RING_HALF_STROKE)) {
    return true;
  }
  if (Math.hypot(point.x - DOT_CENTER.x, point.y - DOT_CENTER.y) <= DOT_RADIUS) return true;
  for (const line of [CARET, UNDERSCORE]) {
    for (let index = 0; index + 1 < line.length; index += 1) {
      if (distanceToSegment(point, line[index]!, line[index + 1]!) <= LINE_HALF_STROKE) return true;
    }
  }
  return false;
}

const STATUS_DOT_CENTER: Point = { x: 816, y: 804 };
const STATUS_DOT_OUTER_RADIUS = 88;
const STATUS_DOT_INNER_RADIUS = 44;
const UNREAD_DOT_CENTER: Point = { x: 818, y: 212 };
const UNREAD_DOT_RADIUS = 74;

function isInsideStatusBadge(point: Point, state: DesktopTrayStatusState): boolean {
  if (state === "running") {
    const dist = Math.hypot(point.x - STATUS_DOT_CENTER.x, point.y - STATUS_DOT_CENTER.y);
    return dist <= STATUS_DOT_OUTER_RADIUS && dist >= STATUS_DOT_INNER_RADIUS;
  }
  if (state === "unread") {
    return Math.hypot(point.x - UNREAD_DOT_CENTER.x, point.y - UNREAD_DOT_CENTER.y) <= UNREAD_DOT_RADIUS;
  }
  return false;
}

/** A `size × size` premultiplied BGRA bitmap of the mark in black with anti-aliased alpha. */
export function rasterizeMenuBarTemplateIcon(size: number, state: DesktopTrayStatusState = "idle"): Buffer {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = VIEW_SIZE / size;
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      let covered = 0;
      for (let sy = 0; sy < SUBSAMPLES; sy += 1) {
        for (let sx = 0; sx < SUBSAMPLES; sx += 1) {
          const point = {
            x: VIEW_MIN + (column + (sx + 0.5) / SUBSAMPLES) * scale,
            y: VIEW_MIN + (row + (sy + 0.5) / SUBSAMPLES) * scale,
          };
          if (isInsideMark(point) || isInsideStatusBadge(point, state)) covered += 1;
        }
      }
      // Black, premultiplied: only alpha is non-zero.
      pixels[(row * size + column) * 4 + 3] = Math.round((covered / (SUBSAMPLES * SUBSAMPLES)) * 255);
    }
  }
  return pixels;
}

/** Menu bar extra icons are 18 points; 1× and 2× representations. */
export const MENU_BAR_ICON_POINTS = 18;
