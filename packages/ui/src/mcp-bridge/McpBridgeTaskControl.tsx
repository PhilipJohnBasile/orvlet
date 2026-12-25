import { setMcpBridgeTaskConfig } from "./mcpBridgeTaskConfig.js";
import { McpBridgeTaskMove } from "./McpBridgeTaskMove.js";
import { mcpBridgeParamsSchemas } from "@orvlet/shared/mcp-bridge";
// `tasks.interrupt`, `tasks.update`, `tasks.setConfig` and `tasks.queue` on the window's side
// (specs/remote-mcp-access-modes.md row 3061, specs/mcp-server-mode.md row 3176).
// Main asks only after the sheet or the grant's mode and scope admitted the call. Interrupt sends the
// conversation's own Stop command through the task's lease (so log-epoch fencing and CommandInbox
// ordering apply); update calls the same task-service operations the task menu uses, and setConfig the
// ones the composer's controls use, routed by workspace identity. Queue drains go through the very
// conversation commands the queue panel uses, one CAS command at a time.
import { useEffect, useRef } from "react";
import { mcpBridgeError, type McpBridgeError, type McpBridgeWindowRequest } from "@orvlet/shared";
import {
  mcpBridgeAutomationListParamsSchema,
  mcpBridgeAutomationManageParamsSchema,
  mcpBridgeTaskInterruptParamsSchema,
  mcpBridgeTaskQueueParamsSchema,
  mcpBridgeTaskSetConfigParamsSchema,
  mcpBridgeTaskUpdateParamsSchema,
} from "@orvlet/shared/mcp-bridge";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import type { AgentManagerEntry } from "@/agent-manager/agentManagerModel.js";
import { agentManagerStopEnvelope } from "@/agent-manager/agentManagerCommands.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { findMcpBridgeProject, mcpBridgeEntryScope } from "@/mcp-bridge/mcpBridgeProjection.js";
import { runTaskQueueControl } from "@/v4/taskQueueControl.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { V4PaneConversationProvider, useV4Conversation } from "@/v4/V4ConversationContext.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };
const SNAPSHOT_TIMEOUT_MS = 15_000;
const HOST_READY_TIMEOUT_MS = 15_000;

export function isTaskControlMethod(
  method: string,
): method is "tasks.interrupt" | "tasks.update" | "tasks.setConfig" | "tasks.queue" | "tasks.move" {
  return (
    method === "tasks.move" || method === "tasks.interrupt" || method === "tasks.update" || method === "tasks.setConfig" || method === "tasks.queue"
  );
}

export function taskControlTaskId(request: McpBridgeWindowRequest): string | null {
  const schema =
    request.method === "tasks.move" ? mcpBridgeParamsSchemas["tasks.move"] : request.method === "tasks.interrupt"
      ? mcpBridgeTaskInterruptParamsSchema
      : request.method === "tasks.setConfig"
        ? mcpBridgeTaskSetConfigParamsSchema
        : request.method === "tasks.queue"
          ? mcpBridgeTaskQueueParamsSchema
          : mcpBridgeTaskUpdateParamsSchema;
  const parsed = schema.safeParse(request.params);
  return parsed.success ? parsed.data.taskId : null;
}

