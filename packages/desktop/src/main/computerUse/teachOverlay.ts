/**
 * Teach mode overlay layout (specs/computer-use.md, "Teach mode"): where the outline and the note
 * go, and the static page that draws them. Pure; the Electron window is teachOverlayWindow.ts.
 */

export interface TeachRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TeachLayout {
  /** The overlay window, in global screen points. */
  window: TeachRect;
  /** The outline and the note inside the window. */
  outline: TeachRect;
  callout: TeachRect;
  calloutPlacement: "below" | "above" | "inside";
}

const PADDING = 6;
const GAP = 8;
// Fits the label and three lines of the note: padding 8 + 10, label 11 px x 1.35 + 2 margin,
// three lines of 15 px x 1.35, rounded up with room to spare (96 px needed).
const CALLOUT_HEIGHT = 100;
/** Every note is labeled so it is never mistaken for the app's or the system's own text. */
export const TEACH_NOTE_LABEL = "From the agent";
const CALLOUT_MIN_WIDTH = 240;
const CALLOUT_MAX_WIDTH = 420;

/** Places the outline around `region` and the note below it, or above when below leaves `display`. */
export function placeTeachCallout(region: TeachRect, display: TeachRect): TeachLayout {
  const outline = {
    x: Math.max(display.x, region.x - PADDING),
    y: Math.max(display.y, region.y - PADDING),
    width: 0,
    height: 0,
  };
  outline.width = Math.min(display.x + display.width, region.x + region.width + PADDING) - outline.x;
  outline.height = Math.min(display.y + display.height, region.y + region.height + PADDING) - outline.y;
  const calloutWidth = Math.min(display.width, Math.max(CALLOUT_MIN_WIDTH, Math.min(CALLOUT_MAX_WIDTH, outline.width)));
  const calloutX = Math.min(Math.max(display.x, outline.x), display.x + display.width - calloutWidth);
  let placement: TeachLayout["calloutPlacement"] = "below";
  let calloutY = outline.y + outline.height + GAP;
  if (calloutY + CALLOUT_HEIGHT > display.y + display.height) {
    placement = "above";
    calloutY = outline.y - GAP - CALLOUT_HEIGHT;
    if (calloutY < display.y) {
      placement = "inside";
      calloutY = Math.max(display.y, outline.y + outline.height - CALLOUT_HEIGHT - GAP);
    }
  }
  const callout = { x: calloutX, y: calloutY, width: calloutWidth, height: CALLOUT_HEIGHT };
  const left = Math.min(outline.x, callout.x);
  const top = Math.min(outline.y, callout.y);
  const right = Math.max(outline.x + outline.width, callout.x + callout.width);
  const bottom = Math.max(outline.y + outline.height, callout.y + callout.height);
  const window = { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) };
  const relative = (rect: TeachRect) => ({ x: Math.round(rect.x - left), y: Math.round(rect.y - top), width: Math.round(rect.width), height: Math.round(rect.height) });
  return { window, outline: relative(outline), callout: relative(callout), calloutPlacement: placement };
}

export function escapeTeachText(text: string): string {
  return text
    .slice(0, 280)
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

/** The overlay page: static HTML, no script; the CSP allows only inline style. */
export function renderTeachOverlayHtml(layout: TeachLayout, text: string): string {
  const box = (rect: TeachRect) => `left:${rect.x}px;top:${rect.y}px;width:${rect.width}px;height:${rect.height}px`;
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\">",
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
    "<style>html,body{margin:0;background:transparent;overflow:hidden;font:600 15px -apple-system,system-ui,sans-serif}",
    ".o{position:absolute;box-sizing:border-box;border:3px solid #f59e0b;border-radius:8px;box-shadow:0 0 0 4px rgba(245,158,11,.25)}",
    ".c{position:absolute;box-sizing:border-box;padding:8px 12px 10px;border-radius:10px;background:rgba(17,24,39,.94);color:#fff;line-height:1.35;overflow:hidden}",
    ".l{display:block;font-size:11px;font-weight:700;letter-spacing:.02em;color:#fbbf24;margin-bottom:2px}",
    ".t{overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}</style>",
    "</head><body>",
    `<div class="o" style="${box(layout.outline)}"></div>`,
    `<div class="c" style="${box(layout.callout)}"><span class="l">${TEACH_NOTE_LABEL}</span><div class="t">${escapeTeachText(text)}</div></div>`,
    "</body></html>",
  ].join("");
}
