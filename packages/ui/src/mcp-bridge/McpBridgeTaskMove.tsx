import { selectTaskMoveProjection } from "@orvlet/shared/task-workspace-move";
import { useEffect, useRef } from "react";
import {
  mcpBridgeError,
  mcpBridgeParamsSchemas,
  type McpBridgeError,
  type McpBridgeWindowRequest,
} from "@orvlet/shared/mcp-bridge";
import type {
  AgentManagerEntry,
  AgentManagerProjectInput,
} from "@/agent-manager/agentManagerModel.js";
import { moveTaskToOpenWorkspace } from "@/app-control/taskWorkspaceMove.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";

/** Mounted only after Main's native confirmation, on the task's owning window. */
export function McpBridgeTaskMove(props: {
  request: McpBridgeWindowRequest;
  projects: readonly AgentManagerProjectInput[];
  taskEntries: readonly AgentManagerEntry[];
  respond(outcome: { ok: true; result: unknown } | { ok: false; error: McpBridgeError }): void;
}) {
  // Projection removal is an expected consequence after dispatch; keep the admitted route pinned.
  const admitted = useRef<AgentManagerEntry | undefined>(undefined);
  let entry: AgentManagerEntry | undefined;
  let message: string | undefined;
  try {
    if (admitted.current) entry = admitted.current;
    else {
      const params = mcpBridgeParamsSchemas["tasks.move"].parse(props.request.params);
      if (!params.sourceWorkspace) throw new Error("The approved source workspace is missing.");
      const selected = selectTaskMoveProjection(props.taskEntries.map(item => ({ taskId: item.taskId, workspace: item.workspaceIdentity?.trim() || item.workspacePath, createdAt: item.createdAt })), params.taskId, params.workspace, { sourceWorkspace: params.sourceWorkspace, recoveryIdentity: params.recoveryIdentity });
      entry = props.taskEntries.find(item => item.taskId === params.taskId && (item.workspaceIdentity?.trim() || item.workspacePath) === selected.sourceWorkspace);
      if (!entry) throw new Error("The approved source workspace is no longer present.");
    }
  } catch (error) { message = error instanceof Error ? error.message : "The task move is unavailable."; }
  useEffect(() => { if (message) props.respond({ ok: false, error: mcpBridgeError("refused", message) }); }, [message, props.respond]);
  return entry ? <McpBridgeTaskMoveWorker {...props} entry={entry} onAdmit={() => { admitted.current = entry; }} /> : null;
}

function McpBridgeTaskMoveWorker({ request, entry, projects, respond, onAdmit }: {
  onAdmit(): void;
  request: McpBridgeWindowRequest;
  entry: AgentManagerEntry;
  projects: readonly AgentManagerProjectInput[];
  respond(outcome: { ok: true; result: unknown } | { ok: false; error: McpBridgeError }): void;
}) {
  const resolution = useWorkspaceServicesResolution(
    entry.workspacePath,
    entry.remoteSessionId ?? null,
    entry.workspaceIdentity ?? null,
  );
  const latest = useRef({ projects, respond });
  latest.current = { projects, respond };
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    if (!resolution.rpcReady) {
      const timer = setTimeout(
        () =>
          latest.current.respond({
            ok: false,
            error: mcpBridgeError("unavailable", "The task workspace is disconnected."),
          }),
        15_000,
      );
      return () => clearTimeout(timer);
    }
    started.current = true;
    onAdmit();
    const params = mcpBridgeParamsSchemas["tasks.move"].parse(request.params);
    void moveTaskToOpenWorkspace(
      resolution.services.orvletTaskService,
      {
        workspacePath: entry.workspacePath,
        workspaceIdentity: entry.workspaceIdentity,
        remoteSessionId: entry.remoteSessionId ?? undefined,
      },
      params.taskId,
      params.workspace,
      latest.current.projects,
      params.sourceWorkspace,
      params.recoveryIdentity,
    )
      .then((result) => latest.current.respond({ ok: true, result }))
      .catch((error: unknown) =>
        latest.current.respond({
          ok: false,
          error: mcpBridgeError(
            "refused",
            error instanceof Error ? error.message : "The task could not move.",
          ),
        }),
      );
    return undefined;
  }, [entry, request, onAdmit, resolution.rpcReady, resolution.services.orvletTaskService]);
  return null;
}
