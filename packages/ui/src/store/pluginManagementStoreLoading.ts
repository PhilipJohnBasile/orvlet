import type { IPluginManagementService } from "@orvlet/services";
import type { OrvletPluginScope } from "@orvlet/shared";
import { logger } from "@/logger.js";
import { notifyPluginSurfacesChanged } from "@/plugin-surfaces/pluginSurfaceLifecycle.js";
import type { PluginManagementState } from "@/store/pluginManagementStore.js";

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildWorkspaceKey(workspacePath: string, workspaceIdentity: string | null): string {
  return workspaceIdentity?.trim() || workspacePath;
}

const inFlightLoads = new Map<string, Promise<void>>();

export async function runWorkspaceOperation(
  set: (partial: Partial<PluginManagementState>) => void,
  get: () => PluginManagementState,
  pluginService: IPluginManagementService,
  operationId: string,
  operation: (workspace: { workspacePath: string; workspaceIdentity?: string }) => Promise<void>,
): Promise<boolean> {
  const { workspacePath, workspaceIdentity, configScope } = get();
  if (!workspacePath) return false;
  const operationVersion = get().operationVersion + 1;
  set({ operationId, operationVersion, error: null, lastFailedPluginId: null });
  const isCurrentContext = (): boolean => {
    const current = get();
    return (
      current.workspacePath === workspacePath &&
      current.workspaceIdentity === workspaceIdentity &&
      current.configScope === configScope
    );
  };
  const ownsVisibleOperation = (): boolean =>
    isCurrentContext() &&
    get().operationId === operationId &&
    get().operationVersion === operationVersion;
  try {
    await operation({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    });
    // Open plugin panels and the surface listing re-check the Host (specs/plugin-surfaces.md, "Lifecycle").
    notifyPluginSurfacesChanged();
    // operationId Just shared UI Automatic update may cover it before the current operation is completed,
    // However, it is not possible to add the already successfully broken/Installation operations report failure, otherwise the calling party will keep the bullet window.
    if (!isCurrentContext()) return false;
    await loadInto(set, get, {
      workspacePath,
      workspaceIdentity,
      configScope,
      pluginService,
      forceFresh: true,
    });
    return isCurrentContext();
  } catch (error) {
    // marketplace add/update General operations fail: No plug-in targets, assigned to empty.
    logger.error("[plugins] operation failed", { operationId, error: toMessage(error) });
    // Old operations cannot cover the error of new operations in the same configuration layer; only remaining visible operationId write back only for that operation.
    if (ownsVisibleOperation()) {
      set({ error: toMessage(error), lastFailedPluginId: null });
    }
    return false;
  } finally {
    // Avoid old operations from deleting the postoperations at the end.
    // Scope/workspace The current post may have changed, no longer used isCurrentContext to judge;
    // Only operationId It remains the part of this operation that has been completed, and it should be deleted. otherwise the user will User
    // Configuration is stored, upgrade is not finished Workspace, The new configuration view will always be locked into a read-only.
    if (get().operationId === operationId && get().operationVersion === operationVersion) {
      set({ operationId: null });
    }
  }
}

/** Registers the missing default marketplaces (no request); resolves with how many were restored, null on failure. */
export async function restoreDefaultMarketplacesOperation(
  set: (partial: Partial<PluginManagementState>) => void,
  get: () => PluginManagementState,
  pluginService: IPluginManagementService,
): Promise<number | null> {
  let restored = 0;
  const succeeded = await runWorkspaceOperation(
    set,
    get,
    pluginService,
    "marketplace:restoreDefaults",
    async (workspace) => {
      const result = await pluginService.restoreDefaultPluginMarketplaces(workspace);
      restored = result.restored?.length ?? 0;
    },
  );
  return succeeded ? restored : null;
}

