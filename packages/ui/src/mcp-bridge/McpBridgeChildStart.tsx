// Confirmed public child starts use the workspace task service's ordinary worker admission.
import { useEffect, useRef } from "react";
import { mcpBridgeError, type McpBridgeError, type McpBridgeParams } from "@orvlet/shared/mcp-bridge";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };
export function McpBridgeChildStart({ project, params, respond }: {
  project: AgentManagerProjectInput;
  params: McpBridgeParams<"tasks.start">;
  respond(outcome: Outcome): void;
}) {
  const resolution = useWorkspaceServicesResolution(project.workspacePath, project.endpointKey ?? null, project.workspaceIdentity ?? null);
  const service = resolution.services.orvletTaskService;
  const response = useRef(respond);
  response.current = respond;
  const pending = useRef<Promise<Outcome> | null>(null);
  useEffect(() => {
    if (!resolution.rpcReady) return;
    let active = true;
    const delegation = params.delegation;
    if (!delegation) return;
    pending.current ??= service.startAppControlWorker({
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      ...delegation,
      operation: {
        kind: "start_worker", prompt: params.prompt, open: false,
        ...(params.externalAgent ? { externalAgent: params.externalAgent } : {
          modelSelection: { providerId: params.provider!, modelId: params.model! },
        }),
      },
    }).then(result => result.ok && result.task
      ? { ok: true as const, result: { taskId: result.task.taskId, workspace: params.workspace } }
      : { ok: false as const, error: mcpBridgeError("refused", result.message) })
      .catch(() => ({ ok: false as const, error: mcpBridgeError("unavailable", "The child assignment could not be confirmed. Retry with the same request id.") }));
    void pending.current.then(outcome => { if (active) response.current(outcome); });
    return () => { active = false; };
  }, [resolution.rpcReady, service, project, params]);
  return null;
}
