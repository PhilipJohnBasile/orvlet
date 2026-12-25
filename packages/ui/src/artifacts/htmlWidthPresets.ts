// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Width presets of the HTML artifact preview (specs/artifacts.md, "Width presets"). Pure geometry.

export type HtmlWidthPreset = "desktop" | "tablet" | "phone" | "fill";

export const HTML_WIDTH_PRESETS: ReadonlyArray<{ id: HtmlWidthPreset; label: string; width: number | null }> = [
  { id: "desktop", label: "Desktop 1280", width: 1280 },
  { id: "tablet", label: "Tablet 768", width: 768 },
  { id: "phone", label: "Phone 390", width: 390 },
  { id: "fill", label: "Fill", width: null },
];

export const HTML_WIDTH_STORAGE_KEY = "orvlet-artifact-html-width";

export interface HtmlFrameGeometry {
  /** CSS width of the page frame (the design width, or the pane width for Fill). */
  width: number;
  /** CSS height of the page frame, so it covers the pane after scaling. */
  height: number;
  /** Scale applied to the frame; never above 1. */
  scale: number;
}

/**
 * The frame for `preset` in a pane of the given size: the page renders at its design width and is
 * scaled down to fit the pane's width, keeping its own vertical scroll (the frame is as tall as the
 * pane looks after scaling). Fill and panes wider than the design width use the pane as it is.
 */
export function htmlFrameGeometry(preset: HtmlWidthPreset, paneWidth: number, paneHeight: number): HtmlFrameGeometry {
  const design = HTML_WIDTH_PRESETS.find((entry) => entry.id === preset)?.width ?? null;
  const safeWidth = Math.max(1, paneWidth);
  const safeHeight = Math.max(1, paneHeight);
  if (design === null || design <= safeWidth) {
    return { width: design ?? safeWidth, height: safeHeight, scale: 1 };
  }
  const scale = safeWidth / design;
  return { width: design, height: safeHeight / scale, scale };
}

export function readHtmlWidthPreset(storage: { getItem(key: string): string | null } | null): HtmlWidthPreset {
  try {
    const value = storage?.getItem(HTML_WIDTH_STORAGE_KEY);
    return HTML_WIDTH_PRESETS.some((entry) => entry.id === value) ? (value as HtmlWidthPreset) : "fill";
  } catch {
    return "fill";
  }
}
