import type { OrvletPluginContentReview } from "@orvlet/shared";
import { type ConfigResult } from "@orvlet/adapters/config";
import type {
  Logger,
  PluginHookDetail,
  PluginLoadOutcome,
  PluginMetadata,
  PluginStoreListing,
} from "@orvlet/contracts";

export interface ResolveOrvletPluginsOptions {
  configResult?: ConfigResult;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  officialPluginRoots?: string[];
  pluginStorageRoot?: string;
  projectConfigPath?: string;
  skipUserConfig?: boolean;
  userConfigPath?: string;
  workingDirectory?: string;
}


export interface ListOrvletPluginsOptions extends ResolveOrvletPluginsOptions {}


export interface SetOrvletPluginEnabledOptions extends ResolveOrvletPluginsOptions {
  enabled: boolean;
  plugin: string;
  scope?: "user" | "workspace";
}


export interface SetOrvletPluginEnabledResult {
  enabled: boolean;
  path: string;
  plugin: PluginMetadata;
}


export interface OrvletMarketplaceSummaryData {
  id: string;
  name: string;
  source: Record<string, unknown>;
  description?: string;
  lastUpdated?: string;
  pluginCount: number;
  isOfficial: boolean;
  isDefault?: boolean;
  refreshFailure?: {
    code: string;
    failedAt: string;
    message: string;
  };
}


export interface OrvletAvailablePluginData {
  id: string;
  name: string;
  marketplace: string;
  description?: string;
  license?: string;
  version?: string;
  installed: boolean;
  componentTypes?: string[];
  hookDetails?: PluginHookDetail[];
  // Shop information (display name/icon/classification/author/link/hero/example references), from the catalogue articles.
  listing?: PluginStoreListing;
  /** Why the plugin fits the current folder (its declared relevance signals matched); absent when none did. */
  suggestedForFolder?: string[];
}


export interface OrvletInstalledPluginData {
  id: string;
  name: string;
  marketplace: string;
  description?: string;
  version?: string;
  enabled: boolean;
  scope: "user" | "workspace";
  installPath?: string;
  installedAt?: string;
  componentTypes?: string[];
  hookDetails?: PluginHookDetail[];
  updateStatus?: "none" | "update-available" | "version-changed";
  latestVersion?: string;
  /** Why the administrator's plugin policy keeps this plugin off (specs/managed-policy.md). */
  managedBlockReason?: string;
  // Store information for installed plugins is joined by directory item id; the marketplace has been removed (when the marketplace is removed, the UI falls back to the drop level).
  listing?: PluginStoreListing;
}


export interface OrvletPluginsOverviewData {
  marketplaces: OrvletMarketplaceSummaryData[];
  availablePlugins: OrvletAvailablePluginData[];
  installedPlugins: OrvletInstalledPluginData[];
  restorableBuiltins: OrvletAvailablePluginData[];
  diagnostics: PluginLoadOutcome["diagnostics"];
}


export interface OrvletMarketplaceUpdateData {
  diagnostics: PluginLoadOutcome["diagnostics"];
  marketplaces: OrvletMarketplaceSummaryData[];
}


export interface AddOrvletMarketplaceOptions extends ResolveOrvletPluginsOptions {
  abortSignal?: AbortSignal;
  dryRun?: boolean;
  source: string;
  /** `marketplace add --sparse`: only git/github sources support sparse checkout of the child catalogue. */
  sparsePaths?: string[];
}


export interface RemoveOrvletMarketplaceOptions extends ResolveOrvletPluginsOptions {
  marketplace: string;
}


export interface UpdateOrvletMarketplaceOptions extends ResolveOrvletPluginsOptions {
  abortSignal?: AbortSignal;
  marketplace?: string;
  /** Whether Work offline is on; defaults to this process's offline guard. */
  isOffline?: () => boolean;
}


export interface InstallOrvletMarketplacePluginOptions extends ResolveOrvletPluginsOptions {
  reviewContent?: boolean;
  contentReviewId?: string;
  reviewWorkspaceIdentity?: string;
  reviewAction?: "install" | "update";
  abortSignal?: AbortSignal;
  dryRun?: boolean;
  marketplace: string;
  pluginName: string;
  scope?: "user" | "workspace";
  /**
   * False installs the plugin (and its closure) without enabling it: PluginManager does this when
   * the approval could not show the plugin's components (specs/plugin-manager-tool.md).
   */
  enableAfterInstall?: boolean;
}


export interface UninstallOrvletMarketplacePluginOptions extends ResolveOrvletPluginsOptions {
  pluginId?: string;
  pluginName?: string;
  marketplace?: string;
  removeCache?: boolean;
  /** Keeps the data/<plugin-id> user data directory (`orvlet plugins uninstall --keep-data`). */
  keepData?: boolean;
}


export interface UpdateOrvletMarketplacePluginOptions extends ResolveOrvletPluginsOptions {
  abortSignal?: AbortSignal;
  reviewContent?: boolean;
  contentReviewId?: string;
  reviewWorkspaceIdentity?: string;
  pluginId: string;
}


export interface ValidateOrvletPluginPathOptions extends ResolveOrvletPluginsOptions {
  abortSignal?: AbortSignal;
  path: string;
}


export interface OrvletPluginUpdateData extends OrvletPluginInstallData {
  previousVersion: string;
}


export interface RestoreBuiltinPluginOptions extends ResolveOrvletPluginsOptions {
  contentReviewId?: string;
  pluginId: string;
  reviewContent?: boolean;
  reviewWorkspaceIdentity?: string;
}


export interface ConfigureOrvletPluginOptions extends ResolveOrvletPluginsOptions {
  clearOptionKeys?: string[];
  dryRun?: boolean;
  options: Record<string, unknown>;
  pluginId: string;
  scope?: "user" | "workspace";
}


export interface ResetOrvletPluginConfigOptions extends ResolveOrvletPluginsOptions {
  pluginId: string;
  scope?: "user" | "workspace";
}


export interface ValidateOrvletPluginOptions extends ResolveOrvletPluginsOptions {
  marketplace?: string;
  pluginName?: string;
  source?: string;
}


export interface DescribeOrvletPluginOptions extends ResolveOrvletPluginsOptions {
  marketplace: string;
  pluginName: string;
}


export interface OrvletPluginInstallData {
  contentReview?: OrvletPluginContentReview;
  dependencyClosure: string[];
  installedPlugins: OrvletInstalledPluginData[];
  diagnostics: PluginLoadOutcome["diagnostics"];
}

/**
 * The market plugin count only counts entries users can see.
 *
 * node-repl-host is the shared runtime host for Browser Use: it must remain in the official manifest
 * (otherwise it cannot be found, installed, or enabled), but it has no skill, no listing, and does not appear on the settings page. Counting it makes
 * the displayed plugin count one more than the items it can list.
 *
 * The judgment is intentionally "has an entry in the official market" and not "has no listing"—this would hurt third-party
 * markets: entries with a customized manifest cannot carry a listing, yet they are real visible plugins.
 */

export interface OrvletPluginEvaluationSnapshot {
  readonly id: string;
  readonly sourceHash: string;
  prepareWorktree(cwd: string, condition: "baseline" | "treatment"): Promise<readonly string[]>;
  dispose(): Promise<void>;
}

/** Pairing uses the existing config validator, plugin loader and installed-record owner. */
