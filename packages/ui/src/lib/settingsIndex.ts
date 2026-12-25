/**
 * The Settings A–Z index model (specs/feature-discoverability.md): every settings section with
 * the home the new layout gives it, so Settings itself can answer "where does X live?". Pure:
 * titles arrive already localized and no navigation happens here.
 */
import { SETTINGS_SECTION_HOMES, type SettingsHome } from "./settingsRedirects.js";
import type { SettingsSectionId } from "./settingsNavigation.js";

export interface SettingsIndexSection {
  id: SettingsSectionId;
  title: string;
}

export interface SettingsIndexRow {
  sectionId: SettingsSectionId;
  title: string;
  /** Where the section lives in the new layout (SETTINGS_SECTION_HOMES). */
  home: SettingsHome;
}

/** One row per section, A–Z by title (then section id, so equal titles keep a stable order). */
export function buildSettingsIndexRows(sections: readonly SettingsIndexSection[]): SettingsIndexRow[] {
  return sections
    .map((section) => ({ sectionId: section.id, title: section.title, home: SETTINGS_SECTION_HOMES[section.id] }))
    .toSorted((a, b) => a.title.localeCompare(b.title) || a.sectionId.localeCompare(b.sectionId));
}

/** Case-insensitive substring match over the title and the home note; blank query keeps every row. */
export function filterSettingsIndexRows(rows: readonly SettingsIndexRow[], query: string): SettingsIndexRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rows];
  return rows.filter(
    (row) => row.title.toLowerCase().includes(needle) || row.home.note.toLowerCase().includes(needle),
  );
}

export interface SettingsIndexGroup {
  id: string;
  label: string;
  rows: SettingsIndexRow[];
}

/** Sentence-case group headings: the settings pages first (in navigation order), then the surfaces that hold the rest. */
const GROUP_LABELS: Record<string, string> = {
  "page:general": "General",
  "page:appearance": "Appearance",
  "page:privacy": "Privacy & data",
  "page:keyboard": "Keyboard",
  "page:advanced": "Advanced",
  "page:about": "About",
  "surface:models": "Models",
  "surface:capabilities": "Capabilities",
  "surface:studio": "Studio",
  "surface:schedules": "Schedules",
  "surface:remote": "Remote",
  "surface:composer": "Composer",
  "surface:pane": "Side pane",
  "surface:project": "Project",
  "surface:statusBar": "Status bar",
  "surface:palette": "Command palette",
  "surface:automatic": "Managed automatically",
};
const GROUP_ORDER = Object.keys(GROUP_LABELS);

/** Groups index rows under the page or surface that holds them, putting each page's main section first. */
export function groupSettingsIndexRows(rows: readonly SettingsIndexRow[]): SettingsIndexGroup[] {
  const byGroup = new Map<string, SettingsIndexRow[]>();
  for (const row of rows) {
    const id = row.home.kind === "page" ? `page:${row.home.page}` : `surface:${row.home.surface}`;
    byGroup.set(id, [...(byGroup.get(id) ?? []), row]);
  }
  return [...byGroup.entries()]
    .toSorted(([a], [b]) => GROUP_ORDER.indexOf(a) - GROUP_ORDER.indexOf(b))
    .map(([id, groupRows]) => ({
      id,
      label: GROUP_LABELS[id] ?? id,
      rows: groupRows.toSorted((a, b) => {
        const aPrimary = a.home.kind === "page" && a.sectionId === a.home.page ? 0 : 1;
        const bPrimary = b.home.kind === "page" && b.sectionId === b.home.page ? 0 : 1;
        return aPrimary - bPrimary;
      }),
    }));
}
