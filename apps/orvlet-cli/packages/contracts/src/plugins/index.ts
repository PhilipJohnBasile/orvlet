import type { ManagedPluginPolicy } from "@orvlet/shared/managed-requirements";
import type {
  PluginAnswerArgument,
  PluginAnswerFormat,
  PluginAnswerValueKind,
} from "@orvlet/shared/plugin-answer-functions";
import type { CustomCommandRoot } from "../commands/index.js";
import type { HookEventName, HookMatcherConfig } from "../hooks/index.js";
import type { McpServerConfig } from "../interfaces/mcp.port.js";
import type { SkillRoot } from "../skills/index.js";
import type { ExecutionContext, TraceContext } from "../tracing/tracer.js";

export { GUIDE_EDITION_ASSETS } from "./guide-seed.js";

export const ORVLET_OFFICIAL_PLUGIN_MARKETPLACE = "orvlet-plugins-official";
export const ORVLET_INLINE_PLUGIN_MARKETPLACE = "inline";
export const ORVLET_PLUGIN_HOST_COMMAND = "__orvlet-plugin-host";
/**
 * The hidden command: dynamic workflow The sandbox process entrance (`__orvlet-dwf-child <entry path>`; argv The end is
 * harness Write the entrance file route, payload But the order).
 *
 * and {@link ORVLET_PLUGIN_HOST_COMMAND} Countries and mechanisms: SEA Single document binary system does not explain Node CLI The flag,
 * So the harness The default `node --max-old-space-size=… <entry>` spawn in SEA The flag will be strictly placed
 * parseArgs And inevitably fail. SEA Change to self re-exec The second and the `run.ts` in parseArgs **beforehand**The Division.
 * Constantly placed contracts and not dynamic-workflow-runtime: The latter does not depend on it contracts (app-free The proof,
 * by bootstrap in SEA After the judgment, take it argsPrefix given to harness.
 */
export const ORVLET_DWF_CHILD_COMMAND = "__orvlet-dwf-child";

export function isOfficialMarketplaceId(id: string): boolean {
  return id === ORVLET_OFFICIAL_PLUGIN_MARKETPLACE;
}

export type PluginSource = "official" | "inline" | "cache";
export type PluginDiagnosticSeverity = "warning" | "error";

export type PluginDiagnosticCode =
  | "plugin_root_not_found"
  | "plugin_manifest_not_found"
  | "plugin_manifest_invalid"
  | "plugin_component_path_invalid"
  | "plugin_unsupported_component"
  | "plugin_skill_root_empty"
  | "plugin_mcp_read_failed"
  | "plugin_mcp_invalid"
  | "plugin_mcp_server_disabled"
  | "plugin_hook_read_failed"
  | "plugin_hook_invalid"
  | "plugin_hook_unsupported_event"
  | "plugin_dependency_invalid"
  | "plugin_dependency_missing"
  | "plugin_dependency_cycle"
  | "plugin_dependency_cross_marketplace"
  | "plugin_marketplace_invalid"
  | "plugin_marketplace_declaration_reserved"
  | "plugin_git_unavailable"
  | "plugin_archive_fetch_failed"
  | "plugin_marketplace_source_unsupported"
  | "plugin_validation_deferred"
  | "plugin_variable_missing"
  | "plugin_duplicate_id"
  | "plugin_blocked_by_administrator"
  | "plugin_not_found"
  | "plugin_ambiguous_name";

export interface PluginUserConfigOption {
  default?: string | number | boolean;
  description?: string;
  title?: string;
  required?: boolean;
  sensitive?: boolean;
  type?: "string" | "number" | "boolean" | "directory" | "file";
}

export type PluginOptionValue = string | number | boolean;
export type PluginOptionValues = Record<string, PluginOptionValue>;

export type PluginMarketplaceSourceConfig =
  | { source: "url"; headers?: Record<string, string>; url: string }
  | { path?: string; ref?: string; repo: string; source: "github"; sparsePaths?: string[] }
  | { path?: string; ref?: string; source: "git"; sparsePaths?: string[]; url: string }
  | { package: string; source: "npm" }
  | { source: "file"; path: string }
  | { source: "directory"; path: string };

export interface PluginMarketplaceConfig {
  source: PluginMarketplaceSourceConfig;
}

export interface PluginHookDetail {
  args?: string[];
  async?: boolean;
  command: string;
  event: HookEventName;
  matcher?: string;
  runnable: boolean;
  shell?: true | string;
  sourcePath: string;
  statusMessage?: string;
  timeout?: number;
  timeoutMs?: number;
  type: "command" | "process";
}

/** Details UI The component grouping type, order and display consistent: agent / command / skill / hook / mcp. */
export type PluginComponentKind = "agent" | "command" | "skill" | "hook" | "mcp" | "lsp" | "function";

