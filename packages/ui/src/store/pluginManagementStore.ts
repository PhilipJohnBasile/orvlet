import { reviewPluginMutation, type PluginContentReviewer } from "./pluginManagementContentReview.js";
import { create } from "zustand";
import type {
  OrvletAvailablePluginSummary,
  OrvletInstalledPluginSummary,
  OrvletPluginDiagnostic,
  OrvletPluginInfo,
  OrvletPluginMarketplaceSummary,
  OrvletPluginScope,
  OrvletPluginsDescribeResult,
} from "@orvlet/shared";
import type { IPluginManagementService } from "@orvlet/services";
import { logger } from "@/logger.js";
import {
  loadInto,
  restoreDefaultMarketplacesOperation,
  runWorkspaceOperation,
} from "@/store/pluginManagementStoreLoading.js";
import { setPluginEnabledOptimistically } from "@/store/pluginManagementStoreEnabled.js";

// Request cache for the marketplace detail component list: record loading/data/error by pluginId to avoid repeated requests and switches.
export interface PluginDescribeEntry {
  status: "loading" | "loaded" | "error";
  data?: OrvletPluginsDescribeResult;
  error?: string;
}

// Set the data source for the "Plugin Management" page: the service is provided by IPluginManagementService from orvlet-cli (list + enable/disable).
// The UI no longer touches IOrvletAgentService; consumption of the legacy plugins/* contract is centralized in the service implementation.
// and no longer depends on the retired marketplace pluginStore; build a simplified store.
export interface PluginManagementState {
  workspacePath: string | null;
  workspaceIdentity: string | null;
  configScope: OrvletPluginScope | null;
  plugins: OrvletPluginInfo[];
  marketplaces: OrvletPluginMarketplaceSummary[];
  /** Whether the most recent overview succeeded; false means the source is unknown and cannot indicate an isolated state. */
  marketplaceAvailabilityKnown: boolean;
  availablePlugins: OrvletAvailablePluginSummary[];
  installedPlugins: OrvletInstalledPluginSummary[];
  restorableBuiltins: OrvletAvailablePluginSummary[];
  diagnostics: OrvletPluginDiagnostic[];
  loading: boolean;
  error: string | null;
  /**
   * Plugin for the last failed operation: for operations with a pluginId (such as setEnabled), write
   * the id on failure; for operations with no plugin target (marketplace add/update/validate, list load, refresh), write null.
   * Consumers should treat only errors where "the target is themselves" as their own, to avoid the shared
   * error field making unrelated failures look like their own errors.
   */
  lastFailedPluginId: string | null;
  togglingPluginId: string | null;
  operationId: string | null;
  operationVersion: number;
  describeCache: Record<string, PluginDescribeEntry>;
  initialize: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    configScope?: OrvletPluginScope;
    pluginService: IPluginManagementService;
  }) => Promise<void>;
  refresh: (pluginService: IPluginManagementService) => Promise<void>;
  addMarketplace: (source: string, pluginService: IPluginManagementService) => Promise<boolean>;
  updateMarketplace: (
    marketplace: string | null,
    pluginService: IPluginManagementService,
  ) => Promise<boolean>;
  removeMarketplace: (
    marketplace: string,
    pluginService: IPluginManagementService,
  ) => Promise<void>;
  /** Registers the missing default marketplaces (no request); resolves with how many were restored, null on failure. */
  restoreDefaultMarketplaces: (pluginService: IPluginManagementService) => Promise<number | null>;
  installPlugin: (
    pluginName: string,
    marketplace: string,
    pluginService: IPluginManagementService,
    scope?: OrvletPluginScope,
    review?: PluginContentReviewer,
  ) => Promise<void>;
  uninstallPlugin: (
    pluginId: string,
    pluginService: IPluginManagementService,
    removeCache?: boolean,
  ) => Promise<void>;
  updatePlugin: (pluginId: string, pluginService: IPluginManagementService, review?: PluginContentReviewer) => Promise<void>;
  restoreBuiltin: (pluginId: string, pluginService: IPluginManagementService, review?: PluginContentReviewer) => Promise<void>;
  configurePlugin: (
    pluginId: string,
    options: Record<string, string | number | boolean>,
    pluginService: IPluginManagementService,
    scope?: OrvletPluginScope,
    clearOptionKeys?: string[],
  ) => Promise<boolean>;
  resetPluginConfig: (
    pluginId: string,
    pluginService: IPluginManagementService,
    scope?: OrvletPluginScope,
  ) => Promise<boolean>;
  validateSource: (source: string, pluginService: IPluginManagementService) => Promise<void>;
  setEnabled: (
    pluginId: string,
    enabled: boolean,
    pluginService: IPluginManagementService,
    scope?: OrvletPluginScope,
  ) => Promise<boolean>;
  // List of components for rendering the plugins (name + description); force a cache recheck.
  describePlugin: (
    pluginId: string,
    pluginName: string,
    marketplace: string,
    pluginService: IPluginManagementService,
    force?: boolean,
  ) => Promise<void>;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function throwForErrorDiagnostic(diagnostics: OrvletPluginDiagnostic[]): void {
  const blockingDiagnostic = diagnostics.find((diagnostic) => diagnostic.severity === "error");
  if (blockingDiagnostic) {
    throw new Error(blockingDiagnostic.message);
  }
}

