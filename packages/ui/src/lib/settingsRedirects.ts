// Where every Settings section lives in the new layout (specs/ui-redesign.md, row P0-2; docs/design/workshop-2026-10-31/04).
// Retired section ids keep working as deep links: in the new layout they resolve to their new home, never to an empty page.
import type { SettingsSectionId } from "@/lib/settingsNavigation.js";

export type UiLayout = "classic" | "new";
export const UI_LAYOUTS: readonly UiLayout[] = ["classic", "new"];
export const DEFAULT_UI_LAYOUT: UiLayout = "new";

/** P6-3: the classic layout is retired. A stored "classic" (or anything else) reads as "new"; the stored key is never changed. */
export function normalizeUiLayout(_value: unknown): UiLayout {
  return "new";
}

export const NEW_SETTINGS_PAGES = ["general", "appearance", "privacy", "keyboard", "advanced", "about"] as const;
export type NewSettingsPage = (typeof NEW_SETTINGS_PAGES)[number];

export const SETTINGS_HOME_SURFACES = [
  "models",
  "capabilities",
  "studio",
  "schedules",
  "remote",
  "composer",
  "pane",
  "project",
  "statusBar",
  "palette",
  "automatic",
] as const;
export type SettingsHomeSurface = (typeof SETTINGS_HOME_SURFACES)[number];

export type SettingsHome =
  | { kind: "page"; page: NewSettingsPage; note: string }
  | { kind: "surface"; surface: SettingsHomeSurface; note: string };

/** Typed over every section id: a section without a home does not compile. */
export const SETTINGS_SECTION_HOMES: Record<SettingsSectionId, SettingsHome> = {
  advanced: { kind: "page", page: "advanced", note: "Diagnostics and developer tools" },
  general: { kind: "page", page: "general", note: "App, notifications, and tasks" },
  filesFolder: { kind: "page", page: "general", note: "Workspace Files folder location" },
  appearance: { kind: "page", page: "appearance", note: "Interface, fonts, and color themes" },
  personalization: { kind: "surface", surface: "composer", note: "Style chip and the first-run profile card" },
  shortcuts: { kind: "page", page: "keyboard", note: "Keyboard page" },
  learnedShortcuts: { kind: "page", page: "advanced", note: "Learned shortcuts are reviewed on the Advanced page" },
  voice: { kind: "surface", surface: "composer", note: "Composer microphone" },
  privacy: { kind: "page", page: "privacy", note: "Telemetry, network, and permissions" },
  terminal: { kind: "surface", surface: "pane", note: "Terminal panel header menu" },
  workspaceDependencies: { kind: "surface", surface: "automatic", note: "Managed silently" },
  git: { kind: "surface", surface: "project", note: "Project menu: Git & worktrees" },
  projectFolders: { kind: "surface", surface: "project", note: "Project header: Add folder" },
  environments: { kind: "surface", surface: "project", note: "Project header: Environment" },
  modelProvider: { kind: "surface", surface: "models", note: "Models: Connections" },
  localModels: { kind: "surface", surface: "models", note: "Models: On this Mac" },
  modelLibrary: { kind: "surface", surface: "models", note: "Models: Get models" },
  modelEngine: { kind: "surface", surface: "models", note: "Models: Engine" },
  autoTune: { kind: "surface", surface: "models", note: "Models: Auto-tune" },
  modelMedia: { kind: "surface", surface: "models", note: "Models: Media & analysis" },
  modelLab: { kind: "surface", surface: "models", note: "Models: Training & lab" },
  weightSpace: { kind: "surface", surface: "models", note: "Models: Weight space" },
  engineApi: { kind: "page", page: "advanced", note: "Advanced: Local API server" },
  evaluations: { kind: "surface", surface: "models", note: "Models: Evaluations" },
  modelComparisons: { kind: "surface", surface: "models", note: "Models: Compare models" },
  decisionPlayground: { kind: "surface", surface: "studio", note: "Studio: Decision playground" },
  media: { kind: "surface", surface: "palette", note: "Media jobs from the palette" },
  memory: { kind: "surface", surface: "composer", note: "Memory popover" },
  dot: { kind: "surface", surface: "capabilities", note: "Capabilities: Agents (your bot)" },
  knowledge: { kind: "surface", surface: "composer", note: "@ Knowledge picker and Capabilities" },
  codeMap: { kind: "surface", surface: "automatic", note: "Automatic per project" },
  repoWiki: { kind: "surface", surface: "pane", note: "Files pane: Wiki" },
  insights: { kind: "surface", surface: "palette", note: "Project insights command" },
  shareSetup: { kind: "page", page: "advanced", note: "Advanced: Share setup" },
  instructionsRules: { kind: "surface", surface: "project", note: "Project menu: Instructions" },
  subagents: { kind: "surface", surface: "capabilities", note: "Capabilities: Agents" },
  agentBehavior: { kind: "page", page: "advanced", note: "Advanced: Agent defaults" },
  codingAgents: { kind: "surface", surface: "capabilities", note: "Capabilities: Agents (external)" },
  automations: { kind: "surface", surface: "schedules", note: "Schedules in the sidebar" },
  commandSandbox: { kind: "surface", surface: "composer", note: "Chat composer permissions menu" },
  auditLog: { kind: "page", page: "advanced", note: "Advanced: Audit log" },
  experimental: { kind: "page", page: "advanced", note: "Advanced: Experimental" },
  browser: { kind: "surface", surface: "pane", note: "Browser pane header menu" },
  webSearch: { kind: "surface", surface: "composer", note: "Tools popover: Web search" },
  computerUse: { kind: "surface", surface: "composer", note: "Tools popover: Computer use" },
  plugin: { kind: "surface", surface: "capabilities", note: "Capabilities: Browse" },
  plugins: { kind: "surface", surface: "capabilities", note: "Capabilities: Browse" },
  mcp: { kind: "surface", surface: "capabilities", note: "Capabilities: Installed (MCP servers)" },
  connectors: { kind: "surface", surface: "capabilities", note: "Capabilities: Connectors" },
  mcpApps: { kind: "surface", surface: "capabilities", note: "Capabilities: Installed (Apps)" },
  skill: { kind: "surface", surface: "capabilities", note: "Capabilities: Installed (Skills)" },
  commands: { kind: "surface", surface: "capabilities", note: "Capabilities: Installed (Commands)" },
  hooks: { kind: "page", page: "advanced", note: "Advanced: Hooks" },
  appCli: { kind: "page", page: "advanced", note: "Advanced: App CLI" },
  extensions: { kind: "surface", surface: "capabilities", note: "Capabilities: Installed (Extensions)" },
  remoteControl: { kind: "surface", surface: "remote", note: "Remote sheet" },
  messagingChannels: { kind: "surface", surface: "remote", note: "Remote sheet: Channels" },
  sidecars: { kind: "page", page: "advanced", note: "Advanced: Sidecars" },
  dataStorage: { kind: "page", page: "privacy", note: "Privacy & data: storage" },
  migration: { kind: "page", page: "privacy", note: "Privacy & data: Import" },
  workspaceFileSearch: { kind: "surface", surface: "automatic", note: "Automatic; status in the Files pane" },
  usage: { kind: "surface", surface: "statusBar", note: "Usage chip in the status bar" },
  diagnostics: { kind: "page", page: "advanced", note: "Advanced: Diagnostics" },
  whatsNew: { kind: "page", page: "about", note: "About: what's new" },
  secrets: { kind: "page", page: "privacy", note: "Privacy & data: Secrets" },
};

