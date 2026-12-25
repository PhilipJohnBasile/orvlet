/* oxlint-disable eslint(max-lines) -- One catalog of app-control operations, prompts and schemas; a split would scatter the tool list. */
// Host side of the app control tools (specs/app-control-tools.md). The agent's `interaction/appControl`
// requests arrive through orvletAgentService with the runtime's own workspace binding. Task operations
// use this Host's own task service; view and settings operations are relayed to this Host's window as
// a workspace event and wait for the renderer's answer (IOrvletTaskService.completeAppControlCommand).
import type { TrainingAgentJob, TrainingAgentPlan } from "@orvlet/shared/training-agent";
import { randomUUID } from "node:crypto";
import {
  APP_CONTROL_WINDOW_ANSWER_TIMEOUT_MS,
  appControlCommandResultSchema,
  appControlRetryKeySchema,
  appControlUiCommandSchema,
  validateAppControlSetting,
  type AppControlCommandResult,
  type AppControlOperation,
  type AppControlSettings,
  type OrvletTaskMeta,
  type AppControlUiCommand,
  type OrvletAppControlResponse,
  type OrvletWorkspaceAppControlCommand,
  type OrvletWorkspaceRef,
  type TraceId,
} from "@orvlet/shared";
import type { SharedCheckoutGuard } from "#src/git/sharedCheckoutGuard.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { startIsolatedTask } from "#src/session/appControlIsolatedTask.js";
import { handleCreateWorktree, handleListWorktrees, handleWorktreeHandoff, handleWorktreeStatus, type AppControlWorktreePort } from "#src/session/appControlWorktrees.js";
import { handleStartReviewGuides, type StartReviewGuides } from "#src/session/appControlReviewGuides.js";
import { createAppControlWorkerHost } from "#src/session/appControlWorkerHost.js";
import { handleTaskControl } from "#src/session/appControlTaskControl.js";
import { handleReadSession, type SessionReadOptions } from "./appControlReadSession.js";
import { createAppControlCrossSessionHost } from "#src/session/appControlCrossSessionHost.js";
import {
  createAppControlTaskContext,
  scopeOf,
  summarizeAppControlTask,
  workspaceKeyOf,
  type AppControlTaskService,
} from "./appControlHostContext.js";
import {
  appControlPathExists,
  handleAddProjectFolder,
  handleCleanWorktrees,
  handleCreateBranch,
  handleStorageUsage,
  projectNameOf,
  resolveWorkspaceFilePath,
} from "./appControlHostHelpers.js";
import {
  AppControlIdempotencyCache,
  describeUnsettledCall,
  isIdempotentAppControlOperation,
  readTaskMessagesCold,
  resolveAppControlRequestId,
  type ColdTaskMessagesResult,
  type ReadTaskMessagesColdParams,
} from "./appControlIdempotency.js";

export { projectNameOf, resolveWorkspaceFilePath } from "./appControlHostHelpers.js";
export {
  AppControlIdempotencyCache,
  buildCrossSessionMessageSource,
  decorateUnsettledCallError,
  describeUnsettledCall,
  readTaskMessagesCold,
  resolveAppControlRequestId,
  resolveCrossSessionMessageSourceLabel,
  type ColdTaskMessage,
  type ColdTaskMessagesResult,
  type CrossSessionMessageSource,
  type ReadTaskMessagesColdParams,
} from "./appControlIdempotency.js";
export type { AppControlTaskService } from "./appControlHostContext.js";

const logger = createServiceLogger("app-control");
const DEFAULT_LIST_LIMIT = 30;

export interface AppControlHostRequest {
  workspace: OrvletWorkspaceRef;
  sessionId: string;
  /** Protocol-owned identity for replay-safe task-index operations. */
  requestId?: string;
  /** Tool-layer call identifier injected by the runtime when `retryOf` is omitted. */
  toolCallId?: string;
  /** Retry key copied from an earlier receipt or `[idempotency_key: ...]` unsettled error. */
  retryOf?: string;
  /** Optional execution deadline for unsettled-call timeout reporting. */
  operationTimeoutMs?: number;
  operation: AppControlOperation;
  callerPolicy?: import("@orvlet/shared").AppControlCallerPolicy;
  signal?: AbortSignal;
}

