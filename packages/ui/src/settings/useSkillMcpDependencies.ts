import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IMcpSyncService, ISkillsService } from "@orvlet/services";
import {
  skillMcpDependencySnapshotSchema,
  skillMcpDependencyInstallResultSchema,
  type NativeMcpServerRecord,
  type SkillMcpDependencySnapshot,
} from "@orvlet/shared";
import { getErrorMessage } from "@/lib/errorMessage.js";

export interface SkillMcpDependencyTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  skillId: string;
  skillsService: ISkillsService;
  mcpSyncService: IMcpSyncService;
  rpcReady: boolean;
}

/** A projection of one Host's installed skill and persisted MCP configuration, never runtime health. */
export function useSkillMcpDependencies(input: SkillMcpDependencyTarget) {
  const { workspacePath, workspaceIdentity, skillId, skillsService, mcpSyncService, rpcReady } =
    input;
  const key = workspaceIdentity?.trim() || workspacePath;
  const scope = useMemo(
    () => ({ key, workspacePath, skillId, skillsService, mcpSyncService, rpcReady }),
    [key, workspacePath, skillId, skillsService, mcpSyncService, rpcReady],
  );
  const owner = useRef(scope);
  owner.current = scope;
  const sequence = useRef(0),
    pending = useRef<object | null>(null);
  const empty = {
    scope,
    data: null as SkillMcpDependencySnapshot | null,
    servers: [] as NativeMcpServerRecord[],
    loading: rpcReady,
    installing: false,
    error: "",
    success: "",
  };
  const [state, setState] = useState(empty);
  const shown = state.scope === scope ? state : empty;
  const refresh = useCallback(async () => {
    if (owner.current !== scope || pending.current === scope) return;
    const request = ++sequence.current;
    setState({
      scope,
      data: null,
      servers: [],
      loading: rpcReady,
      installing: false,
      error: "",
      success: "",
    });
    if (!rpcReady) return;
    try {
      const [raw, configured] = await Promise.all([
        skillsService.getMcpDependencies({ workspacePath, workspaceIdentity, skillId }),
        mcpSyncService.loadMcpFromUserDirectory({ workspacePath }),
      ]);
      const data = skillMcpDependencySnapshotSchema.parse(raw);
      if (owner.current === scope && request === sequence.current)
        setState({
          scope,
          data,
          servers: configured.servers,
          loading: false,
          installing: false,
          error: "",
          success: "",
        });
    } catch (error) {
      if (owner.current === scope && request === sequence.current)
        setState({
          scope,
          data: null,
          servers: [],
          loading: false,
          installing: false,
          error: getErrorMessage(error),
          success: "",
        });
    }
  }, [scope, rpcReady, skillsService, mcpSyncService, workspacePath, workspaceIdentity, skillId]);
  useEffect(() => {
    owner.current = scope;
    void refresh();
    return () => {
      sequence.current++;
      if (owner.current === scope) owner.current = { ...scope };
    };
  }, [scope, refresh]);

  const install = useCallback(
    async (dependencyId: string, fingerprint: string, destination: "user" | "workspace") => {
      if (
        owner.current !== scope ||
        pending.current === scope ||
        state.scope !== scope ||
        !rpcReady ||
        state.data?.fingerprint !== fingerprint
      )
        return false;
      pending.current = scope;
      const request = ++sequence.current;
      setState((current) => ({ ...current, installing: true, error: "", success: "" }));
      try {
        const result = skillMcpDependencyInstallResultSchema.parse(
          await mcpSyncService.installSkillMcpDependency({
            workspacePath,
            workspaceIdentity,
            skillId,
            fingerprint,
            dependencyId,
            scope: destination,
            confirmed: true,
          }),
        );
        if (owner.current !== scope || request !== sequence.current) return false;
        // Reload the accepted owner projection; no optimistic server insertion.
        let configured;
        try {
          configured = await mcpSyncService.loadMcpFromUserDirectory({ workspacePath });
        } catch (error) {
          if (owner.current !== scope || request !== sequence.current) return false;
          setState((current) => ({
            ...current,
            installing: false,
            success: `${result.name} was saved disabled.`,
            error: `The saved configuration could not be refreshed: ${getErrorMessage(error)}. Refresh before making another change.`,
          }));
          return true;
        }
        if (owner.current !== scope || request !== sequence.current) return false;
        setState((current) => ({
          ...current,
          installing: false,
          servers: configured.servers,
          success: `${result.name} was saved disabled. Enable and connect it in MCP settings.`,
        }));
        return true;
      } catch (error) {
        if (owner.current === scope && request === sequence.current)
          setState((current) => ({ ...current, installing: false, error: getErrorMessage(error) }));
        return false;
      } finally {
        if (pending.current === scope) pending.current = null;
      }
    },
    [scope, state, rpcReady, mcpSyncService, workspacePath, workspaceIdentity, skillId],
  );
  return { ...shown, refresh, install, scope };
}