const PAGE_LANDING_SECTION: Record<NewSettingsPage, SettingsSectionId> = {
  general: "general",
  appearance: "appearance",
  privacy: "privacy",
  keyboard: "shortcuts",
  advanced: "advanced",
  about: "whatsNew",
};

/**
 * The page a saved deep link lands on in the new layout: a section whose home is one of the six pages opens that page's section;
 * a section whose home is a surface or a place in context stays where it is until that surface exists.
 */
export function newLayoutLandingSection(id: SettingsSectionId): SettingsSectionId {
  const home = SETTINGS_SECTION_HOMES[id];
  return home.kind === "page" ? PAGE_LANDING_SECTION[home.page] : id;
}

export type SettingsDeepLinkTarget =
  | { kind: "section"; section: SettingsSectionId }
  | { kind: "page"; page: NewSettingsPage; from: string }
  | { kind: "surface"; surface: SettingsHomeSurface; from: string; note: string };

/**
 * Where a saved deep link, a stored last section or a command naming `id` opens. Classic: the section itself.
 * New: its home; an unknown id opens General.
 */
export function resolveSettingsDeepLink(id: string, layout: UiLayout): SettingsDeepLinkTarget {
  const home = (SETTINGS_SECTION_HOMES as Record<string, SettingsHome | undefined>)[id];
  if (layout === "classic" && home) return { kind: "section", section: id as SettingsSectionId };
  if (!home) return { kind: "page", page: "general", from: id };
  return home.kind === "page"
    ? { kind: "page", page: home.page, from: id }
    : { kind: "surface", surface: home.surface, from: id, note: home.note };
}

/** The section a page's nav entry opens; the page then stacks every section whose home it is. */
export const NEW_PAGE_ENTRY_SECTIONS: Record<NewSettingsPage, SettingsSectionId> = {
  general: "general",
  appearance: "appearance",
  privacy: "privacy",
  keyboard: "shortcuts",
  advanced: "advanced",
  about: "whatsNew",
};

/** Section ids stacked on a page of the new layout, in the order of SETTINGS_SECTION_HOMES (the entry section first). */
export function sectionsForNewPage(page: NewSettingsPage): SettingsSectionId[] {
  const entry = NEW_PAGE_ENTRY_SECTIONS[page];
  const ids = (Object.keys(SETTINGS_SECTION_HOMES) as SettingsSectionId[]).filter((id) => {
    const home = SETTINGS_SECTION_HOMES[id];
    return home.kind === "page" && home.page === page && id !== entry;
  });
  return [entry, ...ids];
}

/**
 * Row 2945: in the new layout the Usage section lives on the status-bar usage chip, so opening it redirects there.
 * Classic keeps the Settings section; other surface sections are unchanged.
 */
export function redirectsToUsageChip(id: string, layout: UiLayout): boolean {
  const target = resolveSettingsDeepLink(id, layout);
  return target.kind === "surface" && target.surface === "statusBar";
}

/** Row 2942: in the new layout the Terminal section lives in the terminal panel header menu, so opening it redirects there. */
export function redirectsToTerminalMenu(id: string, layout: UiLayout): boolean {
  const target = resolveSettingsDeepLink(id, layout);
  return target.kind === "surface" && target.surface === "pane" && id === "terminal";
}
