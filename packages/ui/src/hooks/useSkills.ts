import { useEffect, useMemo, useRef, useState } from "react";
import type { OrvletSkillReferenceCatalogEntry } from "@orvlet/shared";
import type { McpSkillDescriptor } from "@orvlet/shared/cli-and-ops/mcp-skill-slash-menu";
import { resolveCouncilChannelServiceFromAccessor } from "@orvlet/client";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

interface ConversationSkillCatalogState {
  skills: OrvletSkillReferenceCatalogEntry[];
  /** Row 3400: workspace-scoped external MCP `/server:skill` entries registered on the Local Host council channel. */
  mcpSlashSkills: readonly McpSkillDescriptor[];
  authority: "session" | "workspace" | null;
  loading: boolean;
  error: string | null;
}

interface ScopedConversationSkillCatalogState {
  scope: object | null;
  value: ConversationSkillCatalogState;
}

const EMPTY_MCP_SLASH_SKILLS: readonly McpSkillDescriptor[] = [];

const EMPTY_STATE: ConversationSkillCatalogState = {
  skills: [],
  mcpSlashSkills: EMPTY_MCP_SLASH_SKILLS,
  authority: null,
  loading: false,
  error: null,
};

const EMPTY_SCOPED_STATE: ScopedConversationSkillCatalogState = {
  scope: null,
  value: EMPTY_STATE,
};

interface UseSkillsOptions {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string | null;
  enabled: boolean;
  preferredRemoteSessionId?: string;
}

/**
 * Composer for the Skill catalog.
 * Do not prewarm drafts using the workspace's current scan authority; prewarm/existing Session must match the
 * AgentRuntime frozen snapshot authority. When workspace/session/remote attachment/runtime change,
 * the old result cannot be written back.
 */
export function useSkills(options: UseSkillsOptions): ConversationSkillCatalogState {
  const resolution = useWorkspaceServicesResolution(
    options.workspacePath,
    options.preferredRemoteSessionId,
    options.workspaceIdentity,
  );
  const [scopedState, setScopedState] =
    useState<ScopedConversationSkillCatalogState>(EMPTY_SCOPED_STATE);
  const [runtimeRevision, setRuntimeRevision] = useState(0);
  const requestSeqRef = useRef(0);
  const workspaceKey = options.workspaceIdentity?.trim() || options.workspacePath;
  const remoteSessionId =
    resolution.remoteSessionId ?? options.preferredRemoteSessionId ?? undefined;
  const services = resolution.services;
  const rpcReady = resolution.rpcReady;
  const requestKey = `${workspaceKey}|${remoteSessionId ?? "local"}|${options.sessionId ?? "draft"}|runtime:${runtimeRevision}`;

  useEffect(() => {
    if (!options.enabled || !options.sessionId || !rpcReady) return;
    const subscription = services.orvletAgentService.onAgentRuntimeRestarted((event) => {
      if (event.workspaceKey !== workspaceKey) return;
      // runtime after reconstruction workspace/session key No change, old catalog will continue to fate.
      // Clearly advancing generations, making the cold recovery new runtime Must be re-presented once Session authority.
      setRuntimeRevision((current) => current + 1);
    });
    return () => subscription.dispose();
  }, [options.enabled, options.sessionId, rpcReady, services, workspaceKey]);

  // using scope Identity isolation rendering: key After the exchange effect When not performed, it is only returning to the empty, avoiding the old Session
  // or old remote attachment of Skill In a new way Composer.
  const requestScope = useMemo(
    () => ({}),
    [options.enabled, remoteSessionId, requestKey, rpcReady, services],
  );

  useEffect(() => {
    if (!options.enabled || !options.workspacePath || !rpcReady) return;
    const seq = ++requestSeqRef.current;
    let cancelled = false;
    setScopedState({
      scope: requestScope,
      value: {
        skills: [],
        mcpSlashSkills: EMPTY_MCP_SLASH_SKILLS,
        authority: null,
        loading: true,
        error: null,
      },
    });
    const params = {
      workspacePath: options.workspacePath,
      ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    };
    services.orvletAgentService
      .getSkillReferenceCatalog(params)
      .then((result) => {
        if (cancelled || seq !== requestSeqRef.current) return;
        setScopedState((current) => {
          const prevMcpSkills =
            current.scope === requestScope ? current.value.mcpSlashSkills : EMPTY_MCP_SLASH_SKILLS;
          return {
            scope: requestScope,
            value: {
              skills: result.skills,
              mcpSlashSkills: prevMcpSkills,
              authority: result.authority,
              loading: false,
              error: null,
            },
          };
        });
      })
      .catch((error: unknown) => {
        if (cancelled || seq !== requestSeqRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[useSkills] Take the dialogue Skill catalog failed", {
          error: message,
          requestKey,
        });
        setScopedState((current) => {
          const prevMcpSkills =
            current.scope === requestScope ? current.value.mcpSlashSkills : EMPTY_MCP_SLASH_SKILLS;
          return {
            scope: requestScope,
            value: {
              skills: [],
              mcpSlashSkills: prevMcpSkills,
              authority: null,
              loading: false,
              error: message,
            },
          };
        });
      });

    // Row 3400: load workspace-scoped MCP `/server:skill` entries registered with the Local Host
    // council channel (if available on this host) without blocking or failing the primary skill catalog.
    const councilChannel = resolveCouncilChannelServiceFromAccessor(services);
    if (typeof councilChannel?.getSlashMenu === "function") {
      void councilChannel
        .getSlashMenu({
          workspacePath: options.workspacePath,
          ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
        })
        .then((menu) => {
          if (cancelled || seq !== requestSeqRef.current) return;
          const mcpSlashSkills: McpSkillDescriptor[] = menu.entries
            .filter((entry): entry is typeof entry & { server: string } => entry.origin === "mcp" && Boolean(entry.server))
            .map((entry) => ({
              server: entry.server,
              skill: entry.skill,
              description: entry.description,
            }));
          setScopedState((current) => {
            const base = current.scope === requestScope ? current.value : EMPTY_STATE;
            return {
              scope: requestScope,
              value: {
                ...base,
                mcpSlashSkills,
              },
            };
          });
        })
        .catch(() => undefined);
    }

    return () => {
      cancelled = true;
    };
  }, [
    options.enabled,
    options.sessionId,
    options.workspaceIdentity,
    options.workspacePath,
    remoteSessionId,
    requestKey,
    requestScope,
    rpcReady,
    services,
  ]);

  if (
    !options.enabled ||
    !options.workspacePath ||
    !rpcReady ||
    scopedState.scope !== requestScope
  ) {
    return EMPTY_STATE;
  }
  return scopedState.value;
}
