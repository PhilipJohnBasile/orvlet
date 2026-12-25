// Side-by-side artifact views (specs/artifacts.md, "Side by side"). Pure helpers.

export const SIDE_BY_SIDE_MIN_RATIO = 0.2;
export const SIDE_BY_SIDE_MAX_RATIO = 0.8;

export function clampSideBySideRatio(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(SIDE_BY_SIDE_MAX_RATIO, Math.max(SIDE_BY_SIDE_MIN_RATIO, value));
}

export interface SideBySideCandidateSource {
  path: string;
  title: string;
  starred: boolean;
  updatedAt: number;
}

/** The task's other artifacts: starred first, then most recently updated; never the one on screen. */
export function sideBySideCandidates<T extends SideBySideCandidateSource>(artifacts: readonly T[], currentPath: string): T[] {
  return artifacts
    .filter((artifact) => artifact.path !== currentPath)
    .sort((a, b) => Number(b.starred) - Number(a.starred) || b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
}

/** Keyboard steps of the divider: arrows move 5 %, Home/End go to the limits. */
export function sideBySideRatioForKey(ratio: number, key: string): number | null {
  switch (key) {
    case "ArrowLeft":
      return clampSideBySideRatio(ratio - 0.05);
    case "ArrowRight":
      return clampSideBySideRatio(ratio + 0.05);
    case "Home":
      return SIDE_BY_SIDE_MIN_RATIO;
    case "End":
      return SIDE_BY_SIDE_MAX_RATIO;
    default:
      return null;
  }
}
