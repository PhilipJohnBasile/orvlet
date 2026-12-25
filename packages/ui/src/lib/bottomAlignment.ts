// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bottom pane alignment modes (specs/side-pane-layout.md, "Bottom alignment"): which columns of the
// window frame the bottom pane spans, and which side column owns its own lower corner. Pure
// geometry plus the stored preference; WorkspaceShellLayout and BottomPaneDock apply it.
import { create } from "zustand";

export const BOTTOM_ALIGNMENTS = ["center", "center-left", "center-right", "full"] as const;
export type BottomAlignment = (typeof BOTTOM_ALIGNMENTS)[number];
export const DEFAULT_BOTTOM_ALIGNMENT: BottomAlignment = "center";

export type FrameColumn = "left" | "center" | "right";

export interface BottomSpan {
  /** Columns the bottom pane spans, left to right. */
  spans: FrameColumn[];
  /** Side columns that end above the bottom pane and so own their lower corner. */
  sideOwnsLowerCorner: { left: boolean; right: boolean };
}

export function isBottomAlignment(value: unknown): value is BottomAlignment {
  return typeof value === "string" && (BOTTOM_ALIGNMENTS as readonly string[]).includes(value);
}

/** Unknown stored values fall back to the default instead of failing. */
export function normalizeBottomAlignment(value: unknown): BottomAlignment {
  return isBottomAlignment(value) ? value : DEFAULT_BOTTOM_ALIGNMENT;
}

/**
 * The span of the bottom pane. A side column the pane does not span owns its lower corner: it runs
 * to the bottom of the frame beside the bottom pane. A hidden side column contributes nothing, so a
 * mode that names it behaves as if it were not there.
 */
export function resolveBottomSpan(
  alignment: BottomAlignment,
  visible: { left: boolean; right: boolean },
): BottomSpan {
  const spanLeft = (alignment === "center-left" || alignment === "full") && visible.left;
  const spanRight = (alignment === "center-right" || alignment === "full") && visible.right;
  const spans: FrameColumn[] = [...(spanLeft ? (["left"] as const) : []), "center", ...(spanRight ? (["right"] as const) : [])];
  return {
    spans,
    sideOwnsLowerCorner: { left: visible.left && !spanLeft, right: visible.right && !spanRight },
  };
}

/** CSS grid areas for the three columns and two rows (body, bottom); hidden columns are omitted. */
export function bottomGridAreas(
  alignment: BottomAlignment,
  visible: { left: boolean; right: boolean },
): { columns: FrameColumn[]; rows: [string[], string[]] } {
  const span = resolveBottomSpan(alignment, visible);
  const columns: FrameColumn[] = [
    ...(visible.left ? (["left"] as const) : []),
    "center",
    ...(visible.right ? (["right"] as const) : []),
  ];
  const top = columns.map((column) => column);
  const bottom = columns.map((column) =>
    span.spans.includes(column) ? "bottom" : column,
  );
  return { columns, rows: [top, bottom] };
}

export function describeBottomAlignment(alignment: BottomAlignment): string {
  switch (alignment) {
    case "center":
      return "Centre only";
    case "center-left":
      return "Centre and left";
    case "center-right":
      return "Centre and right";
    case "full":
      return "Full width";
  }
}

export const BOTTOM_ALIGNMENT_STORAGE_KEY = "orvlet-bottom-alignment:v1";
export const BOTTOM_DOCK_HEIGHT_STORAGE_KEY = "orvlet-bottom-dock-height:v1";
export const BOTTOM_DOCK_DEFAULT_HEIGHT_PX = 280;
export const BOTTOM_DOCK_MIN_HEIGHT_PX = 140;

export function clampBottomDockHeight(value: unknown, maxPx = Number.POSITIVE_INFINITY): number {
  const number = typeof value === "number" && Number.isFinite(value) ? value : BOTTOM_DOCK_DEFAULT_HEIGHT_PX;
  return Math.round(Math.min(Math.max(number, BOTTOM_DOCK_MIN_HEIGHT_PX), Math.max(BOTTOM_DOCK_MIN_HEIGHT_PX, maxPx)));
}

