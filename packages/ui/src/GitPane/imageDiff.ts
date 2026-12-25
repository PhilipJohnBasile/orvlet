/**
 * Image diff in the Review pane (specs/review-and-diff.md, "Image diff"): pure helpers for the
 * three modes, remembered per viewer.
 */
import type { GitImageDiffSide } from "@orvlet/shared";

export type ImageDiffMode = "side-by-side" | "swipe" | "onion-skin" | "difference";

export const IMAGE_DIFF_MODE_STORAGE_KEY = "orvlet-review-image-diff-mode";
export const IMAGE_DIFF_MODES: ReadonlyArray<{ id: ImageDiffMode; label: string }> = [
  { id: "side-by-side", label: "Side by side" },
  { id: "swipe", label: "Swipe" },
  { id: "onion-skin", label: "Onion skin" },
  { id: "difference", label: "Difference" },
];

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readImageDiffMode(storage: StorageLike | null = defaultStorage()): ImageDiffMode {
  try {
    const value = storage?.getItem(IMAGE_DIFF_MODE_STORAGE_KEY);
    return value === "swipe" || value === "onion-skin" || value === "difference" ? value : "side-by-side";
  } catch {
    return "side-by-side";
  }
}

export function storeImageDiffMode(mode: ImageDiffMode, storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.setItem(IMAGE_DIFF_MODE_STORAGE_KEY, mode);
  } catch {
    // A convenience only.
  }
}

/** Swipe and onion skin need both images; otherwise the view falls back to the single side. */
export function effectiveImageDiffMode(
  mode: ImageDiffMode,
  before: GitImageDiffSide | null,
  after: GitImageDiffSide | null,
): ImageDiffMode {
  if (mode === "side-by-side") return mode;
  return before?.kind === "image" && after?.kind === "image" ? mode : "side-by-side";
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** Swipe position from a pointer x inside the frame. */
export function swipePercentFromPointer(clientX: number, frameLeft: number, frameWidth: number): number {
  if (frameWidth <= 0) return 50;
  return clampPercent(((clientX - frameLeft) / frameWidth) * 100);
}

/** ←/→ move the swipe handle by 5 %. */
export function swipePercentFromKey(current: number, key: string): number | null {
  if (key === "ArrowLeft") return clampPercent(current - 5);
  if (key === "ArrowRight") return clampPercent(current + 5);
  if (key === "Home") return 0;
  if (key === "End") return 100;
  return null;
}

export function imageDataUrl(side: GitImageDiffSide | null): string | null {
  return side?.kind === "image" ? `data:${side.mimeType};base64,${side.base64}` : null;
}

export function formatImageBytes(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${(byteLength / 1024).toFixed(1)} KB`;
  return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
}

export function describeImageSide(side: GitImageDiffSide | null, role: "before" | "after"): string {
  if (!side) return role === "before" ? "Added" : "Deleted";
  if (side.kind === "too-large") return `Too large to preview (${formatImageBytes(side.byteLength)})`;
  if (side.kind === "not-image") return "Not an image";
  return formatImageBytes(side.byteLength);
}
