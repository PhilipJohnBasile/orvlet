// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Named window layout presets (specs/layout-presets.md): Balanced, Focus and Review plus
// user-saved presets over the stored side pane region layout. Pure rules; the store and Settings
// own persistence and UI.
import {
  DEFAULT_SIDE_PANE_REGION_LAYOUT,
  clampSidePaneLowerRatio,
  type SidePaneDock,
  type SidePaneRegionLayout,
  type SidePaneSplitDirection,
} from "@/lib/sidePaneRegionLayoutStore.js";
import { isSidePaneTabKind, type SidePaneTabKind } from "@/lib/sidePaneRegions.js";
import { groupGeometryMatches, sanitizeGroupGeometry } from "@/lib/sidePaneGroupGeometry.js";
import type { SidePaneGroupNode } from "@/lib/sidePaneGroupTree.js";

/** The part of the layout a preset captures; the one-time suggestion flag is never part of it. */
export interface LayoutPresetFrame {
  dock: SidePaneDock;
  direction: SidePaneSplitDirection;
  lowerKinds: SidePaneTabKind[];
  lowerRatio: number;
  /**
   * The shape of the side pane's groups (null is one group). Absent means the preset leaves the
   * current groups alone; presets saved by the user always capture it.
   */
  groups?: SidePaneGroupNode | null;
}

export interface LayoutPreset {
  id: string;
  name: string;
  description: string;
  frame: LayoutPresetFrame;
}

export interface UserLayoutPreset {
  id: string;
  name: string;
  frame: LayoutPresetFrame;
}

export const BALANCED_PRESET_ID = "balanced";
export const MAX_USER_LAYOUT_PRESETS = 16;
export const MAX_LAYOUT_PRESET_NAME = 40;
export const LAYOUT_PRESETS_STORAGE_KEY = "orvlet-layout-presets:v1";
const RATIO_TOLERANCE = 0.005;

export const BUILT_IN_LAYOUT_PRESETS: readonly LayoutPreset[] = [
  {
    id: BALANCED_PRESET_ID,
    name: "Balanced",
    description: "Side pane on the right, regions split evenly.",
    frame: {
      dock: DEFAULT_SIDE_PANE_REGION_LAYOUT.dock,
      direction: DEFAULT_SIDE_PANE_REGION_LAYOUT.direction,
      lowerKinds: [],
      lowerRatio: DEFAULT_SIDE_PANE_REGION_LAYOUT.lowerRatio,
    },
  },
  {
    id: "focus",
    name: "Focus",
    description: "One main region; the second region stays small.",
    frame: { dock: "right", direction: "vertical", lowerKinds: [], lowerRatio: 0.2 },
  },
  {
    id: "review",
    name: "Review",
    description: "Side pane on the left, output and tasks in a short second region.",
    frame: {
      dock: "left",
      direction: "vertical",
      lowerKinds: ["bash-output", "background-tasks"],
      lowerRatio: 0.3,
    },
  },
];

export function layoutFrameOf(
  layout: SidePaneRegionLayout,
  groups?: SidePaneGroupNode | null,
): LayoutPresetFrame {
  return {
    dock: layout.dock,
    direction: layout.direction,
    lowerKinds: [...layout.lowerKinds],
    lowerRatio: layout.lowerRatio,
    ...(groups !== undefined ? { groups } : {}),
  };
}

/** Order of lower-region kinds is not meaningful for matching. */
export function layoutFramesMatch(left: LayoutPresetFrame, right: LayoutPresetFrame): boolean {
  if (left.dock !== right.dock || left.direction !== right.direction) return false;
  if (Math.abs(left.lowerRatio - right.lowerRatio) > RATIO_TOLERANCE) return false;
  if (left.lowerKinds.length !== right.lowerKinds.length) return false;
  const rightKinds = new Set(right.lowerKinds);
  if (!left.lowerKinds.every((kind) => rightKinds.has(kind))) return false;
  // Group geometry only counts when both sides carry it.
  if (left.groups !== undefined && right.groups !== undefined) {
    return groupGeometryMatches(left.groups, right.groups);
  }
  return true;
}