export const usePluginManagementStore = create<PluginManagementState>((set, get) => ({
  workspacePath: null,
  workspaceIdentity: null,
  configScope: null,
  plugins: [],
  marketplaces: [],
  marketplaceAvailabilityKnown: false,
  availablePlugins: [],
  installedPlugins: [],
  restorableBuiltins: [],
  diagnostics: [],
  loading: false,
  error: null,
  lastFailedPluginId: null,
  togglingPluginId: null,
  operationId: null,
  operationVersion: 0,
  describeCache: {},

  async initialize({ workspacePath, workspaceIdentity, configScope, pluginService }) {
    const normalizedIdentity = workspaceIdentity?.trim() || null;
    const normalizedConfigScope = configScope ?? null;
    const current = get();
    const contextChanged =
      current.workspacePath !== workspacePath ||
      current.workspaceIdentity !== normalizedIdentity ||
      current.configScope !== normalizedConfigScope;
    const hasCache =
      current.plugins.length > 0 &&
      current.workspacePath === workspacePath &&
      current.workspaceIdentity === normalizedIdentity &&
      current.configScope === normalizedConfigScope;
    set({
      workspacePath,
      workspaceIdentity: normalizedIdentity,
      configScope: normalizedConfigScope,
      // Update and save the list with background caching, avoiding flashes when switching workspaces; show blocking loading when there is no cache.
      loading: !hasCache,
      marketplaceAvailabilityKnown: hasCache ? current.marketplaceAvailabilityKnown : false,
      error: null,
      lastFailedPluginId: null,
      // After saving the configuration, overview updates may not be finished, and the user has switched to another level of the configuration view;
      // The old layer's operationId cannot keep ignoring the new layer's input controls. The old operation is prevented by an end version number
      // so it does not erroneously clean up the same-named operation that the new layer starts later.
      ...(contextChanged ? { operationId: null } : {}),
    });
    await loadInto(set, get, {
      workspacePath,
      workspaceIdentity: normalizedIdentity,
      configScope: normalizedConfigScope,
      pluginService,
    });
  },

  async refresh(pluginService) {
    const { workspacePath, workspaceIdentity, configScope } = get();
    if (!workspacePath) {
      return;
    }
    set({ error: null, lastFailedPluginId: null });
    await loadInto(set, get, {
      workspacePath,
      workspaceIdentity,
      configScope,
      pluginService,
    });
  },

  async addMarketplace(source, pluginService) {
    return runWorkspaceOperation(
      set,
      get,
      pluginService,
      `marketplace:add:${source}`,
      async (workspace) => {
        await pluginService.addPluginMarketplace({
          ...workspace,
          source,
        });
      },
    );
  },

  async updateMarketplace(marketplace, pluginService) {
    let refreshError: string | null = null;
    const succeeded = await runWorkspaceOperation(
      set,
      get,
      pluginService,
      `marketplace:update:${marketplace ?? "__all__"}`,
      async (workspace) => {
        const result = await pluginService.updatePluginMarketplace({
          ...workspace,
          ...(marketplace ? { marketplace } : {}),
        });
        // Updates allow some success, so it is still necessary to reload overview The source of success; but only warn
        // and return true, Table and Phone Web You will have the old short recording errors to success. first remember the errors reload Then write again
        // shared store The errors are visible, while returning false, All entrances get a consistent part failure literature.
        const blockingDiagnostic = result.diagnostics?.find(
          (diagnostic) => diagnostic.severity === "error",
        );
        if (blockingDiagnostic) {
          refreshError = blockingDiagnostic.message;
          logger.warn("[plugins] marketplace refresh partially failed", {
            diagnostics: result.diagnostics,
          });
        }
      },
    );
    if (succeeded && refreshError) {
      // The list updates fail without any plugins target, assigned to empty (not referring to any plugins).
      set({ error: refreshError, lastFailedPluginId: null });
      return false;
    }
    return succeeded;
  },

  async removeMarketplace(marketplace, pluginService) {
    await runWorkspaceOperation(
      set,
      get,
      pluginService,
      `marketplace:remove:${marketplace}`,
      async (workspace) => {
        await pluginService.removePluginMarketplace({
          ...workspace,
          marketplace,
        });
      },
    );
  },

  restoreDefaultMarketplaces: (pluginService) =>
    restoreDefaultMarketplacesOperation(set, get, pluginService),

  async installPlugin(pluginName, marketplace, pluginService, scope = "user", review) {
    await runWorkspaceOperation(
      set,
      get,
      pluginService,
      `plugin:install:${pluginName}@${marketplace}`,
      async (workspace) => {
        const contentReviewId = await reviewPluginMutation({ get, review, prepare: () => pluginService.installPlugin({ ...workspace, pluginName, marketplace, scope, reviewContent: true }) });
        if (contentReviewId === null) return;
        const result = await pluginService.installPlugin({
          ...(contentReviewId ? { contentReviewId } : {}),
          ...workspace,
          pluginName,
          marketplace,
          scope,
        });
        // CLI To maintain structured diagnosis, installation failure will return to success RPC envelope,
        // and put the actual mistakes in diagnostics. previous UI After ignoring the return value, continuing to update, it looks like a button has no response,
        // There are no errors and re-test entrance; here will be error diagnostic Combined to already operation the wrongness.
        throwForErrorDiagnostic(result.diagnostics);
      },
    );
  },

  async uninstallPlugin(pluginId, pluginService, removeCache = true) {
    await runWorkspaceOperation(
      set,
      get,
      pluginService,
      `plugin:uninstall:${pluginId}`,
      async (workspace) => {
        await pluginService.uninstallPlugin({
          ...workspace,
          pluginId,
          removeCache,
        });
      },
    );
  },

  async updatePlugin(pluginId, pluginService, review) {
    await runWorkspaceOperation(
      set,
      get,
      pluginService,
      `plugin:update:${pluginId}`,
      async (workspace) => {
        const contentReviewId = await reviewPluginMutation({ get, review, prepare: () => pluginService.updatePlugin({ ...workspace, pluginId, reviewContent: true }) });
        if (contentReviewId === null) return;
        const result = await pluginService.updatePlugin({ ...workspace, pluginId, ...(contentReviewId ? { contentReviewId } : {}) });
        // update and install Sharing the same diagnostic failure contract runWorkspaceOperation not after
        // covered at present overview, The old version and update badge It will always be kept until users re-test success.
        throwForErrorDiagnostic(result.diagnostics);
      },
    );
  },

  async restoreBuiltin(pluginId, pluginService, review) {
    await runWorkspaceOperation(
      set,
      get,
      pluginService,
      `plugin:restore:${pluginId}`,
      async (workspace) => {
        const contentReviewId = await reviewPluginMutation({ get, review, prepare: () =>
          pluginService.restoreBuiltinPlugin({ ...workspace, pluginId, reviewContent: true }) });
        if (contentReviewId === null) return;
        const result = await pluginService.restoreBuiltinPlugin({
          ...workspace,
          pluginId,
          ...(contentReviewId ? { contentReviewId } : {}),
        });
        throwForErrorDiagnostic(result.diagnostics);
      },
    );
  },

  async configurePlugin(pluginId, options, pluginService, scope = "user", clearOptionKeys = []) {
    return await runWorkspaceOperation(
      set,
      get,
      pluginService,
      `plugin:configure:${pluginId}`,
      async (workspace) => {
        await pluginService.configurePlugin({
          ...workspace,
          pluginId,
          options,
          scope,
          ...(clearOptionKeys.length > 0 ? { clearOptionKeys } : {}),
        });
      },
    );
  },

  async resetPluginConfig(pluginId, pluginService, scope = "workspace") {
    return await runWorkspaceOperation(
      set,
      get,
      pluginService,
      `plugin:reset-config:${pluginId}`,
      async (workspace) => {
        await pluginService.resetPluginConfig({
          ...workspace,
          pluginId,
          scope,
        });
      },
    );
  },

  async validateSource(source, pluginService) {
    const { workspacePath, workspaceIdentity } = get();
    if (!workspacePath) return;
    set({ operationId: `marketplace:validate:${source}`, error: null });
    try {
      const result = await pluginService.validatePlugin({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        source,
      });
      set({ diagnostics: result.diagnostics });
    } catch (error) {
      logger.error("[plugins] validate source failed", { source, error: toMessage(error) });
      set({ error: toMessage(error), lastFailedPluginId: null });
    } finally {
      set({ operationId: null });
    }
  },

  async setEnabled(pluginId, enabled, pluginService, scope = "user") {
    return setPluginEnabledOptimistically(set, get, pluginId, enabled, pluginService, scope);
  },

  async describePlugin(pluginId, pluginName, marketplace, pluginService, force = false) {
    const { workspacePath, workspaceIdentity, describeCache } = get();
    if (!workspacePath) return;
    const cached = describeCache[pluginId];
    // cache in the time of being charged or being charged, not repeated requests; force time forced re-examination.
    if (!force && cached && cached.status !== "error") return;
    set({
      describeCache: { ...get().describeCache, [pluginId]: { status: "loading" } },
    });
    try {
      const data = await pluginService.describePlugin({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        marketplace,
        pluginName,
      });
      const blockingDiagnostic = data.diagnostics?.find(
        (diagnostic) => diagnostic.severity === "error",
      );
      if (data.components.length === 0 && blockingDiagnostic) {
        // CLI of describe Use of non-resolution sources diagnostics Backpacking instead of RPC reject.
        // previous UI Take the bag back to cache as loaded, Details only show empty and no re-test entrance; there will be no components
        // error diagnostic The display can be restored to error, while keeping the normal part successfully packed back.
        set({
          describeCache: {
            ...get().describeCache,
            [pluginId]: { status: "error", error: blockingDiagnostic.message },
          },
        });
        return;
      }
      set({
        describeCache: {
          ...get().describeCache,
          [pluginId]: { status: "loaded", data },
        },
      });
    } catch (error) {
      logger.error("[plugins] describe failed", {
        pluginId,
        marketplace,
        error: toMessage(error),
      });
      set({
        describeCache: {
          ...get().describeCache,
          [pluginId]: { status: "error", error: toMessage(error) },
        },
      });
    }
  },
}));