/** One declared plugin answer-card function in the inventory (specs/plugin-answer-functions.md). */
export interface PluginAnswerFunctionSummary {
  name: string;
  description: string;
  arguments: PluginAnswerArgument[];
  returns: PluginAnswerValueKind;
  format?: PluginAnswerFormat;
  /** The bounded expression body a Host evaluates; data only. */
  body?: unknown;
  /** Why an invalid declaration cannot be called; absent for a valid function. */
  error?: string;
}

export interface PluginComponentItem {
  name: string;
  /** From the components frontmatter / manifest The description; missing when missing, never fake. */
  description?: string;
}

export interface PluginComponentGroup {
  kind: PluginComponentKind;
  items: PluginComponentItem[];
}

/**
 * Information about the store ( Store Listing): Market directory items carry displaying metadata, describing"How to Show in the Shop",
 * It does not affect the plugin function. all fields are optional, when missing UI Processed by down-level matrix (photo head picture) / Hidden blocks / to ignore the information).
 */
export interface PluginStoreListing {
  /** The card/Details show name, lack of return plugins name slug. */
  displayName?: string;
  displayNameI18n?: Record<string, string>;
  /** Multi-language version described by the catalogue articles ( description It has an independent field). */
  descriptionI18n?: Record<string, string>;
  /** icon The picture: https URL or the local resource route of the built-in plugins. */
  icon?: string;
  category?: string;
  author?: string;
  authorUrl?: string;
  homepage?: string;
  privacyPolicy?: string;
  termsOfService?: string;
  /** Detailed page hero The horizontal map. */
  heroImage?: string;
  /** Detailed page Example Tips Capsules; pre-fill the new session after clicking. */
  examplePrompts?: string[];
  examplePromptsI18n?: Record<string, string[]>;
  /**
   * Requires paid subscription: when `requiresPaidPlan: true`, store cards and detail pages
   * display an indicator icon next to the title. This expresses usage prerequisites rather than
   * paid plugin purchases, and does not block installation.
   */
  requiresPaidPlan?: boolean;
}

export interface PluginManifest {
  agents?: unknown;
  /** Pure answer-card functions declared as data (specs/plugin-answer-functions.md). */
  answerCardFunctions?: unknown;
  author?: unknown;
  channels?: unknown;
  commands?: unknown;
  /**
   * Orvlet-owned: false when only the declared `skills` load and the default skills/ directory is
   * not scanned. Written into cache manifests synthesized from a Claude Code marketplace entry whose
   * source is the marketplace root (specs/plugin-sources.md). Absent means true.
   */
  defaultSkillsDirectory?: boolean;
  dependencies?: unknown;
  description?: string;
  homepage?: string;
  hooks?: unknown;
  keywords?: unknown;
  license?: string;
  lspServers?: unknown;
  mcpServers?: unknown;
  name: string;
  outputStyles?: unknown;
  repository?: string;
  settings?: unknown;
  skills?: unknown;
  /** Short plain-text prompts the plugin page offers (specs/plugin-starter-prompts.md). */
  starterPrompts?: unknown;
  /** Searchable `@` items the plugin exposes (specs/plugin-mention-items.md); validated when loaded. */
  mentionItems?: unknown;
  userConfig?: Record<string, PluginUserConfigOption>;
  version?: string;
}

export interface PluginConfig {
  dirs: string[];
  enabled: boolean;
  enabledPlugins: Record<string, boolean>;
  extraKnownMarketplaces: Record<string, PluginMarketplaceConfig>;
  options: Record<string, PluginOptionValues>;
  suppressedBuiltins: string[];
  /**
   * The administrator's plugin policy from managed-requirements.json (specs/managed-policy.md,
   * "Plugins"). Set only by the configuration factory; never read from a user or project file.
   */
  managed?: ManagedPluginPolicy;
}

