// Sections of the one AI picker (row 3226): Local, Cloud, Installed agents.
export type ModelSelectPlacement = "local" | "cloud" | "agent";

/** Section headings of the one AI picker, in menu order (row 3226). */
export const MODEL_SELECT_PLACEMENT_LABELS: Record<ModelSelectPlacement, string> = {
  local: "Local",
  cloud: "Cloud",
  agent: "Installed agents",
};
const MODEL_SELECT_PLACEMENT_ORDER: readonly ModelSelectPlacement[] = ["local", "cloud", "agent"];

/**
 * Orders groups local, cloud, then agents (a stable sort; groups without a placement keep their place after the
 * placed ones) and reports where each section starts.
 */
export function orderModelGroupsByPlacement<T extends { placement?: ModelSelectPlacement }>(groups: readonly T[]): T[] {
  const rank = (group: T): number => (group.placement ? MODEL_SELECT_PLACEMENT_ORDER.indexOf(group.placement) : MODEL_SELECT_PLACEMENT_ORDER.length);
  return groups.map((group, index) => ({ group, index })).sort((a, b) => rank(a.group) - rank(b.group) || a.index - b.index).map((entry) => entry.group);
}

