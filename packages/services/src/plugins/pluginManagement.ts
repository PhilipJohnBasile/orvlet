// Platform capability summary: a thin service interface for the "Plugin Management" page.
//
// Background: `pluginManagementStore` / `usePluginUninstall` directly inject `IOrvletAgentService`,
// The UI layer had 13 old consumption points spread across `plugins/*`. After shrinking to an independent thin service, the UI only depends
// This interface; the various host consumption points in `plugins/*` are gathered into `pluginManagementService` in one place (in addition)
// The facts are: in the `orvlet-cli` process, the service continues to return through the agent protocol — the wording of plugins
// Plugin capability should be developed on the protocol itself, not on the terminology within session v4.
// Note the difference between the existing `IPluginsService` (already retired) and the marketplace `pluginStore` trail:
// The interface uses `pluginName` + `marketplace`; the search and methodology are old and not reused to avoid signing conflicts.
import type { ForeignExtensionOperations } from "@orvlet/shared/foreign-extension-contract";
import type { PluginAnswerFunctionEntry } from "@orvlet/shared/plugin-answer-functions";
import type {
  OpenVsxAddonPackage,
  OpenVsxAddonSearchRequest,
  OpenVsxThemePackage,
  OpenVsxThemeSearchRequest,
  OpenVsxThemeSearchResult,
} from "@orvlet/shared/open-vsx";
import type { EditorAddon, EditorAddonList, EditorAddonSummary } from "@orvlet/shared/editor-addons";
import type {
  PluginDatabaseResult,
  PluginStorageResult,
  PluginSurfaceCapability,
  PluginSurfaceEntry,
  PluginSurfaceKind,
} from "@orvlet/shared/plugin-surfaces";
import type {
  OrvletPluginsConfigureResult,
  OrvletPluginsCancelOperationResult,
  OrvletPluginsDescribeResult,
  OrvletPluginsInstallResult,
  OrvletPluginsListResult,
  OrvletPluginsMarketplaceMutationResult,
  OrvletPluginsOverviewResult,
  OrvletPluginsReferenceCatalogResult,
  OrvletPluginsRestoreBuiltinResult,
  OrvletPluginsSetEnabledResult,
  OrvletPluginsUninstallResult,
  OrvletPluginsValidateResult,
} from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { PluginThemeEntry } from "./pluginThemes.js";
import type {
  OrvletAgentAddPluginMarketplaceParams,
  OrvletAgentConfigurePluginParams,
  OrvletAgentCancelPluginOperationParams,
  OrvletAgentDescribePluginParams,
  OrvletAgentInstallPluginParams,
  OrvletAgentPluginReferenceCatalogParams,
  OrvletAgentResetPluginConfigParams,
  OrvletAgentPluginViewParams,
  OrvletAgentRemovePluginMarketplaceParams,
  OrvletAgentRestoreBuiltinPluginParams,
  OrvletAgentRestoreDefaultPluginMarketplacesParams,
  OrvletAgentSetPluginEnabledParams,
  OrvletAgentUninstallPluginParams,
  OrvletAgentUpdatePluginMarketplaceParams,
  OrvletAgentUpdatePluginParams,
  OrvletAgentValidatePluginParams,
} from "../orvlet-agent/orvletAgentPluginParams.js";

/**
 * Sandboxed VS Code extension commands (row 1611 class 2, specs/cross-editor-executable-
 * translation.md): explicit install with license consent, hash-pinned enable, user-initiated runs
 * in the macOS OS sandbox, and Write to file. Absent on hosts that do not offer them.
 */
export type ForeignExtensionManagement = Partial<ForeignExtensionOperations>;

