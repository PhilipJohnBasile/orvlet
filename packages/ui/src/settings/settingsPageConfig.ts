import {
  Mic,
  Network,
  Monitor,
  Moon,
  Settings,
  Settings2,
  Package,
  Bot,
  Palette,
  UserRound,
  Sun,
  SunMoon,
  BarChart3,
  Terminal,
  AlarmClock,
  Anchor,
  Brain,
  CircleDot,
  Blocks,
  Globe2,
  Cable,
  WandSparkles,
  Keyboard,
  FileSearch,
  History,
  SquareTerminal,
  CodeXml,
  Cpu,
  Library,
  ScanSearch,
  ShieldCheck,
  ShieldHalf,
  HardDrive,
  Stethoscope,
  Server,
  CalendarDays,
  ScrollText,
  ClipboardCheck,
  Scale,
  ListChecks,
  Search,
  MessagesSquare,
  Workflow,
  Smartphone,
  Puzzle,
  BookOpen,
  SlidersHorizontal,
  AppWindow,
  GitBranch,
  FolderTree,
  Sparkles,
  KeyRound,
  TestTubes,
  Clapperboard,
  Lightbulb,
  Share2,
  Gauge,
  Images,
  GraduationCap,
} from "lucide-react";
import { isSettingsSectionEnabled, type SettingsSectionId } from "@/lib/settingsNavigation.js";
import type { Theme } from "@/useTheme.js";

export const THEME_MODES: Array<{
  mode: Theme;
  icon: typeof Sun;
}> = [
  { mode: "system", icon: Monitor },
  { mode: "orvlet-light", icon: Sun },
  { mode: "orvlet-dim", icon: SunMoon },
  { mode: "orvlet-dark", icon: Moon },
];

// Seven short groups instead of three long ones keep the sidebar scannable (specs/settings-structure.md).
type SettingsSectionGroupId =
  | "basics"
  | "workspace"
  | "models"
  | "agentCapabilities"
  | "tools"
  | "connections"
  | "dataAndStats";

interface SettingsSectionDefinition {
  id: SettingsSectionId;
  icon: typeof Settings;
  titleId: string;
  contentTitleId?: string;
  titleBadgeId?: string;
  groupId: SettingsSectionGroupId;
}

const BASE_SETTINGS_SECTION_GROUPS: Array<{
  id: SettingsSectionGroupId;
  titleId: string;
}> = [
  { id: "basics", titleId: "settings.sidebar.group.basics" },
  { id: "workspace", titleId: "settings.sidebar.group.workspace" },
  { id: "models", titleId: "settings.sidebar.group.models" },
  { id: "agentCapabilities", titleId: "settings.sidebar.group.agentCapabilities" },
  { id: "tools", titleId: "settings.sidebar.group.tools" },
  { id: "connections", titleId: "settings.sidebar.group.connections" },
  { id: "dataAndStats", titleId: "settings.sidebar.group.dataAndStats" },
];

