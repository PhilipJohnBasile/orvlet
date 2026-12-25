/* eslint-disable max-lines -- The MCP settings page focuses on maintaining lists, plugin groupings, form entry and header mode switching; splitting it up would increase cross-state plumbing complexity. */
/**
 * MCP Settings Section
 *
 * Manages MCP server configuration in the settings page.
 * Supports the unified Orvlet Agent MCP source backed by settings directories.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  bundledMcpServerDraft,
  convertToOrvletAgentMcpServer,
  TID_MCP_OPEN_AUTHORIZATION_BUTTON,
  TID_PLUGIN_MCP_SERVER_ROW,
  testId,
} from "@orvlet/shared";
import type {
  BundledMcpServer,
  RemoteTarget,
  OrvletAvailablePluginSummary,
  OrvletAgentMcpServer,
  OrvletMcpListMode,
  OrvletMcpServer,
  OrvletMcpServerStatusSnapshot,
  OrvletPluginInfo,
} from "@orvlet/shared";
import { isOrvletAgentMcpStatusModeUnsupportedError, type IMcpSyncService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { logger } from "@/logger.js";
import { McpServerForm } from "@/settings/McpServerForm.js";
import { McpRegistryDialog, type McpRegistryPick } from "@/settings/McpRegistryDialog.js";
import { addPendingMcpPresetListener, consumePendingMcpPreset } from "@/lib/pendingMcpPreset.js";
import { McpPresetsDialog } from "@/settings/McpPresetsDialog.js";
import { McpDraftOriginNote } from "@/settings/McpDraftOriginNote.js";
import { ClaudeCodeMcpSection } from "@/settings/ClaudeCodeMcpSection.js";
import { McpDiscoveryDialog } from "@/settings/McpDiscoveryDialog.js";
import { McpBundleDialog } from "@/settings/McpBundleDialog.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { McpServerList, McpStatusDot } from "@/settings/McpServerList.js";
import { ProjectMcpApprovalCard } from "@/settings/ProjectMcpApprovalCard.js";
import { InheritedMcpServerList } from "@/settings/InheritedMcpServerList.js";
import { McpBridgeSettings } from "@/settings/McpBridgeSettings.js";
import { ExtensionAllowlistCard } from "@/settings/ExtensionAllowlistCard.js";
import { useExtensionAllowlist } from "@/hooks/useExtensionAllowlist.js";
import {
  formatMcpPresetOrigin,
  mcpPresetToServerDraft,
  mcpServerAllowlistCandidate,
  withMcpPresetSignInConsent,
} from "@orvlet/shared";
import { McpInspectorDialog, type McpInspectorTarget } from "@/settings/McpInspectorDialog.js";
import { buildMcpFixWithAgentPrompt } from "@/settings/mcpFixWithAgent.js";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import {
  formToConfig,
  registryDraftToForm,
  withAlwaysLoadTool,
  withExposedFlaggedTool,
  withMcpSignInConsentAllowed,
  type FormState,
  type McpEditorMode,
  type ServerScope,
} from "@/settings/mcpSettingsShared.js";
import { SettingsBreadcrumbReporter } from "@/settings/SettingsHeaderBreadcrumb.js";
import { McpReconnectOpenTasks } from "@/settings/McpReconnectOpenTasks.js";
import { SettingsResourceHeaderActions } from "@/settings/SettingsResourceHeaderActions.js";
import { PluginStoreAvatar } from "@/settings/PluginStoreAvatar.js";
import {
  PluginInstallEmptyState,
  PluginLoadingState,
  PluginSearchEmptyState,
} from "@/settings/PluginInstallEmptyState.js";
import {
  buildPluginMcpServerItems,
  filterLocalMcpServers,
  groupPluginMcpServersByPlugin,
  type PluginMcpServerItem,
} from "@/settings/pluginManagedResourceGroups.js";
import { resolvePluginDisplayName } from "@/settings/pluginStoreListing.js";
import {
  McpFailurePresentation,
  resolveMcpFailureMessageId,
} from "@/settings/McpFailurePresentation.js";
import {
  SettingsResourceGroupHeader,
  SettingsResourceList,
} from "@/settings/SettingsResourceGroup.js";
import { McpServersImportDialog } from "@/settings/ExternalAgentImportDialog.js";
import { RemoteSyncDialogs, shouldShowRemoteSyncActions } from "@/settings/RemoteSyncActions.js";
import { useMcpStore } from "@/store/mcpStore.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices, useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { getPluginWorkspaceKey } from "@/settings/PluginScopeMenu.js";
import { Bookmark, ChevronDown, ExternalLink, Globe, Import, PackagePlus, Plus, Radar, UploadCloud } from "lucide-react";
import { SettingsSegmentedTabs } from "@/settings/SettingsSegmentedTabs.js";
import { formatRemoteSkillSyncTarget } from "@/settings/RemoteSkillSyncDialog.js";
import { selectPluginsForScope } from "@/settings/pluginCapabilityProjection.js";

const DEFAULT_MCP_SOURCE: ServerScope = "orvletagentmcp";
const MCP_OAUTH_AUTHORIZATION_STATUS_REFRESH_MS = 1_000;
const MCP_OAUTH_AUTHORIZATION_STATUS_REFRESH_DURATION_MS = 5 * 60_000;
const MCP_OAUTH_AUTHORIZATION_FOLLOWUP_REFRESH_ATTEMPTS = 10;

function createMcpOAuthAuthorizationStatusRefreshDeadline(now: () => number = Date.now): number {
  return now() + MCP_OAUTH_AUTHORIZATION_STATUS_REFRESH_DURATION_MS;
}

function isMcpOAuthAuthorizationStatusRefreshExpired(
  deadline: number,
  now: () => number = Date.now,
): boolean {
  return now() >= deadline;
}

type McpServerStatusListRefreshOutcome =
  | "refreshed"
  | "stale-workspace"
  | "status-mode-unsupported";

async function refreshMcpServerStatusList({
  beginServerStatusListRefresh,
  markServerStatusListRefreshFailed,
  mergeServerStatusSnapshots,
  getCurrentWorkspaceKey,
  mode,
  mcpServers,
  requestedWorkspaceKey,
  workspaceIdentity,
  workspacePath,
  mcpSyncService,
}: {
  beginServerStatusListRefresh: (mode?: OrvletMcpListMode) => number;
  markServerStatusListRefreshFailed?: (
    error: string,
    requestEpoch: number,
    mode?: OrvletMcpListMode,
  ) => void;
  mergeServerStatusSnapshots: (
    statuses: Record<string, OrvletMcpServerStatusSnapshot>,
    requestEpoch: number,
    mode?: OrvletMcpListMode,
  ) => void;
  getCurrentWorkspaceKey: () => string;
  mode?: OrvletMcpListMode;
  mcpServers?: OrvletAgentMcpServer[];
  requestedWorkspaceKey: string;
  workspaceIdentity?: string;
  workspacePath: string;
  // mcp/list is unified into IMcpSyncService — the UI does not touch orvletAgentService directly.
  mcpSyncService: Pick<IMcpSyncService, "listWorkspaceMcpServerStatuses">;
}): Promise<McpServerStatusListRefreshOutcome> {
  if (!requestedWorkspaceKey || getCurrentWorkspaceKey() !== requestedWorkspaceKey) {
    return "stale-workspace";
  }
  const refreshMode = mode ?? "connect";
  const requestEpoch = beginServerStatusListRefresh(refreshMode);
  try {
    const result = await mcpSyncService.listWorkspaceMcpServerStatuses({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      ...(mode ? { mode } : {}),
    });
    if (getCurrentWorkspaceKey() !== requestedWorkspaceKey) {
      return "stale-workspace";
    }
    mergeServerStatusSnapshots(result.statuses, requestEpoch, refreshMode);
    return "refreshed";
  } catch (error) {
    if (getCurrentWorkspaceKey() !== requestedWorkspaceKey) {
      return "stale-workspace";
    }
    if (refreshMode === "status" && isOrvletAgentMcpStatusModeUnsupportedError(error)) {
      return "status-mode-unsupported";
    }
    markServerStatusListRefreshFailed?.(
      error instanceof Error ? error.message : String(error),
      requestEpoch,
      refreshMode,
    );
    throw error;
  }
}

interface McpOAuthAuthorizationPendingRefresh {
  mcpServers: OrvletAgentMcpServer[];
  pendingKey: string;
  workspaceKey: string;
}

function transitionMcpAutoStatusListRefreshKey(
  previousKey: string,
  nextKey: string,
): { lastRefreshKey: string; shouldRefresh: boolean } {
  if (!nextKey) {
    // Switching workspace clears server/status; the empty state keeps a single placeholder key,
    // Returning to configuration A would be mistaken for an update; the list and OAuth status would stay permanently unknown.
    return { lastRefreshKey: "", shouldRefresh: false };
  }
  return {
    lastRefreshKey: nextKey,
    shouldRefresh: previousKey !== nextKey,
  };
}

interface McpOAuthAuthorizationFollowupRefresh {
  mcpServers: OrvletAgentMcpServer[];
  refreshKey: string;
  workspaceKey: string;
}

function transitionMcpOAuthAuthorizationPendingRefresh({
  activeWorkspaceKey,
  existingFollowup = null,
  mcpServers,
  now = Date.now,
  pendingKey,
  previous,
}: {
  activeWorkspaceKey: string;
  existingFollowup?: McpOAuthAuthorizationFollowupRefresh | null;
  mcpServers: OrvletAgentMcpServer[];
  now?: () => number;
  pendingKey: string;
  previous: McpOAuthAuthorizationPendingRefresh | null;
}): {
  followup: McpOAuthAuthorizationFollowupRefresh | null;
  pending: McpOAuthAuthorizationPendingRefresh | null;
} {
  if (!activeWorkspaceKey) {
    return { followup: null, pending: null };
  }
  if (pendingKey) {
    return {
      followup: null,
      pending: {
        mcpServers: [...mcpServers],
        pendingKey,
        workspaceKey: activeWorkspaceKey,
      },
    };
  }
  if (existingFollowup?.workspaceKey === activeWorkspaceKey) {
    // The subsequent own-status merge will alter servers/snapshot and run the revert transition;
    // The boundary re-check window for the same workspace must keep the same object and must not clean itself up after the first pack.
    return { followup: existingFollowup, pending: null };
  }
  if (!previous || previous.workspaceKey !== activeWorkspaceKey) {
    return { followup: null, pending: null };
  }
  return {
    followup: {
      mcpServers: [...previous.mcpServers],
      refreshKey: `${activeWorkspaceKey}:${previous.pendingKey}:${now()}`,
      workspaceKey: activeWorkspaceKey,
    },
    pending: null,
  };
}

interface McpStatusListRefreshQueue {
  request: (runLatest: () => Promise<void>) => Promise<void>;
}

/** Updated sources: manual The user has updated the button auto It is a list/Configurate the change driven by automatic upgrade. */
type McpStatusListRefreshTrigger = "auto" | "manual";