/** Inside a `V4PaneConversationProvider` of the task. */
export function TaskInterruptWorker({ taskId, respond }: { taskId: string; respond(outcome: Outcome): void }) {
  const { layer, sendCommand } = useV4Conversation();
  const respondRef = useRef(respond);
  respondRef.current = respond;
  const sentRef = useRef(false);
  useEffect(() => {
    const lease = layer.acquire(taskId);
    let settled = false;
    const finish = (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      respondRef.current(outcome);
    };
    const timer = setTimeout(() => finish({ ok: false, error: mcpBridgeError("unavailable", "The task could not be reached in Orvlet.") }), SNAPSHOT_TIMEOUT_MS);
    const onSnapshot = () => {
      const snapshot = lease.store.getState().snapshot;
      if (settled || sentRef.current || !snapshot || snapshot.sessionId !== taskId) return;
      sentRef.current = true;
      clearTimeout(timer);
      const envelope = agentManagerStopEnvelope(taskId, snapshot);
      if (!envelope) {
        finish({ ok: true, result: { taskId, interrupted: false } });
        return;
      }
      pendingCommandRegistry.record(envelope);
      void sendCommand(envelope)
        .then((ack) => {
          pendingCommandRegistry.applyAck(envelope, ack);
          finish({ ok: true, result: { taskId, interrupted: ack.status === "accepted" || ack.status === "duplicate" } });
        })
        .catch((error: unknown) => {
          logger.warn("[mcp-bridge] interrupt failed", { error });
          finish({ ok: false, error: mcpBridgeError("unavailable", "Orvlet could not stop this task.") });
        });
    };
    const unsubscribe = lease.store.subscribe(onSnapshot);
    onSnapshot();
    return () => {
      clearTimeout(timer);
      unsubscribe();
      lease.release();
    };
  }, [layer, sendCommand, taskId]);
  return null;
}

/**
 * Row 3176 (`tasks.queue`): lists or drains the task's composer queue through the very conversation
 * commands the queue panel uses — Send now (Join) for `send`, the panel's removal for `discard` —
 * one CAS command at a time against the newest snapshot revision. Compact maintenance intents stay
 * where the runtime consumes them; a drain touches at most MCP_BRIDGE_TASK_QUEUE_MAX messages.
 */
export function TaskQueueWorker({ request, taskId, respond }: { request: McpBridgeWindowRequest; taskId: string; respond(outcome: Outcome): void }) {
  const conversation = useV4Conversation();
  const respondRef = useRef(respond);
  respondRef.current = respond;
  const operation = useRef<Promise<Outcome> | null>(null);
  const controller = useRef(new AbortController());
  const generation = useRef(0);
  useEffect(() => {
    const ownGeneration = ++generation.current;
    let active = true;
    operation.current ??= runTaskQueueControl(conversation, { ...request.params as object, taskId }, controller.current.signal);
    void operation.current
      .then((outcome) => { if (active) respondRef.current(outcome); })
      .catch(() => { if (active) respondRef.current({ ok: false, error: mcpBridgeError("unavailable", "Orvlet could not reach this task's queue.") }); });
    return () => {
      active = false;
      // React's effect replay keeps the same operation; a real unmount cancels further commands.
      queueMicrotask(() => { if (generation.current === ownGeneration) controller.current.abort(); });
    };
  }, [conversation, request, taskId]);
  return null;
}

export function McpBridgeTaskUpdate({ request, entry, respond }: { request: McpBridgeWindowRequest; entry: AgentManagerEntry; respond(outcome: Outcome): void }) {
  const resolution = useWorkspaceServicesResolution(entry.workspacePath, entry.remoteSessionId ?? null, entry.workspaceIdentity ?? null);
  const latest = useRef({ respond });
  latest.current = { respond };
  const startedRef = useRef(false);
  const ready = resolution.rpcReady;
  const taskService = resolution.services.orvletTaskService;
  useEffect(() => {
    if (!ready) {
      const timer = setTimeout(() => latest.current.respond({ ok: false, error: mcpBridgeError("unavailable", "The task's workspace is not connected.") }), HOST_READY_TIMEOUT_MS);
      return () => clearTimeout(timer);
    }
    if (startedRef.current) return undefined;
    startedRef.current = true;
    const params = mcpBridgeTaskUpdateParamsSchema.safeParse(request.params);
    if (!params.success) {
      latest.current.respond({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
      return undefined;
    }
    const target = { taskId: entry.taskId, workspacePath: entry.workspacePath, ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}) };
    const { title, pinned, archived, tags } = params.data;
    void (async () => {
      const result: { taskId: string; title?: string; pinned?: boolean; archived?: boolean; tags?: string[] } = { taskId: entry.taskId };
      if (title !== undefined) result.title = (await taskService.renameTask({ ...target, title })).title ?? title;
      if (pinned !== undefined) {
        await taskService.setTaskPinned({ ...target, pinned });
        result.pinned = pinned;
      }
      if (archived !== undefined) {
        if (archived) await taskService.archiveTask(target);
        else await taskService.unarchiveTask(target);
        result.archived = archived;
      }
      if (tags !== undefined) {
        // Row 3176: tags replace outright; the read-back shows the service's normalized list.
        const meta = await taskService.setTaskTags({ ...target, tags });
        if (meta.tags && meta.tags.length > 0) result.tags = meta.tags;
      }
      latest.current.respond({ ok: true, result });
    })().catch((error: unknown) => {
      logger.warn("[mcp-bridge] task update failed", { error });
      latest.current.respond({ ok: false, error: mcpBridgeError("unavailable", "Orvlet could not update this task.") });
    });
    return undefined;
  }, [entry, ready, request, taskService]);
  return null;
}

