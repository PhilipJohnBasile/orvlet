import type { PluginDiagnostic, PluginManifest, PluginStoreListing } from "@orvlet/contracts";
import { type PluginComponentGroup } from "./plugin-components.js";
import { type AtomicDirectoryActivation } from "./atomic-directory.js";

export type MarketplaceSource =
  | { source: "url"; headers?: Record<string, string>; url: string }
  | { path?: string; ref?: string; repo: string; source: "github"; sparsePaths?: string[] }
  | { path?: string; ref?: string; source: "git"; sparsePaths?: string[]; url: string }
  | { package: string; source: "npm" }
  | { source: "file"; path: string }
  | { source: "directory"; path: string }
  | { hostPattern: string; source: "hostPattern" }
  | { pathPattern: string; source: "pathPattern" }
  | { source: "settings"; marketplace: PluginMarketplaceManifest };

export interface PluginMarketplaceEntry {
  name: string;
  category?: string;
  description?: string;
  version?: string;
  source?: unknown;
  // Built-in official/additional seed: the full cache directory path is written (source: "filesystem"/"sea").
  // describe/parse: this directly locates the plugin root directory without needing to parse the source path.
  cachePath?: string;
  dependencies?: string[];
  strict?: boolean;
  tags?: string[];
  /** Declared relevance signals (file patterns, CLI tools) for "suggested for this folder". */
  relevance?: import("./plugin-relevance.js").PluginRelevance;
  // Store information (displayName/icon/hero/example words/link and submission metadata), parsed from the raw entry;
  // All are available; see contracts PluginStoreListing.
  listing?: PluginStoreListing;
  raw: Record<string, unknown>;
}

export interface PluginMarketplaceManifest {
  name: string;
  description?: string;
  plugins: PluginMarketplaceEntry[];
  allowCrossMarketplaceDependenciesOn?: string[];
  pluginRoot?: string;
  raw: Record<string, unknown>;
}

export interface KnownMarketplaceRecord {
  id: string;
  source: MarketplaceSource;
  name: string;
  description?: string;
  addedAt: string;
  lastUpdated?: string;
  lastRefreshFailure?: MarketplaceRefreshFailure;
  /** Registered by the default-marketplaces migration (specs/plugin-sources.md); shown as Default. */
  isDefault?: boolean;
  pluginCount: number;
  /** Internal collapse/restore generation; protocol/UI projections are not exposed. */
  cacheTransactionId?: string;
}

/** `defaults` in known_marketplaces.json: which migration ran and which defaults the user removed. */
export interface DefaultMarketplacesState {
  migrated: number;
  removed: string[];
}

export interface MarketplaceRefreshFailure {
  code: PluginDiagnostic["code"];
  failedAt: string;
  message: string;
}

export interface InstalledPluginRecord {
  id: string;
  name: string;
  marketplace: string;
  version: string;
  installPath: string;
  installedAt: string;
  updatedAt?: string;
  scope: "user" | "workspace";
  dependencies?: string[];
  /** Installed only because another plugin needs it; pruned when nothing needs it any more. */
  autoInstalled?: boolean;
  source?: unknown;
  /** Internal collapse/restore generation; protocol/UI projections are not exposed. */
  cacheTransactionId?: string;
}

export interface InstalledPluginsState {
  version: 1;
  plugins: InstalledPluginRecord[];
}

export interface MarketplaceInstallResult {
  closure: string[];
  /** Warnings from the install, such as symbolic links that were not copied into the cache. */
  diagnostics: PluginValidationDiagnostic[];
  installed: InstalledPluginRecord[];
}

export interface PluginValidationDiagnostic {
  code: PluginDiagnostic["code"];
  message: string;
  path?: string;
  pluginId?: string;
  severity: PluginDiagnostic["severity"];
}

// The component type is defined in plugin-components.ts; it is extracted and kept out of the adapter barrel so the external contract stays stable.
export type {
  PluginComponentGroup,
  PluginComponentItem,
  PluginComponentKind,
} from "./plugin-components.js";

export interface DescribeMarketplacePluginResult {
  components: PluginComponentGroup[];
  diagnostics: PluginValidationDiagnostic[];
  // Fields returned from plugin.json in the package (Author/home page/Version); when store information is missing, the detail page information overrides them.
  metadata?: PluginManifestDisplayMetadata;
}

export interface PluginManifestDisplayMetadata {
  author?: string;
  authorUrl?: string;
  homepage?: string;
  version?: string;
}

export interface KnownMarketplaceActivation {
  finalize: () => void;
  rollback: () => Promise<void>;
}

export interface LoadMarketplaceResult {
  cleanup?: () => Promise<void>;
  manifest: PluginMarketplaceManifest;
  sourceRoot?: string;
}

export interface ResolvedPluginSourceRoot {
  cleanup?: () => Promise<void>;
  path: string;
}

export interface CachedMarketplacePluginResult {
  activation?: AtomicDirectoryActivation;
  record: InstalledPluginRecord;
}

/**
 * The name of the component of the individual plug-in according to the request + The description, for marketplace Details UI to use.
 * - Installed plugins: read local cache directly/Install the directory, no need for networking.
 * - Not installed candidates: analyzed and temporarily requested clone The source ( finally Cleaning the temporary directory), see validateMarketplacePlugin.
 * The component name and description from the component directory frontmatter (command/agent of .md, skill of SKILL.md),
 * and manifest (hooks The incident name, mcpServers The name, object Form of declaration commands/agents).
 * Any class of component read failure is lowered to “How much can you get back.”+ Diagnosis, not overlooking the whole detail.
 */
/** Where a plugin's files are for a plan preview (specs/plugin-manager-tool.md); never fetches. */
export type MarketplacePluginPreviewRoot =
  | {
      kind: "local";
      entry: PluginMarketplaceEntry | null;
      rootPath: string;
      manifest: PluginManifest;
      manifestPath: string;
      /** Human-readable origin of the files. */
      origin: string;
    }
  | { kind: "remote"; entry: PluginMarketplaceEntry; origin: string };


export interface InstalledPluginEvaluationCondition {
  readonly storageRoot: string;
  readonly pluginStorageRoot: string;
  readonly targetRoot: string | null;
}

/** Immutable local input, materialized only below an owner-allocated temporary directory. */
export interface InstalledPluginEvaluationSnapshot {
  readonly id: string;
  readonly name: string;
  readonly marketplace: string;
  readonly sourceHash: string;
  materialize(condition: "baseline" | "treatment"): Promise<InstalledPluginEvaluationCondition>;
  dispose(): Promise<void>;
}

export type EvaluationTreeEntry =
  | { path: string; kind: "directory" }
  | { path: string; kind: "file"; mode: number; bytes: Buffer };