interface McpStatusListRefreshInput {
  activeWorkspaceKey: string;
  activeWorkspacePath?: string;
  configReadyWorkspaceKey: string;
  isConfigLoaded: boolean;
  serverStatusListKey: string;
  storeWorkspaceKey: string;
}

function resolveMcpStatusListRefreshSkipReason({
  input,
  requestedWorkspaceKey,
  trigger,
}: {
  input: McpStatusListRefreshInput;
  requestedWorkspaceKey: string;
  trigger: McpStatusListRefreshTrigger;
}): string | undefined {
  if (!requestedWorkspaceKey) return "no-active-workspace";
  if (input.activeWorkspaceKey !== requestedWorkspaceKey) {
    return "workspace-changed";
  }
  if (input.storeWorkspaceKey !== requestedWorkspaceKey) {
    return "mcp-store-not-aligned";
  }
  if (input.configReadyWorkspaceKey !== requestedWorkspaceKey) {
    return "config-not-ready";
  }
  if (!input.isConfigLoaded) return "config-not-loaded";
  if (!input.activeWorkspacePath) return "no-workspace-path";
  // Only the host/Plugins are built MCP, No users MCP when serverStatusListKey It will be empty.
  // Automatic update according to this is no problem, but the user clicks on the update must really send a request, otherwise the button looks completely unreacted.
  if (!input.serverStatusListKey && trigger !== "manual") {
    return "empty-status-list-key";
  }
  return undefined;
}

function createMcpStatusListRefreshQueue(): McpStatusListRefreshQueue {
  let inFlight: Promise<void> | null = null;
  let latestRun: (() => Promise<void>) | null = null;
  let rerunAfterCurrent = false;

  return {
    async request(runLatest) {
      latestRun = runLatest;
      if (inFlight) {
        rerunAfterCurrent = true;
        await inFlight;
        return;
      }

      inFlight = (async () => {
        try {
          do {
            rerunAfterCurrent = false;
            const run = latestRun ?? runLatest;
            latestRun = null;
            await run();
          } while (rerunAfterCurrent);
        } finally {
          inFlight = null;
        }
      })();

      await inFlight;
    },
  };
}

function buildMcpOAuthAuthorizationStatusRefreshServers(
  servers: OrvletMcpServer[],
  statusSnapshots: Record<string, OrvletMcpServerStatusSnapshot> = {},
): OrvletAgentMcpServer[] {
  const pendingSnapshotNames = new Set(
    Object.entries(statusSnapshots)
      .filter(([, snapshot]) => Boolean(snapshot.authorization?.authorizationUrl))
      .map(([serverName]) => serverName),
  );
  const result: OrvletAgentMcpServer[] = [];
  const seenNames = new Set<string>();

  for (const server of servers) {
    if (server.source !== "orvletagentmcp" || !server.enabled) {
      continue;
    }
    const hasPendingAuthorization =
      Boolean(server.authorization?.authorizationUrl) || pendingSnapshotNames.has(server.name);
    if (!hasPendingAuthorization || seenNames.has(server.name)) {
      continue;
    }
    const orvletAgentServer = convertToOrvletAgentMcpServer(server.name, server.config);
    if (!orvletAgentServer) {
      continue;
    }
    seenNames.add(server.name);
    result.push(orvletAgentServer);
  }

  return result;
}

function buildMcpOAuthAuthorizationStatusRefreshOptions(mcpServers: OrvletAgentMcpServer[]): {
  mode: "status";
  mcpServers: OrvletAgentMcpServer[];
} {
  return {
    // OAuth pending/follow-up/focus Refreshread-only Run State, not allowed pending Child entrance connect replace The path.
    mode: "status",
    mcpServers,
  };
}

function buildMcpServerStatusListKey(servers: OrvletMcpServer[]): string {
  return servers
    .filter((server) => server.source === "orvletagentmcp")
    .map((server) => {
      const enabledKey = server.enabled ? "enabled" : "disabled";
      return `${server.id}:${enabledKey}:${JSON.stringify(server.config)}`;
    })
    .join("|");
}

function buildPluginMcpServerStatusListKey(plugins: OrvletPluginInfo[]): string {
  return plugins
    .map((plugin) => {
      const declaredNames = plugin.declaredMcpServerNames ?? [];
      const runtimeNames = plugin.mcpServerNames;
      const hostNames = plugin.hostMcpServerNames ?? [];
      if (
        (!plugin.enabled && hostNames.length === 0) ||
        (declaredNames.length === 0 && runtimeNames.length === 0 && hostNames.length === 0)
      ) {
        return "";
      }
      const pluginKey = `${plugin.id}:${plugin.enabled ? "enabled" : "disabled"}:${[
        ...declaredNames,
      ]
        .sort()
        .join(",")}:${[...runtimeNames].sort().join(",")}`;
      return hostNames.length > 0
        ? `${pluginKey}:host=${[...hostNames].sort().join(",")}`
        : pluginKey;
    })
    .filter(Boolean)
    .join("|");
}

function shouldShowPluginMcpServersInMcpSettings(isRemoteSyncContext: boolean): boolean {
  return !isRemoteSyncContext;
}

function buildPendingMcpOAuthAuthorizationRefreshKey(
  servers: OrvletMcpServer[],
  statusSnapshots: Record<string, OrvletMcpServerStatusSnapshot> = {},
): string {
  const localPendingKeys = servers
    .filter(
      (server) =>
        server.source === "orvletagentmcp" &&
        server.enabled &&
        Boolean(server.authorization?.authorizationUrl),
    )
    .map((server) => `${server.id}:${server.authorization?.startedAt ?? ""}`);
  const runtimePendingKeys = Object.entries(statusSnapshots)
    .filter(([, snapshot]) => Boolean(snapshot.authorization?.authorizationUrl))
    .map(([serverName, snapshot]) => `${serverName}:${snapshot.authorization?.startedAt ?? ""}`);
  return Array.from(new Set([...localPendingKeys, ...runtimePendingKeys])).join("|");
}

function PluginMcpServerList({
  items,
  pluginListingById,
  onOpenAuthorization,
}: {
  items: PluginMcpServerItem[];
  pluginListingById: ReadonlyMap<string, OrvletAvailablePluginSummary["listing"]>;
  onOpenAuthorization?: (item: PluginMcpServerItem) => void;
}) {
  const { intl } = useOrvletIntl();
  const openAuthorizationLabel = intl.formatMessage({
    id: "settings.mcp.oauth.openAuthorization",
  });

  function resolveStatusDescription(item: PluginMcpServerItem): string {
    if (item.authorization?.authorizationUrl) {
      return intl.formatMessage({
        id: "settings.mcp.plugin.authorizationRequiredDescription",
      });
    }
    if (item.status === "error") {
      return intl.formatMessage({
        id: resolveMcpFailureMessageId(item.failureKind),
      });
    }
    if (item.active) {
      if (item.status === "connecting") {
        return intl.formatMessage({
          id: "settings.mcp.plugin.connectingDescription",
        });
      }
      if (item.status === "connected") {
        return intl.formatMessage({
          id: "settings.mcp.plugin.connectedDescription",
        });
      }
      if (item.status === "disconnected") {
        return intl.formatMessage({
          id: "settings.mcp.plugin.disconnectedDescription",
        });
      }
      return item.hostProvided
        ? intl.formatMessage(
            { id: "settings.mcp.host.activeDescription" },
            { pluginName: item.pluginName },
          )
        : intl.formatMessage({ id: "settings.mcp.plugin.activeDescription" });
    }
    if (!item.pluginEnabled) {
      return intl.formatMessage({
        id: "settings.mcp.plugin.disabledDescription",
      });
    }
    return intl.formatMessage({
      id: "settings.mcp.plugin.unavailableDescription",
    });
  }

  return (
    <SettingsResourceList
      items={items}
      getKey={(item) => item.id}
      renderItem={(item) => {
        const statusDescription = resolveStatusDescription(item);
        return (
          <div
            className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 transition-colors hover:bg-hover"
            data-mcp-status={item.status ?? ""}
            data-mcp-tool-count={item.toolCount}
            data-testid={testId(TID_PLUGIN_MCP_SERVER_ROW, item.runtimeServerName)}
          >
            <div className="relative size-9 shrink-0" data-mcp-status-dot-placement="icon-corner">
              <PluginStoreAvatar
                item={{
                  name: item.pluginName,
                  listing: pluginListingById.get(item.pluginId),
                }}
                className="size-9 bg-background"
              />
              <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full bg-background">
                <McpStatusDot
                  status={item.status}
                  attention={Boolean(item.authorization?.authorizationUrl)}
                  disabled={!item.pluginEnabled}
                  reason={statusDescription}
                />
              </span>
            </div>
            <div className="min-w-0">
              <div className="truncate text-ui-base font-medium text-foreground">{item.name}</div>
              {item.status === "error" ? (
                <McpFailurePresentation error={item.error} failureKind={item.failureKind} />
              ) : (
                <div className="mt-0.5 truncate text-ui-sm text-foreground-subtle">
                  {statusDescription}
                </div>
              )}
            </div>
            {item.authorization?.authorizationUrl ? (
              <div className="flex min-w-0 max-w-full shrink-0 items-center gap-2">
                <Button
                  variant="link"
                  size="sm"
                  className="text-sky-500 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-300"
                  aria-label={openAuthorizationLabel}
                  data-testid={testId(TID_MCP_OPEN_AUTHORIZATION_BUTTON, item.runtimeServerName)}
                  title={openAuthorizationLabel}
                  onClick={() => onOpenAuthorization?.(item)}
                >
                  <ExternalLink className="size-4" aria-hidden="true" />
                  <span className="hidden sm:inline">{openAuthorizationLabel}</span>
                </Button>
              </div>
            ) : null}
          </div>
        );
      }}
    />
  );
}