export async function loadInto(
  set: (partial: Partial<PluginManagementState>) => void,
  get: () => PluginManagementState,
  params: {
    workspacePath: string;
    workspaceIdentity: string | null;
    configScope: OrvletPluginScope | null;
    pluginService: IPluginManagementService;
    forceFresh?: boolean;
  },
): Promise<void> {
  const workspaceKey = buildWorkspaceKey(params.workspacePath, params.workspaceIdentity);
  const operationVersion = get().operationVersion;
  const loadKey = `${workspaceKey}\u0000${params.configScope ?? "effective"}\u0000${operationVersion}`;
  const existing = inFlightLoads.get(loadKey);
  if (existing && !params.forceFresh) {
    logger.debug("[plugins] join in-flight list", {
      configScope: params.configScope,
      workspaceKey,
    });
    await existing;
    return;
  }
  // Register ownership before invoking a service: implementations can throw synchronously.
  const loadTask: Promise<void> = Promise.resolve().then(() =>
    runLoadInto(set, get, {
      ...params,
      workspaceKey,
      operationVersion,
      isLatestLoad: () => inFlightLoads.get(loadKey) === loadTask,
    }),
  );
  inFlightLoads.set(loadKey, loadTask);
  try {
    await loadTask;
  } finally {
    if (inFlightLoads.get(loadKey) === loadTask) {
      inFlightLoads.delete(loadKey);
    }
  }
}

async function runLoadInto(
  set: (partial: Partial<PluginManagementState>) => void,
  get: () => PluginManagementState,
  params: {
    workspacePath: string;
    workspaceIdentity: string | null;
    configScope: OrvletPluginScope | null;
    workspaceKey: string;
    operationVersion: number;
    isLatestLoad: () => boolean;
    pluginService: IPluginManagementService;
  },
): Promise<void> {
  const setIfCurrent = (partial: Partial<PluginManagementState>): void => {
    const current = get();
    if (
      current.workspacePath !== params.workspacePath ||
      current.workspaceIdentity !== params.workspaceIdentity ||
      current.configScope !== params.configScope ||
      current.operationVersion !== params.operationVersion ||
      !params.isLatestLoad()
    ) {
      return;
    }
    set(partial);
  };
  try {
    // React StrictMode, settings service When referring to update or quickly switching the settings page,
    // the same workspace It will trigger initialize. Every time it is independent plugins/list If that,
    // agent already stale These requests will generate multiple 30s timeout. by workspaceKey Recycled in-flight
    // requested and still in the same workspace It is only time to rewrite the results, to avoid expiration response covering the current settings page.
    const [listResult, overviewResult] = await Promise.all([
      params.pluginService.listPlugins({
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        ...(params.configScope ? { configScope: params.configScope } : {}),
      }),
      params.pluginService.getPluginsOverview({
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        ...(params.configScope ? { configScope: params.configScope } : {}),
      }),
    ]);
    const diagnostics = [...listResult.diagnostics, ...overviewResult.diagnostics];
    setIfCurrent({
      plugins: listResult.plugins,
      marketplaces: overviewResult.marketplaces,
      marketplaceAvailabilityKnown: true,
      availablePlugins: overviewResult.availablePlugins,
      installedPlugins: overviewResult.installedPlugins,
      restorableBuiltins: overviewResult.restorableBuiltins,
      diagnostics,
      loading: false,
    });
  } catch (error) {
    logger.error("[plugins] overview/list failed", {
      workspacePath: params.workspacePath,
      workspaceKey: params.workspaceKey,
      lastFailedPluginId: null,
      error: error instanceof Error ? error.message : String(error),
    });
    try {
      const result = await params.pluginService.listPlugins({
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        ...(params.configScope ? { configScope: params.configScope } : {}),
      });
      setIfCurrent({
        plugins: result.plugins,
        marketplaces: [],
        // overview The failure time space group means “source status is unknown” rather than “all sources have been deleted”.
        // Keep the boundary and avoid it list fallback Returned official/cache Plugins were misunderstood as isolated installations.
        marketplaceAvailabilityKnown: false,
        availablePlugins: [],
        installedPlugins: [],
        restorableBuiltins: [],
        diagnostics: result.diagnostics,
        loading: false,
      });
      return;
    } catch (listError) {
      logger.error("[plugins] list fallback failed", {
        workspacePath: params.workspacePath,
        workspaceKey: params.workspaceKey,
        lastFailedPluginId: null,
        error: listError instanceof Error ? listError.message : String(listError),
      });
      setIfCurrent({
        loading: false,
        marketplaceAvailabilityKnown: false,
        lastFailedPluginId: null,
        error: listError instanceof Error ? listError.message : String(listError),
      });
    }
  }
}
