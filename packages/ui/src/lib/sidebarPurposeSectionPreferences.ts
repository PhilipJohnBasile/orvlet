interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Expanded state of the sidebar sections. `sectionOrder` is a legacy field: the order now belongs to
 * the sidebar customization (lib/sidebarCustomization.ts), which reads it once to seed its own order;
 * it is still written so an older build reading this profile keeps a valid value.
 */
interface SidebarPurposeSectionPreferences {
  projectsExpanded: boolean;
  conversationsExpanded: boolean;
  collectionsExpanded: boolean;
  sectionOrder: SidebarPurposeSectionId[];
}

const SIDEBAR_PURPOSE_SECTION_IDS = ["projects", "conversations"] as const;

type SidebarPurposeSectionId = (typeof SIDEBAR_PURPOSE_SECTION_IDS)[number];

const SIDEBAR_PURPOSE_SECTION_PREFERENCES_STORAGE_KEY = "orvlet-sidebar-purpose-section-preferences";

const DEFAULT_SIDEBAR_PURPOSE_SECTION_PREFERENCES: SidebarPurposeSectionPreferences = {
  projectsExpanded: true,
  conversationsExpanded: true,
  collectionsExpanded: true,
  sectionOrder: [...SIDEBAR_PURPOSE_SECTION_IDS],
};

function getBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getDefaultPreferences(): SidebarPurposeSectionPreferences {
  return {
    ...DEFAULT_SIDEBAR_PURPOSE_SECTION_PREFERENCES,
    sectionOrder: [...DEFAULT_SIDEBAR_PURPOSE_SECTION_PREFERENCES.sectionOrder],
  };
}

function normalizeSectionOrder(value: unknown): SidebarPurposeSectionId[] {
  if (!Array.isArray(value) || value.length !== SIDEBAR_PURPOSE_SECTION_IDS.length) {
    return [...SIDEBAR_PURPOSE_SECTION_IDS];
  }

  const sectionIds = new Set(value);
  if (
    sectionIds.size !== SIDEBAR_PURPOSE_SECTION_IDS.length ||
    SIDEBAR_PURPOSE_SECTION_IDS.some((sectionId) => !sectionIds.has(sectionId))
  ) {
    return [...SIDEBAR_PURPOSE_SECTION_IDS];
  }

  return value as SidebarPurposeSectionId[];
}

export function readSidebarPurposeSectionPreferences(
  storage: StorageLike | null = getBrowserStorage(),
): SidebarPurposeSectionPreferences {
  try {
    const rawValue = storage?.getItem(SIDEBAR_PURPOSE_SECTION_PREFERENCES_STORAGE_KEY);
    if (!rawValue) {
      return getDefaultPreferences();
    }

    const parsed: unknown = JSON.parse(rawValue);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return getDefaultPreferences();
    }

    const value = parsed as Partial<SidebarPurposeSectionPreferences>;
    return {
      projectsExpanded:
        typeof value.projectsExpanded === "boolean"
          ? value.projectsExpanded
          : DEFAULT_SIDEBAR_PURPOSE_SECTION_PREFERENCES.projectsExpanded,
      conversationsExpanded:
        typeof value.conversationsExpanded === "boolean"
          ? value.conversationsExpanded
          : DEFAULT_SIDEBAR_PURPOSE_SECTION_PREFERENCES.conversationsExpanded,
      collectionsExpanded:
        typeof value.collectionsExpanded === "boolean"
          ? value.collectionsExpanded
          : DEFAULT_SIDEBAR_PURPOSE_SECTION_PREFERENCES.collectionsExpanded,
      sectionOrder: normalizeSectionOrder(value.sectionOrder),
    };
  } catch {
    return getDefaultPreferences();
  }
}

export function persistSidebarPurposeSectionPreferences(
  preferences: SidebarPurposeSectionPreferences,
  storage: StorageLike | null = getBrowserStorage(),
) {
  try {
    storage?.setItem(
      SIDEBAR_PURPOSE_SECTION_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        projectsExpanded: preferences.projectsExpanded,
        conversationsExpanded: preferences.conversationsExpanded,
        collectionsExpanded: preferences.collectionsExpanded,
        sectionOrder: normalizeSectionOrder(preferences.sectionOrder),
      }),
    );
  } catch {
    // limited to WebView or privacy mode may prohibit writing localStorage; Preference to write failure cannot block side bar interactions.
  }
}
