import { GUIDE_EDITION_ASSETS, ORVLET_OFFICIAL_PLUGIN_MARKETPLACE } from "@orvlet/contracts";

// Built-in store information seed (raw entries written in official marketplace.json, key names, and CDN directory)
// schema convention: displayName_i18n / examplePrompts_i18n and the reusable parse adapter from
// parseEntryStoreListing. The icon points to the official assets CDN; if the request fails, the UI safely falls back to the default icon.
export interface OfficialPluginListingSeed {
  displayName?: string;
  displayName_i18n?: Record<string, string>;
  description_i18n?: Record<string, string>;
  category?: string;
  author?: { name: string; url?: string };
  icon?: string;
  homepage?: string;
  privacyPolicy?: string;
  termsOfService?: string;
  heroImage?: string;
  examplePrompts?: string[];
  examplePrompts_i18n?: Record<string, string[]>;
}

const OFFICIAL_BROWSER_USE_PLUGIN_NAME = "browser-use";
export const OFFICIAL_BROWSER_USE_PLUGIN_ID = `${OFFICIAL_BROWSER_USE_PLUGIN_NAME}@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}`;
/**
 * node_repl is not a user-facing plugin: no skill, no listing, not in the marketplace. Its only
 * responsibility is carrying `dist/mcp/server.js`, the host runtime that Browser Use uses. It is a
 * separate seed unit so the host is resolved independently of the Browser Use plugin's assets.
 */
export const OFFICIAL_NODE_REPL_HOST_PLUGIN_NAME = "node-repl-host";
export const OFFICIAL_NODE_REPL_HOST_PLUGIN_ID = `${OFFICIAL_NODE_REPL_HOST_PLUGIN_NAME}@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}`;

export interface OfficialPluginDefinition {
  // Content plugins (no MCP server, no system dependency) may set this to true so their skills
  // and commands work without `orvlet plugins enable`. Plugins with MCP servers or system
  // dependencies keep the default (false). A definition exists only when its package ships in this
  // repository (specs/plugin-sources.md, "Bundled plugins").
  defaultEnabled?: boolean;
  listing?: OfficialPluginListingSeed;
  /**
   * provided by the host for the official plugin, but not plugin manifest of MCP server.
   * Only used for product attributes and set-up page status display; while running, the host remains identity.
   */
  hostMcpServerNames?: readonly string[];
  name: string;
  /** filesystem/SEA seed A lack of any one refuses to generate a lack of official plug-in cache. */
  requiredSeedPaths?: readonly string[];
  rootCandidates: readonly string[];
  /** Extra top-level paths intentionally staged as plugin runtime assets. */
  runtimeTopLevelPaths?: readonly string[];
  version: string;
}

// Product-facing metadata: bundled official plugins belong to this repository.
const ORVLET_AUTHOR = { name: "Orvlet", url: "https://github.com/PhilipJohnBasile/Orvlet" } as const;

const OFFICIAL_NODE_REPL_HOST_REQUIRED_SEED_PATHS = ["dist/mcp/server.js"] as const;

export const OFFICIAL_BROWSER_USE_REQUIRED_SEED_PATHS = [
  "docs/api.json",
  "docs/documents.json",
  "docs/overview.md",
  // documents.json registered recording lookup; If you don’t have to test the text, you will seed Out the short plugins that cannot read the recording screen guide.
  "docs/recording.md",
  "docs/workflow.md",
  "scripts/browser-client.mjs",
  "skills/control-browser/SKILL.md",
  "skills/web-gui-tester/SKILL.md",
  // The browser subagent and /browser (specs/browser-use.md, "Browser subagent and /browser").
  "agents/browser.md",
  "commands/browser.md",
] as const;

// Without required seed paths a missing file would silently drop the /workflow command or its
// skill; with them the seed is refused and the previous usable cache is kept, with a warning.
export const OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS = [
  "skills/skill-creator/SKILL.md",
  ...GUIDE_EDITION_ASSETS,
  // Clean-room local trainer skill (#3416).
  "skills/local-trainer/SKILL.md",
  "skills/local-trainer/RECIPES.md",
  "commands/workflow.md",
  "skills/dynamic-workflows/SKILL.md",
  "skills/dynamic-workflows/examples.md",
  "skills/dynamic-workflows/patterns.md",
  // /teamwork and /research (specs/multi-agent-commands.md).
  "commands/teamwork.md",
  "commands/research.md",
  "skills/teamwork/SKILL.md",
  "skills/deep-research/SKILL.md",
  // /orchestrate (specs/agent-teams.md, "Orchestrator").
  "commands/orchestrate.md",
  "skills/orchestrate/SKILL.md",
  // /grill-me (specs/plan-approval.md).
  "commands/grill-me.md",
  // /motion: an editable animated explainer of selected content (specs/editable-motion.md).
  "commands/motion.md",
  // Inline charts and document output (specs/inline-visualization.md, specs/document-skills.md).
  "skills/data-visualization/SKILL.md",
  // Design mode craft guidance (specs/design-mode.md, rows 2888-2897).
  "skills/designing-interfaces/SKILL.md",
  "skills/docx/SKILL.md",
  "skills/pptx/SKILL.md",
  "skills/xlsx/SKILL.md",
  "skills/pdf/SKILL.md",
  "skills/latex/SKILL.md",
  "skills/write-in-my-style/SKILL.md",
  "skills/making-a-music-video/SKILL.md",
  "skills/learn-facts/SKILL.md",
  // Opt-in careful-engineer method skill with MIT notice (specs/careful-engineer-skill.md, row 1700).
  "skills/careful-engineer/SKILL.md",
  "skills/careful-engineer/LICENSE-MIT.txt",
  // Living spec graph skill with ThinkRail Apache-2.0 notice (specs/spec-graph.md, row 2025).
  "skills/spec-graph/SKILL.md",
  "skills/shipping-a-pr/SKILL.md",
  "skills/shipping-a-pr/checks.md",
  "skills/shipping-a-pr/scripts/pr-status.mjs",
  "skills/shipping-a-pr/syncing.md",
  "skills/shipping-a-pr/scripts/pr-sync.mjs",
  "skills/shipping-a-pr/screenshots.md",
  "skills/shipping-a-pr/scripts/pr-assets.mjs",
  // Design gate workflow skills with ThinkRail Apache-2.0 notices (specs/design-gate.md, row 2047).
  "skills/choosing-a-workflow/SKILL.md",
  "skills/brainstorming/SKILL.md",
  "skills/brainstorming/fixing-a-bug.md",
  "skills/asking-user-questions/SKILL.md",
  // New-project interview skills with ThinkRail Apache-2.0 notices (specs/starting-a-new-project.md, row 2098).
  "skills/starting-a-new-project/SKILL.md",
  // Set up a project's spec graph from its code, ThinkRail Apache-2.0 notices (specs/spec-graph.md, row 2032).
  "skills/setting-up-a-project/SKILL.md",
  "skills/importing-a-codebase/SKILL.md",
  "skills/writing-specs/SKILL.md",
] as const;