/** The window command for a delegation: the Host adds the asking task and the local project's name. */
function delegateTaskCommand(operation: { environment: string; projectId?: string; prompt: string }, projectName: string, parentTaskId: string) {
  const { environment, projectId, prompt } = operation;
  return { kind: "delegate_task" as const, environment, ...(projectId ? { projectId } : {}), projectName, prompt, parentTaskId };
}

export interface AppControlHost {
  handle(request: AppControlHostRequest): Promise<OrvletAppControlResponse>;
  /** Cold read-only SQLite forward pagination of a task's visible transcript without waking its runtime. */
  readTaskMessagesCold(params: Omit<ReadTaskMessagesColdParams, "dbPath">): ColdTaskMessagesResult;
  /** The renderer's answer; false when no pending command of that workspace has this id. */
  completeCommand(result: unknown): boolean;
  dispose(): void;
}

interface PendingCommand {
  workspaceKey: string;
  resolve(result: AppControlCommandResult | null): void;
  timer: ReturnType<typeof setTimeout>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const NOT_APPLIED_MESSAGE =
  "The window did not apply it: this task's project is not the one shown in its Orvlet window, or the window is closed. Open this task's project in its window and try again.";

/** Model Studio training through Main (row 2814). Main signs plans and starts only an unchanged, fresh one. */
export interface AppControlTrainingPort {
  plan(job: TrainingAgentJob, successCriteria: string[]): Promise<TrainingAgentPlan>;
  start(plan: TrainingAgentPlan): Promise<{ kind: string; id: string; message: string }>;
}

export function createAppControlHost(options: SessionReadOptions & {
  trainingAgent?: AppControlTrainingPort;
  /** This Host's own task service (late-bound: it is created after the agent service). */
  tasks: () => AppControlTaskService;
  /** Fires an event on the workspace event channel of this Host. */
  emit: (event: OrvletWorkspaceAppControlCommand) => void;
  answerTimeoutMs?: number;
  /** Test seams; default to the real storage scan and worktree commands. */
  storageUsage?: () => Promise<OrvletAppControlResponse>;
  cleanWorktrees?: typeof handleCleanWorktrees;
  addProjectFolder?: typeof handleAddProjectFolder;
  sharedCheckoutGuard?: SharedCheckoutGuard;
  createBranch?: typeof handleCreateBranch;
  /** The agent's worktree tools (specs/app-control-tools.md, "Worktree tools"); absent means they are refused. */
  worktrees?: AppControlWorktreePort;
  /** Writes review guides for several pull requests of a project (row 3047, "Review guide"). */
  startReviewGuides?: StartReviewGuides;
  /** Creates a managed worktree for an isolated task (specs/app-control-tools.md, "Isolated tasks"). */
  createWorktree?: (
    workspace: { workspacePath: string; workspaceIdentity?: string },
    title: string,
  ) => Promise<{ worktreePath: string; branch: string }>;
  /** Optional TTL (ms) for bounded idempotency deduplication cache entries. */
  idempotencyTtlMs?: number;
  /** Optional maximum entries kept in the bounded idempotency deduplication cache. */
  idempotencyMaxEntries?: number;
  /** Optional clock override for deterministic TTL testing. */
  now?: () => number;
}): AppControlHost {
  const pending = new Map<string, PendingCommand>();
  const sessionCursorKey = randomUUID();
  const answerTimeoutMs = options.answerTimeoutMs ?? APP_CONTROL_WINDOW_ANSWER_TIMEOUT_MS;
  const { collectTasks, findTask } = createAppControlTaskContext(options.tasks);
  const idempotency = new AppControlIdempotencyCache({
    ttlMs: options.idempotencyTtlMs,
    maxEntries: options.idempotencyMaxEntries,
    now: options.now,
  });

  function relay(
    workspace: OrvletWorkspaceRef,
    sessionId: string,
    command: AppControlUiCommand,
  ): Promise<AppControlCommandResult | null> {
    const parsed = appControlUiCommandSchema.parse(command);
    const scope = scopeOf(workspace);
    const commandId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(commandId);
        resolve(null);
      }, answerTimeoutMs);
      pending.set(commandId, { workspaceKey: workspaceKeyOf(scope), resolve, timer });
      try {
        options.emit({ type: "workspace_app_control_command", ...scope, commandId, sessionId, command: parsed });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(commandId);
        logger.warn(undefined, `App control command was not delivered: ${errorMessage(error)}`);
        resolve(null);
      }
    });
  }

  async function relayForAnswer(
    workspace: OrvletWorkspaceRef,
    sessionId: string,
    command: AppControlUiCommand,
    done: (result: AppControlCommandResult) => OrvletAppControlResponse,
  ): Promise<OrvletAppControlResponse> {
    const result = await relay(workspace, sessionId, command);
    if (!result) return { ok: false, code: "not_applied", message: NOT_APPLIED_MESSAGE };
    if (!result.ok) return { ok: false, code: "not_applied", message: result.message || NOT_APPLIED_MESSAGE };
    return done(result);
  }

  const workerHost = createAppControlWorkerHost({
    tasks: options.tasks,
    openTask: async (workspace, sessionId, taskId) => (await relay(workspace, sessionId, { kind: "open_task", taskId }))?.ok ?? false,
  });

  const crossSessionHost = createAppControlCrossSessionHost({
    tasks: options.tasks,
    listTasks: async (workspace) => {
      const identity = workspace.workspaceIdentity?.trim();
      const scope = { workspacePath: workspace.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) };
      const taskWorkspace: OrvletWorkspaceRef = { ...scope, workspaceKey: workspaceKeyOf(scope) };
      const tasks = await collectTasks(taskWorkspace, "", false);
      return tasks.map((task) => ({
        taskId: task.taskId,
        title: task.title,
        archived: false,
        ...scope,
      }));
    },
  });

  async function handle(request: AppControlHostRequest): Promise<OrvletAppControlResponse> {
    const { workspace, sessionId, requestId, operation, signal } = request;
    const project = projectNameOf(workspace.workspacePath);
    const scope = scopeOf(workspace);
    switch (operation.kind) {
      case "read_session": return handleReadSession(options, request, sessionCursorKey);
      case "list_tasks": {
        const all = await collectTasks(workspace, sessionId, operation.includeArchived === true);
        const query = operation.query?.trim().toLowerCase();
        const filtered = query ? all.filter((task) => task.title.toLowerCase().includes(query)) : all;
        const limit = operation.limit ?? DEFAULT_LIST_LIMIT;
        const tasks = filtered.slice(0, limit);
        const more = filtered.length > tasks.length ? ` (${filtered.length - tasks.length} more not shown)` : "";
        return { ok: true, project, message: `${tasks.length} task(s) in ${project}${more}:`, tasks };
      }
      case "get_settings":
        return relayForAnswer(workspace, sessionId, { kind: "read_settings" }, (result) => ({
          ok: true,
          message: "Current values of the settings Orvlet's agent may change:",
          settings: (result.settings ?? {}) satisfies AppControlSettings,
        }));
      case "open_task": {
        const task = await findTask(workspace, sessionId, operation.taskId);
        if (!task) return { ok: false, code: "not_found", message: `No task ${operation.taskId} in ${project}.` };
        return relayForAnswer(workspace, sessionId, { kind: "open_task", taskId: task.taskId }, () => ({
          ok: true,
          project,
          message: `Opened "${task.title || task.taskId}".`,
          task,
        }));
      }
      case "create_task": {
        const service = options.tasks();
        // A task the agent creates never inherits Full access (specs/standalone-desktop.md) and
        // nests under the task that created it (specs/nested-sessions-hierarchy.md).
        let meta = await service.createTask({ ...scope, mode: "build", parentTaskId: sessionId });
        if (operation.title) {
          meta = await service.renameTask({ ...scope, taskId: meta.taskId, title: operation.title });
        }
        const task = summarizeAppControlTask(meta, { pinned: false, archived: false }, sessionId);
        const created = `Created the task "${task.title || task.taskId}" in ${project} (id ${task.taskId}). It has no prompt yet.`;
        if (!operation.open) return { ok: true, project, message: created, task };
        const opened = await relay(workspace, sessionId, { kind: "open_task", taskId: task.taskId });
        return {
          ok: true,
          project,
          task,
          message: opened?.ok ? `${created} It is open in the window.` : `${created} The window did not open it.`,
        };
      }
      case "start_task": {
        const service = options.tasks();
        if (operation.isolation === "worktree") {
          return await startIsolatedTask({ tasks: service, ...(options.createWorktree ? { createWorktree: options.createWorktree } : {}) }, workspace, operation, project);
        }
        // Ask before changes, never Full access; nests under the asking task; the first message is
        // sent right away, so its admission persists the session row.
        let meta = await service.createTask({
          ...scope,
          mode: "build",
          parentTaskId: sessionId,
          deferPersistenceUntilFirstPrompt: true,
        });
        try {
          await service.sendPrompt({
            taskId: meta.taskId,
            traceId: randomUUID() as TraceId,
            content: operation.prompt,
            clientMode: "desktop-continuous",
          });
        } catch (error) {
          // The empty task is hidden again (its session is kept); nothing runs.
          await service.deleteTask({ ...scope, taskId: meta.taskId }).catch(() => undefined);
          return { ok: false, code: "failed", message: `The new task could not receive its first message: ${errorMessage(error)}` };
        }
        if (operation.title) {
          meta = await service.renameTask({ ...scope, taskId: meta.taskId, title: operation.title });
        }
        const task = summarizeAppControlTask(meta, { pinned: false, archived: false }, sessionId);
        const started = `Started the task "${task.title || task.taskId}" in ${project} (id ${task.taskId}) with your message. It runs on its own in Ask before changes and nests under this task.`;
        if (!operation.open) return { ok: true, project, message: started, task };
        const opened = await relay(workspace, sessionId, { kind: "open_task", taskId: task.taskId });
        return {
          ok: true,
          project,
          task,
          message: opened?.ok ? `${started} It is open in the window.` : `${started} The window did not open it.`,
        };
      }
      case "start_worker": {
        const service = options.tasks();
        if (!service.startAppControlWorker) return workerHost.handle(workspace, sessionId, project, operation, requestId);
        const result = await service.startAppControlWorker({ ...scope, parentTaskId: sessionId, requestId: requestId ?? randomUUID(), operation });
        if (operation.open && result.ok && result.task) await relay(workspace, sessionId, { kind: "open_task", taskId: result.task.taskId });
        return result;
      }
      case "list_worker_models":
      case "list_workers":
      case "read_worker":
      case "message_worker":
      case "stop_worker":
      case "record_worker_gate":
      case "complete_worker":
      case "archive_worker":
        return workerHost.handle(workspace, sessionId, project, operation, requestId);
      case "message_task":
      case "set_inbound_message_policy":
      case "list_pending_messages":
      case "resolve_pending_message":
      case "wait_task_idle": return crossSessionHost.handle({ workspace, sessionId, operation, ...(signal ? { signal } : {}) });
      case "move_task": {
        if (operation.taskId === sessionId) return { ok: false, code: "refused", message: "A task cannot move itself while running this tool." };
        const task = await findTask(workspace, sessionId, operation.taskId);
        if (!task) return { ok: false, code: "not_found", message: "No task in this workspace has that id." };
        if (task.archived) return { ok: false, code: "refused", message: "An archived task cannot move." };
        return relayForAnswer(workspace, sessionId, operation, (result) => result.taskWorkspace
          ? { ok: true, project, message: result.message, taskWorkspace: result.taskWorkspace }
          : { ok: false, code: "unavailable", message: "The owning window did not confirm the moved workspace." });
      }
      case "read_task_pending": {
        const task = await findTask(workspace, sessionId, operation.taskId);
        if (!task) return { ok: false, code: "not_found", message: "No task in this workspace has that id." };
        return relayForAnswer(workspace, sessionId, operation, (result) => result.taskPending?.taskId === operation.taskId
          ? { ok: true, project, message: "Read pending request contents; answers remain in the task's window.", taskPending: result.taskPending }
          : { ok: false, code: "unavailable", message: "The owning window did not return pending requests for this task." });
      }
      case "drain_task_queue":
      case "read_task_queue": {
        const task = await findTask(workspace, sessionId, operation.taskId);
        if (!task) return { ok: false, code: "not_found", message: "No task in this workspace has that id." };
        if (operation.kind === "drain_task_queue" && operation.taskId === sessionId) return { ok: false, code: "refused", message: "A task cannot drain its own queue while running this tool." };
        return relayForAnswer(workspace, sessionId, operation, (result) => result.taskQueue && result.taskQueue.taskId === operation.taskId && result.taskQueue.action === (operation.kind === "read_task_queue" ? "list" : "drain")
          ? { ok: true, project, message: "Read the live composer queue.", taskQueue: result.taskQueue }
          : { ok: false, code: "unavailable", message: "The owning window did not return a live queue." });
      }
      case "interrupt_task":
      case "search_tasks":
      case "set_task_config": return handleTaskControl({ workspace, sessionId, operation, project, scope, collectTasks, findTask, service: options.tasks(), callerPolicy: request.callerPolicy });
      case "update_task": {
        const task = await findTask(workspace, sessionId, operation.taskId);
        if (!task) return { ok: false, code: "not_found", message: `No task ${operation.taskId} in ${project}.` };
        const service = options.tasks();
        const target = { ...scope, taskId: task.taskId };
        const changes: string[] = [];
        let meta: OrvletTaskMeta | null = null;
        let pinned = task.pinned;
        let archived = task.archived;
        if (operation.title !== undefined) {
          meta = await service.renameTask({ ...target, title: operation.title });
          changes.push(`renamed to "${operation.title}"`);
        }
        if (operation.pinned !== undefined && operation.pinned !== task.pinned) {
          meta = await service.setTaskPinned({ ...target, pinned: operation.pinned });
          pinned = operation.pinned;
          changes.push(operation.pinned ? "pinned" : "unpinned");
        }
        if (operation.archived !== undefined && operation.archived !== task.archived) {
          meta = operation.archived ? await service.archiveTask(target) : await service.unarchiveTask(target);
          archived = operation.archived;
          changes.push(operation.archived ? "archived" : "restored from the archive");
        }
        if (operation.tags !== undefined) {
          // Row 3176: tags replace outright (an empty list clears); the service normalizes.
          meta = await service.setTaskTags({ ...target, tags: operation.tags });
          changes.push(meta.tags && meta.tags.length > 0 ? `tags set to ${meta.tags.join(", ")}` : "tags cleared");
        }
        const updated = meta ? summarizeAppControlTask(meta, { pinned, archived }, sessionId) : task;
        return {
          ok: true,
          project,
          task: updated,
          message: changes.length > 0 ? `Task ${task.taskId}: ${changes.join(", ")}.` : `Task ${task.taskId} already matched.`,
        };
      }
      case "show_pane":
        return relayForAnswer(workspace, sessionId, { kind: "show_pane", pane: operation.pane }, (result) => ({
          ok: true,
          message: result.message || `Showing the ${operation.pane} pane.`,
        }));
      case "draft_feedback_report":
        return relayForAnswer(
          workspace,
          sessionId,
          { kind: "draft_feedback_report", title: operation.title, body: operation.body },
          () => ({ ok: true, message: "Opened a feedback report preview for review." }),
        );
      case "open_file": {
        const path = resolveWorkspaceFilePath(workspace.workspacePath, operation.path);
        if (!path) {
          return { ok: false, code: "refused", message: `${operation.path} is not a file inside ${project}.` };
        }
        return relayForAnswer(
          workspace,
          sessionId,
          { kind: "open_file", path, ...(operation.line ? { line: operation.line } : {}) },
          (result) => ({ ok: true, message: result.message || `Opened ${path}.` }),
        );
      }
      case "set_layout":
        return relayForAnswer(workspace, sessionId, { kind: "set_layout", layout: operation.layout }, (result) => ({
          ok: true,
          message: result.message || "Updated the window layout.",
        }));
      case "change_setting": {
        const checked = validateAppControlSetting(operation.key, operation.value);
        if (!checked.ok) return { ok: false, code: "refused", message: checked.message };
        return relayForAnswer(
          workspace,
          sessionId,
          { kind: "change_setting", key: checked.key, value: checked.value },
          (result) => ({
            ok: true,
            message: result.message || `Changed ${checked.key} to ${String(checked.value)}.`,
            ...(result.settings ? { settings: result.settings } : {}),
          }),
        );
      }
      case "open_in_editor":
      case "reveal_path": {
        const path = operation.path
          ? resolveWorkspaceFilePath(workspace.workspacePath, operation.path)
          : workspace.workspacePath;
        if (!path) return { ok: false, code: "refused", message: `${operation.path} is not inside ${project}.` };
        if (!(await appControlPathExists(path))) {
          return { ok: false, code: "not_found", message: `${operation.path ?? path} does not exist in ${project}.` };
        }
        const command: AppControlUiCommand =
          operation.kind === "open_in_editor"
            ? { kind: "open_in_editor", path, ...(operation.editor ? { editor: operation.editor } : {}) }
            : { kind: "reveal_path", path };
        // The window reports what the platform really did; there is no default success text.
        return relayForAnswer(workspace, sessionId, command, (result) => ({ ok: true, message: result.message }));
      }
      case "training_plan": {
        if (!options.trainingAgent) return { ok: false, code: "unavailable", message: "Training is not available in this window." };
        const plan = await options.trainingAgent.plan(operation.job, operation.successCriteria);
        return { ok: true, message: `Planned: ${plan.summary} Expected cost: ${JSON.stringify(plan.expectedCost)}. Nothing has started; start it with app_start_training_job and this plan.`, trainingPlan: plan };
      }
      case "training_start": {
        if (!options.trainingAgent) return { ok: false, code: "unavailable", message: "Training is not available in this window." };
        const started = await options.trainingAgent.start(operation.plan);
        return { ok: true, message: started.message };
      }
      case "delegate_task":
        return relayForAnswer(workspace, sessionId, delegateTaskCommand(operation, project, sessionId), (result) => ({ ok: true, message: result.message }));
      case "install_mcp_preset":
        return relayForAnswer(workspace, sessionId, { kind: "install_mcp_preset", name: operation.name }, (result) => ({ ok: true, message: result.message }));
      case "storage_usage":
        return (options.storageUsage ?? handleStorageUsage)();
      case "add_project_folder":
        return (options.addProjectFolder ?? handleAddProjectFolder)(scope, operation.path);
      case "create_branch":
        if (operation.switch && options.sharedCheckoutGuard) {
          const admission = await options.sharedCheckoutGuard.checkRefSwitch(scope, sessionId);
          if (!admission.allowed) return { ok: false, code: "refused", message: admission.message ?? "The checkout is busy." };
        }
        return (options.createBranch ?? handleCreateBranch)(workspace.workspacePath, { name: operation.name, switch: operation.switch });
      case "list_worktrees":
        return handleListWorktrees(options.worktrees, workspace, project);
      case "worktree_status":
        return handleWorktreeStatus(options.worktrees, workspace, project);
      case "worktree_handoff":
        return handleWorktreeHandoff(options.worktrees, workspace, operation, project);
      case "create_worktree":
        return handleCreateWorktree(options.worktrees, workspace, operation, project);
      case "start_review_guides":
        return handleStartReviewGuides(options.startReviewGuides, workspace, operation, project);
      case "clean_worktrees":
        return (options.cleanWorktrees ?? handleCleanWorktrees)(workspace.workspacePath, {
          dryRun: operation.dryRun,
          ...(operation.olderThanDays !== undefined ? { olderThanDays: operation.olderThanDays } : {}),
        });
      default:
        return { ok: false, code: "refused", message: "This app-control operation is not supported." };
    }
  }

  return {
    async handle(request) {
      if (request.retryOf !== undefined && (
        !appControlRetryKeySchema.safeParse(request.retryOf).success ||
        (request.requestId !== undefined && request.requestId !== request.retryOf) ||
        (request.operation.kind !== "start_task" && request.operation.kind !== "message_task")
      )) {
        return { ok: false, code: "refused", message: "Invalid retry for this app control request." };
      }
      const resolvedRequestId = resolveAppControlRequestId({
        retryOf: request.retryOf,
        toolCallId: request.toolCallId,
        requestId: request.requestId,
      });
      const normalizedRequest: AppControlHostRequest = {
        ...request,
        requestId: resolvedRequestId,
      };
      try {
        if (request.operation.kind === "start_task" || request.operation.kind === "message_task") {
          const workspaceKey = workspaceKeyOf(scopeOf(request.workspace));
          return await idempotency.execute({
            workspaceKey,
            workspacePath: request.workspace.workspacePath,
            remoteSessionId: request.workspace.remoteSessionId,
            replayOnly: request.retryOf !== undefined,
            sessionId: request.sessionId,
            operation: request.operation,
            requestId: resolvedRequestId,
            signal: request.signal,
            timeoutMs: request.operationTimeoutMs,
            run: () => handle(normalizedRequest),
          });
        }
        return await handle(normalizedRequest);
      } catch (error) {
        if (request.signal?.aborted) {
          return {
            ok: false,
            code: "failed",
            message: isIdempotentAppControlOperation(request.operation.kind)
              ? describeUnsettledCall({
                  operationKind: request.operation.kind,
                  requestId: resolvedRequestId,
                  reason: "cancelled",
                })
              : "App control request cancelled.",
          };
        }
        logger.warn(undefined, `App control ${request.operation.kind} failed: ${errorMessage(error)}`);
        return { ok: false, code: "failed", message: errorMessage(error) };
      }
    },
    readTaskMessagesCold(params) {
      const dbPath = options.sessionDbPath;
      if (!dbPath) {
        return {
          ok: false,
          code: "unavailable",
          message: "Cold session transcript database path is not configured on this Host.",
        };
      }
      return readTaskMessagesCold({
        dbPath,
        sessionId: params.sessionId,
        workspace: params.workspace,
        cursor: params.cursor,
        limit: params.limit,
      });
    },
    completeCommand(raw) {
      const parsed = appControlCommandResultSchema.safeParse(raw);
      if (!parsed.success) return false;
      const entry = pending.get(parsed.data.commandId);
      // Only the window of the same workspace answers its own command.
      if (!entry || entry.workspaceKey !== workspaceKeyOf(parsed.data)) return false;
      pending.delete(parsed.data.commandId);
      clearTimeout(entry.timer);
      entry.resolve(parsed.data);
      return true;
    },
    dispose() {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.resolve(null);
      }
      pending.clear();
      idempotency.clear();
    },
  };
}
