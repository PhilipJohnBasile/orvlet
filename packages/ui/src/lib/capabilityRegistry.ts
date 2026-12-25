import type { SettingsSectionId } from "@/lib/settingsNavigation.js";

/**
 * Capability registry for the UI wiring rule (specs/ui-wiring-rule.md): every user-facing backend
 * capability must be reachable from the command palette or from a home surface. The unit test
 * `packages/ui/test/capabilityWiring.test.ts` checks every id below against the real registries
 * (settings sections and quick-pick commands) and checks that every settings section is listed.
 */
export interface CapabilityHomeSurface {
  kind: "settings";
  sectionId: SettingsSectionId;
}

export interface CapabilityEntry {
  /** Stable capability id; equals the settings section id it was seeded from. */
  id: string;
  /** Id of a command created by `createQuickPickCommands`, or null when none exists yet. */
  paletteCommandId: string | null;
  homeSurface: CapabilityHomeSurface | null;
}

export interface CapabilityExemption {
  id: string;
  reason: string;
}

export const CAPABILITY_REGISTRY: readonly CapabilityEntry[] = [
  { id: "general", paletteCommandId: "settings", homeSurface: { kind: "settings", sectionId: "general" } },
  { id: "appearance", paletteCommandId: "switch-theme", homeSurface: { kind: "settings", sectionId: "appearance" } },
  { id: "personalization", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "personalization" } },
  { id: "shortcuts", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "shortcuts" } },
  { id: "voice", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "voice" } },
  { id: "privacy", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "privacy" } },
  { id: "terminal", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "terminal" } },
  { id: "workspaceDependencies", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "workspaceDependencies" } },
  { id: "git", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "git" } },
  { id: "projectFolders", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "projectFolders" } },
  { id: "filesFolder", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "filesFolder" } },
  { id: "environments", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "environments" } },
  { id: "modelProvider", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "modelProvider" } },
  { id: "localModels", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "localModels" } },
  { id: "modelLibrary", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "modelLibrary" } },
  { id: "modelEngine", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "modelEngine" } },
  { id: "autoTune", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "autoTune" } },
  { id: "modelMedia", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "modelMedia" } },
  { id: "modelLab", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "modelLab" } },
  { id: "weightSpace", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "weightSpace" } },
  { id: "engineApi", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "engineApi" } },
  { id: "evaluations", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "evaluations" } },
  { id: "modelComparisons", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "modelComparisons" } },
  { id: "decisionPlayground", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "decisionPlayground" } },
  { id: "media", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "media" } },
  { id: "memory", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "memory" } },
  { id: "dot", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "dot" } },
  { id: "knowledge", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "knowledge" } },
  { id: "codeMap", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "codeMap" } },
  { id: "repoWiki", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "repoWiki" } },
  { id: "insights", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "insights" } },
  { id: "shareSetup", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "shareSetup" } },
  { id: "instructionsRules", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "instructionsRules" } },
  { id: "subagents", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "subagents" } },
  { id: "agentBehavior", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "agentBehavior" } },
  { id: "codingAgents", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "codingAgents" } },
  { id: "automations", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "automations" } },
  { id: "commandSandbox", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "commandSandbox" } },
  { id: "auditLog", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "auditLog" } },
  { id: "experimental", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "experimental" } },
  { id: "browser", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "browser" } },
  { id: "webSearch", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "webSearch" } },
  { id: "computerUse", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "computerUse" } },
  { id: "plugin", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "plugin" } },
  { id: "mcp", paletteCommandId: "mcp-settings", homeSurface: { kind: "settings", sectionId: "mcp" } },
  { id: "connectors", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "connectors" } },
  { id: "mcpApps", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "mcpApps" } },
  { id: "skill", paletteCommandId: "skills-settings", homeSurface: { kind: "settings", sectionId: "skill" } },
  { id: "commands", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "commands" } },
  { id: "hooks", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "hooks" } },
  { id: "extensions", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "extensions" } },
  { id: "appCli", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "appCli" } },
  { id: "remoteControl", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "remoteControl" } },
  { id: "messagingChannels", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "messagingChannels" } },
  { id: "sidecars", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "sidecars" } },
  { id: "dataStorage", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "dataStorage" } },
  { id: "migration", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "migration" } },
  { id: "workspaceFileSearch", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "workspaceFileSearch" } },
  { id: "usage", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "usage" } },
  { id: "diagnostics", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "diagnostics" } },
  { id: "advanced", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "advanced" } },
  { id: "whatsNew", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "whatsNew" } },
  { id: "secrets", paletteCommandId: null, homeSurface: { kind: "settings", sectionId: "secrets" } },
];

/** Capabilities allowed to have neither a palette command nor a home surface. Keep this short. */
export const CAPABILITY_EXEMPTIONS: readonly CapabilityExemption[] = [];

/** The wiring rule: the problems found when `registry` is checked against the real palette command ids and settings section ids. */
export function findWiringGaps(
  registry: readonly CapabilityEntry[],
  exemptions: readonly CapabilityExemption[],
  paletteIds: ReadonlySet<string>,
  sectionIds: ReadonlySet<string>,
): string[] {
  const gaps: string[] = [];
  const exempt = new Set(exemptions.map((e) => e.id));
  for (const entry of registry) {
    if (exempt.has(entry.id)) continue;
    if (!entry.paletteCommandId && !entry.homeSurface) gaps.push(`${entry.id} has no palette command or home surface`);
    if (entry.paletteCommandId && !paletteIds.has(entry.paletteCommandId)) gaps.push(`${entry.id}: palette command ${entry.paletteCommandId} does not exist`);
    if (entry.homeSurface && !sectionIds.has(entry.homeSurface.sectionId)) gaps.push(`${entry.id}: settings section ${entry.homeSurface.sectionId} does not exist`);
  }
  const registered = new Set(registry.map((entry) => entry.id));
  for (const id of sectionIds) if (!registered.has(id)) gaps.push(`settings section ${id} is missing from the capability registry`);
  return gaps;
}
