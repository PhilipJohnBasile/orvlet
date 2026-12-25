/**
 * A one-time request to show a Model library tab, for callers outside the page: the menu bar extra's
 * Engine Monitor… opens Settings → Model library → Engine (specs/orvlet-engine.md, "Local models page
 * and menu bar"). A page that is not mounted yet takes the request when it mounts; a mounted page
 * switches at once.
 */
export type ModelLibraryTabId =
  | "library"
  | "browse"
  | "downloads"
  | "images"
  | "scenes3d"
  | "image-analysis"
  | "relevance"
  | "text-analysis"
  | "specialists"
  | "train"
  | "family-health"
  | "papers"
  | "engine-builds"
  | "engine";

export type ModelLibraryGroup = "library" | "engine" | "media" | "lab";

export type ModelLibraryParentSectionId =
  | "modelLibrary"
  | "modelEngine"
  | "modelMedia"
  | "modelLab";

export const MODEL_LIBRARY_GROUP_TABS: Record<ModelLibraryGroup, readonly ModelLibraryTabId[]> = {
  library: ["library", "browse", "downloads"],
  engine: ["engine", "engine-builds", "family-health"],
  media: ["images", "scenes3d", "image-analysis", "text-analysis"],
  lab: ["train", "specialists", "papers", "relevance"],
};

const TAB_TO_GROUP: Record<ModelLibraryTabId, ModelLibraryGroup> = {
  library: "library",
  browse: "library",
  downloads: "library",
  engine: "engine",
  "engine-builds": "engine",
  "family-health": "engine",
  images: "media",
  scenes3d: "media",
  "image-analysis": "media",
  "text-analysis": "media",
  train: "lab",
  specialists: "lab",
  papers: "lab",
  relevance: "lab",
};

const GROUP_TO_SECTION: Record<ModelLibraryGroup, ModelLibraryParentSectionId> = {
  library: "modelLibrary",
  engine: "modelEngine",
  media: "modelMedia",
  lab: "modelLab",
};

export function groupForModelLibraryTab(tab: ModelLibraryTabId): ModelLibraryGroup {
  return TAB_TO_GROUP[tab];
}

export function sectionForModelLibraryTab(tab: ModelLibraryTabId): ModelLibraryParentSectionId {
  return GROUP_TO_SECTION[TAB_TO_GROUP[tab]];
}

let pending: ModelLibraryTabId | null = null;
const listeners = new Set<(tab: ModelLibraryTabId) => void>();

export function requestModelLibraryTab(tab: ModelLibraryTabId): void {
  if (listeners.size === 0) {
    pending = tab;
    return;
  }
  pending = tab;
  for (const listener of listeners) listener(tab);
}

/** The pending request, once (optionally filtered to one parent group); null when none matches. */
export function takeModelLibraryTabRequest(group?: ModelLibraryGroup): ModelLibraryTabId | null {
  if (!pending) return null;
  if (group && TAB_TO_GROUP[pending] !== group) return null;
  const tab = pending;
  pending = null;
  return tab;
}

export function onModelLibraryTabRequest(listener: (tab: ModelLibraryTabId) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
