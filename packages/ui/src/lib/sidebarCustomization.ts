/**
 * Sidebar customization (specs/sidebar-organization.md, "Customize sidebar"): the order and
 * visibility of the sidebar sections and which shortcut buttons are pinned next to the command
 * palette. A presentation preference of this profile in local storage; every window of the profile
 * reads the same value and follows changes made in another window. Pure except for storage access.
 */

export const SIDEBAR_SECTION_IDS = ["pinned", "projects", "conversations"] as const;
export type SidebarSectionId = (typeof SIDEBAR_SECTION_IDS)[number];

export const SIDEBAR_SHORTCUT_IDS = ["agentManager", "automations", "plugins"] as const;
export type SidebarShortcutId = (typeof SIDEBAR_SHORTCUT_IDS)[number];

export interface SidebarCustomization {
  version: 1;
  /** Every section exactly once, in display order. */
  sectionOrder: SidebarSectionId[];
  hiddenSections: SidebarSectionId[];
  /** Pinned shortcut buttons in display order; unpinned ones are not shown. */
  pinnedShortcuts: SidebarShortcutId[];
}

export const SIDEBAR_CUSTOMIZATION_STORAGE_KEY = "orvlet-sidebar-customization";
/** The earlier order of the Projects and No project sections, read once to seed the new order. */
const LEGACY_PURPOSE_PREFERENCES_KEY = "orvlet-sidebar-purpose-section-preferences";

export interface SidebarCustomizationStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function defaultSidebarCustomization(): SidebarCustomization {
  return {
    version: 1,
    sectionOrder: [...SIDEBAR_SECTION_IDS],
    hiddenSections: [],
    pinnedShortcuts: [...SIDEBAR_SHORTCUT_IDS],
  };
}

function isSectionId(value: unknown): value is SidebarSectionId {
  return typeof value === "string" && (SIDEBAR_SECTION_IDS as readonly string[]).includes(value);
}

function isShortcutId(value: unknown): value is SidebarShortcutId {
  return typeof value === "string" && (SIDEBAR_SHORTCUT_IDS as readonly string[]).includes(value);
}

function uniqueValid<T extends string>(value: unknown, guard: (item: unknown) => item is T): T[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<T>();
  for (const item of value) if (guard(item)) seen.add(item);
  return [...seen];
}

/** Tolerant: unknown ids are dropped, missing sections are appended, invalid values fall back. */
export function normalizeSidebarCustomization(value: unknown): SidebarCustomization {
  const fallback = defaultSidebarCustomization();
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const record = value as Record<string, unknown>;
  const order = uniqueValid(record.sectionOrder, isSectionId);
  for (const id of SIDEBAR_SECTION_IDS) if (!order.includes(id)) order.push(id);
  return {
    version: 1,
    sectionOrder: order,
    hiddenSections: uniqueValid(record.hiddenSections, isSectionId),
    pinnedShortcuts: Array.isArray(record.pinnedShortcuts)
      ? uniqueValid(record.pinnedShortcuts, isShortcutId)
      : fallback.pinnedShortcuts,
  };
}

function legacySeed(storage: SidebarCustomizationStorage): SidebarCustomization {
  const seed = defaultSidebarCustomization();
  try {
    const raw = storage.getItem(LEGACY_PURPOSE_PREFERENCES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const legacyOrder = uniqueValid((parsed as { sectionOrder?: unknown } | null)?.sectionOrder, isSectionId).filter(
      (id) => id === "projects" || id === "conversations",
    );
    if (legacyOrder.length === 2) seed.sectionOrder = ["pinned", ...legacyOrder];
  } catch {
    // An unreadable legacy value simply keeps the default order.
  }
  return seed;
}

export function readSidebarCustomization(storage: SidebarCustomizationStorage | null): SidebarCustomization {
  if (!storage) return defaultSidebarCustomization();
  try {
    const raw = storage.getItem(SIDEBAR_CUSTOMIZATION_STORAGE_KEY);
    if (!raw) return legacySeed(storage);
    return normalizeSidebarCustomization(JSON.parse(raw));
  } catch {
    return defaultSidebarCustomization();
  }
}

export function writeSidebarCustomization(
  storage: SidebarCustomizationStorage | null,
  value: SidebarCustomization,
): SidebarCustomization {
  const normalized = normalizeSidebarCustomization(value);
  try {
    storage?.setItem(SIDEBAR_CUSTOMIZATION_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Storage may be unavailable (private mode); the change still applies to this window.
  }
  return normalized;
}

/** Reset: forget the stored value so the defaults apply (also for other windows of the profile). */
export function resetSidebarCustomization(storage: SidebarCustomizationStorage | null): SidebarCustomization {
  try {
    storage?.removeItem(SIDEBAR_CUSTOMIZATION_STORAGE_KEY);
  } catch {
    // See writeSidebarCustomization.
  }
  return defaultSidebarCustomization();
}

export function moveSidebarSection(
  value: SidebarCustomization,
  id: SidebarSectionId,
  direction: -1 | 1,
): SidebarCustomization {
  const order = [...value.sectionOrder];
  const index = order.indexOf(id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= order.length) return value;
  [order[index], order[target]] = [order[target]!, order[index]!];
  return { ...value, sectionOrder: order };
}

/** Moves `activeId` to the position of `overId` (drag and drop of the purpose sections). */
export function reorderSidebarSection(
  value: SidebarCustomization,
  activeId: string,
  overId: string,
): SidebarCustomization {
  if (!isSectionId(activeId) || !isSectionId(overId) || activeId === overId) return value;
  const from = value.sectionOrder.indexOf(activeId);
  const to = value.sectionOrder.indexOf(overId);
  if (from < 0 || to < 0) return value;
  const order = [...value.sectionOrder];
  order.splice(from, 1);
  order.splice(to, 0, activeId);
  return { ...value, sectionOrder: order };
}

export function setSidebarSectionHidden(
  value: SidebarCustomization,
  id: SidebarSectionId,
  hidden: boolean,
): SidebarCustomization {
  const hiddenSections = value.hiddenSections.filter((item) => item !== id);
  if (hidden) hiddenSections.push(id);
  return { ...value, hiddenSections };
}

export function setSidebarShortcutPinned(
  value: SidebarCustomization,
  id: SidebarShortcutId,
  pinned: boolean,
): SidebarCustomization {
  if (pinned && value.pinnedShortcuts.includes(id)) return value;
  // Pinning adds the shortcut after the pinned ones; unpinning removes it.
  const pinnedShortcuts = value.pinnedShortcuts.filter((item) => item !== id);
  if (pinned) pinnedShortcuts.push(id);
  return { ...value, pinnedShortcuts };
}

export function moveSidebarShortcut(
  value: SidebarCustomization,
  id: SidebarShortcutId,
  direction: -1 | 1,
): SidebarCustomization {
  const order = [...value.pinnedShortcuts];
  const index = order.indexOf(id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= order.length) return value;
  [order[index], order[target]] = [order[target]!, order[index]!];
  return { ...value, pinnedShortcuts: order };
}
