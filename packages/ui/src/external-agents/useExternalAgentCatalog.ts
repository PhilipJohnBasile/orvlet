/**
 * The external agent catalog of the host that runs a workspace (specs/external-agents.md), read
 * through that host's IExternalAgentService. Reads on demand (menu open, Settings mount) and after
 * a change; never polls.
 */
import type { AgentSignInApi } from "@/settings/AgentSignInPanel.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ExternalAgentCompactionSettings,
  ExternalAgentListResult,
} from "@orvlet/shared/external-agents";
import type { AcpRegistry, ExternalAgentCustomEntryInput, IExternalAgentService } from "@orvlet/services";
import type { CursorDiskConfigSummary } from "@orvlet/shared/cursor-local";
import type { OpenCodeServerView } from "@orvlet/shared/opencode-server";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/** Window signal after accepted agent configuration or catalog changes; never carries credentials. */
export const EXTERNAL_AGENTS_CHANGED_EVENT = "orvlet:external-agents-changed";

export interface ExternalAgentCatalogState {
  result: ExternalAgentListResult | null;
  /** Per-agent Orvlet MCP tool selection (row 3100); an absent entry means off. */
  mcpTools: Record<string, readonly string[]>;
  /** Agents whose approvals follow the task's permission mode (row 3098); empty by default. */
  modeApprovals: Record<string, boolean>;
  /** Agents that may run commands through Orvlet terminals (row 3099); empty by default. */
  clientTerminals: Record<string, boolean>;
  loading: boolean;
  /** The host does not offer external agents (for example an older remote host). */
  unavailable: boolean;
  error: string | null;
  /** Reads the agent list again and returns what it read (null when the Host offers none), so a caller never reads stale state. */
  refresh: () => Promise<ExternalAgentListResult | null>;
  saveCustomAgent: (entry: ExternalAgentCustomEntryInput, previousId?: string) => Promise<void>;
  removeCustomAgent: (id: string) => Promise<void>;
  /** Turns a built-in agent off or on (row 3108); its tasks stay. */
  saveBuiltInDisabled: (id: string, disabled: boolean) => Promise<void>;
  /** One explicit request to the public ACP Registry (specs/external-agents.md). */
  fetchRegistry: () => Promise<AcpRegistry>;
  /** Runs the agent's `--version` once (the user opened its card). */
  getAgentVersion: (id: string) => Promise<string | undefined>;
  /** The agent's own sign-in (row 3097). */
  signIn: (id: string) => AgentSignInApi;
  /** The agent's own sessions for a project, and the memory of which task was imported from which (row 3101). */
  listSessions: (id: string, workspacePath: string) => ReturnType<IExternalAgentService["listAgentSessions"]>;
  recordSessionImport: (params: { id: string; nativeSessionId: string; workspacePath: string; taskId: string }) => Promise<void>;
  /** Runs the tool's own update command; `confirmedCommand` is the exact line the user saw. */
  updateAgent: (id: string, confirmedCommand: string) => Promise<{ ok: boolean; output: string }>;
  /** Runs the tool's own sign-out command; `confirmedCommand` is the exact line the user saw. */
  signOutAgent: (id: string, confirmedCommand: string) => Promise<{ ok: boolean; output: string }>;
  /** Installs a registry agent; the caller has the user's confirmation. */
  installRegistryAgent: (id: string) => Promise<void>;
  /** Turns the scoped Orvlet MCP bridge on or off for one agent. */
  saveMcpTools: (id: string, tools: readonly string[]) => Promise<void>;
  /** Opts one agent in or out of mode-aware approvals. */
  saveModeApproval: (id: string, enabled: boolean) => Promise<void>;
  saveClientTerminal: (id: string, enabled: boolean) => Promise<void>;
  /** Saves Claude's local auto-compact and idle-return preferences. */
  saveCompactionSettings: (id: string, settings: ExternalAgentCompactionSettings) => Promise<void>;
  /** Saves an already running OpenCode server URL/password and checks its version once. */
  saveOpenCodeServer: (input: { id: string; url: string; password?: string }) => Promise<OpenCodeServerView>;
  /** One explicit version check of the saved OpenCode server. */
  testOpenCodeServer: (id: string) => Promise<OpenCodeServerView>;
  /** One explicit refresh of models, commands and skills, retaining the last catalog on failure. */
  refreshOpenCodeServer: (id: string) => Promise<OpenCodeServerView>;
  /** Forgets the OpenCode server URL and password. */
  removeOpenCodeServer: (id: string) => Promise<OpenCodeServerView>;
  /** Saves a user-supplied Cursor API key in Orvlet's OS-backed credential store (row 3109). */
  saveCursorApiKey: (apiKey: string) => Promise<void>;
  /** Forgets Orvlet's stored Cursor API key without touching Cursor's own auth store. */
  clearCursorApiKey: () => Promise<void>;
  /** Read-only inspection of Cursor's on-disk MCP server and plugin configurations. */
  inspectCursorConfig: (workspacePath?: string) => Promise<CursorDiskConfigSummary>;
}