/** The id of the preset (built-in first, then saved) that equals the live layout, if any. */
export function appliedLayoutPresetId(
  layout: SidePaneRegionLayout,
  userPresets: readonly UserLayoutPreset[],
  liveGroups?: SidePaneGroupNode | null,
): string | null {
  const live = layoutFrameOf(layout, liveGroups);
  for (const preset of [...BUILT_IN_LAYOUT_PRESETS, ...userPresets]) {
    if (layoutFramesMatch(live, preset.frame)) return preset.id;
  }
  return null;
}

export function normalizeLayoutPresetName(name: string): string {
  return name.replace(/\s+/g, " ").trim().slice(0, MAX_LAYOUT_PRESET_NAME);
}

function sanitizeFrame(raw: unknown): LayoutPresetFrame | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const kinds = Array.isArray(record.lowerKinds)
    ? [...new Set(record.lowerKinds.filter(isSidePaneTabKind))].slice(0, 32)
    : [];
  const groups = "groups" in record ? sanitizeGroupGeometry(record.groups) : undefined;
  return {
    dock: record.dock === "left" ? "left" : "right",
    direction: record.direction === "horizontal" ? "horizontal" : "vertical",
    lowerKinds: kinds,
    lowerRatio: clampSidePaneLowerRatio(record.lowerRatio),
    ...(groups !== undefined ? { groups } : {}),
  };
}

/** Validates stored presets; unusable entries are dropped, never repaired into something else. */
export function sanitizeUserLayoutPresets(raw: unknown): UserLayoutPreset[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: UserLayoutPreset[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === "string" ? normalizeLayoutPresetName(record.name) : "";
    const id = typeof record.id === "string" ? record.id : "";
    const frame = sanitizeFrame(record.frame);
    if (!name || !id || !frame || seen.has(id)) continue;
    seen.add(id);
    result.push({ id, name, frame });
    if (result.length >= MAX_USER_LAYOUT_PRESETS) break;
  }
  return result;
}

export type SavePresetResult =
  | { ok: true; presets: UserLayoutPreset[] }
  | { ok: false; reason: string };

/** Captures the live layout under a name; a duplicate name or a full list is refused with a reason. */
export function saveUserLayoutPreset(
  presets: readonly UserLayoutPreset[],
  name: string,
  layout: SidePaneRegionLayout,
  newId: () => string,
  groups?: SidePaneGroupNode | null,
): SavePresetResult {
  const normalized = normalizeLayoutPresetName(name);
  if (!normalized) return { ok: false, reason: "Enter a name for the preset." };
  const taken = [...BUILT_IN_LAYOUT_PRESETS, ...presets].some(
    (preset) => preset.name.toLowerCase() === normalized.toLowerCase(),
  );
  if (taken) return { ok: false, reason: `A preset named "${normalized}" already exists.` };
  if (presets.length >= MAX_USER_LAYOUT_PRESETS) {
    return { ok: false, reason: `Delete a saved preset first (limit ${MAX_USER_LAYOUT_PRESETS}).` };
  }
  return { ok: true, presets: [...presets, { id: newId(), name: normalized, frame: layoutFrameOf(layout, groups) }] };
}

export function deleteUserLayoutPreset(
  presets: readonly UserLayoutPreset[],
  id: string,
): UserLayoutPreset[] {
  return presets.filter((preset) => preset.id !== id);
}

export function resolveLayoutPreset(
  userPresets: readonly UserLayoutPreset[],
  id: string,
): { name: string; frame: LayoutPresetFrame } | null {
  const found = [...BUILT_IN_LAYOUT_PRESETS, ...userPresets].find((preset) => preset.id === id);
  return found ? { name: found.name, frame: found.frame } : null;
}