export const OFFICIAL_PLUGIN_DEFINITIONS: readonly OfficialPluginDefinition[] = [
  {
    // No listing: the host is not shown to users. It is always enabled; whether node_repl is
    // registered is decided by whether Browser Use is enabled.
    defaultEnabled: true,
    name: OFFICIAL_NODE_REPL_HOST_PLUGIN_NAME,
    requiredSeedPaths: OFFICIAL_NODE_REPL_HOST_REQUIRED_SEED_PATHS,
    rootCandidates: [
      "packages/node-repl-host",
      "../node-repl-host",
      "../../node-repl-host",
      "../../../node-repl-host",
    ],
    version: "0.6.0",
  },
  {
    // manifest Only declaration browser-use skill; The host node_repl MCP Independent injection, package Also carry it server/client
    // runtime Asset. default activation only controls “when”/How to use the built-in browser skill and browser bridge.
    defaultEnabled: true,
    hostMcpServerNames: ["node_repl"],
    listing: {
      author: ORVLET_AUTHOR,
      category: "productivity",
      displayName: "Browser Use",
    },
    name: OFFICIAL_BROWSER_USE_PLUGIN_NAME,
    requiredSeedPaths: OFFICIAL_BROWSER_USE_REQUIRED_SEED_PATHS,
    rootCandidates: [
      "packages/browser-use-plugin",
      "../browser-use-plugin",
      "../../browser-use-plugin",
      "../../../browser-use-plugin",
    ],
    // Additional package/manifest Official missing at the edition seed The version will continue to load the old cache directory.
    // package, manifest, definition The three versions should remain consistent, avoiding the publication of the content and the installed version from repeating.
    version: "0.5.1",
  },
  {
    // Content-only plugin (a command and a skill; no MCP server, no system dependency), enabled by
    // default: the /workflow command and the dynamic-workflows authoring skill
    // (specs/dynamic-workflows.md).
    defaultEnabled: true,
    listing: {
      author: ORVLET_AUTHOR,
      category: "developer-tools",
      displayName: "Orvlet Guide",
      examplePrompts: [
        "/workflow Review every changed file in this branch and confirm each finding",
        "/teamwork Add input validation to every API handler and keep the tests green",
        "/research Which SQLite settings matter most for a write-heavy desktop app?",
        "/grill-me Add offline sync to the notes app",
        "/motion Revenue grew from 12 to 18 million between Q1 and Q3",
        "How do I write a dynamic workflow that fans out over files?",
      ],
    },
    name: "orvlet-guide",
    requiredSeedPaths: OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS,
    rootCandidates: [
      "packages/orvlet-guide-plugin",
      "../orvlet-guide-plugin",
      "../../orvlet-guide-plugin",
      "../../../orvlet-guide-plugin",
    ],
    version: "0.6.6",
  },
];

// in official plugin Definition is indicated defaultEnabled: true of, to compare `<name>@<marketplace>` Forms,
// Transmitted to adapter Make it open by default when the user does not display the configuration (Type of content plugin Only applied).
// Note: Any analysis plugin The entrance (CLI The child command resolveOrvletPlugins, Applications to Start resolveStartupPlugins)
// We must give this collection discoverNodePluginsSync, otherwise defaultEnabled not in effect.
export const DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS: ReadonlySet<string> = new Set(
  OFFICIAL_PLUGIN_DEFINITIONS.filter((definition) => definition.defaultEnabled).map(
    (definition) => `${definition.name}@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}`,
  ),
);

export function resolveOfficialPluginHostMcpServerNames(pluginId: string): string[] {
  const definition = OFFICIAL_PLUGIN_DEFINITIONS.find(
    (candidate) => `${candidate.name}@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}` === pluginId,
  );
  return definition?.hostMcpServerNames ? [...definition.hostMcpServerNames] : [];
}

/**
 * The official add-on host CLI Injected MCP (as browser-use of `node_repl`)server name not carrying `plugin:` the pre-sign,
 * The resource manager requires a re-examination of the official plugin name to which it belongs when it is affiliated to the plugin.
 */
export function resolveOfficialPluginNameByHostMcpServerName(
  serverName: string,
): string | undefined {
  return OFFICIAL_PLUGIN_DEFINITIONS.find((definition) =>
    definition.hostMcpServerNames?.includes(serverName),
  )?.name;
}
