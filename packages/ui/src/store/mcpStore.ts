/* eslint-disable max-lines -- MCP store centralizes maintenance configuration loading, persistence, state refresh, and active-time state merges, and is split up to improve cross-state synchronization. */
/**
 * MCP (Model Context Protocol) UI State Store
 */
import { create } from "zustand";
import type {
  SaveCliMcpToUserDirectoryRequest,
  OrvletAgentMcpServer,
  CliMcpSource,
  McpConfig,
  McpScope,
  McpServerConfig,
  McpServerStatus,
  McpSource,
  NativeMcpServerRecord,
  OrvletMcpListMode,
  OrvletMcpServerStatusSnapshot,
  OrvletMcpServer,
} from "@orvlet/shared";
import { convertToOrvletAgentMcpServer } from "@orvlet/shared";
import { logger } from "@/logger.js";
import {
  fetchNativeMcpServers,
  migrateLegacyCommonMcpFromDesktop,
  persistCliMcpToUserDirectory,
  type McpDirectoryService,
  type McpPlatformService,
  type MigrateLegacyResult,
} from "@/store/mcpStoreDesktop.js";
import {
  importLegacyCommonServersToOrvletAgent,
  migrateStoredCommonMcpToOrvletAgent,
} from "@/store/mcpStoreMigration.js";
import {
  buildServerList,
  DEFAULT_MCP_CONFIG,
  getServerPriority,
  loadPersistedConfig,
  makeServerId,
  MCP_DELETED_PRELOAD_KEY,
  safeReadJson,
  safeWriteJson,
} from "@/store/mcpStoreHelpers.js";
import { isRemoteWorkspaceDisconnectedError } from "@/lib/remoteWorkspaceServiceError.js";
import { mergeMcpServerStatusSnapshots } from "@/store/mcpStoreStatusList.js";

let mcpPlatformService: McpPlatformService | null = null;
let mcpDirectoryService: McpDirectoryService | null = null;

export function setMcpStorePlatform(platform: McpPlatformService | null): void {
  mcpPlatformService = platform;
}

export function setMcpStoreDirectoryService(service: McpDirectoryService | null): void {
  mcpDirectoryService = service;
}

interface UpdateServerStatusOptions {
  invalidateStatusListRequests?: boolean;
}

interface McpStoreState {
  config: McpConfig;
  nativeServers: NativeMcpServerRecord[];
  servers: OrvletMcpServer[];
  statusSnapshots: Record<string, OrvletMcpServerStatusSnapshot>;
  currentProjectPath: string;
  currentWorkspaceIdentity?: string;
  enabledStates: Record<string, boolean>;
  deletedPreloadMcpServers: Set<string>;
  isConfigLoaded: boolean;
  currentSessionId: string | null;
  loadConfig: () => void;
  loadMcpFromUserDirectory: (
    directoryService?: McpDirectoryService | null,
    workspaceIdentity?: string,
  ) => Promise<boolean>;
  ensureLoadedForWorkspace: (
    workspacePath?: string,
    directoryService?: McpDirectoryService | null,
    workspaceIdentity?: string,
  ) => Promise<boolean>;
  saveConfig: () => void;
  addMcpServer: (name: string, config: McpServerConfig) => Promise<void>;
  updateMcpServer: (name: string, config: McpServerConfig) => Promise<void>;
  deleteMcpServer: (name: string) => Promise<void>;
  addScopedMcpServer: (
    source: McpSource,
    name: string,
    config: McpServerConfig,
    projectPath?: string,
  ) => Promise<void>;
  updateScopedMcpServer: (
    source: McpSource,
    name: string,
    config: McpServerConfig,
    projectPath?: string,
  ) => Promise<void>;
  deleteScopedMcpServer: (source: McpSource, name: string, projectPath?: string) => Promise<void>;
  addOrvletAgentMcpServer: (name: string, config: McpServerConfig, projectPath?: string) => Promise<void>;
  updateOrvletAgentMcpServer: (name: string, config: McpServerConfig, projectPath?: string) => Promise<void>;
  deleteOrvletAgentMcpServer: (name: string, projectPath?: string) => Promise<void>;
  toggleServer: (id: string, enabled: boolean) => Promise<void>;
  updateServerStatus: (
    id: string,
    status: McpServerStatus,
    error?: string,
    options?: UpdateServerStatusOptions,
  ) => void;
  beginServerStatusListRefresh: (mode?: OrvletMcpListMode) => number;
  markServerStatusListRefreshFailed: (
    error: string,
    requestEpoch: number,
    mode?: OrvletMcpListMode,
  ) => void;
  mergeServerStatusSnapshots: (
    statuses: Record<string, OrvletMcpServerStatusSnapshot>,
    requestEpoch: number,
    mode?: "connect" | "status",
  ) => void;
  getServer: (id: string) => OrvletMcpServer | undefined;
  setCurrentProjectPath: (
    path: string,
    workspaceIdentity?: string,
    directoryService?: McpDirectoryService | null,
  ) => void;
  getEnabledMcpServersForOrvlet: (provider: string) => OrvletAgentMcpServer[];
  checkAllServerStatus: (
    tester: (config: McpServerConfig) => Promise<{ success: boolean; error?: string }>,
  ) => Promise<void>;
  mergePreloadedMcpServers: (preloaded: Record<string, McpServerConfig>) => Promise<void>;
  deletePreloadedMcpServer: (source: McpSource, name: string) => Promise<void>;
  setCurrentSessionId: (sessionId: string | null) => void;
  migrateLegacyCommonMcp: () => Promise<MigrateLegacyResult>;
}

