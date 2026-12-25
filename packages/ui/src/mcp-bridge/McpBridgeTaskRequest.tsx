import { McpBridgeChildStart } from "./McpBridgeChildStart.js";
// Conversation snapshots for bridge reads stay owned by this window's V4 conversation leases.
import {
  mcpBridgeParamsSchemas,
  type IdeContext,
  type McpBridgeError,
  type McpBridgeWindowRequest,
} from "@orvlet/shared";
import type {
  AgentManagerEntry,
  AgentManagerGroup,
  AgentManagerProjectInput,
} from "@/agent-manager/agentManagerModel.js";
import {
  buildMcpBridgeTasks,
  findIdeContextProject,
  isDelegatedSubagentTask,
  mcpBridgeEntryScope,
  mcpBridgeProjectScope,
  mcpBridgeTextWithIdeContext,
  workspaceKeyOf,
} from "@/mcp-bridge/mcpBridgeProjection.js";
import type { RemoteFormat } from "@/remote-control/remoteControlProjection.js";
import {
  TaskDiffWorker,
  TaskReadWorker,
  TaskStartWorker,
} from "./McpBridgeConversationWorkers.js";
import { TaskSendWorker } from "@/mcp-bridge/McpBridgeTaskSend.js";
import { V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

type Respond = (
  outcome: { ok: true; result: unknown } | { ok: false; error: McpBridgeError },
) => void;

export function McpBridgeTaskRequest({
  request,
  entries,
  groups,
  projects,
  untitled,
  format,
  startProject,
  sendEntry,
  respond,
}: {
  request: McpBridgeWindowRequest;
  entries: ReadonlyMap<string, AgentManagerEntry>;
  groups: readonly AgentManagerGroup[];
  projects: readonly AgentManagerProjectInput[];
  untitled: string;
  format: RemoteFormat;
  startProject: (params: { workspace: string; context?: IdeContext }) => AgentManagerProjectInput | undefined;
  sendEntry: (params: { taskId: string; context?: IdeContext }) => AgentManagerEntry | undefined;
  respond: Respond;
}) {
  if (request.method === "tasks.read") {
    const params = mcpBridgeParamsSchemas["tasks.read"].safeParse(request.params);
    const entry = params.success ? entries.get(params.data.taskId) : undefined;
    if (!params.success || !entry) return null;
    return (
      <V4PaneConversationProvider scope={mcpBridgeEntryScope(entry)}>
        <TaskReadWorker taskId={entry.taskId} delegated={isDelegatedSubagentTask(entry.taskId, groups)} title={entry.title || untitled} format={format} respond={respond} />
      </V4PaneConversationProvider>
    );
  }

  if (request.method === "tasks.diff") {
    const params = mcpBridgeParamsSchemas["tasks.diff"].safeParse(request.params);
    const project = params.success ? findIdeContextProject(projects, params.data.workspace) : undefined;
    const task =
      params.success && project
        ? buildMcpBridgeTasks(groups, untitled, params.data.workspace).find(
            (item) => item.taskId === params.data.taskId && !item.remote,
          )
        : undefined;
    const entry = params.success ? entries.get(params.data.taskId) : undefined;
    if (
      !params.success ||
      !project ||
      !task ||
      !entry ||
      entry.remoteSessionId ||
      workspaceKeyOf(entry) !== params.data.workspace
    )
      return null;
    return (
      <V4PaneConversationProvider scope={mcpBridgeEntryScope(entry)}>
        <TaskDiffWorker
          taskId={task.taskId}
          workspace={params.data.workspace}
          title={task.title}
          respond={respond}
        />
      </V4PaneConversationProvider>
    );
  }

  if (request.method === "tasks.send") {
    const params = mcpBridgeParamsSchemas["tasks.send"].safeParse(request.params);
    const entry = params.success ? sendEntry(params.data) : undefined;
    if (!params.success || !entry) return null;
    return (
      <V4PaneConversationProvider scope={mcpBridgeEntryScope(entry)}>
        <TaskSendWorker
          taskId={entry.taskId}
          text={mcpBridgeTextWithIdeContext(params.data.text, params.data.context)}
          outputSchema={params.data.outputSchema}
          respond={respond}
        />
      </V4PaneConversationProvider>
    );
  }

  if (request.method === "tasks.start") {
    const params = mcpBridgeParamsSchemas["tasks.start"].safeParse(request.params);
    const project = params.success ? startProject(params.data) : undefined;
    if (!params.success || !project) return null;
    if (params.data.delegation) return <McpBridgeChildStart project={project} params={params.data} respond={respond} />;
    return (
      <V4PaneConversationProvider scope={mcpBridgeProjectScope(project)}>
        <TaskStartWorker
          workspace={workspaceKeyOf(project)}
          prompt={params.data.prompt}
          mode={params.data.mode}
          context={params.data.context}
          provider={params.data.provider}
          model={params.data.model}
          modelOptions={params.data.modelOptions}
          outputSchema={params.data.outputSchema}
          respond={respond}
        />
      </V4PaneConversationProvider>
    );
  }

  return null;
}