export interface IPluginManagementService extends ForeignExtensionManagement {
  listPlugins(params: OrvletAgentPluginViewParams): Promise<OrvletPluginsListResult>;
  /**
   * Plugin references the dialog catalog:
   * with sessionId → the session-owned Colded catalog; without it → the workspace's current catalog.
   * The route goes to the workspace-level agent client, not to the independent plugin management process.
   */
  getPluginReferenceCatalog(
    params: OrvletAgentPluginReferenceCatalogParams,
  ): Promise<OrvletPluginsReferenceCatalogResult>;
  getPluginsOverview(params: OrvletAgentPluginViewParams): Promise<OrvletPluginsOverviewResult>;
  addPluginMarketplace(
    params: OrvletAgentAddPluginMarketplaceParams,
  ): Promise<OrvletPluginsMarketplaceMutationResult>;
  removePluginMarketplace(
    params: OrvletAgentRemovePluginMarketplaceParams,
  ): Promise<OrvletPluginsMarketplaceMutationResult>;
  restoreDefaultPluginMarketplaces(
    params: OrvletAgentRestoreDefaultPluginMarketplacesParams,
  ): Promise<OrvletPluginsMarketplaceMutationResult>;
  updatePluginMarketplace(
    params: OrvletAgentUpdatePluginMarketplaceParams,
  ): Promise<OrvletPluginsMarketplaceMutationResult>;
  installPlugin(params: OrvletAgentInstallPluginParams): Promise<OrvletPluginsInstallResult>;
  cancelPluginOperation(
    params: OrvletAgentCancelPluginOperationParams,
  ): Promise<OrvletPluginsCancelOperationResult>;
  uninstallPlugin(params: OrvletAgentUninstallPluginParams): Promise<OrvletPluginsUninstallResult>;
  updatePlugin(params: OrvletAgentUpdatePluginParams): Promise<OrvletPluginsInstallResult>;
  restoreBuiltinPlugin(
    params: OrvletAgentRestoreBuiltinPluginParams,
  ): Promise<OrvletPluginsRestoreBuiltinResult>;
  configurePlugin(params: OrvletAgentConfigurePluginParams): Promise<OrvletPluginsConfigureResult>;
  resetPluginConfig(
    params: OrvletAgentResetPluginConfigParams,
  ): Promise<OrvletPluginsConfigureResult>;
  validatePlugin(params: OrvletAgentValidatePluginParams): Promise<OrvletPluginsValidateResult>;
  describePlugin(params: OrvletAgentDescribePluginParams): Promise<OrvletPluginsDescribeResult>;
  setPluginEnabled(params: OrvletAgentSetPluginEnabledParams): Promise<OrvletPluginsSetEnabledResult>;
  /** Color themes of the enabled plugins of a workspace (specs/plugin-sources.md, "Plugin color themes"). */
  listPluginThemes?(params: OrvletAgentPluginViewParams): Promise<{ themes: PluginThemeEntry[] }>;
  /**
   * One explicit Open VSX Themes-category search (specs/cross-editor-compatibility.md, "Open VSX
   * color themes"); absent on hosts without network access.
   */
  searchOpenVsxThemes?(request: OpenVsxThemeSearchRequest): Promise<OpenVsxThemeSearchResult>;
  /** Reads one Open VSX package's declared color-theme JSON files into memory; writes and runs nothing. */
  fetchOpenVsxThemePackage?(request: { namespace: string; name: string }): Promise<OpenVsxThemePackage>;
  /**
   * One explicit Open VSX search restricted to one declarative add-on kind's category
   * (specs/cross-editor-compatibility.md, "Open VSX declarative add-ons"); absent without network.
   */
  searchOpenVsxAddons?(request: OpenVsxAddonSearchRequest): Promise<OpenVsxThemeSearchResult>;
  /**
   * Reads one Open VSX package's declarative files (color/icon themes with their referenced images,
   * grammars, snippets, keybindings) into memory for review; writes, installs and runs nothing.
   */
  fetchOpenVsxAddonPackage?(request: { namespace: string; name: string }): Promise<OpenVsxAddonPackage>;
  /** Installed syntax grammars and file icon themes (summaries) and the active icon theme. */
  listEditorAddons?(): Promise<EditorAddonList>;
  /** One installed add-on in full (grammar rules or icon images). */
  readEditorAddon?(request: { id: string }): Promise<EditorAddon>;
  /** Installs one reviewed add-on record; the Host validates it again and stores data only. */
  installEditorAddon?(request: { addon: unknown }): Promise<EditorAddonSummary>;
  removeEditorAddon?(request: { id: string }): Promise<EditorAddonList>;
  /** Chooses the file icon theme for the file tree; `null` returns to Orvlet's built-in icons. */
  setActiveFileIconTheme?(request: { id: string | null }): Promise<EditorAddonList>;
  /** Panels, views and viewers of the enabled plugins of a workspace (specs/plugin-surfaces.md). */
  listPluginSurfaces?(params: OrvletAgentPluginViewParams): Promise<{ surfaces: PluginSurfaceEntry[] }>;
  /**
   * The HTML of one surface of an enabled plugin and the capabilities it declared, read together
   * ("Declared capabilities"); the HTML runs only in the artifact sandbox.
   */
  readPluginSurface?(
    params: OrvletAgentPluginViewParams & { pluginId: string; kind: PluginSurfaceKind; id: string },
  ): Promise<{ html: string; capabilities: PluginSurfaceCapability[] }>;
  /**
   * One storage operation of an enabled plugin. The renderer names the plugin and the surface it
   * opened; the Host refuses it unless that surface is offered and declares `storage`.
   */
  pluginStorage?(
    params: OrvletAgentPluginViewParams & {
      pluginId: string;
      surface: { kind: PluginSurfaceKind; id: string };
      request: unknown;
    },
  ): Promise<PluginStorageResult>;
  /**
   * One statement on an enabled plugin's own SQLite database (specs/plugin-surfaces.md, "Plugin
   * database"). The renderer names the plugin and the surface it opened; the Host refuses it unless
   * that surface is offered and declares `database`, validates the request (`{ op, sql, params? }`)
   * and runs it in its helper process.
   */
  pluginDatabase?(
    params: OrvletAgentPluginViewParams & {
      pluginId: string;
      surface: { kind: PluginSurfaceKind; id: string };
      request: unknown;
    },
  ): Promise<PluginDatabaseResult>;
  /**
   * The answer-card functions of the enabled plugins of a workspace (specs/plugin-answer-functions.md).
   * Invalid declarations stay listed with their error and are not callable.
   */
  listPluginAnswerFunctions?(params: OrvletAgentPluginViewParams): Promise<{ functions: PluginAnswerFunctionEntry[] }>;
  /**
   * Runs one pure plugin answer function for a `tool` card. Refused for a disabled plugin, an invalid
   * or unknown function, and wrong argument types.
   */
  callPluginAnswerFunction?(
    params: OrvletAgentPluginViewParams & { pluginId: string; name: string; arguments: unknown[] },
  ): Promise<{ value: unknown; text: string }>;
}

export const IPluginManagementService = createServiceDescriptor<IPluginManagementService>(
  ServiceChannels.PluginManagement,
);
