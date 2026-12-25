// An A2UI surface returned by an MCP tool (specs/a2ui-surfaces.md, "Where surfaces come from"). The
// agent runtime copied the bounded resource text into the result display; this draws it under the
// MCP row, labelled with the server, in the task's own scope.
import { useMemo, type ReactNode } from "react";
import { toast } from "@/components/ui/toast.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { A2uiSurfaceBlock } from "./A2uiSurfaceBlock.js";
import type { A2uiMcpBinding } from "./A2uiParts.js";

/** The captured A2UI messages of an MCP row, or null. */
export function readMcpA2uiMessages(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const display = (raw as { display?: unknown }).display;
  if (typeof display !== "object" || display === null) return null;
  const record = display as Record<string, unknown>;
  return record.kind === "mcp_tool" && typeof record.a2uiMessagesJson === "string" && record.a2uiMessagesJson.length <= 64 * 1024
    ? record.a2uiMessagesJson
    : null;
}

/** The real MCP server name of an MCP row (not its label), or null. */
export function readMcpA2uiServer(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const display = (raw as { display?: unknown }).display;
  if (typeof display !== "object" || display === null) return null;
  const record = display as Record<string, unknown>;
  return record.kind === "mcp_tool" && typeof record.serverName === "string" && record.serverName ? record.serverName : null;
}

const OVERSIZE = '{"orvletA2uiCapture":"tooLarge"}';

interface Target {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
}

/** Binds tool calls to the surface's own server through the task's MCP path (approvals apply). */
function WithToolCalls(props: { target: Target; serverName: string; children: (mcp: A2uiMcpBinding) => ReactNode }) {
  const { target, serverName } = props;
  const services = useWorkspaceServices(target.workspacePath, target.remoteSessionId, target.workspaceIdentity);
  const agent = services.orvletAgentService;
  const mcp = useMemo<A2uiMcpBinding>(
    () => ({
      serverName,
      call: async (tool, args) => {
        if (!agent.callMcpAppTool) throw new Error("Tool calls are not available in this window");
        toast(`Approval needed in the task for ${serverName}: ${tool}`);
        return agent.callMcpAppTool({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          sessionId: target.sessionId,
          serverName,
          toolName: tool,
          arguments: args,
        });
      },
    }),
    [agent, serverName, target.sessionId, target.workspaceIdentity, target.workspacePath],
  );
  return <>{props.children(mcp)}</>;
}

export function McpA2uiSurface(props: { raw: unknown; toolCallId: string; serverLabel: string; workspacePath: string; finished: boolean }) {
  const opener = useArtifactOpener();
  const hasServices = useOptionalServices() !== null;
  if (!props.finished) return null;
  const messages = readMcpA2uiMessages(props.raw);
  if (!messages) return null;
  if (messages === OVERSIZE)
    return (
      <p role="status" className="text-ui-sm text-foreground-subtle">
        This tool returned an interface larger than 64 KiB, so it is not shown. Review the original tool result.
      </p>
    );
  const workspaceKey = opener?.workspaceIdentity?.trim() || props.workspacePath;
  const sessionId = opener?.taskId ?? null;
  const serverName = readMcpA2uiServer(props.raw);
  const block = (mcp: A2uiMcpBinding | null) => (
    <A2uiSurfaceBlock
      source={messages}
      sourceLabel={props.serverLabel}
      stateKey={JSON.stringify([workspaceKey, sessionId, props.toolCallId, "a2ui"])}
      scope={sessionId ? { workspaceKey, sessionId, responseKey: props.toolCallId, workspacePath: props.workspacePath || undefined } : null}
      mcp={mcp}
    />
  );
  if (!hasServices || !sessionId || !serverName) return block(null);
  const target: Target = {
    workspacePath: opener?.workspacePath || props.workspacePath,
    ...(opener?.workspaceIdentity?.trim() ? { workspaceIdentity: opener.workspaceIdentity } : {}),
    ...(opener?.remoteSessionId ? { remoteSessionId: opener.remoteSessionId } : {}),
    sessionId,
  };
  return (
    <WithToolCalls target={target} serverName={serverName}>
      {block}
    </WithToolCalls>
  );
}