export interface PluginMetadata {
  /** Valid and invalid answer-card function declarations (specs/plugin-answer-functions.md). */
  answerCardFunctions?: PluginAnswerFunctionSummary[];
  /** Valid manifest starter prompts, at most six (specs/plugin-starter-prompts.md). */
  starterPrompts?: string[];
  /** Valid manifest `@` items, at most 200 (specs/plugin-mention-items.md). */
  mentionItems?: { id: string; title: string; description?: string; content?: string }[];
  /** manifest (plugin.json)The author’s name is standardized to a string; when the store information is missing, it returns as a detail page. */
  author?: string;
  authorUrl?: string;
  commandRootCount: number;
  /**
   * List of components of authority (name) + Optional description, by loader In the analysis phase, the root directory of the plugins is listed,
   * It has nothing to do with activation. detail UI Directly show, no longer there UI Side of join Skills/Commands/Agents.
   */
  components: PluginComponentGroup[];
  configuredOptions?: PluginOptionValues;
  dataPath: string;
  declaredMcpServerNames: string[];
  description?: string;
  enabled: boolean;
  /**
   * Why the administrator's plugin policy keeps this plugin off (revoked or not approved). A
   * blocked plugin is never enabled, whatever the user's configuration says.
   */
  managedBlockReason?: string;
  /** manifest (plugin.json)homepage; The store information is returned as a detail page when it is missing. */
  homepage?: string;
  id: string;
  manifestPath: string;
  marketplace: string;
  mcpServerNames: string[];
  name: string;
  hookDetails: PluginHookDetail[];
  rootPath: string;
  skillCount: number;
  skillRootCount: number;
  source: PluginSource;
  userConfig?: Record<string, PluginUserConfigOption>;
  version?: string;
}

export interface PluginDiagnostic {
  code: PluginDiagnosticCode;
  message: string;
  path?: string;
  pluginId?: string;
  severity: PluginDiagnosticSeverity;
}

// ============================================================
// Plugin Reference to the conversation (@ Plugin capability hint)The identity catalog The contract.
// The meaning: catalog in Session (App)when it is frozen,
// Only carry identity and ability"Declaration"; Real injection capacity for each round and live inventory to collect.
// ============================================================

export interface PluginReferenceCatalogEntry {
  /** Stability Plugin ID: `${manifest.name}@${marketplace}`, canonical plugin:// The only identity of the link. */
  pluginId: string;
  /** manifest name (Skill/MCP/Subagent runtime The name space base), only for display and provenance Compatible and not authorized. */
  name: string;
  marketplace: string;
  /** catalog freezing the moment; disabled Articles reserved for use `disabled_in_session` Diagnosis is not referred. */
  enabled: boolean;
  /**
   * Shared with this article manifest.name The other enabled Plugin stable IDs.
   * Not empty V1 fail closed The conflict: Picker forbidden to vote, runtime by ambiguous to jump,
   * Prohibited last-write-wins or display name to guess.
   */
  conflictingPluginIds: string[];
  /** Identity declaration Skill qualified names (`${name}:${skill}`); from the component, and live Discovered the disintegration. */
  skillQualifiedNames: string[];
  /** Identity declaration namespaced MCP server names (`plugin:${name}:${server}`). */
  mcpServerNames: string[];
  /** Identity declaration canonical Subagent names (`${name}:${agent}`); from the component. */
  subagentNames: string[];
  /** Searchable `@` items the plugin exposes (specs/plugin-mention-items.md); absent when it declares none. */
  mentionItems?: { id: string; title: string; description?: string; content?: string }[];
  /**
   * Plugin Listed, only for runtime Yes live Skill/Subagent do it provenance Back to ( rootPath The first judgment).
   * must not enter provider reminder or the project — the road does not belong identifiers-only the contract.
   */
  rootPath: string;
}

export interface PluginReferenceCatalog {
  plugins: PluginReferenceCatalogEntry[];
}

export interface PluginLoadOutcome {
  commandRoots: CustomCommandRoot[];
  diagnostics: PluginDiagnostic[];
  hooks: Partial<Record<HookEventName, HookMatcherConfig[]>>;
  mcpServers: Record<string, McpServerConfig>;
  /** The shop listing as complete Plugin ID Related to, for CLI/TUI Showing; not participating in the operation identity judgment. */
  pluginListingsById?: Record<string, PluginStoreListing>;
  plugins: PluginMetadata[];
  skillRoots: SkillRoot[];
}

export interface PluginDiscoverRequest {
  config: PluginConfig;
  env?: Record<string, string | undefined>;
  // Official plugin ids that bootstrap marks safe to enable by default (content plugins such as
  // orvlet-guide), so they work without `orvlet plugins enable`. An empty set leaves every plugin
  // at its configured state.
  officialPluginsEnabledByDefault?: ReadonlySet<string>;
  officialPluginRoots?: string[];
  // Official plugin roots that must not be loaded this session, even though the bundled marketplace
  // lists them: bootstrap could not verify their bytes against the bundled seed
  // (specs/standalone-desktop.md, "The official plugin cache is verified, not trusted by its marker").
  withheldOfficialPluginRoots?: string[];
  storageRoot: string;
  trace?: TraceContext;
  workingDirectory: string;
}

export interface PluginOperationOptions {
  context?: ExecutionContext;
  signal?: AbortSignal;
}

export interface PluginPort {
  discoverPlugins(
    request: PluginDiscoverRequest,
    options?: PluginOperationOptions,
  ): Promise<PluginLoadOutcome>;
}