/**
 * Row 3176 (`tasks.setConfig`): sets the task's model or permission mode through the same task-service
 * calls the composer's controls use; the answer carries what the task has now, read back after the change.
 */
export function McpBridgeTaskSetConfig({ request, entry, respond }: { request: McpBridgeWindowRequest; entry: AgentManagerEntry; respond(outcome: Outcome): void }) {
  const resolution = useWorkspaceServicesResolution(entry.workspacePath, entry.remoteSessionId ?? null, entry.workspaceIdentity ?? null);
  const latest = useRef({ respond });
  latest.current = { respond };
  const startedRef = useRef(false);
  const ready = resolution.rpcReady;
  const taskService = resolution.services.orvletTaskService;
  useEffect(() => {
    if (!ready) {
      const timer = setTimeout(() => latest.current.respond({ ok: false, error: mcpBridgeError("unavailable", "The task's workspace is not connected.") }), HOST_READY_TIMEOUT_MS);
      return () => clearTimeout(timer);
    }
    if (startedRef.current) return undefined;
    startedRef.current = true;
    const params = mcpBridgeTaskSetConfigParamsSchema.safeParse(request.params);
    if (!params.success) {
      latest.current.respond({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
      return undefined;
    }
    void setMcpBridgeTaskConfig(taskService, params.data)
      .then((result) => latest.current.respond({ ok: true, result }))
      .catch((error: unknown) => {
        logger.warn("[mcp-bridge] task config change failed", { error });
        latest.current.respond({ ok: false, error: mcpBridgeError("refused", error instanceof Error ? error.message : "Orvlet could not change this task's model or mode.") });
      });
    return undefined;
  }, [entry, ready, request, taskService]);
  return null;
}


export function isAutomationMethod(method: string): method is "automations.list" | "automations.manage" {
  return method === "automations.list" || method === "automations.manage";
}

export function automationWorkspace(request: McpBridgeWindowRequest): string | null {
  const schema = request.method === "automations.list" ? mcpBridgeAutomationListParamsSchema : mcpBridgeAutomationManageParamsSchema;
  const parsed = schema.safeParse(request.params);
  return parsed.success ? parsed.data.workspace : null;
}

/** Scheduled tasks of one open project, through the same agent service the Scheduled tasks page uses. */
export function McpBridgeAutomation({ request, project, respond }: { request: McpBridgeWindowRequest; project: AgentManagerProjectInput; respond(outcome: Outcome): void }) {
  const resolution = useWorkspaceServicesResolution(project.workspacePath, project.endpointKey ?? null, project.workspaceIdentity ?? null);
  const latest = useRef({ respond });
  latest.current = { respond };
  const startedRef = useRef(false);
  const ready = resolution.rpcReady;
  const agent = resolution.services.orvletAgentService;
  useEffect(() => {
    if (!ready) {
      const timer = setTimeout(() => latest.current.respond({ ok: false, error: mcpBridgeError("unavailable", "The project's workspace is not connected.") }), HOST_READY_TIMEOUT_MS);
      return () => clearTimeout(timer);
    }
    if (startedRef.current) return undefined;
    startedRef.current = true;
    const target = { workspacePath: project.workspacePath, ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}), ...(project.endpointKey ? { remoteSessionId: project.endpointKey } : {}) };
    const fail = (error: unknown) => {
      logger.warn("[mcp-bridge] scheduled task request failed", { error });
      latest.current.respond({ ok: false, error: mcpBridgeError("unavailable", "Orvlet could not reach the scheduled tasks.") });
    };
    if (request.method === "automations.list") {
      void agent.listAutomations(target).then(
        (list) => latest.current.respond({ ok: true, result: { automations: list.slice(0, 200).map((item) => ({ id: item.automationId, title: item.title.slice(0, 200), schedule: item.cronExpr.slice(0, 200), enabled: item.enabled !== false })) } }),
        fail,
      );
      return undefined;
    }
    const params = mcpBridgeAutomationManageParamsSchema.safeParse(request.params);
    if (!params.success) {
      latest.current.respond({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
      return undefined;
    }
    const { automationId, action } = params.data;
    void (async () => {
      const known = (await agent.listAutomations(target)).some((item) => item.automationId === automationId);
      if (!known) {
        latest.current.respond({ ok: false, error: mcpBridgeError("not_found", "No scheduled task has that id in this project.") });
        return;
      }
      if (action === "run_now") await agent.runAutomationNow({ ...target, automationId });
      else await agent.setAutomationEnabled({ ...target, automationId, enabled: action === "enable" });
      latest.current.respond({ ok: true, result: { automationId, action, done: true } });
    })().catch(fail);
    return undefined;
  }, [agent, project, ready, request]);
  return null;
}

export function isControlMethod(method: string): boolean {
  return isTaskControlMethod(method) || isAutomationMethod(method);
}

/** Routes one control request to the component that answers it; renders nothing when its target is not in this window. */
export function McpBridgeControlRequest({
  request,
  entries,
  projects,
  taskEntries,
  respond,
}: {
  request: McpBridgeWindowRequest;
  entries: ReadonlyMap<string, AgentManagerEntry>;
  projects: readonly AgentManagerProjectInput[];
  taskEntries?: readonly AgentManagerEntry[];
  respond(outcome: Outcome): void;
}) {
  if (isAutomationMethod(request.method)) {
    const key = automationWorkspace(request);
    const project = key ? findMcpBridgeProject(projects, key) : undefined;
    return project ? <McpBridgeAutomation request={request} project={project} respond={respond} /> : null;
  }
  const taskId = taskControlTaskId(request);
  const entry = taskId ? entries.get(taskId) : undefined;
  if (!entry) return null;
  return request.method === "tasks.move" ? (
    <McpBridgeTaskMove request={request} projects={projects} taskEntries={taskEntries ?? [...entries.values()]} respond={respond} />
  ) : request.method === "tasks.interrupt" ? (
    <V4PaneConversationProvider scope={mcpBridgeEntryScope(entry)}>
      <TaskInterruptWorker taskId={entry.taskId} respond={respond} />
    </V4PaneConversationProvider>
  ) : request.method === "tasks.queue" ? (
    <V4PaneConversationProvider scope={mcpBridgeEntryScope(entry)}>
      <TaskQueueWorker request={request} taskId={entry.taskId} respond={respond} />
    </V4PaneConversationProvider>
  ) : request.method === "tasks.setConfig" ? (
    <McpBridgeTaskSetConfig request={request} entry={entry} respond={respond} />
  ) : (
    <McpBridgeTaskUpdate request={request} entry={entry} respond={respond} />
  );
}