interface McpSettingsSectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
  localWorkspacePath?: string;
  scopeFilter: "user" | "workspace";
  parentScopeKey: string;
  workspaceTabs: WorkspaceTabState[];
  searchQuery: string;
  onVisibleCountChange?: (count: number) => void;
  onEditorOpenChange?: (open: boolean) => void;
  onFormScopeKeyChange?: (scopeKey: string | null) => void;
  onOpenPluginStore?: () => void;
  showMarketplaceBreadcrumb?: boolean;
  /** Opens a new task with an unsent draft (Fix with agent, specs/mcp-fix-with-agent.md). */
  onCreateTask?: (request?: CreateTaskRequest) => void;
}

export function McpSettingsSection({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  remoteTarget,
  localWorkspacePath,
  scopeFilter,
  parentScopeKey,
  workspaceTabs,
  searchQuery,
  onVisibleCountChange,
  onEditorOpenChange,
  onFormScopeKeyChange,
  onOpenPluginStore,
  showMarketplaceBreadcrumb = false,
  onCreateTask,
}: McpSettingsSectionProps) {
  const { intl, locale } = useOrvletIntl();
  const confirmDialog = useConfirmDialog();
  const services = useWorkspaceServices(
    workspacePath,
    remoteSessionId,
    workspaceIdentity,
    remoteTarget,
  );
  const platform = usePlatform();
  const baseServices = useBaseWorkspaceServices();
  // specs/extension-allowlist.md: the same decision the Host and agent enforce, shown per server.
  const extensionAllowlist = useExtensionAllowlist();
  const { evaluate: evaluateAllowlist } = extensionAllowlist;
  const resolveAllowlistBlockedReason = useCallback(
    (server: OrvletMcpServer) => {
      const decision = evaluateAllowlist(mcpServerAllowlistCandidate(server.name, server.config));
      return decision.allowed ? undefined : decision.reason;
    },
    [evaluateAllowlist],
  );

  const storedServers = useMcpStore((s) => s.servers);
  const storedStatusSnapshots = useMcpStore((s) => s.statusSnapshots);
  const plugins = usePluginManagementStore((state) => state.plugins);
  const availablePlugins = usePluginManagementStore((state) => state.availablePlugins);
  const installedPlugins = usePluginManagementStore((state) => state.installedPlugins);
  const pluginStoreWorkspacePath = usePluginManagementStore((state) => state.workspacePath);
  const pluginStoreWorkspaceIdentity = usePluginManagementStore((state) => state.workspaceIdentity);
  const pluginConfigScope = usePluginManagementStore((state) => state.configScope);
  const initializePlugins = usePluginManagementStore((state) => state.initialize);
  const currentProjectPath = useMcpStore((s) => s.currentProjectPath);
  const currentWorkspaceIdentity = useMcpStore((s) => s.currentWorkspaceIdentity);
  const storeActiveWorkspacePath = useTabStore((s) => s.activeWorkspacePath);
  const storeActiveWorkspaceIdentity = useTabStore((s) => s.activeWorkspaceIdentity ?? undefined);
  const activeWorkspacePath = workspacePath ?? storeActiveWorkspacePath;
  const activeWorkspaceIdentity = workspaceIdentity ?? storeActiveWorkspaceIdentity;
  const activeWorkspaceKey = activeWorkspaceIdentity?.trim() || activeWorkspacePath || "";
  const currentMcpStoreWorkspaceKey = currentWorkspaceIdentity?.trim() || currentProjectPath;
  const mutationOwner = useMemo(() => ({ key: activeWorkspaceKey, service: services.mcpSyncService }),
    [activeWorkspaceKey, services.mcpSyncService]);
  const mutationOwnerRef = useRef<typeof mutationOwner | null>(mutationOwner);
  mutationOwnerRef.current = mutationOwner;
  useEffect(() => {
    mutationOwnerRef.current = mutationOwner;
    return () => { if (mutationOwnerRef.current === mutationOwner) mutationOwnerRef.current = null; };
  }, [mutationOwner]);
  function requireMutationOwner(owner: typeof mutationOwner) {
    const state = useMcpStore.getState();
    if (mutationOwnerRef.current !== owner || (state.currentWorkspaceIdentity?.trim() || state.currentProjectPath) !== owner.key)
      throw new Error("The workspace changed. Review its MCP settings before saving.");
  }

  // active tab It will be first to exit MCP List charged change; transition can not be taken A The configuration and
  // snapshot projected to B, Not to let the following effect Send these sensitive configurations B of Agent.
  const mcpStoreMatchesActiveWorkspace =
    Boolean(activeWorkspaceKey) && currentMcpStoreWorkspaceKey === activeWorkspaceKey;
  const servers = mcpStoreMatchesActiveWorkspace ? storedServers : [];
  const statusSnapshots = mcpStoreMatchesActiveWorkspace ? storedStatusSnapshots : {};
  const isConfigLoaded = useMcpStore((s) => s.isConfigLoaded);
  const ensureLoadedForWorkspace = useMcpStore((s) => s.ensureLoadedForWorkspace);
  const loadMcpFromUserDirectory = useMcpStore((s) => s.loadMcpFromUserDirectory);
  const toggleServer = useMcpStore((s) => s.toggleServer);
  const addScopedMcpServer = useMcpStore((s) => s.addScopedMcpServer);
  const updateScopedMcpServer = useMcpStore((s) => s.updateScopedMcpServer);
  const deleteScopedMcpServer = useMcpStore((s) => s.deleteScopedMcpServer);
  const updateServerStatus = useMcpStore((s) => s.updateServerStatus);
  const beginServerStatusListRefresh = useMcpStore((s) => s.beginServerStatusListRefresh);
  const markServerStatusListRefreshFailed = useMcpStore((s) => s.markServerStatusListRefreshFailed);
  const mergeServerStatusSnapshots = useMcpStore((s) => s.mergeServerStatusSnapshots);

  const [showForm, setShowForm] = useState(false);
  const [formScopeKey, setFormScopeKey] = useState(parentScopeKey);
  const [editingServer, setEditingServer] = useState<OrvletMcpServer | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [registryDialogOpen, setRegistryDialogOpen] = useState(false);
  const [discoveryDialogOpen, setDiscoveryDialogOpen] = useState(false);
  const [presetsDialogOpen, setPresetsDialogOpen] = useState(false);
  const [bundleDialogOpen, setBundleDialogOpen] = useState(false);
  // A registry pick only prefills the new-server form; it is cleared whenever that form closes.
  const [registryPick, setRegistryPick] = useState<McpRegistryPick | null>(null);
  // Servers that ship inside the app (specs/media-edit-mcp.md): listed only, saved by the user from the form.
  const [bundledServers, setBundledServers] = useState<BundledMcpServer[]>([]);
  const listBundledMcpServers = platform.listBundledMcpServers;
  useEffect(() => {
    if (!listBundledMcpServers) return;
    let cancelled = false;
    void listBundledMcpServers()
      .then((servers) => {
        if (!cancelled) setBundledServers(servers);
      })
      .catch((error: unknown) => logger.warn("[mcp-settings] listing bundled MCP servers failed", error));
    return () => {
      cancelled = true;
    };
  }, [listBundledMcpServers]);
  const [remoteMcpSyncOpen, setRemoteMcpSyncOpen] = useState(false);
  const [inspectTarget, setInspectTarget] = useState<McpInspectorTarget | null>(null);
  const [inspectServer, setInspectServer] = useState<OrvletMcpServer | null>(null);
  const query = searchQuery;
  const [editorMode, setEditorMode] = useState<McpEditorMode>("form");
  const [mcpConfigReadyWorkspaceKey, setMcpConfigReadyWorkspaceKey] = useState("");
  const [mcpOAuthAuthorizationFollowupRefresh, setMcpOAuthAuthorizationFollowupRefresh] =
    useState<McpOAuthAuthorizationFollowupRefresh | null>(null);
  const [mcpStatusOnlyUnsupported, setMcpStatusOnlyUnsupported] = useState(false);
  const mcpStatusOnlyUnsupportedRef = useRef(false);
  const isFormView = showForm || editingServer !== null;
  useEffect(() => {
    onEditorOpenChange?.(isFormView);
  }, [isFormView, onEditorOpenChange]);
  useEffect(
    () => () => {
      onEditorOpenChange?.(false);
    },
    [onEditorOpenChange],
  );
  const serverStatusListKey = useMemo(
    () =>
      [buildMcpServerStatusListKey(servers), buildPluginMcpServerStatusListKey(plugins)]
        .filter(Boolean)
        .join("|"),
    [plugins, servers],
  );
  const statusListRefreshQueueRef = useRef<McpStatusListRefreshQueue | null>(null);
  if (!statusListRefreshQueueRef.current) {
    statusListRefreshQueueRef.current = createMcpStatusListRefreshQueue();
  }
  const latestStatusListRefreshInputRef = useRef<{
    activeWorkspaceIdentity?: string;
    activeWorkspaceKey: string;
    activeWorkspacePath?: string;
    configReadyWorkspaceKey: string;
    storeWorkspaceKey: string;
    isConfigLoaded: boolean;
    serverStatusListKey: string;
  }>({
    activeWorkspaceIdentity,
    activeWorkspaceKey,
    activeWorkspacePath: activeWorkspacePath ?? undefined,
    configReadyWorkspaceKey: mcpConfigReadyWorkspaceKey,
    isConfigLoaded,
    serverStatusListKey,
    storeWorkspaceKey: currentMcpStoreWorkspaceKey,
  });
  latestStatusListRefreshInputRef.current = {
    activeWorkspaceIdentity,
    activeWorkspaceKey,
    activeWorkspacePath: activeWorkspacePath ?? undefined,
    configReadyWorkspaceKey: mcpConfigReadyWorkspaceKey,
    isConfigLoaded,
    serverStatusListKey,
    storeWorkspaceKey: currentMcpStoreWorkspaceKey,
  };
  const autoStatusListRefreshKey = useMemo(() => {
    if (
      !isConfigLoaded ||
      !activeWorkspacePath ||
      !activeWorkspaceKey ||
      mcpConfigReadyWorkspaceKey !== activeWorkspaceKey ||
      !serverStatusListKey
    ) {
      return "";
    }
    return [activeWorkspaceIdentity ?? "", activeWorkspacePath, serverStatusListKey].join("\n");
  }, [
    activeWorkspaceIdentity,
    activeWorkspaceKey,
    activeWorkspacePath,
    isConfigLoaded,
    mcpConfigReadyWorkspaceKey,
    serverStatusListKey,
  ]);
  const pendingMcpOAuthAuthorizationRefreshKey = useMemo(
    () => buildPendingMcpOAuthAuthorizationRefreshKey(servers, statusSnapshots),
    [servers, statusSnapshots],
  );
  const pendingMcpOAuthAuthorizationRefreshServers = useMemo(
    () => buildMcpOAuthAuthorizationStatusRefreshServers(servers, statusSnapshots),
    [servers, statusSnapshots],
  );
  const pendingMcpOAuthAuthorizationRefreshDeadline = useMemo(
    () =>
      activeWorkspaceKey && pendingMcpOAuthAuthorizationRefreshKey
        ? createMcpOAuthAuthorizationStatusRefreshDeadline()
        : 0,
    // status snapshot merge will be reconstructed pending server Repeat and reboot the query effect;
    // deadline Only follow workspace/pending The permission window changes, otherwise the slow request will be continuously renewed 5 The minute window.
    [activeWorkspaceKey, pendingMcpOAuthAuthorizationRefreshKey],
  );
  const lastPendingMcpOAuthAuthorizationRefreshRef =
    useRef<McpOAuthAuthorizationPendingRefresh | null>(null);
  const lastAutoStatusListRefreshKeyRef = useRef("");
  const requestMcpServerStatusList = useCallback(
    async (options?: {
      mcpServers?: OrvletAgentMcpServer[];
      mode?: OrvletMcpListMode;
      trigger?: McpStatusListRefreshTrigger;
    }) => {
      const trigger = options?.trigger ?? "auto";
      const requestedWorkspaceKey = activeWorkspaceKey;
      const requestedInput = latestStatusListRefreshInputRef.current;
      // The team runner and in-flight response All may be crossed workspace the life cycle;
      // active/store/readiness Three key It must remain consistent to send a request or a combination of results.
      const getCurrentRefreshWorkspaceKey = () => {
        const latest = latestStatusListRefreshInputRef.current;
        return latest.activeWorkspaceKey === latest.storeWorkspaceKey &&
          latest.configReadyWorkspaceKey === latest.activeWorkspaceKey
          ? latest.activeWorkspaceKey
          : "";
      };
      const isRequestCurrent = () => getCurrentRefreshWorkspaceKey() === requestedWorkspaceKey;
      const skipReason = resolveMcpStatusListRefreshSkipReason({
        input: requestedInput,
        requestedWorkspaceKey,
        trigger,
      });
      if (skipReason) {
        // These guard The past was silent return, After the user update, there is no request or any trace,
        // No judgment from the journal"No request"or"I read but read the old".
        if (trigger === "manual") {
          logger.warn("[mcp] manual status refresh skipped", {
            reason: skipReason,
            workspacePath: requestedInput.activeWorkspacePath,
          });
        }
        return;
      }
      if (options?.mode === "status" && mcpStatusOnlyUnsupportedRef.current) {
        return;
      }
      const requestedWorkspacePath = requestedInput.activeWorkspacePath;
      // skipReason This branch has already been covered, here it is only for the type shortened.
      if (!requestedWorkspacePath) return;
      const requestedMcpServers =
        options?.mcpServers ?? useMcpStore.getState().getEnabledMcpServersForOrvlet("orvlet");
      await statusListRefreshQueueRef.current?.request(async () => {
        if (!isRequestCurrent()) {
          return;
        }
        if (options?.mode === "status" && mcpStatusOnlyUnsupportedRef.current) {
          return;
        }

        const outcome = await refreshMcpServerStatusList({
          beginServerStatusListRefresh,
          getCurrentWorkspaceKey: getCurrentRefreshWorkspaceKey,
          markServerStatusListRefreshFailed,
          mergeServerStatusSnapshots,
          // Setup page list may come from `.agents/mcp.json` fallback; agent Side of mcp/list by myself
          // createConfig I can’t read these pieces UI-resolved MCP, Must and Real session So clearly down.
          mcpServers: requestedMcpServers,
          mode: options?.mode,
          requestedWorkspaceKey,
          workspaceIdentity: requestedInput.activeWorkspaceIdentity,
          workspacePath: requestedWorkspacePath,
          mcpSyncService: services.mcpSyncService,
        }).catch((error) => {
          logger.warn("[mcp] list server statuses failed", {
            error: error instanceof Error ? error.message : String(error),
            workspacePath: requestedWorkspacePath,
          });
          if (trigger === "manual") {
            // Manual update failed past only in the logs, the user sees it remains old and no clue.
            const message = error instanceof Error ? error.message : String(error);
            toast(intl.formatMessage({ id: "settings.mcp.refreshFailed" }, { error: message }), {
              durationMs: 8_000,
            });
          }
          return "failed" as const;
        });
        if (outcome === "stale-workspace" || !isRequestCurrent()) {
          return;
        }
        if (outcome === "status-mode-unsupported") {
          // previous Agent Stability will reject mode=status; Continued pending Timer and Focus Monitoring
          // It only makes the same protocol error every second and it is impossible to move forward OAuth The state.
          mcpStatusOnlyUnsupportedRef.current = true;
          lastPendingMcpOAuthAuthorizationRefreshRef.current = null;
          setMcpOAuthAuthorizationFollowupRefresh(null);
          setMcpStatusOnlyUnsupported(true);
          logger.warn("[mcp] status-only refresh unsupported; stop OAuth status polling", {
            workspacePath: requestedWorkspacePath,
          });
          toast(intl.formatMessage({ id: "settings.mcp.statusOnlyUnsupported" }), {
            durationMs: 8_000,
          });
        } else if (outcome === "refreshed" && options?.mode !== "status") {
          mcpStatusOnlyUnsupportedRef.current = false;
          setMcpStatusOnlyUnsupported(false);
        }
      });
    },
    [
      activeWorkspaceKey,
      beginServerStatusListRefresh,
      intl,
      markServerStatusListRefreshFailed,
      mergeServerStatusSnapshots,
      services.mcpSyncService,
    ],
  );

  const [refreshingStatusList, setRefreshingStatusList] = useState(false);
  // Manual refresh previously gave no feedback: the request may be dropped by
  // the guard or already be in flight. Unified here: first make sure the
  // configuration has loaded, then send the request and put the button in the
  // loading state.
  const handleManualRefresh = useCallback(async () => {
    if (refreshingStatusList) return;
    setRefreshingStatusList(true);
    try {
      await loadMcpFromUserDirectory(services.mcpSyncService, activeWorkspaceIdentity);
      if (activeWorkspacePath && !mcpConfigReadyWorkspaceKey) {
        const loaded = await ensureLoadedForWorkspace(
          activeWorkspacePath,
          services.mcpSyncService,
          activeWorkspaceIdentity,
        );
        const state = useMcpStore.getState();
        const loadedWorkspaceKey =
          state.currentWorkspaceIdentity?.trim() || state.currentProjectPath;
        if (loaded && loadedWorkspaceKey === activeWorkspaceKey) {
          setMcpConfigReadyWorkspaceKey(activeWorkspaceKey);
          // ref only when render Time synchronization; here add once, otherwise the same tick The immediate request will continue
          // because config-not-ready If it is over, users need to update again.
          latestStatusListRefreshInputRef.current = {
            ...latestStatusListRefreshInputRef.current,
            configReadyWorkspaceKey: activeWorkspaceKey,
          };
        }
      }
      await requestMcpServerStatusList({ trigger: "manual" });
    } finally {
      setRefreshingStatusList(false);
    }
  }, [
    activeWorkspaceIdentity,
    activeWorkspaceKey,
    activeWorkspacePath,
    ensureLoadedForWorkspace,
    loadMcpFromUserDirectory,
    mcpConfigReadyWorkspaceKey,
    refreshingStatusList,
    requestMcpServerStatusList,
    services.mcpSyncService,
  ]);

  useEffect(() => {
    lastPendingMcpOAuthAuthorizationRefreshRef.current = null;
    setMcpOAuthAuthorizationFollowupRefresh(null);
    mcpStatusOnlyUnsupportedRef.current = false;
    setMcpStatusOnlyUnsupported(false);
  }, [activeWorkspaceKey, services.mcpSyncService]);

  useEffect(() => {
    let cancelled = false;
    setMcpConfigReadyWorkspaceKey("");
    if (!activeWorkspacePath || !activeWorkspaceKey) {
      return;
    }

    void ensureLoadedForWorkspace(
      activeWorkspacePath,
      services.mcpSyncService,
      activeWorkspaceIdentity,
    )
      .then((loaded) => {
        if (cancelled || !loaded) {
          return;
        }
        const state = useMcpStore.getState();
        const loadedWorkspaceKey =
          state.currentWorkspaceIdentity?.trim() || state.currentProjectPath;
        if (loadedWorkspaceKey === activeWorkspaceKey) {
          setMcpConfigReadyWorkspaceKey(activeWorkspaceKey);
        }
      })
      .catch((error) => {
        logger.warn("[mcp] load workspace config before status refresh failed", {
          error: error instanceof Error ? error.message : String(error),
          workspacePath: activeWorkspacePath,
        });
      });

    return () => {
      cancelled = true;
    };
  }, [
    activeWorkspaceIdentity,
    activeWorkspaceKey,
    activeWorkspacePath,
    ensureLoadedForWorkspace,
    services.mcpSyncService,
  ]);

  useEffect(() => {
    if (!activeWorkspacePath) {
      return;
    }
    void initializePlugins({
      pluginService: services.pluginManagementService,
      workspaceIdentity: activeWorkspaceIdentity,
      workspacePath: activeWorkspacePath,
      configScope: scopeFilter,
    });
  }, [
    activeWorkspaceIdentity,
    activeWorkspacePath,
    initializePlugins,
    scopeFilter,
    services.pluginManagementService,
  ]);

  useEffect(() => {
    const transition = transitionMcpAutoStatusListRefreshKey(
      lastAutoStatusListRefreshKeyRef.current,
      autoStatusListRefreshKey,
    );
    lastAutoStatusListRefreshKeyRef.current = transition.lastRefreshKey;
    if (!transition.shouldRefresh) {
      return;
    }
    void requestMcpServerStatusList();
  }, [autoStatusListRefreshKey, requestMcpServerStatusList]);

  useEffect(() => {
    if (!activeWorkspaceKey || mcpConfigReadyWorkspaceKey !== activeWorkspaceKey) {
      lastPendingMcpOAuthAuthorizationRefreshRef.current = null;
      setMcpOAuthAuthorizationFollowupRefresh(null);
      return;
    }
    const transition = transitionMcpOAuthAuthorizationPendingRefresh({
      activeWorkspaceKey,
      existingFollowup: mcpOAuthAuthorizationFollowupRefresh,
      mcpServers: pendingMcpOAuthAuthorizationRefreshServers,
      pendingKey: pendingMcpOAuthAuthorizationRefreshKey,
      previous: lastPendingMcpOAuthAuthorizationRefreshRef.current,
    });
    lastPendingMcpOAuthAuthorizationRefreshRef.current = transition.pending;
    // OAuth The return is completed MCP The re-connection will be shortly cleared authorizationUrl;
    // follow-up must be carried workspaceKey, Change workspace It is not possible to reinstall the old configuration.
    setMcpOAuthAuthorizationFollowupRefresh(transition.followup);
  }, [
    activeWorkspaceKey,
    mcpConfigReadyWorkspaceKey,
    mcpOAuthAuthorizationFollowupRefresh,
    pendingMcpOAuthAuthorizationRefreshKey,
    pendingMcpOAuthAuthorizationRefreshServers,
  ]);

  useEffect(() => {
    if (
      !pendingMcpOAuthAuthorizationRefreshKey ||
      !activeWorkspaceKey ||
      mcpConfigReadyWorkspaceKey !== activeWorkspaceKey ||
      mcpStatusOnlyUnsupported
    ) {
      return;
    }

    let cancelled = false;
    let attempts = 0;
    let timeoutId: number | undefined;
    const deadline = pendingMcpOAuthAuthorizationRefreshDeadline;

    const scheduleNextRefresh = () => {
      if (cancelled || isMcpOAuthAuthorizationStatusRefreshExpired(deadline)) {
        return;
      }
      timeoutId = window.setTimeout(() => {
        if (cancelled || isMcpOAuthAuthorizationStatusRefreshExpired(deadline)) {
          return;
        }
        attempts += 1;
        logger.debug("[mcp] refresh status while OAuth authorization is pending", {
          attempt: attempts,
          deadline,
          pendingKey: pendingMcpOAuthAuthorizationRefreshKey,
          workspacePath: activeWorkspacePath,
        });
        // mcp/list to return as soon as possible authorizationUrl will give agent Waiting on the back OAuth
        // Turn back and re-connect; if the current settings page does not continue to draw snapshot, UI will stay connecting, until Cut tab to be charged.
        // OAuth Request is a high frequency request, only to go status-only, avoid pending The child triggered replace No matter the speech MCP.
        void requestMcpServerStatusList(
          buildMcpOAuthAuthorizationStatusRefreshOptions(
            pendingMcpOAuthAuthorizationRefreshServers,
          ),
        ).finally(scheduleNextRefresh);
      }, MCP_OAUTH_AUTHORIZATION_STATUS_REFRESH_MS);
    };

    scheduleNextRefresh();

    return () => {
      cancelled = true;
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId);
      }
    };
  }, [
    activeWorkspacePath,
    activeWorkspaceKey,
    mcpConfigReadyWorkspaceKey,
    mcpStatusOnlyUnsupported,
    pendingMcpOAuthAuthorizationRefreshDeadline,
    pendingMcpOAuthAuthorizationRefreshKey,
    pendingMcpOAuthAuthorizationRefreshServers,
    requestMcpServerStatusList,
  ]);

  useEffect(() => {
    if (
      !mcpOAuthAuthorizationFollowupRefresh ||
      mcpOAuthAuthorizationFollowupRefresh.workspaceKey !== activeWorkspaceKey ||
      mcpConfigReadyWorkspaceKey !== activeWorkspaceKey ||
      mcpStatusOnlyUnsupported
    ) {
      return;
    }

    let cancelled = false;
    let attempts = 0;
    let timeoutId: number | undefined;

    const scheduleNextRefresh = () => {
      if (cancelled) {
        return;
      }
      if (attempts >= MCP_OAUTH_AUTHORIZATION_FOLLOWUP_REFRESH_ATTEMPTS) {
        setMcpOAuthAuthorizationFollowupRefresh((current) =>
          current?.refreshKey === mcpOAuthAuthorizationFollowupRefresh.refreshKey ? null : current,
        );
        return;
      }
      timeoutId = window.setTimeout(() => {
        attempts += 1;
        logger.debug("[mcp] refresh status after OAuth authorization state changed", {
          attempt: attempts,
          followupKey: mcpOAuthAuthorizationFollowupRefresh.refreshKey,
          workspacePath: activeWorkspacePath,
        });
        void requestMcpServerStatusList(
          buildMcpOAuthAuthorizationStatusRefreshOptions(
            mcpOAuthAuthorizationFollowupRefresh.mcpServers,
          ),
        ).finally(scheduleNextRefresh);
      }, MCP_OAUTH_AUTHORIZATION_STATUS_REFRESH_MS);
    };

    void requestMcpServerStatusList(
      buildMcpOAuthAuthorizationStatusRefreshOptions(
        mcpOAuthAuthorizationFollowupRefresh.mcpServers,
      ),
    ).finally(scheduleNextRefresh);

    return () => {
      cancelled = true;
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId);
      }
    };
  }, [
    activeWorkspacePath,
    activeWorkspaceKey,
    mcpConfigReadyWorkspaceKey,
    mcpOAuthAuthorizationFollowupRefresh,
    mcpStatusOnlyUnsupported,
    requestMcpServerStatusList,
  ]);

  useEffect(() => {
    if (
      !pendingMcpOAuthAuthorizationRefreshKey ||
      !activeWorkspaceKey ||
      mcpConfigReadyWorkspaceKey !== activeWorkspaceKey ||
      mcpStatusOnlyUnsupported
    ) {
      return;
    }

    const refreshAfterReturnFromBrowser = () => {
      logger.debug("[mcp] refresh status after returning from OAuth browser", {
        pendingKey: pendingMcpOAuthAuthorizationRefreshKey,
        workspacePath: activeWorkspacePath,
      });
      void requestMcpServerStatusList(
        buildMcpOAuthAuthorizationStatusRefreshOptions(pendingMcpOAuthAuthorizationRefreshServers),
      );
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshAfterReturnFromBrowser();
      }
    };

    window.addEventListener("focus", refreshAfterReturnFromBrowser);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.removeEventListener("focus", refreshAfterReturnFromBrowser);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [
    activeWorkspacePath,
    activeWorkspaceKey,
    mcpConfigReadyWorkspaceKey,
    mcpStatusOnlyUnsupported,
    pendingMcpOAuthAuthorizationRefreshKey,
    pendingMcpOAuthAuthorizationRefreshServers,
    requestMcpServerStatusList,
  ]);

  const scopedServers = useMemo(
    () =>
      servers.filter(
        (server) =>
          server.scope === scopeFilter || (scopeFilter === "user" && server.scope === "common"),
      ),
    [scopeFilter, servers],
  );
  const filteredServers = useMemo(
    () => filterLocalMcpServers(scopedServers, query),
    [query, scopedServers],
  );
  const connectedRemoteSyncTarget =
    shouldShowRemoteSyncActions({
      remoteSessionId,
      remoteTarget,
      clientMode: "desktop-continuous" as const,
      hasLocalSourceService: Boolean(baseServices.mcpSyncService),
    }) && activeWorkspacePath
      ? remoteTarget
      : null;
  const isRemoteSyncContext = Boolean(connectedRemoteSyncTarget);
  const pluginMcpServers = useMemo(() => {
    if (!shouldShowPluginMcpServersInMcpSettings(isRemoteSyncContext)) {
      // Additional MCP Listing from Local Plugin Management store, It is not the current remote goal.
      // The Distance MCP The page must be set and Skills Just show the remote workspace read and writeable resources.
      return [];
    }
    const pluginStoreMatchesTarget =
      (pluginStoreWorkspaceIdentity?.trim() || pluginStoreWorkspacePath || "") ===
        activeWorkspaceKey && pluginConfigScope === scopeFilter;
    if (!pluginStoreMatchesTarget) {
      return [];
    }
    const scopedPlugins = selectPluginsForScope(plugins, installedPlugins, scopeFilter).filter(
      (plugin) => plugin.enabled,
    );
    return buildPluginMcpServerItems(scopedPlugins, query, statusSnapshots);
  }, [
    installedPlugins,
    activeWorkspaceKey,
    isRemoteSyncContext,
    pluginConfigScope,
    pluginStoreWorkspaceIdentity,
    pluginStoreWorkspacePath,
    plugins,
    query,
    scopeFilter,
    statusSnapshots,
  ]);
  const pluginListingById = useMemo(
    () => new Map(availablePlugins.map((plugin) => [plugin.id, plugin.listing])),
    [availablePlugins],
  );
  const filteredMcpCount = filteredServers.length + pluginMcpServers.length;
  const pluginMcpGroups = useMemo(
    () => groupPluginMcpServersByPlugin(pluginMcpServers),
    [pluginMcpServers],
  );
  const mcpProjectionReady =
    !activeWorkspacePath ||
    (mcpStoreMatchesActiveWorkspace && mcpConfigReadyWorkspaceKey === activeWorkspaceKey);
  const hasEmptySearchResult = Boolean(query.trim()) && filteredMcpCount === 0;
  const installedServers = useMemo(
    () =>
      filteredServers
        .map((server, index) => ({ index, server }))
        .toSorted((left, right) => {
          const leftAttention = Boolean(
            left.server.authorization?.authorizationUrl || left.server.status === "error",
          );
          const rightAttention = Boolean(
            right.server.authorization?.authorizationUrl || right.server.status === "error",
          );
          return Number(rightAttention) - Number(leftAttention) || left.index - right.index;
        })
        .map(({ server }) => server),
    [filteredServers],
  );
  const hideInstalledGroup = Boolean(query.trim()) && installedServers.length === 0;
  useEffect(() => {
    onVisibleCountChange?.(filteredMcpCount);
  }, [filteredMcpCount, onVisibleCountChange]);
  const remoteMcpSyncTargetLabel = connectedRemoteSyncTarget
    ? formatRemoteSkillSyncTarget(connectedRemoteSyncTarget, activeWorkspacePath ?? "")
    : "";

  async function handleToggle(id: string, enabled: boolean) {
    const owner = mutationOwner;
    try {
      requireMutationOwner(owner);
      await toggleServer(id, enabled);
      requireMutationOwner(owner);

      if (!enabled) {
        // After prohibited unknown Only local exhibition; toggleServer The old request has been removed
        // There is no more progress here epoch, Otherwise it has just returned mcp/list It will be thrown away and cause repeated turns.
        updateServerStatus(id, "unknown", undefined, {
          invalidateStatusListRequests: false,
        });
        return;
      }

      // renderer The side-to-side check cannot be actually started stdio MCP, which has not existed command The wrong judgment connected.
      // After opening only display the connection, finally green/The red state is waiting agent Side of mcp/list actual connect/listTools to write.
      if (!activeWorkspacePath) {
        updateServerStatus(id, "unknown", undefined, {
          invalidateStatusListRequests: false,
        });
        return;
      }
      // connecting Just waiting for the real mcp/list The temporary exhibition can not be repealed by the mass request subsequently.
      updateServerStatus(id, "connecting", undefined, {
        invalidateStatusListRequests: false,
      });
      void requestMcpServerStatusList();
    } catch (error) {
      toast(error instanceof Error ? error.message : "MCP settings could not be saved.", { durationMs: 8_000 });
    }
  }

  // Sign out (specs/mcp-oauth-storage.md): the agent removes the saved sign-in and drops the
  // connection; the refresh that follows shows "Open authorization" for the new sign-in.
  async function handleSignOut(server: OrvletMcpServer) {
    const signOut = services.mcpSyncService.signOutWorkspaceMcpServer;
    const url = typeof server.config.url === "string" ? server.config.url : undefined;
    if (!activeWorkspacePath || !signOut || !url) return;
    const oauth = server.config.oauth as { type?: string; clientId?: string; scope?: string; redirectPath?: string; clientMetadataUrl?: string } | undefined;
    try {
      const result = await signOut({
        workspacePath: activeWorkspacePath,
        ...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {}),
        serverName: server.name,
        transport: server.config.type === "sse" ? "sse" : "http",
        url,
        ...(oauth?.type === "authorization_code"
          ? {
              oauth: {
                ...(oauth.clientId ? { clientId: oauth.clientId } : {}),
                ...(oauth.scope ? { scope: oauth.scope } : {}),
                ...(oauth.redirectPath ? { redirectPath: oauth.redirectPath } : {}),
                ...(oauth.clientMetadataUrl ? { clientMetadataUrl: oauth.clientMetadataUrl } : {}),
              },
            }
          : {}),
      });
      toast(
        result.signedOut
          ? `Signed out of “${server.name}” (${result.removed} saved sign-in record${result.removed === 1 ? "" : "s"} removed).`
          : `“${server.name}” had no saved sign-in; nothing was removed.`,
        {
          durationMs: 5_000,
        },
      );
      updateServerStatus(server.id, "connecting", undefined, { invalidateStatusListRequests: false });
      void requestMcpServerStatusList();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not sign out of the MCP server.", { durationMs: 8_000 });
    }
  }

  async function handleSave(form: FormState, prev?: OrvletMcpServer) {
    const owner = mutationOwner;
    try {
      if (!activeWorkspacePath) {
        return;
      }
      const loaded = await ensureLoadedForWorkspace(
        activeWorkspacePath,
        services.mcpSyncService,
        activeWorkspaceIdentity,
      );
      if (!loaded) throw new Error("MCP settings could not be loaded. Refresh before saving.");
      requireMutationOwner(owner);
      const formConfig = formToConfig(form);
      const config = {
        // A new server from a preset asks before any OAuth sign-in, judged on what is saved: the
        // user may have removed a header or edited the OAuth JSON (specs/mcp-presets.md).
        ...(!prev && registryPick?.origin === "preset" ? withMcpPresetSignInConsent(formConfig) : formConfig),
        ...(prev?.enabled === false ? { enabled: false } : {}),
      };
      // Forms Scope You can switch independently from the parent page, not to continue reading that may still belong to the old target
      // currentProjectPath; Save targets must use the form that has been analyzed and completed the load workspace props.
      const projectPath = formScopeKey === "user" ? undefined : activeWorkspacePath;

      if (prev) {
        await updateScopedMcpServer(DEFAULT_MCP_SOURCE, prev.name, config, projectPath);
      } else {
        await addScopedMcpServer(DEFAULT_MCP_SOURCE, form.name, config, projectPath);
      }

      requireMutationOwner(owner);
      setShowForm(false);
      setEditingServer(null);
      onFormScopeKeyChange?.(null);
    } catch (error) {
      toast(error instanceof Error ? error.message : "MCP settings could not be saved.", { durationMs: 8_000 });
    }
  }

  async function handleDelete(server: OrvletMcpServer) {
    const owner = mutationOwner;
    try {
      requireMutationOwner(owner);
      const confirmed = await confirmDialog({
        title: intl.formatMessage({ id: "settings.mcp.deleteConfirmTitle" }, { name: server.name }),
        description: intl.formatMessage({
          id: "settings.mcp.deleteConfirmDescription",
        }),
        confirmLabel: intl.formatMessage({
          id: "settings.mcp.deleteConfirmAction",
        }),
        cancelLabel: intl.formatMessage({ id: "common.cancel" }),
      });

      if (!confirmed) {
        return;
      }

      requireMutationOwner(owner);
      await deleteScopedMcpServer(server.source, server.name, server.projectPath);
      requireMutationOwner(owner);
      setEditingServer(null);
      setShowForm(false);
      setEditorMode("form");
      onFormScopeKeyChange?.(null);
    } catch (error) {
      toast(error instanceof Error ? error.message : "MCP settings could not be saved.", { durationMs: 8_000 });
    }
  }

  function handleEdit(server: OrvletMcpServer) {
    const ownerWorkspace = workspaceTabs.find((tab) => tab.workspacePath === server.projectPath);
    const ownedScopeKey =
      server.scope === "workspace"
        ? ownerWorkspace
          ? getPluginWorkspaceKey(ownerWorkspace)
          : parentScopeKey
        : "user";
    setFormScopeKey(ownedScopeKey);
    onFormScopeKeyChange?.(ownedScopeKey);
    setEditingServer(server);
    setShowForm(false);
    setEditorMode("form");
  }

  function handleCreateFromRegistry(pick: McpRegistryPick) {
    setRegistryDialogOpen(false);
    setDiscoveryDialogOpen(false);
    setPresetsDialogOpen(false);
    handleCreate();
    setRegistryPick(pick);
  }

  // `app_install_mcp_preset`: the agent asked to add a saved preset; open its prefilled form for the user.
  useEffect(() => {
    const openPending = () => {
      const presetId = consumePendingMcpPreset();
      if (!presetId || !baseServices.mcpSyncService.listMcpPresets) return;
      void baseServices.mcpSyncService.listMcpPresets().then(({ presets }) => {
        const preset = presets.find((candidate) => candidate.id === presetId);
        if (!preset) return;
        handleCreateFromRegistry({
          serverName: preset.title ?? preset.name,
          draft: mcpPresetToServerDraft(preset),
          origin: "preset",
          provenance: formatMcpPresetOrigin(preset.origin),
        });
      });
    };
    openPending();
    return addPendingMcpPresetListener(openPending);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sign-in consent (specs/mcp-oauth-storage.md): the acknowledged settings write records the
  // user's consent, then a status refresh lets the agent start the sign-in.
  async function handleAllowSignIn(server: OrvletMcpServer) {
    const owner = mutationOwner;
    try {
      requireMutationOwner(owner);
      const confirmed = await confirmDialog({
        title: `Allow sign-in to “${server.name}”?`,
        description: `Orvlet will contact the authorization server of ${String(server.config.url ?? "this server")}, register itself as an OAuth client there unless a client ID is configured (dynamic client registration), and prepare a PKCE sign-in page that you open with Open authorization. Nothing is sent before you allow it.`,
        confirmLabel: "Allow sign-in",
        cancelLabel: intl.formatMessage({ id: "common.cancel" }),
      });
      if (!confirmed) return;
      requireMutationOwner(owner);
      await updateScopedMcpServer(server.source, server.name, withMcpSignInConsentAllowed(server.config), server.projectPath);
      requireMutationOwner(owner);
      updateServerStatus(server.id, "connecting", undefined, { invalidateStatusListRequests: false });
      void requestMcpServerStatusList();
    } catch (error) {
      toast(error instanceof Error ? error.message : "MCP settings could not be saved.", { durationMs: 8_000 });
    }
  }

  // Restart a failed server (row 2504): rewrite its unchanged definition so the host reconnects it, then refresh status.
  async function handleRestartServer(server: OrvletMcpServer) {
    const owner = mutationOwner;
    requireMutationOwner(owner);
    await updateScopedMcpServer(server.source, server.name, server.config, server.projectPath);
    requireMutationOwner(owner);
    updateServerStatus(server.id, "connecting", undefined, { invalidateStatusListRequests: false });
    await requestMcpServerStatusList();
  }

  // "Expose anyway" for one flagged tool definition (specs/prompt-injection-warnings.md): the
  // acknowledged settings write records the exact definition hash, then the server reconnects so
  // the agent reads the new decision. A changed definition is hidden again until reviewed.
  async function handleSetToolExposure(toolName: string, definitionHash: string | null, signals: string[]) {
    const server = inspectServer;
    if (!server) return;
    const owner = mutationOwner;
    requireMutationOwner(owner);
    if (definitionHash !== null) {
      const confirmed = await confirmDialog({
        title: `Expose “${toolName}” anyway?`,
        description: `Its definition looks like a prompt injection: ${signals.join("; ")}. Only this exact definition is offered to the model; if the server changes the tool's text it is hidden again. Calls still follow your approvals.`,
        confirmLabel: "Expose anyway",
        cancelLabel: intl.formatMessage({ id: "common.cancel" }),
      });
      if (!confirmed) return;
      requireMutationOwner(owner);
    }
    await updateScopedMcpServer(
      server.source,
      server.name,
      withExposedFlaggedTool(server.config, toolName, definitionHash),
      server.projectPath,
    );
    requireMutationOwner(owner);
    updateServerStatus(server.id, "connecting", undefined, { invalidateStatusListRequests: false });
    await requestMcpServerStatusList();
  }

  // Always-loaded tools (specs/mcp-always-loaded-tools.md): the choice is written to the server's
  // entry, then the server reconnects so the agent reads it.
  async function handleSetToolAlwaysLoad(toolName: string, alwaysLoad: boolean) {
    const server = inspectServer;
    if (!server) return;
    const owner = mutationOwner;
    requireMutationOwner(owner);
    await updateScopedMcpServer(
      server.source,
      server.name,
      withAlwaysLoadTool(server.config, toolName, alwaysLoad),
      server.projectPath,
    );
    requireMutationOwner(owner);
    updateServerStatus(server.id, "connecting", undefined, { invalidateStatusListRequests: false });
    await requestMcpServerStatusList();
  }

  function handleCreate() {
    setRegistryPick(null);
    setFormScopeKey(parentScopeKey);
    onFormScopeKeyChange?.(parentScopeKey);
    setEditingServer(null);
    setEditorMode("form");
    setShowForm(true);
  }

  function handleOpenAuthorization(server: OrvletMcpServer) {
    const authorizationUrl = server.authorization?.authorizationUrl;
    if (!authorizationUrl) {
      return;
    }
    platform.openExternal(authorizationUrl);
  }

  function handleOpenPluginAuthorization(item: PluginMcpServerItem) {
    const authorizationUrl = item.authorization?.authorizationUrl;
    if (!authorizationUrl) {
      return;
    }
    platform.openExternal(authorizationUrl);
  }

  if (isFormView) {
    const closeFormView = () => {
      setRegistryPick(null);
      setShowForm(false);
      setEditingServer(null);
      setEditorMode("form");
      onFormScopeKeyChange?.(null);
    };
    const pluginsBreadcrumbLabel = intl.formatMessage({ id: "settings.plugins.title" });
    const formBreadcrumbLabel =
      editingServer?.name ?? intl.formatMessage({ id: "settings.mcp.form.createTitle" });
    return (
      <div className="space-y-6">
        <SettingsBreadcrumbReporter
          items={
            showMarketplaceBreadcrumb
              ? [
                  { label: pluginsBreadcrumbLabel, onSelect: closeFormView },
                  { label: formBreadcrumbLabel },
                ]
              : [{ label: formBreadcrumbLabel }]
          }
          onSectionSelect={
            showMarketplaceBreadcrumb && onOpenPluginStore ? onOpenPluginStore : closeFormView
          }
        />
        <div className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <h3 className="text-ui-xl font-semibold text-foreground">
                {editingServer
                  ? intl.formatMessage({ id: "settings.mcp.form.editTitle" })
                  : intl.formatMessage({ id: "settings.mcp.form.createTitle" })}
              </h3>
              <p className="text-ui-base text-foreground-subtle">
                {editingServer
                  ? intl.formatMessage({
                      id: "settings.mcp.form.editDescription",
                    })
                  : intl.formatMessage({
                      id: "settings.mcp.form.createDescription",
                    })}
              </p>
            </div>
            <div className="shrink-0 self-end">
              <SettingsSegmentedTabs
                value={editorMode}
                items={[
                  {
                    value: "form",
                    label: intl.formatMessage({
                      id: "settings.mcp.form.mode.form",
                    }),
                  },
                  { value: "json", label: "JSON" },
                ]}
                onValueChange={setEditorMode}
              />
            </div>
          </div>

          {registryPick && !editingServer ? <McpDraftOriginNote pick={registryPick} /> : null}
          <McpServerForm
            key={
              registryPick && !editingServer
                ? `registry:${registryPick.serverName}:${registryPick.draft.key}`
                : "manual"
            }
            initial={editingServer ?? undefined}
            draft={
              registryPick && !editingServer ? registryDraftToForm(registryPick.draft) : undefined
            }
            editingId={editingServer?.id}
            editorMode={editorMode}
            source={editingServer?.source ?? DEFAULT_MCP_SOURCE}
            scopeKey={formScopeKey}
            workspaceTabs={workspaceTabs}
            onScopeKeyChange={(nextScopeKey) => {
              setFormScopeKey(nextScopeKey);
              onFormScopeKeyChange?.(nextScopeKey);
            }}
            onEditorModeChange={setEditorMode}
            onSave={handleSave}
            onDelete={editingServer ? handleDelete : undefined}
            onCancel={closeFormView}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {connectedRemoteSyncTarget ? (
        <div className="flex justify-end">
          <ControlHintTooltip title={intl.formatMessage({ id: "settings.mcp.remoteSync.open" })}>
            <Button
              type="button"
              variant="outline"
              size="icon-lg"
              aria-label={intl.formatMessage({
                id: "settings.mcp.remoteSync.open",
              })}
              onClick={() => setRemoteMcpSyncOpen(true)}
            >
              <UploadCloud className="size-3.5" aria-hidden="true" />
            </Button>
          </ControlHintTooltip>
        </div>
      ) : null}

      {connectedRemoteSyncTarget ? (
        <div className="rounded-lg border border-border bg-card px-3 py-2 text-ui-base text-foreground-subtle">
          {intl.formatMessage(
            { id: "settings.mcp.remoteContext" },
            { target: remoteMcpSyncTargetLabel },
          )}
        </div>
      ) : null}

      {!mcpProjectionReady ? (
        <PluginLoadingState label={intl.formatMessage({ id: "common.loading" })} />
      ) : hasEmptySearchResult ? (
        <PluginSearchEmptyState
          label={intl.formatMessage({
            id: "settings.plugin.mcp.searchEmpty",
          })}
        />
      ) : null}
      <div
        className={!mcpProjectionReady || hasEmptySearchResult ? "hidden" : "space-y-6"}
        data-mcp-list-layout="grouped"
      >
        <section
          className={hideInstalledGroup ? "hidden" : "space-y-4"}
          data-mcp-plugin-group="installed"
        >
          <div data-mcp-plugin-installed-actions="true">
            <SettingsResourceGroupHeader
              actions={
                <div className="flex flex-wrap items-center gap-2">
                  {isRemoteSyncContext ? null : (
                    // Ways to add a server from an existing source share one menu; New stays visible.
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button type="button" variant="outline" size="lg" data-testid="mcp-add-from-menu">
                          <Globe data-icon="inline-start" aria-hidden="true" />
                          Add from
                          <ChevronDown data-icon="inline-end" aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem data-testid="mcp-registry-open" onSelect={() => setRegistryDialogOpen(true)}>
                          <Globe aria-hidden="true" />
                          {intl.formatMessage({ id: "settings.mcp.registry.open" })}
                        </DropdownMenuItem>
                        {baseServices.mcpSyncService.listMcpPresets ? (
                          <DropdownMenuItem data-testid="mcp-presets-open" onSelect={() => setPresetsDialogOpen(true)}>
                            <Bookmark aria-hidden="true" />
                            Presets
                          </DropdownMenuItem>
                        ) : null}
                        {platform.browseLocalMcpServers ? (
                          <DropdownMenuItem data-testid="mcp-discovery-open" onSelect={() => setDiscoveryDialogOpen(true)}>
                            <Radar aria-hidden="true" />
                            Find on this network
                          </DropdownMenuItem>
                        ) : null}
                        {bundledServers.map((server) => (
                          <DropdownMenuItem
                            key={server.id}
                            data-testid="mcp-bundled-server-open"
                            data-bundled-server-id={server.id}
                            onSelect={() =>
                              handleCreateFromRegistry({
                                serverName: server.title,
                                draft: bundledMcpServerDraft(server),
                                origin: "bundled",
                                provenance: server.description,
                                requires: server.requires,
                              })
                            }
                          >
                            <PackagePlus aria-hidden="true" />
                            {server.title}
                          </DropdownMenuItem>
                        ))}
                        {baseServices.mcpBundleService ? (
                          <DropdownMenuItem data-testid="mcp-bundle-open" onSelect={() => setBundleDialogOpen(true)}>
                            <PackagePlus aria-hidden="true" />
                            Bundles…
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                  <McpReconnectOpenTasks />
                  <SettingsResourceHeaderActions
                    onRefresh={() => void handleManualRefresh()}
                    refreshing={refreshingStatusList}
                    onImport={() => setImportDialogOpen(true)}
                    onNew={handleCreate}
                    importActionId="settings.mcp.import.open"
                    newActionId="settings.mcp.create.open"
                  />
                </div>
              }
              count={installedServers.length}
              title={intl.formatMessage({
                id: "settings.plugin.mcp.installed",
              })}
            />
          </div>
          {installedServers.length > 0 ? (
            <McpServerList
              hideMetadata
              resolveBlockedReason={resolveAllowlistBlockedReason}
              servers={installedServers}
              onCreate={handleCreate}
              onEdit={handleEdit}
              onToggle={handleToggle}
              onOpenAuthorization={handleOpenAuthorization}
              onAllowSignIn={(server) => void handleAllowSignIn(server)}
              onRestart={(server) => void handleRestartServer(server)}
              {...(onCreateTask
                ? { onFixWithAgent: (server: OrvletMcpServer) => onCreateTask({ initialPrompt: buildMcpFixWithAgentPrompt(server) }) }
                : {})}
              onSignOut={
                activeWorkspacePath && services.mcpSyncService.signOutWorkspaceMcpServer
                  ? (server) => void handleSignOut(server)
                  : undefined
              }
              onInspect={
                activeWorkspacePath && services.mcpSyncService.inspectWorkspaceMcpServer
                  ? (server) => {
                      setInspectServer(server);
                      setInspectTarget({
                        serverName: server.name,
                        workspacePath: activeWorkspacePath,
                        ...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {}),
                      });
                    }
                  : undefined
              }
              emptyTitle={intl.formatMessage({ id: "settings.mcp.emptyTitle" })}
              emptyDescription={intl.formatMessage({
                id: "settings.mcp.emptyDescription",
              })}
            />
          ) : scopedServers.length === 0 && !query.trim() ? (
            <PluginInstallEmptyState
              title={intl.formatMessage({
                id: "settings.plugin.mcp.emptyInstalledTitle",
              })}
              description={intl.formatMessage({
                id: "settings.plugin.mcp.emptyInstalledDescription",
              })}
              actions={
                <>
                  <Button
                    type="button"
                    variant="default"
                    size="lg"
                    onClick={() => {
                      handleCreate();
                    }}
                  >
                    <Plus data-icon="inline-start" aria-hidden="true" />
                    {intl.formatMessage({
                      id: "settings.plugin.mcp.newServer",
                    })}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    onClick={() => setImportDialogOpen(true)}
                  >
                    <Import data-icon="inline-start" aria-hidden="true" />
                    {intl.formatMessage({ id: "settings.mcp.import.action" })}
                  </Button>
                </>
              }
            />
          ) : null}
        </section>
        {pluginMcpGroups.map((group) => (
          <section
            key={group.pluginId}
            className="space-y-4"
            data-mcp-plugin-group={group.pluginId}
          >
            <SettingsResourceGroupHeader
              count={group.items.length}
              title={resolvePluginDisplayName(
                {
                  name: group.pluginName,
                  listing: pluginListingById.get(group.pluginId),
                },
                locale,
              )}
            />
            <PluginMcpServerList
              items={group.items}
              pluginListingById={pluginListingById}
              onOpenAuthorization={handleOpenPluginAuthorization}
            />
          </section>
        ))}
        {scopeFilter === "workspace" && activeWorkspacePath ? (
          // Servers the project's own files declare need folder trust and approval
          // (specs/tool-approvals.md, "Project MCP servers").
          <ProjectMcpApprovalCard
            statuses={statusSnapshots}
            workspacePath={activeWorkspacePath}
            workspaceIdentity={activeWorkspaceIdentity}
            service={services.mcpSyncService}
            onChanged={async () => {
              await requestMcpServerStatusList({ mode: "connect", trigger: "manual" });
            }}
          />
        ) : null}
        {scopeFilter === "workspace" && activeWorkspacePath ? (
          // Servers inherited from other agent tools: read-only here (specs/config-inheritance.md).
          <InheritedMcpServerList
            workspacePath={activeWorkspacePath}
            workspaceIdentity={activeWorkspaceIdentity}
            searchQuery={query}
          />
        ) : null}
        {isRemoteSyncContext ? null : (
          <ClaudeCodeMcpSection
            onChanged={() => {
              void (async () => {
                const loaded = await loadMcpFromUserDirectory(services.mcpSyncService, activeWorkspaceIdentity);
                if (loaded) await requestMcpServerStatusList();
              })();
            }}
          />
        )}
      </div>
      {isRemoteSyncContext ? null : <ExtensionAllowlistCard allowlist={extensionAllowlist} />}
      {isRemoteSyncContext ? null : <McpBridgeSettings />}
      <McpInspectorDialog
        target={inspectTarget}
        service={services.mcpSyncService}
        {...(inspectServer && (!inspectServer.location || inspectServer.location.source === "orvlet")
          ? { onSetToolExposure: handleSetToolExposure, onSetToolAlwaysLoad: handleSetToolAlwaysLoad }
          : {})}
        onOpenChange={(open) => {
          if (!open) {
            setInspectTarget(null);
            setInspectServer(null);
          }
        }}
      />
      {isRemoteSyncContext || !baseServices.mcpBundleService ? null : (
        <McpBundleDialog
          open={bundleDialogOpen}
          onOpenChange={setBundleDialogOpen}
          service={baseServices.mcpBundleService}
          onChanged={() => {
            void (async () => {
              const loaded = await loadMcpFromUserDirectory(services.mcpSyncService, activeWorkspaceIdentity);
              if (loaded) await requestMcpServerStatusList();
            })();
          }}
        />
      )}
      {isRemoteSyncContext ? null : (
        <McpDiscoveryDialog
          open={discoveryDialogOpen}
          onOpenChange={setDiscoveryDialogOpen}
          onPick={handleCreateFromRegistry}
        />
      )}
      {isRemoteSyncContext ? null : (
        <McpPresetsDialog
          open={presetsDialogOpen}
          onOpenChange={setPresetsDialogOpen}
          service={baseServices.mcpSyncService}
          onUse={(preset) =>
            handleCreateFromRegistry({
              serverName: preset.title ?? preset.name,
              draft: mcpPresetToServerDraft(preset),
              origin: "preset",
              provenance: formatMcpPresetOrigin(preset.origin),
            })
          }
        />
      )}
      <McpRegistryDialog
        open={registryDialogOpen}
        onOpenChange={setRegistryDialogOpen}
        registryService={isRemoteSyncContext ? undefined : baseServices.mcpSyncService}
        onPick={handleCreateFromRegistry}
      />
      <McpServersImportDialog
        // The dialog box is mcpStore of currentProjectPath, Only it and the present target
        // In accordance with services of host The same source; the unconformity of transition can not be allowed to import A of host persist to disk B The path.
        open={importDialogOpen && mcpStoreMatchesActiveWorkspace}
        workspacePath={currentProjectPath}
        workspaceIdentity={activeWorkspaceIdentity}
        settingsSyncService={services.settingsSyncService}
        onOpenChange={setImportDialogOpen}
        onImported={async () => {
          await loadMcpFromUserDirectory(services.mcpSyncService, activeWorkspaceIdentity);
        }}
      />
      <RemoteSyncDialogs
        canSyncSkills={false}
        canSyncMcp={Boolean(connectedRemoteSyncTarget && activeWorkspacePath)}
        skillOpen={false}
        mcpOpen={remoteMcpSyncOpen}
        onSkillOpenChange={() => {}}
        onMcpOpenChange={setRemoteMcpSyncOpen}
        localMcpSyncService={baseServices.mcpSyncService}
        remoteMcpSyncService={services.mcpSyncService}
        remoteTarget={connectedRemoteSyncTarget}
        skillWorkspacePath=""
        mcpWorkspacePath={activeWorkspacePath ?? ""}
        mcpLocalWorkspacePath={localWorkspacePath}
        onSkillsSynced={() => {}}
        onMcpSynced={async () => {
          const loaded = await loadMcpFromUserDirectory(
            services.mcpSyncService,
            activeWorkspaceIdentity,
          );
          if (loaded) {
            await requestMcpServerStatusList();
          }
        }}
      />
    </div>
  );
}
