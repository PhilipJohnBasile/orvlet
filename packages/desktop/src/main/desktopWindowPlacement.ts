// Main window position restore (specs/native-desktop-edges.md, "Window placement and login"):
// the saved rectangle is used only when it overlaps a connected display's work area by at least
// 64 × 64 points, and then it is clamped inside that work area. Pure.
import type { Rectangle } from "electron";
import { resolveDesktopWindowSize, type DesktopWindowSize } from "./desktopWindowSize.js";

export const MIN_VISIBLE_WINDOW_OVERLAP = 64;

export interface DesktopWindowPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

function overlap(a: Rectangle, b: Rectangle): { width: number; height: number } {
  return {
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)),
  };
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), Math.max(minimum, maximum));
}

function centeredIn(workArea: Rectangle, width: number, height: number) {
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
  };
}

function findContainingWorkArea(
  rect: Rectangle,
  workAreas: readonly Rectangle[],
): Rectangle | null {
  let target: Rectangle | null = null;
  let bestArea = 0;
  for (const workArea of workAreas) {
    const shared = overlap(rect, workArea);
    if (shared.width < MIN_VISIBLE_WINDOW_OVERLAP || shared.height < MIN_VISIBLE_WINDOW_OVERLAP) {
      continue;
    }
    const area = shared.width * shared.height;
    if (area > bestArea) {
      bestArea = area;
      target = workArea;
    }
  }
  return target;
}

/**
 * Where to open the main window. `workAreas` are the connected displays' work areas;
 * `primaryWorkArea` is used when the saved rectangle is not on any of them (or there is none).
 */
export function resolveDesktopWindowPlacement(
  persisted: DesktopWindowSize | undefined,
  workAreas: readonly Rectangle[],
  primaryWorkArea: Rectangle,
): DesktopWindowPlacement {
  const saved =
    persisted && Number.isFinite(persisted.x) && Number.isFinite(persisted.y)
      ? {
          x: persisted.x as number,
          y: persisted.y as number,
          width: persisted.width,
          height: persisted.height,
        }
      : null;

  const target = saved ? findContainingWorkArea(saved, workAreas) : null;

  const workArea = target ?? primaryWorkArea;
  const size = resolveDesktopWindowSize(persisted, workArea);
  if (size.maximized) {
    return { ...workArea, maximized: true };
  }
  if (saved && target) {
    return {
      x: clamp(Math.round(saved.x), workArea.x, workArea.x + workArea.width - size.width),
      y: clamp(Math.round(saved.y), workArea.y, workArea.y + workArea.height - size.height),
      width: size.width,
      height: size.height,
      maximized: false,
    };
  }
  return { ...centeredIn(workArea, size.width, size.height), width: size.width, height: size.height, maximized: false };
}

/** How far File ▸ New Window moves a new window from the window it was opened from. */
export const NEW_WINDOW_CASCADE_OFFSET = 28;

/**
 * File ▸ New Window (specs/desktop-windows.md): the new window takes the source window's size and
 * sits one cascade step down and right of it, so it never opens exactly on top. A step that would
 * leave the source's display work area starts again at the work area's top-left corner. Pure.
 */
export function cascadeDesktopWindowPlacement(
  source: Rectangle,
  workArea: Rectangle,
  offset = NEW_WINDOW_CASCADE_OFFSET,
): { x: number; y: number; width: number; height: number } {
  const width = Math.min(source.width, workArea.width);
  const height = Math.min(source.height, workArea.height);
  let x = source.x + offset;
  let y = source.y + offset;
  if (x + width > workArea.x + workArea.width) x = workArea.x;
  if (y + height > workArea.y + workArea.height) y = workArea.y;
  return {
    x: clamp(Math.round(x), workArea.x, workArea.x + workArea.width - width),
    y: clamp(Math.round(y), workArea.y, workArea.y + workArea.height - height),
    width,
    height,
  };
}

/**
 * macOS opt-in native window tabbing (MAC-15, specs/desktop-windows.md): a new main window created
 * from the native `+` tab button inherits the clamped source tab-group frame with zero cascade
 * offset so attaching it to the tab group never jumps or resizes the group. Falls back to normal
 * placement when no valid normal-sized source bounds are available. Pure.
 */
export function resolveTabbedWindowPlacement(
  source: Rectangle | null | undefined,
  workArea: Rectangle,
  fallback?: DesktopWindowSize,
  allWorkAreas?: readonly Rectangle[],
): DesktopWindowPlacement {
  if (
    source &&
    Number.isFinite(source.x) &&
    Number.isFinite(source.y) &&
    Number.isFinite(source.width) &&
    Number.isFinite(source.height) &&
    source.width > 0 &&
    source.height > 0
  ) {
    const size = resolveDesktopWindowSize(
      { width: source.width, height: source.height, maximized: false },
      workArea,
    );
    return {
      x: clamp(Math.round(source.x), workArea.x, workArea.x + workArea.width - size.width),
      y: clamp(Math.round(source.y), workArea.y, workArea.y + workArea.height - size.height),
      width: size.width,
      height: size.height,
      maximized: false,
    };
  }
  return resolveDesktopWindowPlacement(fallback, allWorkAreas ?? [workArea], workArea);
}

/**
 * Separates restored windows that share identical non-maximized bounds (for example, windows that
 * were previously merged into a macOS native tab group and are now restored with native tabbing
 * turned off) so later windows are not hidden pixel-for-pixel behind earlier ones. Pure.
 */
export function separateIdenticalWindowPlacements<T extends { placement: DesktopWindowPlacement }>(
  entries: readonly T[],
  workAreas: readonly Rectangle[],
  primaryWorkArea: Rectangle,
  offset = NEW_WINDOW_CASCADE_OFFSET,
): T[] {
  const seen = new Set<string>();
  const keyOf = (p: DesktopWindowPlacement) => `${p.x},${p.y},${p.width},${p.height}`;
  return entries.map((entry) => {
    const { placement } = entry;
    if (placement.maximized) {
      return { ...entry, placement: { ...placement } };
    }
    let current = { ...placement };
    if (seen.has(keyOf(current))) {
      const workArea = findContainingWorkArea(current, workAreas) ?? primaryWorkArea;
      const maxSteps = Math.max(1, entries.length);
      for (let step = 0; step < maxSteps && seen.has(keyOf(current)); step += 1) {
        const next = cascadeDesktopWindowPlacement(current, workArea, offset);
        if (next.x === current.x && next.y === current.y && next.width === current.width && next.height === current.height) {
          break;
        }
        current = { ...next, maximized: false };
      }
    }
    seen.add(keyOf(current));
    return { ...entry, placement: current };
  });
}
