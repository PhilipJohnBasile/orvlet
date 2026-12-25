import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { ArtifactSidePaneTab, McpAppArtifactTarget } from "./artifactSidePaneTab.js";
import { describeMcpAppToolCallApproval } from "./mcpAppApprovalText.js";
import { useMcpAppDocumentSource } from "./mcpAppDocumentSource.js";
import {
  McpAppFrame,
  type McpAppOpenImageRequest,
  type McpAppSource,
  type McpAppStatefulSource,
} from "./McpAppFrame.js";
import { useMcpAppPageToolsSource } from "./mcpAppPageToolAgentSource.js";
import { useMcpAppSamplingSource } from "./mcpAppSamplingSource.js";
import { initialToolResult, taskModelOptionValue } from "./mcpAppViewModel.js";

export { McpAppFrame, type McpAppOpenImageRequest, type McpAppSource, type McpAppStatefulSource };

/** An MCP App opened from a tool result in a task (side-pane tab). */
type ViewProps = { tab: ArtifactSidePaneTab; target: McpAppArtifactTarget };

export function McpAppView({ tab, target }: ViewProps) {
  if (target.externalAppId !== undefined) {
    return <ExternalApp key={target.externalAppId} tab={tab} target={target} externalAppId={target.externalAppId} />;
  }
  return <NativeApp tab={tab} target={target} />;
}

// External documents cannot create native page tools, read workspace files or sample the task model.
function ExternalApp({ tab, target, externalAppId }: ViewProps & { externalAppId: string }) {
  const { orvletAgentService: agent } = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const source = useMemo<McpAppSource>(() => {
    const owner = {
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
      sessionId: target.sessionId, serverName: target.serverName, externalAppId,
    };
    return {
      key: JSON.stringify([tab.workspaceKey, tab.remoteSessionId, target.sessionId, externalAppId]),
      workspaceKey: tab.workspaceKey, serverName: target.serverName, externalAppId,
      toolName: target.toolName, resourceUri: target.resourceUri,
      readResource: async (uri) => {
        if (!agent.readMcpAppResource) throw Error("This external app is unavailable.");
        return agent.readMcpAppResource({ ...owner, uri });
      },
      callTool: async (toolName, args) => {
        if (!agent.callMcpAppTool) throw Error("External app tool calls are unavailable.");
        return agent.callMcpAppTool({ ...owner, toolName, arguments: args });
      },
      toolData: { input: target.toolInput ?? {}, result: initialToolResult(target) },
      toolCallMayAsk: () => true,
    };
  }, [agent, externalAppId, tab, target]);
  return <McpAppFrame source={source} approvalText="Runs in an isolated sandbox without network access. Each external tool call requires your approval in the task." />;
}

function NativeApp({ tab, target }: ViewProps) {
  const services = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const agent = services.orvletAgentService;
  const taskModeId = useOrvletSessionStore((storeState) => {
    const options = selectWorkspaceOrvletState(storeState, tab.workspacePath, tab.workspaceIdentity)
      .taskConfigOptionsByTaskId[target.sessionId];
    const mode = options?.find((option) => option.category === "mode")?.currentValue;
    return typeof mode === "string" && mode.length > 0 ? mode : null;
  });
  const taskModelValue = useOrvletSessionStore((storeState) =>
    taskModelOptionValue(
      selectWorkspaceOrvletState(storeState, tab.workspacePath, tab.workspaceIdentity).taskConfigOptionsByTaskId[
        target.sessionId
      ],
    ),
  );
  // Read at call time: the task's mode and model can change while the app is open.
  const taskModeRef = useRef(taskModeId);
  const taskModelRef = useRef(taskModelValue);
  useLayoutEffect(() => {
    taskModeRef.current = taskModeId;
    taskModelRef.current = taskModelValue;
  });
  const readTaskModel = useCallback(() => taskModelRef.current, []);
  // Row 1621: sampling through the task's model, only when this window's agent has that owner.
  const sampling = useMcpAppSamplingSource({
    agent,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    taskId: target.sessionId,
    taskModelValue: readTaskModel,
  });
  // Row 1621: a document binding declared by the opening tool result, local workspaces only.
  const document = useMcpAppDocumentSource({
    fileService: services.fileService,
    workspaceRoot: tab.workspacePath,
    remote: Boolean(tab.remoteSessionId),
    structuredContentJson: target.structuredContentJson,
  });
  // Row 1621: page-registered tools are published to this task's session while mounted.
  const pageTools = useMcpAppPageToolsSource({
    agent,
    serverName: target.serverName,
    target: {
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
      sessionId: target.sessionId,
    },
  });
  const source = useMemo<McpAppSource>(() => {
    const sessionTarget = {
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      sessionId: target.sessionId,
    };
    return {
      key: `${tab.id}:${target.toolCallId}`,
      liveKey: tab.id,
      workspaceKey: tab.workspaceKey,
      serverName: target.serverName,
      toolName: target.toolName,
      resourceUri: target.resourceUri,
      readResource: async (uri) => {
        if (!agent.readMcpAppResource) throw new Error("MCP Apps are not available in this window");
        return agent.readMcpAppResource({ ...sessionTarget, serverName: target.serverName, uri });
      },
      callTool: async (name, args) => {
        if (!agent.callMcpAppTool) throw new Error("MCP Apps are not available");
        toast(`Approval needed in the task for ${target.serverName}: ${name}`);
        return agent.callMcpAppTool({ ...sessionTarget, serverName: target.serverName, toolName: name, arguments: args });
      },
      toolData: {
        input: target.toolInput ?? {},
        result: initialToolResult(target),
        ...(target.toolFailed ? { cancelledReason: "The tool call failed" } : {}),
        ...(target.toolPending ? { pending: true } : {}),
      },
      // Row 1538: the instance is this task's tool call of this server/resource in this workspace.
      stateful: {
        instance: {
          workspaceKey: tab.workspaceKey,
          remoteSessionId: tab.remoteSessionId ?? null,
          taskId: target.sessionId,
          toolCallId: target.toolCallId,
          serverName: target.serverName,
          resourceUri: target.resourceUri,
        },
        modelContextWorkspacePath: tab.workspacePath,
        ...(document ? { document } : {}),
        ...(pageTools ? { pageTools } : {}),
        ...(sampling ? { sampling } : {}),
      },
      // The approval of an app tool call appears in the task, which full screen would hide; under
      // Full access the call does not ask.
      toolCallMayAsk: () => taskModeRef.current !== "yolo",
    };
  }, [agent, document, pageTools, sampling, tab.id, tab.remoteSessionId, tab.workspaceIdentity, tab.workspaceKey, tab.workspacePath, target]);
  return <McpAppFrame source={source} approvalText={describeMcpAppToolCallApproval(taskModeId)} />;
}