export function useExternalAgentCatalog(target: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  /** When false nothing is read until `refresh` is called. */
  loadOnMount?: boolean;
  /** Watch for Host changes while leaving the initial read to a debounced picker. */
  watchAvailability?: boolean;
}): ExternalAgentCatalogState {
  const resolution = useWorkspaceServicesResolution(
    target.workspacePath?.trim() || null,
    undefined,
    target.workspaceIdentity?.trim() || null,
  );
  const service = resolution.services.externalAgentService;
  const rpcReady = resolution.rpcReady;
  const [result, setResult] = useState<ExternalAgentListResult | null>(null);
  const [mcpTools, setMcpTools] = useState<Record<string, readonly string[]>>({});
  const [modeApprovals, setModeApprovals] = useState<Record<string, boolean>>({});
  const [clientTerminals, setClientTerminals] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(target.loadOnMount !== false);
  const [error, setError] = useState<string | null>(null);
  const versionRef = useRef(0);
  const unavailable = !service;

  const refresh = useCallback(async () => {
    if (!rpcReady || !service) {
      setLoading(false);
      return null;
    }
    const version = versionRef.current + 1;
    versionRef.current = version;
    setLoading(true);
    try {
      const [next, tools, modes, terminals] = await Promise.all([
        service.listAgents(),
        service.getMcpTools().catch(() => ({ tools: {} })),
        Promise.resolve().then(() => service.getModeApprovals()).catch(() => ({ agents: {} })),
        Promise.resolve().then(() => service.getClientTerminals()).catch(() => ({ agents: {} })),
      ]);
      if (versionRef.current !== version) return next;
      setResult(next);
      setMcpTools({ ...tools.tools });
      setModeApprovals({ ...modes.agents });
      setClientTerminals({ ...terminals.agents });
      setError(null);
      return next;
    } catch (cause) {
      if (versionRef.current !== version) return null;
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[external-agents] listing agents failed", { error: message });
      setError(`The agent list could not be read: ${message}`);
      return null;
    } finally {
      if (versionRef.current === version) setLoading(false);
    }
  }, [rpcReady, service]);

  useEffect(() => {
    if (target.loadOnMount === false && !target.watchAvailability) return;
    const onChanged = () => void refresh();
    const subscription = rpcReady ? service?.onDidChangeAvailability?.(onChanged) : undefined;
    window.addEventListener(EXTERNAL_AGENTS_CHANGED_EVENT, onChanged);
    if (target.loadOnMount !== false) void refresh();
    return () => {
      versionRef.current++;
      subscription?.dispose();
      window.removeEventListener(EXTERNAL_AGENTS_CHANGED_EVENT, onChanged);
    };
  }, [refresh, rpcReady, service, target.loadOnMount, target.watchAvailability]);

  const saveCustomAgent = useCallback(
    async (entry: ExternalAgentCustomEntryInput, previousId?: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.saveCustomAgent({ entry, ...(previousId ? { previousId } : {}) });
      setResult(next);
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
    },
    [service],
  );

  const saveMcpTools = useCallback(
    async (id: string, tools: readonly string[]) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.saveMcpTools({ id, tools });
      setMcpTools({ ...next.tools });
    },
    [service],
  );

  const saveBuiltInDisabled = useCallback(
    async (id: string, disabled: boolean) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.saveBuiltInDisabled({ id, disabled });
      setResult(next);
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
    },
    [service],
  );

  const saveModeApproval = useCallback(
    async (id: string, enabled: boolean) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.saveModeApproval({ id, enabled });
      setModeApprovals({ ...next.agents });
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
    },
    [service],
  );

  const saveClientTerminal = useCallback(
    async (id: string, enabled: boolean) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.saveClientTerminal({ id, enabled });
      setClientTerminals({ ...next.agents });
    },
    [service],
  );

  const saveCompactionSettings = useCallback(
    async (id: string, settings: ExternalAgentCompactionSettings) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.saveCompactionSettings({ id, settings });
      setResult(next);
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
    },
    [service],
  );

  const removeCustomAgent = useCallback(
    async (id: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.removeCustomAgent({ id });
      setResult(next);
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
    },
    [service],
  );

  const fetchRegistry = useCallback(async () => {
    if (!service) throw new Error("Coding agents are not available on this host.");
    return service.fetchRegistry();
  }, [service]);

  const getAgentVersion = useCallback(
    async (id: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      return (await service.getAgentVersion({ id })).version;
    },
    [service],
  );

  const signIn = useCallback(
    (id: string): AgentSignInApi => {
      const need = () => { if (!service) throw new Error("Coding agents are not available on this host."); return service; };
      return {
        start: () => need().startAgentSignIn({ id }),
        authenticate: (sessionId, methodId) => need().authenticateAgent({ sessionId, methodId }),
        state: (sessionId) => need().getAgentSignInState({ sessionId }),
        cancel: (sessionId) => need().cancelAgentSignIn({ sessionId }),
        signOut: (sessionId) => need().signOutAgentSession({ sessionId }),
        prepareTerminal: (sessionId, methodId, cwd) => need().prepareSignInTerminal({ id, sessionId, methodId, cwd }),
        close: (sessionId) => need().closeAgentSignIn({ sessionId }),
      };
    },
    [service],
  );

  const listSessions = useCallback(
    async (id: string, workspacePath: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      return service.listAgentSessions({ id, workspacePath });
    },
    [service],
  );

  const recordSessionImport = useCallback(
    async (params: { id: string; nativeSessionId: string; workspacePath: string; taskId: string }) => {
      if (!service) return;
      await service.recordAgentSessionImport(params);
    },
    [service],
  );

  const signOutAgent = useCallback(
    async (id: string, confirmedCommand: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      return service.signOutAgent({ id, confirmedCommand });
    },
    [service],
  );

  const updateAgent = useCallback(
    async (id: string, confirmedCommand: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      return service.updateAgent({ id, confirmedCommand });
    },
    [service],
  );

  const installRegistryAgent = useCallback(
    async (id: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.installRegistryAgent({ id, confirmedDownload: true });
      setResult(next);
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
    },
    [service],
  );

  const saveOpenCodeServer = useCallback(
    async (input: { id: string; url: string; password?: string }) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.saveOpenCodeServer(input);
      await refresh();
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
      return next;
    },
    [refresh, service],
  );

  const testOpenCodeServer = useCallback(
    async (id: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.testOpenCodeServer({ id });
      await refresh();
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
      return next;
    },
    [refresh, service],
  );

  const refreshOpenCodeServer = useCallback(
    async (id: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.refreshOpenCodeServer({ id });
      await refresh();
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
      return next;
    },
    [refresh, service],
  );

  const removeOpenCodeServer = useCallback(
    async (id: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.removeOpenCodeServer({ id });
      await refresh();
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
      return next;
    },
    [refresh, service],
  );

  const saveCursorApiKey = useCallback(
    async (apiKey: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.saveCursorApiKey({ apiKey });
      setResult(next);
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
    },
    [service],
  );

  const clearCursorApiKey = useCallback(
    async () => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      const next = await service.clearCursorApiKey();
      setResult(next);
      window.dispatchEvent(new Event(EXTERNAL_AGENTS_CHANGED_EVENT));
    },
    [service],
  );

  const inspectCursorConfig = useCallback(
    async (workspacePath?: string) => {
      if (!service) throw new Error("Coding agents are not available on this host.");
      return service.inspectCursorConfig({ ...(workspacePath ? { workspacePath } : {}) });
    },
    [service],
  );

  return {
    result,
    mcpTools,
    modeApprovals,
    clientTerminals,
    loading,
    unavailable,
    error,
    refresh,
    saveCustomAgent,
    removeCustomAgent,
    saveBuiltInDisabled,
    saveMcpTools,
    saveModeApproval,
    saveClientTerminal,
    saveCompactionSettings,
    fetchRegistry,
    getAgentVersion,
    signIn,
    listSessions,
    recordSessionImport,
    updateAgent,
    signOutAgent,
    installRegistryAgent,
    saveOpenCodeServer,
    testOpenCodeServer,
    refreshOpenCodeServer,
    removeOpenCodeServer,
    saveCursorApiKey,
    clearCursorApiKey,
    inspectCursorConfig,
  };
}
