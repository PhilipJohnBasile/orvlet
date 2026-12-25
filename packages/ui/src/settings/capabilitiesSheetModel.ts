// The Capabilities sheet (rows P3-1, P3-3; specs/ui-redesign.md "Phase 3"): in the new layout the plugin, skill, MCP, connector, app,
// command, extension and agent pages are one sheet with one tab list. Pure: it only decides which sections the sheet lists and in what
// order. The pages themselves are the existing section components, so every control works as before and no stored setting changes.
import type { SettingsSectionId } from "@/lib/settingsNavigation.js";

/** Tab order of the sheet: Browse/Installed plugins first, then what plugins bring, then connections, then agents. */
export const CAPABILITY_SECTION_IDS: readonly SettingsSectionId[] = [
  "plugin",
  "skill",
  "commands",
  "extensions",
  "mcp",
  "mcpApps",
  "connectors",
  "subagents",
];

/**
 * Row P3-2: the sheet's single **Agents** tab (its tab is the `subagents` section) stacks the agent pages: agent profiles and
 * subagents, external coding agents, and the user's bot. A saved link to either of the other two opens the same tab.
 */
export const AGENT_SECTION_IDS: readonly SettingsSectionId[] = ["subagents", "codingAgents", "dot"];
const AGENT_SET: ReadonlySet<SettingsSectionId> = new Set(AGENT_SECTION_IDS);

export function isAgentSection(id: SettingsSectionId): boolean {
  return AGENT_SET.has(id);
}

const CAPABILITY_SET: ReadonlySet<SettingsSectionId> = new Set([...CAPABILITY_SECTION_IDS, ...AGENT_SECTION_IDS]);

/** Tab order of the Models sheet (row P2-1): local models, library, providers, engine & API, media, lab, weights, compare, evals. */
export const MODEL_SECTION_IDS: readonly SettingsSectionId[] = [
  "localModels",
  "modelLibrary",
  "modelProvider",
  "modelEngine",
  "autoTune",
  "engineApi",
  "modelMedia",
  "modelLab",
  "weightSpace",
  "modelComparisons",
  "evaluations",
];
const MODEL_SET: ReadonlySet<SettingsSectionId> = new Set(MODEL_SECTION_IDS);

interface SheetGroupSpec {
  id: string;
  defaultTitleId: string;
  ids: readonly SettingsSectionId[];
}

export const MODEL_SHEET_GROUPS: readonly SheetGroupSpec[] = [
  {
    id: "models-core",
    defaultTitleId: "settings.sidebar.group.modelsCore",
    ids: ["localModels", "modelLibrary", "modelProvider"],
  },
  {
    id: "models-engine",
    defaultTitleId: "settings.sidebar.group.modelsEngine",
    ids: ["modelEngine", "autoTune", "engineApi", "modelMedia", "modelLab", "weightSpace"],
  },
  {
    id: "models-benchmarks",
    defaultTitleId: "settings.sidebar.group.modelsBenchmarks",
    ids: ["modelComparisons", "evaluations"],
  },
];

export const CAPABILITY_SHEET_GROUPS: readonly SheetGroupSpec[] = [
  {
    id: "capabilities-extensions",
    defaultTitleId: "settings.sidebar.group.capabilitiesExtensions",
    ids: ["plugin", "skill", "commands", "extensions"],
  },
  {
    id: "capabilities-integrations",
    defaultTitleId: "settings.sidebar.group.capabilitiesIntegrations",
    ids: ["mcp", "mcpApps", "connectors"],
  },
  {
    id: "capabilities-agents",
    defaultTitleId: "settings.sidebar.group.capabilitiesAgents",
    ids: ["subagents"],
  },
];

export function isModelSection(id: SettingsSectionId): boolean {
  return MODEL_SET.has(id);
}

export function isCapabilitySection(id: SettingsSectionId): boolean {
  return CAPABILITY_SET.has(id);
}

interface SectionLike {
  id: SettingsSectionId;
}
interface GroupLike<S extends SectionLike> {
  id: string;
  titleId: string;
  sections: S[];
}

export interface SheetNavTitleIds {
  capabilities: string;
  models: string;
  agents?: string;
  groupTitleIds?: Partial<Record<string, string>>;
}

/**
 * The nav groups the Settings page shows. In the classic layout, or when the open page belongs to neither sheet, they are the
 * given groups unchanged. In the new layout with a capability page or model page open, sections are organized into concise
 * titled parent groups so the sidebar never turns into an ungrouped wall or hides items behind a "More" dropdown.
 */
export function settingsNavGroupsFor<S extends SectionLike>(
  groups: ReadonlyArray<GroupLike<S>>,
  layout: "classic" | "new",
  activeSection: SettingsSectionId,
  titleIds: SheetNavTitleIds,
): Array<GroupLike<S>> {
  if (layout !== "new") return [...groups];
  const sheetGroups = isCapabilitySection(activeSection)
    ? CAPABILITY_SHEET_GROUPS
    : isModelSection(activeSection)
      ? MODEL_SHEET_GROUPS
      : null;
  if (!sheetGroups) return [...groups];
  const offered = new Map<SettingsSectionId, S>();
  for (const group of groups) for (const section of group.sections) offered.set(section.id, section);
  const resolved: Array<GroupLike<S>> = [];
  for (const spec of sheetGroups) {
    const sections = spec.ids.flatMap((id) => {
      const section = offered.get(id);
      if (!section) return [];
      // The Agents tab is the subagents section under its sheet name.
      return id === "subagents" && titleIds.agents ? [{ ...section, titleId: titleIds.agents }] : [section];
    });
    if (sections.length === 0) continue;
    resolved.push({
      id: spec.id,
      titleId: titleIds.groupTitleIds?.[spec.id] ?? spec.defaultTitleId,
      sections,
    });
  }
  return resolved.length > 0 ? resolved : [...groups];
}