const BASE_SETTINGS_SECTIONS: SettingsSectionDefinition[] = [
  { id: "general", icon: Settings2, titleId: "settings.systemTitle", groupId: "basics" },
  { id: "appearance", icon: Palette, titleId: "settings.appearanceTitle", groupId: "basics" },
  // Personalization: about you and response style, added to new sessions (specs/personalization.md).
  {
    id: "personalization",
    icon: UserRound,
    titleId: "settings.personalization.title",
    groupId: "basics",
  },
  { id: "shortcuts", icon: Keyboard, titleId: "settings.shortcuts.title", groupId: "basics" },
  // Voice input (specs/voice-input.md): desktop only; non-macOS desktops say "macOS only".
  { id: "voice", icon: Mic, titleId: "settings.voice.title", groupId: "basics" },
  { id: "privacy", icon: ShieldCheck, titleId: "settings.privacy.title", groupId: "basics" },
  { id: "terminal", icon: SquareTerminal, titleId: "settings.terminal.title", groupId: "workspace" },
  {
    id: "workspaceDependencies",
    icon: Package,
    titleId: "settings.workspaceDependencies.title",
    groupId: "workspace",
  },
  // Worktrees and commit/pull request instructions (specs/worktrees.md, specs/commit-and-pr-instructions.md).
  { id: "git", icon: GitBranch, titleId: "settings.git.title", groupId: "workspace" },
  // Additional folders of a project (specs/multi-folder-projects.md).
  {
    id: "projectFolders",
    icon: FolderTree,
    titleId: "settings.projectFolders.title",
    groupId: "workspace",
  },
  // The visible Files folder for agent-generated files (specs/files-folder.md, row 2517).
  {
    id: "filesFolder",
    icon: FolderTree,
    titleId: "settings.filesFolder.title",
    groupId: "workspace",
  },
  // Project environments: setup/cleanup scripts, header actions, dev servers (specs/project-environments.md).
  {
    id: "environments",
    icon: Server,
    titleId: "settings.environments.title",
    groupId: "workspace",
  },
  {
    id: "modelProvider",
    icon: SlidersHorizontal,
    titleId: "settings.modelProviderTitle",
    groupId: "models",
  },
  { id: "localModels", icon: Cpu, titleId: "settings.localModels.title", groupId: "models" },
  // Models on this Mac, Hugging Face search and downloads for the Orvlet Engine (specs/orvlet-engine.md).
  { id: "modelLibrary", icon: Library, titleId: "settings.modelLibrary.title", groupId: "models" },
  { id: "modelEngine", icon: Gauge, titleId: "settings.modelEngine.title", groupId: "models" },
  { id: "autoTune", icon: SlidersHorizontal, titleId: "settings.autoTune.title", groupId: "models" },
  { id: "modelMedia", icon: Images, titleId: "settings.modelMedia.title", groupId: "models" },
  { id: "modelLab", icon: GraduationCap, titleId: "settings.modelLab.title", groupId: "models" },
  // Weight-Space Programming (ledger row 3016): read, fix and improve local weights with receipts.
  { id: "weightSpace", icon: ScanSearch, titleId: "settings.weightSpace.title", groupId: "models" },
  { id: "engineApi", icon: CodeXml, titleId: "settings.engineApi.title", groupId: "models" },
  // Evaluations: project cases run against chosen models (specs/evaluations.md).
  {
    id: "evaluations",
    icon: ClipboardCheck,
    titleId: "settings.evaluations.title",
    groupId: "models",
  },
  // Compare models: side-by-side comparisons and the blind arena (specs/model-comparisons.md).
  {
    id: "modelComparisons",
    icon: Scale,
    titleId: "settings.modelComparisons.title",
    groupId: "models",
  },
  // Typed-decision playground with multi-model compare and run history (specs/decision-playground.md).
  {
    id: "decisionPlayground",
    icon: ListChecks,
    titleId: "settings.decisionPlayground.title",
    groupId: "models",
  },
  // Media: creation jobs, finishing and video projects of the active project (specs/media-creation-jobs.md).
  { id: "media", icon: Clapperboard, titleId: "settings.media.title", groupId: "models" },
  { id: "memory", icon: Brain, titleId: "settings.memory", groupId: "agentCapabilities" },
  // Your bot: a named personal agent with read-only proactive research (specs/dots.md).
  { id: "dot", icon: CircleDot, titleId: "settings.dot.title", groupId: "agentCapabilities" },
  // Knowledge collections: local folders and files the agent can search (specs/knowledge-collections.md).
  { id: "knowledge", icon: BookOpen, titleId: "settings.knowledge.title", groupId: "agentCapabilities" },
  // Code map: Tree-sitter repository map, symbols and code search of the active project (specs/code-map.md).
  { id: "codeMap", icon: Network, titleId: "settings.codeMap.title", groupId: "agentCapabilities" },
  // Repository wiki: cited architecture guide of the active project (specs/repo-wiki.md).
  { id: "repoWiki", icon: BookOpen, titleId: "settings.repoWiki.title", groupId: "agentCapabilities" },
  // Insights report from the active project's task history (specs/task-history-insights.md).
  { id: "insights", icon: Lightbulb, titleId: "settings.insights.title", groupId: "agentCapabilities" },
  // Advanced: flat searchable page of the expert features and the layout switch (specs/ui-redesign.md, P0-3).
  { id: "advanced", icon: SlidersHorizontal, titleId: "settings.advanced.title", groupId: "basics" },
  // Share my setup: reviewed export for teammates (specs/share-my-setup.md).
  { id: "shareSetup", icon: Share2, titleId: "settings.shareSetup.title", groupId: "agentCapabilities" },
  // Instructions, rules, skills and MCP servers inherited from other agent tools (specs/config-inheritance.md).
  {
    id: "instructionsRules",
    icon: ScrollText,
    titleId: "settings.instructionsRules.title",
    groupId: "agentCapabilities",
  },
  {
    id: "subagents",
    icon: Bot,
    titleId: "settings.subagents.title",
    groupId: "agentCapabilities",
  },
  // Default agent, magic keywords, stream rules and prompt templates (specs/settings-structure.md).
  {
    id: "agentBehavior",
    icon: SlidersHorizontal,
    titleId: "settings.agentBehavior.title",
    groupId: "agentCapabilities",
  },
  // Other coding agents run over ACP (specs/external-agents.md).
  {
    id: "codingAgents",
    icon: CodeXml,
    titleId: "settings.codingAgents.title",
    groupId: "agentCapabilities",
  },
  {
    id: "automations",
    icon: AlarmClock,
    titleId: "settings.automations.title",
    titleBadgeId: "settings.automations.betaBadge",
    groupId: "agentCapabilities",
  },
  // Command sandbox for agent shell commands (specs/command-sandbox.md).
  {
    id: "commandSandbox",
    icon: ShieldHalf,
    titleId: "settings.commandSandbox.title",
    groupId: "agentCapabilities",
  },
  // Tamper-evident log of tool approvals and runs on every host in the window (specs/audit-log.md).
  {
    id: "auditLog",
    icon: ScrollText,
    titleId: "settings.auditLog.title",
    groupId: "agentCapabilities",
  },
  // Experimental (Labs): preview and in-development feature toggles (specs/settings-structure.md).
  {
    id: "experimental",
    icon: TestTubes,
    titleId: "settings.experimental.title",
    groupId: "agentCapabilities",
  },
  { id: "browser", icon: Globe2, titleId: "settings.browser.title", groupId: "tools" },
  // Web search backend for models without built-in search (specs/web-search.md).
  { id: "webSearch", icon: Search, titleId: "settings.webSearch.title", groupId: "tools" },
  // Computer Use (specs/computer-use.md): desktop only; non-macOS desktops show "not supported".
  { id: "computerUse", icon: Monitor, titleId: "settings.computerUse.title", groupId: "tools" },
  { id: "plugin", icon: Blocks, titleId: "settings.plugins.title", groupId: "tools" },
  { id: "mcp", icon: Cable, titleId: "settings.mcpTitle", groupId: "tools" },
  // Apple data connectors (specs/apple-connectors.md): desktop only; other platforms say "not supported".
  { id: "connectors", icon: CalendarDays, titleId: "settings.connectors.title", groupId: "tools" },
  // MCP Apps of connected servers, opened outside a chat (specs/mcp-apps.md, "Apps page").
  { id: "mcpApps", icon: AppWindow, titleId: "settings.mcpApps.title", groupId: "tools" },
  {
    id: "skill",
    icon: WandSparkles,
    titleId: "settings.skills.title",
    groupId: "tools",
  },
  {
    id: "commands",
    icon: Terminal,
    titleId: "settings.commands.title",
    groupId: "tools",
  },
  { id: "hooks", icon: Anchor, titleId: "settings.hooks.title", groupId: "tools" },
  // TypeScript/JavaScript extensions: tools, commands, context, events (specs/extensions.md).
  {
    id: "extensions",
    icon: Puzzle,
    titleId: "settings.extensions.title",
    groupId: "tools",
  },
  // Agent-native CLI generation for a local app (specs/app-cli-generation.md).
  { id: "appCli", icon: SquareTerminal, titleId: "settings.appCli.title", groupId: "tools" },
  // Remote control from a phone or another browser (specs/remote-control.md): desktop only.
  { id: "remoteControl", icon: Smartphone, titleId: "settings.remoteControl.title", groupId: "connections" },
  // Messaging channels: the user's own Telegram, Slack or Discord bot (specs/messaging-channels.md): desktop only.
  { id: "messagingChannels", icon: MessagesSquare, titleId: "settings.messagingChannels.title", groupId: "connections" },
  // Sidecars: programs the user added that Main supervises (specs/sidecars.md): desktop only.
  { id: "sidecars", icon: Workflow, titleId: "settings.sidecars.title", groupId: "connections" },
  {
    id: "dataStorage",
    icon: HardDrive,
    titleId: "settings.dataStorage.title",
    groupId: "dataAndStats",
  },
  { id: "migration", icon: History, titleId: "settings.migration.title", groupId: "dataAndStats" },
  {
    id: "workspaceFileSearch",
    icon: FileSearch,
    titleId: "settings.workspaceFileSearch.title",
    groupId: "dataAndStats",
  },
  { id: "usage", icon: BarChart3, titleId: "settings.usageTitle", groupId: "dataAndStats" },
  {
    id: "diagnostics",
    icon: Stethoscope,
    titleId: "settings.diagnostics.title",
    groupId: "dataAndStats",
  },
  // Version, build and the bundled release notes of this installation (specs/whats-new.md).
  { id: "whatsNew", icon: Sparkles, titleId: "settings.whatsNew.title", groupId: "dataAndStats" },
  // 1Password references for credentials and agent environments (specs/secret-providers.md).
  { id: "secrets", icon: KeyRound, titleId: "settings.secrets.title", groupId: "dataAndStats" },
];

