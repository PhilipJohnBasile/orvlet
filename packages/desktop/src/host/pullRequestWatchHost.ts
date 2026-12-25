// Local Host wiring for the pull request watch (specs/pull-request-watch.md "Ownership").
// The watch service owns records and polling; this file supplies its task ports:
// - activity from the workspace's sessions index (the same facts as the approval indicator),
// - delivery through resumeTask + sendPrompt, the path a scheduled automation uses for a linked task.
import type { IPullRequestWatchService } from "@orvlet/services/pull-request-watch/pullRequestWatch";
import { createMcpTaskReporter, type PublishMcpMilestone } from "@orvlet/services/mcp-events";
import type { ServiceCollection } from "@orvlet/services/collection";
import { IOrvletAgentService } from "@orvlet/services/orvlet-agent/orvletAgent";
import { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import {
  createPullRequestWatchService,
  type PullRequestWatchServiceHandle,
  type PullRequestWatchTaskActivity,
  type PullRequestWatchTaskPort,
} from "@orvlet/services/pull-request-watch/pullRequestWatchService";
import { createPullRequestWatchStore } from "@orvlet/services/pull-request-watch/pullRequestWatchStore";
import { getHostGitHubService } from "@orvlet/services/node";
import {
  resolvePullRequestWatchWorkspaceKey,
  type PullRequestWatchTaskRef,
} from "@orvlet/shared/pull-request-watch";
import type { TraceId } from "@orvlet/shared/orvlet-task-types-core";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import {
  createWindowHostSessionsIndexObserver,
  type WindowHostSessionsIndexObserver,
} from "./windowHostSessionsIndexObserver.js";

interface HostLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

interface WorkspaceActivityObserver {
  observer: WindowHostSessionsIndexObserver;
  sessions: Map<string, SessionSummary>;
}

/** busy while running/prewarming or while a permission or question waits for the user. */
export function summarizeTaskActivity(summary: SessionSummary | undefined): PullRequestWatchTaskActivity {
  if (!summary) return "idle";
  const pending =
    summary.pendingInteraction !== undefined ||
    (summary.pendingInteractionSummary !== undefined &&
      summary.pendingInteractionSummary.permissionCount +
        summary.pendingInteractionSummary.userInputCount >
        0);
  if (pending) return "busy";
  if (summary.phase === "running" || summary.phase === "prewarming") return "busy";
  return "idle";
}

export function createPullRequestWatchHost(params: {
  services: ServiceCollection;
  logger: HostLogger;
  publishMcpMilestone?: PublishMcpMilestone;
}): PullRequestWatchServiceHandle | null {
  const { services, logger } = params;
  const github = getHostGitHubService(services);
  const taskService = services.getOptional(IOrvletTaskService);
  const agentService = services.getOptional(IOrvletAgentService);
  if (!github || !taskService || !agentService) {
    logger.warn("[pr-watch] not started: GitHub, task or agent service is unavailable");
    return null;
  }
  const observers = new Map<string, WorkspaceActivityObserver>();

  function ensureObserver(ref: { workspacePath: string; workspaceIdentity?: string }): WorkspaceActivityObserver {
    const key = resolvePullRequestWatchWorkspaceKey(ref);
    const existing = observers.get(key);
    if (existing) return existing;
    const sessions = new Map<string, SessionSummary>();
    const observer = createWindowHostSessionsIndexObserver({
      agentService: agentService!,
      target: {
        workspacePath: ref.workspacePath,
        ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
      },
      onSessionsChange: (next) => {
        sessions.clear();
        for (const summary of next) sessions.set(summary.sessionId, summary);
      },
      onError: (error) => logger.warn("[pr-watch] sessions index observer error:", error),
    });
    const entry = { observer, sessions };
    observers.set(key, entry);
    void observer.start();
    return entry;
  }

  const tasks: PullRequestWatchTaskPort = {
    async getActivity(ref: PullRequestWatchTaskRef) {
      const entry = ensureObserver(ref);
      await entry.observer.start();
      const status = entry.observer.getStatus();
      // No runtime for the workspace: the task cannot be running or waiting.
      if (status === "dormant") return "idle";
      if (status !== "live") return "unknown";
      return summarizeTaskActivity(entry.sessions.get(ref.taskId));
    },
    async sendFollowUp(ref, input) {
      await taskService!.resumeTask({
        taskId: ref.taskId,
        workspacePath: ref.workspacePath,
        ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
      });
      await taskService!.sendPrompt({
        taskId: ref.taskId,
        traceId: input.traceId as TraceId,
        content: input.content,
        clientMode: "desktop-continuous",
      });
    },
    retainWorkspaces(refs) {
      const keep = new Set(refs.map((ref) => resolvePullRequestWatchWorkspaceKey(ref)));
      for (const [key, entry] of observers) {
        if (keep.has(key)) continue;
        entry.observer.dispose();
        observers.delete(key);
      }
    },
  };

  const service = createPullRequestWatchService({
    reportMcpTransition: createMcpTaskReporter(params.publishMcpMilestone, taskService),
    store: createPullRequestWatchStore({
      onCorrupt: (backupPath) =>
        logger.warn(`[pr-watch] unreadable watch file was backed up to ${backupPath ?? "(backup failed)"}`),
    }),
    github,
    tasks,
    logger: {
      info: (message, details) => logger.info(`[pr-watch] ${message}`, details ?? {}),
      warn: (message, details) => logger.warn(`[pr-watch] ${message}`, details ?? {}),
    },
  });
  const dispose = service.dispose.bind(service);
  return {
    ...service,
    dispose() {
      dispose();
      for (const entry of observers.values()) entry.observer.dispose();
      observers.clear();
    },
  };
}

/** Only the contract methods are exposed over the channel; tick and dispose stay Host-internal. */
export function toPublicPullRequestWatchService(
  handle: PullRequestWatchServiceHandle,
): IPullRequestWatchService {
  return {
    getSettings: () => handle.getSettings(),
    updateSettings: (patch) => handle.updateSettings(patch),
    listWatches: (scope) => handle.listWatches(scope),
    getWatch: (ref) => handle.getWatch(ref),
    setWatch: (request) => handle.setWatch(request),
    updateWatch: (request) => handle.updateWatch(request),
    removeWatch: (params) => handle.removeWatch(params),
    snoozeWatch: (params) => handle.snoozeWatch(params),
    clearSnooze: (params) => handle.clearSnooze(params),
    resumeWatch: (params) => handle.resumeWatch(params),
    resetAttempts: (params) => handle.resetAttempts(params),
    checkNow: (params) => handle.checkNow(params),
    confirmMerge: (params) => handle.confirmMerge(params),
    declineMerge: (params) => handle.declineMerge(params),
    claimAutoArchive: (params) => handle.claimAutoArchive(params),
    reportAutoArchive: (params) => handle.reportAutoArchive(params),
    onDidChangeWatch: handle.onDidChangeWatch,
  };
}