export const useMcpStore = create<McpStoreState>((set, get) => {
  let loadMcpPromise: Promise<boolean> | null = null;
  let loadMcpWorkspaceKey: string | null = null;
  const statusListEpochs: Record<OrvletMcpListMode, number> = {
    connect: 0,
    status: 0,
  };

  function invalidateStatusListRequests(): void {
    statusListEpochs.connect += 1;
    statusListEpochs.status += 1;
  }

  function resolveMcpDirectoryService(
    directoryService?: McpDirectoryService | null,
    workspaceIdentity?: string | null,
  ): McpDirectoryService | null {
    const effectiveWorkspaceIdentity = workspaceIdentity ?? get().currentWorkspaceIdentity;
    if (!effectiveWorkspaceIdentity?.trim()) {
      // Local workspace still has to go through the desktop platform's old shared MCP route.
      // For user-level Orvlet Agent MCP migration; directory services only cover the remote workspace route.
      return null;
    }
    return directoryService ?? mcpDirectoryService;
  }

  function commitState(partial: {
    config?: McpConfig;
    nativeServers?: NativeMcpServerRecord[];
    enabledStates?: Record<string, boolean>;
  }): Partial<McpStoreState> {
    const state = get();
    const nextConfig = partial.config ?? state.config;
    const nextNativeServers = partial.nativeServers ?? state.nativeServers;
    const nextEnabledStates = partial.enabledStates ?? state.enabledStates;
    return {
      config: nextConfig,
      nativeServers: nextNativeServers,
      enabledStates: nextEnabledStates,
      servers: buildServerList(
        nextConfig,
        nextNativeServers,
        nextEnabledStates,
        state.deletedPreloadMcpServers,
        state.servers,
      ),
    };
  }

  function updateNativeServer(
    source: CliMcpSource,
    name: string,
    config: McpServerConfig,
    projectPath?: string,
  ) {
    const nativeServers = get().nativeServers.slice();
    const targetIndex = nativeServers.findIndex(
      (server) =>
        server.source === source && server.name === name && server.projectPath === projectPath,
    );
    if (targetIndex >= 0) {
      const existing = nativeServers[targetIndex];
      if (!existing) {
        return;
      }
      nativeServers[targetIndex] = {
        ...existing,
        config,
        enabled: config.enabled !== false && config.enable !== false,
      };
    } else {
      // Add new server records
      const scope: McpScope = projectPath ? "workspace" : "user";
      nativeServers.push({
        source,
        scope,
        name,
        config,
        enabled: config.enabled !== false && config.enable !== false,
        projectPath,
      });
    }
    const record = nativeServers.find((server) => server.source === source && server.name === name && server.projectPath === projectPath);
    const id = makeServerId(source, name, projectPath, record?.location?.source);
    set(commitState({ nativeServers, enabledStates: { ...get().enabledStates, [id]: config.enabled !== false && config.enable !== false } }));
  }

  let mutationInFlight = false;
  async function persistChange(
    payload: SaveCliMcpToUserDirectoryRequest,
    publish: () => void,
  ): Promise<void> {
    if (mutationInFlight) throw new Error("Another MCP change is being saved. Wait for it to finish.");
    const before = get();
    const workspaceKey = before.currentWorkspaceIdentity?.trim() || before.currentProjectPath;
    const platform = mcpPlatformService;
    const directory = resolveMcpDirectoryService();
    if (before.currentWorkspaceIdentity?.trim() && !directory)
      throw new Error("The remote MCP configuration service is unavailable.");
    mutationInFlight = true;
    invalidateStatusListRequests();
    try {
      const persisted = await persistCliMcpToUserDirectory(platform, payload, directory);
      if (!persisted) throw new Error("MCP configuration cannot be saved in this window.");
      const now = get();
      if ((now.currentWorkspaceIdentity?.trim() || now.currentProjectPath) !== workspaceKey
        || resolveMcpDirectoryService() !== directory || mcpPlatformService !== platform)
        throw new Error("The change was saved to the previous workspace. Refresh its MCP settings to view it.");
      publish();
    } finally { mutationInFlight = false; }
  }

  return {
    config: { ...DEFAULT_MCP_CONFIG },
    nativeServers: [],
    servers: [],
    statusSnapshots: {},
    currentProjectPath: "",
    currentWorkspaceIdentity: undefined,
    enabledStates: {},
    deletedPreloadMcpServers: new Set(),
    isConfigLoaded: false,
    currentSessionId: null,

    loadConfig: () => {
      const config = loadPersistedConfig();
      // MCP Opening has been moved ~/.orvlet/cli/config.json, No more to read the old localStorage,
      // Otherwise the old local switch will cover the new Orvlet Agent Configuration of sources.
      const enabledStates: Record<string, boolean> = {};
      const deletedPreload = new Set<string>(safeReadJson<string[]>(MCP_DELETED_PRELOAD_KEY, []));
      const servers = buildServerList(config, [], enabledStates, deletedPreload, []);
      set({
        config,
        nativeServers: [],
        enabledStates,
        deletedPreloadMcpServers: deletedPreload,
        servers,
        statusSnapshots: {},
        isConfigLoaded: true,
      });
    },

    loadMcpFromUserDirectory: async (directoryService, workspaceIdentity) => {
      if (typeof window === "undefined") {
        return false;
      }

      const requestWorkspacePath = get().currentProjectPath || undefined;
      const requestWorkspaceIdentity = workspaceIdentity ?? get().currentWorkspaceIdentity;
      const requestWorkspaceKey = requestWorkspaceIdentity?.trim() || requestWorkspacePath || "";
      if (loadMcpPromise && loadMcpWorkspaceKey === requestWorkspaceKey) {
        return await loadMcpPromise;
      }
      if (loadMcpPromise) {
        await loadMcpPromise;
      }

      const latestWorkspacePath = get().currentProjectPath || undefined;
      const latestWorkspaceIdentity = get().currentWorkspaceIdentity;
      const latestWorkspaceKey = latestWorkspaceIdentity?.trim() || latestWorkspacePath || "";
      if (latestWorkspaceKey !== requestWorkspaceKey) {
        // The call is waiting for the next round load The time was from B Cut to C; B Called holding remote
        // directoryService Not to continue reading C, given to C Started by yourself ensure/load Call to process.
        return false;
      }
      // Waiting for one workspace load During the period may be switched again; the directory service must be as expected after
      // The latest identity Re-election, not to take B of remote service Go to read C The path.
      const activeDirectoryService = resolveMcpDirectoryService(
        directoryService,
        latestWorkspaceIdentity,
      );
      if (loadMcpPromise && loadMcpWorkspaceKey === latestWorkspaceKey) {
        return await loadMcpPromise;
      }

      loadMcpWorkspaceKey = latestWorkspaceKey;
      loadMcpPromise = (async () => {
        try {
          logger.info(
            `[mcpStore] loadMcpFromUserDirectory workspace=${latestWorkspacePath ?? "<none>"} identity=${latestWorkspaceIdentity ?? "<none>"}`,
          );
          let servers = await fetchNativeMcpServers(
            mcpPlatformService,
            { workspacePath: latestWorkspacePath },
            activeDirectoryService,
          );
          if (!activeDirectoryService) {
            servers = await migrateStoredCommonMcpToOrvletAgent(
              mcpPlatformService,
              servers,
              latestWorkspacePath,
            );
          }
          const currentState = get();
          const currentWorkspaceKey =
            currentState.currentWorkspaceIdentity?.trim() || currentState.currentProjectPath;
          if (currentWorkspaceKey !== latestWorkspaceKey) {
            // workspace A The extra directory read may be later than switched to B Only to return;
            // The old results include env/header/OAuth secret, Not to be shared store After being B of Agent of consumption.
            return false;
          }
          set(commitState({ nativeServers: servers }));
          return true;
        } catch (e) {
          // Reading failure is not “configured as empty”; the caller must keep workspace not-ready,
          // Otherwise it will be clearly empty mcpServers and trigger replace, Closing is still working MCP.
          // remote session attachment Before the bonding only get the break-link agent; this is the initial time order, not
          // MCP Simply filter the accurate error code to avoid swallowing the real directory or RPC and failure.
          if (!isRemoteWorkspaceDisconnectedError(e)) {
            logger.warn("[mcpStore] loadMcpFromUserDirectory failed", String(e));
          }
          return false;
        } finally {
          loadMcpPromise = null;
          loadMcpWorkspaceKey = null;
        }
      })();

      return await loadMcpPromise;
    },

    ensureLoadedForWorkspace: async (workspacePath, directoryService, workspaceIdentity) => {
      if (!get().isConfigLoaded) {
        get().loadConfig();
      }

      const normalizedWorkspacePath = workspacePath ?? "";
      const normalizedWorkspaceIdentity = workspaceIdentity?.trim() || undefined;
      if (
        normalizedWorkspacePath !== get().currentProjectPath ||
        normalizedWorkspaceIdentity !== get().currentWorkspaceIdentity
      ) {
        get().setCurrentProjectPath(
          normalizedWorkspacePath,
          normalizedWorkspaceIdentity,
          directoryService,
        );
      }

      return await get().loadMcpFromUserDirectory(directoryService, normalizedWorkspaceIdentity);
    },

    saveConfig: () => {
      const { deletedPreloadMcpServers } = get();
      safeWriteJson(MCP_DELETED_PRELOAD_KEY, Array.from(deletedPreloadMcpServers));
    },

    addMcpServer: (name, config) => get().addOrvletAgentMcpServer(name, config),
    updateMcpServer: (name, config) => get().updateOrvletAgentMcpServer(name, config),
    deleteMcpServer: (name) => get().deleteOrvletAgentMcpServer(name),
    addScopedMcpServer: async (source, name, config, projectPath) => {
      const targetSource: CliMcpSource = source === "mcp" ? "orvletagentmcp" : source;
      await persistChange({ action: "upsert", source: targetSource, name, config, projectPath },
        () => updateNativeServer(targetSource, name, config, projectPath));
    },
    updateScopedMcpServer: async (source, name, config, projectPath) => {
      const targetSource: CliMcpSource = source === "mcp" ? "orvletagentmcp" : source;
      await persistChange({ action: "upsert", source: targetSource, name, config, projectPath },
        () => updateNativeServer(targetSource, name, config, projectPath));
    },
    deleteScopedMcpServer: async (source, name, projectPath) => {
      const targetSource: CliMcpSource = source === "mcp" ? "orvletagentmcp" : source;
      await persistChange({ action: "delete", source: targetSource, name, projectPath }, () => {
        set(commitState({ nativeServers: get().nativeServers.filter((server) =>
          !(server.source === targetSource && server.name === name && server.projectPath === projectPath)) }));
      });
    },
    addOrvletAgentMcpServer: (name, config, projectPath) =>
      get().addScopedMcpServer("orvletagentmcp", name, config, projectPath),
    updateOrvletAgentMcpServer: (name, config, projectPath) =>
      get().updateScopedMcpServer("orvletagentmcp", name, config, projectPath),
    deleteOrvletAgentMcpServer: (name, projectPath) =>
      get().deleteScopedMcpServer("orvletagentmcp", name, projectPath),

    toggleServer: async (id, enabled) => {
      const target = get().servers.find((server) => server.id === id);
      if (!target) throw new Error("This MCP server is no longer available. Refresh the list.");
      if (target.source === "mcp") throw new Error("Refresh this legacy MCP server before changing it.");
      await persistChange({ action: "set-enabled", source: target.source, name: target.name,
        enabled, projectPath: target.projectPath, location: target.location }, () => {
        set((state) => ({ enabledStates: { ...state.enabledStates, [id]: enabled },
          servers: state.servers.map((server) => server.id === id ? { ...server, enabled } : server) }));
      });
    },

    updateServerStatus: (id, status, error, options) => {
      if (options?.invalidateStatusListRequests !== false) {
        invalidateStatusListRequests();
      }
      set((state) => ({
        servers: state.servers.map((s) =>
          s.id === id
            ? {
                ...s,
                status,
                authorization: undefined,
                error,
                failureKind: status === "error" ? "connection_failed" : undefined,
                serverRequestId: undefined,
                toolCount: status === "connected" ? s.toolCount : undefined,
                changed: status === "error" ? s.changed : false,
                lastConnected: status === "connected" ? new Date() : s.lastConnected,
              }
            : s,
        ),
      }));
    },

    beginServerStatusListRefresh: (mode = "connect") => {
      statusListEpochs[mode] += 1;
      const requestEpoch = statusListEpochs[mode];
      if (mode === "status") {
        // OAuth 1s status-only Read-only fetch runtime snapshot; Can not be repeated
        // authorization/toolCount or other users that edit simultaneously MCP projected to connecting.
        return requestEpoch;
      }
      // agent Side of mcp/list We are waiting for all MCP the connection is completed until it is returned; if the plugins MCP still 30s in the supertime,
      // Modified timeoutMs The local list will stop for a long time unknown, It seems like no immediate review.
      set((state) => ({
        servers: state.servers.map((server) => {
          const enabled = state.enabledStates[server.id] ?? server.enabled;
          if (
            server.source !== "orvletagentmcp" ||
            !enabled ||
            (!server.changed && server.status !== "unknown")
          ) {
            return server;
          }
          return {
            ...server,
            status: "connecting",
            authorization: undefined,
            error: undefined,
            failureKind: undefined,
            serverRequestId: undefined,
            toolCount: undefined,
          };
        }),
      }));
      return requestEpoch;
    },

    markServerStatusListRefreshFailed: (error, requestEpoch, mode = "connect") => {
      if (requestEpoch !== statusListEpochs[mode] || mode === "status") {
        // OAuth Read-only best-effort status Request; temporary failure cannot be empty
        // authorization snapshot, You cannot be connected in the same list MCP The quantity is red.
        return;
      }
      set((state) => ({
        statusSnapshots: {},
        servers: state.servers.map((server) => {
          const enabled = state.enabledStates[server.id] ?? server.enabled;
          if (server.source !== "orvletagentmcp" || !enabled || server.status !== "connecting") {
            return server;
          }
          return {
            ...server,
            status: "error",
            authorization: undefined,
            error,
            failureKind: "status_unavailable",
            serverRequestId: undefined,
            toolCount: undefined,
          };
        }),
      }));
    },

    mergeServerStatusSnapshots: (statuses, requestEpoch, mode = "connect") => {
      if (requestEpoch !== statusListEpochs[mode]) {
        return;
      }
      set((state) => {
        const nextStatusSnapshots =
          mode === "status" ? { ...state.statusSnapshots, ...statuses } : statuses;
        return {
          statusSnapshots: nextStatusSnapshots,
          servers: mergeMcpServerStatusSnapshots(state.servers, nextStatusSnapshots, {
            // OAuth The Question status-only The response may only include pending The group.
            // Lack of items cannot be in full mcp/list To do so, otherwise the others MCP The mistake is agent not returned.
            markMissingConnectingAsError: mode !== "status",
          }),
        };
      });
    },

    getServer: (id) => get().servers.find((s) => s.id === id),

    setCurrentProjectPath: (path, workspaceIdentity, directoryService) => {
      invalidateStatusListRequests();
      const {
        config,
        currentProjectPath,
        currentWorkspaceIdentity,
        deletedPreloadMcpServers,
        enabledStates,
        isConfigLoaded,
        nativeServers,
        servers,
      } = get();
      const normalizedWorkspaceIdentity = workspaceIdentity?.trim() || undefined;
      const workspaceChanged =
        path !== currentProjectPath || normalizedWorkspaceIdentity !== currentWorkspaceIdentity;
      const nextNativeServers = workspaceChanged ? [] : nativeServers;
      set({
        currentProjectPath: path,
        currentWorkspaceIdentity: normalizedWorkspaceIdentity,
        nativeServers: nextNativeServers,
        statusSnapshots: {},
        servers: buildServerList(
          config,
          nextNativeServers,
          enabledStates,
          deletedPreloadMcpServers,
          workspaceChanged ? [] : servers,
        ),
      });
      if (isConfigLoaded && workspaceChanged) {
        // Change to distance workspace The post-configuration charging is disruptive; the waiting period must be empty first A of
        // user-level MCP, cannot take it env/header/OAuth clientSecret to stay B can be sent.
        void get().loadMcpFromUserDirectory(directoryService, normalizedWorkspaceIdentity);
      }
    },

    getEnabledMcpServersForOrvlet: (_provider) => {
      const { servers, enabledStates, currentProjectPath } = get();
      const candidates = new Map<string, OrvletMcpServer>();

      for (const server of servers) {
        const isEnabled = enabledStates[server.id] ?? server.enabled;
        if (!isEnabled) continue;
        if (server.source !== "orvletagentmcp") continue;
        if (server.scope === "workspace" && server.projectPath !== currentProjectPath) continue;

        const existing = candidates.get(server.name);
        if (!existing || getServerPriority(server) > getServerPriority(existing)) {
          candidates.set(server.name, server);
        }
      }

      const result: OrvletAgentMcpServer[] = [];
      for (const server of candidates.values()) {
        const orvletAgentServer = convertToOrvletAgentMcpServer(server.name, server.config);
        if (orvletAgentServer) result.push(orvletAgentServer);
      }
      return result;
    },

    checkAllServerStatus: async (tester) => {
      for (const server of get().servers) {
        const isEnabled = get().enabledStates[server.id] ?? server.enabled;
        if (!isEnabled || (!server.changed && server.status !== "unknown")) continue;

        get().updateServerStatus(server.id, "connecting");
        try {
          const result = await tester(server.config);
          get().updateServerStatus(
            server.id,
            result.success ? "connected" : "error",
            result.success ? undefined : (result.error ?? "Connection failed"),
          );
        } catch (e) {
          get().updateServerStatus(server.id, "error", String(e));
        }
      }
    },

    mergePreloadedMcpServers: async (preloaded) => {
      const source = "orvletagentmcp" as const;
      const owner = get().currentWorkspaceIdentity?.trim() || get().currentProjectPath;
      const directory = resolveMcpDirectoryService();
      for (const [name, config] of Object.entries(preloaded)) {
        const state = get();
        if ((state.currentWorkspaceIdentity?.trim() || state.currentProjectPath) !== owner || resolveMcpDirectoryService() !== directory)
          throw new Error("The workspace changed during MCP import. Review the remaining servers again.");
        if (state.deletedPreloadMcpServers.has(makeServerId(source, name)) || state.nativeServers.some(
          (server) => server.source === source && server.name === name && !server.projectPath)) continue;
        await get().addScopedMcpServer(source, name, config);
      }
    },

    deletePreloadedMcpServer: async (source, name) => {
      const targetSource: CliMcpSource = source === "mcp" ? "orvletagentmcp" : source;
      const key = makeServerId(targetSource, name);
      await persistChange({ action: "delete", source: targetSource, name }, () => {
      set((state) => {
        const nextDeleted = new Set(state.deletedPreloadMcpServers);
        nextDeleted.add(key);
        safeWriteJson(MCP_DELETED_PRELOAD_KEY, Array.from(nextDeleted));
        const nextNativeServers = state.nativeServers.filter(
          (server) =>
            !(server.source === targetSource && server.name === name && !server.projectPath),
        );
        return {
          deletedPreloadMcpServers: nextDeleted,
          nativeServers: nextNativeServers,
          servers: buildServerList(
            state.config,
            nextNativeServers,
            state.enabledStates,
            nextDeleted,
            state.servers,
          ),
        };
      });
      });
    },

    setCurrentSessionId: (sessionId) => set({ currentSessionId: sessionId }),

    migrateLegacyCommonMcp: async () => {
      const result = await migrateLegacyCommonMcpFromDesktop(mcpPlatformService);
      const latestWorkspacePath = get().currentProjectPath || undefined;
      const currentNativeServers =
        get().nativeServers.length > 0
          ? get().nativeServers
          : await fetchNativeMcpServers(mcpPlatformService, { workspacePath: latestWorkspacePath });
      const migration = await importLegacyCommonServersToOrvletAgent(
        mcpPlatformService,
        result.servers ?? {},
        currentNativeServers,
        result.sourcePath,
      );
      if (migration.changed) {
        const servers = await fetchNativeMcpServers(mcpPlatformService, {
          workspacePath: latestWorkspacePath,
        });
        set(commitState({ nativeServers: servers }));
      }
      return migration;
    },
  };
});