/** Sections whose actions only exist in the desktop host (native windows, file manager, log export). */
const DESKTOP_ONLY_SECTIONS = new Set<SettingsSectionId>([
  "diagnostics",
  "modelLibrary",
  "modelEngine",
  "autoTune",
  "modelMedia",
  "modelLab",
  "weightSpace",
  "engineApi",
  "mcpApps",
  "computerUse",
  "voice",
  "connectors",
  "remoteControl",
  "messagingChannels",
  "sidecars",
  "dot",
  "whatsNew",
]);

// Compatibility with existing read-only consumers: the default configurations represent non-desktop platform capabilities in the web view;
// desktop hosts must use createSettingsPageConfig to add the desktop-only sections.
export const SETTINGS_SECTIONS = BASE_SETTINGS_SECTIONS.filter(
  (section) => !DESKTOP_ONLY_SECTIONS.has(section.id) && isSettingsSectionEnabled(section.id),
);

interface SettingsPageConfigOptions {
  isDesktop?: boolean;
  isMacDesktop?: boolean;
}

export function createSettingsPageConfig({
  isDesktop = false,
  isMacDesktop = false,
}: SettingsPageConfigOptions = {}) {
  const showDesktopSections = isDesktop || isMacDesktop;
  const settingsSections = BASE_SETTINGS_SECTIONS.filter((section) => {
    if (DESKTOP_ONLY_SECTIONS.has(section.id) && !showDesktopSections) return false;
    return isSettingsSectionEnabled(section.id);
  });
  const settingsSectionGroups = BASE_SETTINGS_SECTION_GROUPS.map((group) => ({
    ...group,
    sections: settingsSections.filter((section) => section.groupId === group.id),
  })).filter((group) => group.sections.length > 0);

  return { settingsSectionGroups, settingsSections };
}

export function resolveSettingsSectionForPlatform(
  section: SettingsSectionId,
  visibleSections: ReadonlyArray<Pick<SettingsSectionDefinition, "id">>,
  fallbackSection: SettingsSectionId = "general",
): SettingsSectionId {
  if (visibleSections.some((candidate) => candidate.id === section)) return section;
  if (visibleSections.some((candidate) => candidate.id === fallbackSection)) {
    return fallbackSection;
  }
  return visibleSections[0]?.id ?? "general";
}

export type { SettingsSectionId };