/** Where the bottom pane's columns sit in the shell: `sidebar`, `conversation`, `side-pane`. */
export type BottomDockTarget = "sidebar" | "conversation" | "side-pane";

/**
 * The shell elements the bottom pane spans, from the span of columns. Left is the sidebar and, when the side
 * pane is docked left, the side pane; right is a right-docked side pane. `null` means the pane stays in
 * the conversation column, where it has always been (Centre only, or a mode whose side columns are hidden).
 */
export function resolveBottomDockTargets(
  alignment: BottomAlignment,
  shell: {
    sidebarVisible: boolean;
    sidePaneVisible: boolean;
    sidePaneDock: "left" | "right";
    conversationHidden?: boolean;
  },
): BottomDockTarget[] | null {
  if (shell.conversationHidden) {
    if (!shell.sidePaneVisible) return null;
    return (alignment === "center-left" || alignment === "full") && shell.sidebarVisible
      ? ["sidebar", "side-pane"]
      : ["side-pane"];
  }
  const leftVisible = shell.sidebarVisible || (shell.sidePaneVisible && shell.sidePaneDock === "left");
  const rightVisible = shell.sidePaneVisible && shell.sidePaneDock === "right";
  const span = resolveBottomSpan(alignment, { left: leftVisible, right: rightVisible });
  if (span.spans.length === 1) return null;
  const targets: BottomDockTarget[] = [];
  if (span.spans.includes("left")) {
    if (shell.sidebarVisible) targets.push("sidebar");
    if (shell.sidePaneVisible && shell.sidePaneDock === "left") targets.push("side-pane");
  }
  targets.push("conversation");
  if (span.spans.includes("right")) targets.push("side-pane");
  return targets;
}

export interface BottomDockRect {
  left: number;
  width: number;
  bottom: number;
}

/** The union of the spanned columns, relative to the shell element. Pure. */
export function unionDockRect(
  shell: { left: number; bottom: number },
  columns: ReadonlyArray<{ left: number; right: number; bottom: number }>,
): BottomDockRect | null {
  if (columns.length === 0) return null;
  const left = Math.min(...columns.map((column) => column.left));
  const right = Math.max(...columns.map((column) => column.right));
  const bottom = Math.max(...columns.map((column) => column.bottom));
  return { left: left - shell.left, width: Math.max(0, right - left), bottom: shell.bottom - bottom };
}

function readStoredAlignment(): BottomAlignment {
  try {
    return normalizeBottomAlignment(typeof localStorage === "undefined" ? null : localStorage.getItem(BOTTOM_ALIGNMENT_STORAGE_KEY));
  } catch {
    return DEFAULT_BOTTOM_ALIGNMENT;
  }
}

function readStoredHeight(): number {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(BOTTOM_DOCK_HEIGHT_STORAGE_KEY);
    return clampBottomDockHeight(raw === null ? undefined : Number(raw));
  } catch {
    return BOTTOM_DOCK_DEFAULT_HEIGHT_PX;
  }
}

interface BottomAlignmentStore {
  alignment: BottomAlignment;
  /** Height of the bottom pane when it spans more than the conversation column. */
  height: number;
  setAlignment: (alignment: BottomAlignment) => void;
  setHeight: (height: number) => void;
}

/** Renderer-local preference. Centre only is the default, so nothing moves until a mode is chosen. */
export const useBottomAlignmentStore = create<BottomAlignmentStore>()((set) => ({
  alignment: readStoredAlignment(),
  height: readStoredHeight(),
  setAlignment: (alignment) => {
    const next = normalizeBottomAlignment(alignment);
    set({ alignment: next });
    try {
      localStorage.setItem(BOTTOM_ALIGNMENT_STORAGE_KEY, next);
    } catch {
      // No writable storage: the live window keeps the choice.
    }
  },
  setHeight: (height) => {
    const next = clampBottomDockHeight(height);
    set({ height: next });
    try {
      localStorage.setItem(BOTTOM_DOCK_HEIGHT_STORAGE_KEY, String(next));
    } catch {
      // See above.
    }
  },
}));
