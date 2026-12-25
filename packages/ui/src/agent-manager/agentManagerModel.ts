// Agent Manager presentation model (specs/agent-manager.md). Pure: callers pass what the window
// already holds (live sessions indexes, the task list cache, the sidebar's projects); nothing here
// owns task state or performs I/O.
import { ORVLET_MODEL_REASONING_SEPARATOR, type OrvletTaskChangeSummary } from "@orvlet/shared";
import { formatProviderModelLabel } from "@/v4/composer/modelTriggerDisplay.js";
import type {
  SessionActivitySubagent,
  SessionSummary,
  SessionWorkflowRunSummary,
} from "@orvlet/shared/orvlet-protocol-v4";

export type AgentManagerStatus = "approval" | "question" | "running" | "failed" | "stopped" | "done";
export type AgentManagerFilter = "all" | "needsYou" | "running" | "failed" | "done";

export const AGENT_MANAGER_FILTERS: readonly AgentManagerFilter[] = [
  "all",
  "needsYou",
  "running",
  "failed",
  "done",
];

/** Finished, failed and stopped tasks stay listed this long after their last activity. */
export const AGENT_MANAGER_RECENT_MS = 24 * 60 * 60 * 1000;

export const AGENT_MANAGER_STATUS_ORDER: Record<AgentManagerStatus, number> = {
  approval: 0,
  question: 1,
  running: 2,
  failed: 3,
  stopped: 4,
  done: 5,
};

const LOCAL_ENDPOINT = "__base__";
/** Host key of this window's Local Host in groups and filters. */
export const AGENT_MANAGER_LOCAL_HOST = LOCAL_ENDPOINT;

export interface AgentManagerProjectInput {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Remote session id of a remote host; absent for the local Host. */
  endpointKey?: string;
  label: string;
  isNoProject: boolean;
  /** Worktree branch, for worktree projects. */
  branch?: string;
  /** Name of the remote host (SSH alias or host, container, distro); absent for the local Host. */
  hostLabel?: string;
}

export interface AgentManagerIndexInput {
  workspacePath: string;
  workspaceIdentity?: string;
  endpointKey?: string;
  sessions: readonly SessionSummary[];
}

/** What the task list cache knows about one task. */
export interface AgentManagerTaskFacts {
  title?: string;
  model?: string;
  changeSummary?: OrvletTaskChangeSummary;
  cronAutomationId?: string;
  /** Task index flag of specs/task-quick-actions.md §3. */
  completedAt?: number;
  /** In a loaded, non-archived task list. */
  listed: boolean;
  archived: boolean;
}

export interface AgentManagerEntry {
  key: string;
  projectKey: string;
  taskId: string;
  createdAt?: number;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  title: string;
  /** The bounded profile identity that created this task, when the Host supplied it. */
  agentProfile?: SessionSummary["agentProfile"];
  status: AgentManagerStatus;
  /** Anchor for the elapsed time: turn start, request time or finish time. */
  since: number;
  lastActivityAt: number;
  /** Full model reference for hover: `providerId/modelId` when the provider is known, else the model id. */
  model?: string;
  /** Visible model label: provider display name and short model name, as in the composer. */
  modelLabel?: string;
  /** Provider id and name, short model name, and (not grouped by project) the project name: row 3076. */
  providerId?: string; providerLabel?: string; modelShortLabel?: string; projectLabel?: string;
  currentTool?: string;
  currentStep?: string;
  currentPhase?: string;
  /** The start of the latest assistant reply (at most 120 characters), when the summary has one. */
  lastReply?: string;
  tokens?: { input: number; output: number };
  changedFiles?: number;
  branch?: string;
  automationId?: string;
  /** Set while the user marked the task completed. */
  completedAt?: number;
  pendingInteraction?: SessionSummary["pendingInteraction"];
  subagents: readonly SessionActivitySubagent[];
  subagentsRunning: number;
  subagentsEnded: number;
  workflowRuns: readonly SessionWorkflowRunSummary[];
}

export interface AgentManagerGroup {
  key: string;
  /** The endpoint part of the key: AGENT_MANAGER_LOCAL_HOST or a remote session id. */
  hostKey: string;
  hostLabel?: string;
  label: string;
  isRemote: boolean;
  isNoProject: boolean;
  branch?: string;
  entries: AgentManagerEntry[];
}

function workspaceKeyOf(scope: { workspacePath: string; workspaceIdentity?: string }): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath;
}

/** Project identity plus endpoint: the same path on two hosts is two projects. */
export function agentManagerProjectKey(scope: {
  workspacePath: string;
  workspaceIdentity?: string;
  endpointKey?: string;
}): string {
  return `${scope.endpointKey || LOCAL_ENDPOINT}\u0000${workspaceKeyOf(scope)}`;
}

function lastPathSegment(path: string): string {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path;
}

export function resolveAgentManagerStatus(
  summary: Pick<
    SessionSummary,
    | "phase"
    | "pendingInteraction"
    | "pendingInteractionSummary"
    | "hasBackgroundWork"
    | "workflowActivity"
    | "activity"
  >,
): AgentManagerStatus | null {
  if (summary.pendingInteraction?.kind === "permission") return "approval";
  if (summary.pendingInteraction?.kind === "userInput") return "question";
  if ((summary.pendingInteractionSummary?.permissionCount ?? 0) > 0) return "approval";
  if ((summary.pendingInteractionSummary?.userInputCount ?? 0) > 0) return "question";
  switch (summary.phase) {
    case "running":
    case "prewarming":
      return "running";
    case "draft":
      return null;
    default:
      break;
  }
  // A finished turn whose workflow, subagent or background command still runs is still working.
  const hasLiveWorkflow = summary.workflowActivity?.runs.some(
    (run) => run.status === "pending" || run.status === "running",
  );
  if (
    summary.hasBackgroundWork ||
    hasLiveWorkflow ||
    (summary.activity?.subagentsRunning ?? 0) > 0
  ) {
    return "running";
  }
  if (summary.phase === "error") return "failed";
  if (summary.phase === "completedInterrupted") return "stopped";
  return "done";
}

export function isLiveAgentManagerStatus(status: AgentManagerStatus): boolean {
  return status === "approval" || status === "question" || status === "running";
}

export function matchesAgentManagerFilter(
  status: AgentManagerStatus,
  filter: AgentManagerFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "needsYou":
      return status === "approval" || status === "question";
    case "running":
      return status === "running";
    case "failed":
      return status === "failed";
    case "done":
      return status === "done" || status === "stopped";
  }
}

function resolveSince(summary: SessionSummary, status: AgentManagerStatus): number {
  if (status === "running") {
    const liveRunStart = summary.workflowActivity?.runs.find((run) => run.startedAt !== undefined)
      ?.startedAt;
    return summary.activity?.turnStartedAt ?? liveRunStart ?? summary.lastActivityAt;
  }
  return summary.lastActivityAt;
}

/**
 * The task's model as provider and model id. A live task reports them separately; the task list
 * stores the picker value `providerId/modelId$level`.
 */
function resolveAgentManagerModel(
  summary: SessionSummary,
  facts: AgentManagerTaskFacts | undefined,
): { providerId?: string; modelId: string } | undefined {
  const activity = summary.activity;
  if (activity?.model) {
    return { ...(activity.provider ? { providerId: activity.provider } : {}), modelId: activity.model };
  }
  const stored = facts?.model?.trim();
  if (!stored) return undefined;
  const separator = stored.indexOf("/");
  if (separator <= 0) return { modelId: stored };
  const rest = stored.slice(separator + 1);
  const level = rest.lastIndexOf(ORVLET_MODEL_REASONING_SEPARATOR);
  return {
    providerId: stored.slice(0, separator),
    modelId: level > 0 ? rest.slice(0, level) : rest,
  };
}

function buildEntry(
  summary: SessionSummary,
  status: AgentManagerStatus,
  project: AgentManagerProjectInput,
  projectKey: string,
  facts: AgentManagerTaskFacts | undefined,
  providerName: BuildAgentManagerGroupsInput["providerName"],
): AgentManagerEntry {
  const activity = summary.activity;
  const liveRun = summary.workflowActivity?.runs.find(
    (run) => run.status === "running" || run.status === "pending",
  );
  const model = resolveAgentManagerModel(summary, facts);
  const tokens =
    activity && activity.inputTokens + activity.outputTokens > 0
      ? { input: activity.inputTokens, output: activity.outputTokens }
      : undefined;
  const changedFiles = facts?.changeSummary?.fileCount;
  return {
    key: `${projectKey}\u0000${summary.sessionId}`,
    projectKey,
    taskId: summary.sessionId, createdAt: summary.createdAt,
    workspacePath: project.workspacePath,
    ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
    ...(project.endpointKey ? { remoteSessionId: project.endpointKey } : {}),
    title: facts?.title?.trim() || summary.title.trim(),
    ...(summary.agentProfile ? { agentProfile: { ...summary.agentProfile } } : {}),
    status,
    since: resolveSince(summary, status),
    lastActivityAt: summary.lastActivityAt,
    ...(model
      ? {
          model: model.providerId ? `${model.providerId}/${model.modelId}` : model.modelId,
          modelLabel: formatProviderModelLabel(
            model.providerId ? providerName?.(model.providerId, project) : undefined,
            model.modelId,
          ),
          ...(model.providerId ? { providerId: model.providerId, providerLabel: providerName?.(model.providerId, project) || model.providerId } : {}),
          modelShortLabel: formatProviderModelLabel(undefined, model.modelId),
        }
      : {}),
    ...(activity?.currentTool ? { currentTool: activity.currentTool } : {}),
    ...(summary.lastAssistantPreview?.trim() ? { lastReply: summary.lastAssistantPreview.trim() } : {}),
    ...(activity?.currentStep ? { currentStep: activity.currentStep } : {}),
    ...(liveRun?.currentPhase ? { currentPhase: liveRun.currentPhase } : {}),
    ...(tokens ? { tokens } : {}),
    ...(typeof changedFiles === "number" && changedFiles > 0 ? { changedFiles } : {}),
    ...(project.branch ? { branch: project.branch } : {}),
    ...(facts?.cronAutomationId ? { automationId: facts.cronAutomationId } : {}),
    ...(typeof facts?.completedAt === "number" && facts.completedAt > 0 ? { completedAt: facts.completedAt } : {}),
    ...(summary.pendingInteraction ? { pendingInteraction: summary.pendingInteraction } : {}),
    subagents: activity?.subagents ?? [],
    subagentsRunning: activity?.subagentsRunning ?? 0,
    subagentsEnded: activity?.subagentsEnded ?? 0,
    workflowRuns: summary.workflowActivity?.runs ?? [],
  };
}

export interface BuildAgentManagerGroupsInput {
  /** The window's projects in sidebar order. */
  projects: readonly AgentManagerProjectInput[];
  indexes: readonly AgentManagerIndexInput[];
  lookupTask: (scope: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }) => AgentManagerTaskFacts | undefined;
  now: number;
  /** Display name of a model provider on the project's Host, when known. */
  providerName?: (providerId: string, project: AgentManagerProjectInput) => string | undefined;
  /** How long settled tasks stay listed; the List uses AGENT_MANAGER_RECENT_MS, the Board 7 days. */
  recentMs?: number;
  /** Settled tasks kept regardless of age (the Board: an open watched pull request). */
  keepSettled?: (scope: {
    workspacePath: string;
    workspaceIdentity?: string;
    endpointKey?: string;
    taskId: string;
  }) => boolean;
}

/** Groups by project (identity + endpoint), in sidebar order with No project last; empty groups are dropped. */
export function buildAgentManagerGroups(input: BuildAgentManagerGroupsInput): AgentManagerGroup[] {
  const projectsByKey = new Map<string, { project: AgentManagerProjectInput; order: number }>();
  input.projects.forEach((project, order) => {
    const key = agentManagerProjectKey(project);
    if (!projectsByKey.has(key)) projectsByKey.set(key, { project, order });
  });
  const groups = new Map<string, AgentManagerGroup & { order: number }>();
  for (const index of input.indexes) {
    const projectKey = agentManagerProjectKey(index);
    const known = projectsByKey.get(projectKey);
    const project: AgentManagerProjectInput = known?.project ?? {
      workspacePath: index.workspacePath,
      ...(index.workspaceIdentity ? { workspaceIdentity: index.workspaceIdentity } : {}),
      ...(index.endpointKey ? { endpointKey: index.endpointKey } : {}),
      label: lastPathSegment(index.workspacePath),
      isNoProject: false,
    };
    for (const summary of index.sessions) {
      const status = resolveAgentManagerStatus(summary);
      if (!status) continue;
      const facts = input.lookupTask({
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        taskId: summary.sessionId,
      });
      if (facts?.archived) continue;
      if (!isLiveAgentManagerStatus(status)) {
        if (!facts?.listed) continue;
        const recentMs = input.recentMs ?? AGENT_MANAGER_RECENT_MS;
        if (
          input.now - summary.lastActivityAt > recentMs &&
          !input.keepSettled?.({
            workspacePath: project.workspacePath,
            ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
            ...(project.endpointKey ? { endpointKey: project.endpointKey } : {}),
            taskId: summary.sessionId,
          })
        ) {
          continue;
        }
      }
      let group = groups.get(projectKey);
      if (!group) {
        group = {
          key: projectKey,
          hostKey: project.endpointKey || LOCAL_ENDPOINT,
          ...(project.hostLabel ? { hostLabel: project.hostLabel } : {}),
          label: project.label,
          isRemote: Boolean(project.endpointKey),
          isNoProject: project.isNoProject,
          ...(project.branch ? { branch: project.branch } : {}),
          entries: [],
          order: known ? known.order : Number.MAX_SAFE_INTEGER,
        };
        groups.set(projectKey, group);
      }
      group.entries.push(buildEntry(summary, status, project, projectKey, facts, input.providerName));
    }
  }
  const ordered = [...groups.values()].sort(
    (left, right) =>
      Number(left.isNoProject) - Number(right.isNoProject) ||
      left.order - right.order ||
      left.label.localeCompare(right.label),
  );
  return ordered.map(({ order: _order, ...group }) => ({
    ...group,
    entries: group.entries.sort(
      (left, right) =>
        AGENT_MANAGER_STATUS_ORDER[left.status] - AGENT_MANAGER_STATUS_ORDER[right.status] ||
        right.lastActivityAt - left.lastActivityAt ||
        left.taskId.localeCompare(right.taskId),
    ),
  }));
}

/** Groups with only the entries a filter keeps; groups left empty are dropped. */
export function filterAgentManagerGroups(
  groups: readonly AgentManagerGroup[],
  filter: AgentManagerFilter,
): AgentManagerGroup[] {
  if (filter === "all") return [...groups];
  return groups
    .map((group) => ({
      ...group,
      entries: group.entries.filter((entry) => matchesAgentManagerFilter(entry.status, filter)),
    }))
    .filter((group) => group.entries.length > 0);
}

export function countAgentManagerFilters(
  groups: readonly AgentManagerGroup[],
): Record<AgentManagerFilter, number> {
  const counts: Record<AgentManagerFilter, number> = {
    all: 0,
    needsYou: 0,
    running: 0,
    failed: 0,
    done: 0,
  };
  for (const group of groups) {
    for (const entry of group.entries) {
      for (const filter of AGENT_MANAGER_FILTERS) {
        if (matchesAgentManagerFilter(entry.status, filter)) counts[filter] += 1;
      }
    }
  }
  return counts;
}

/** The selection after the list changed: the same entry if still present, else the nearest one. */
export function resolveAgentManagerSelection(
  orderedKeys: readonly string[],
  selectedKey: string | null,
  previousIndex: number,
): string | null {
  if (orderedKeys.length === 0) return null;
  if (selectedKey && orderedKeys.includes(selectedKey)) return selectedKey;
  const index = Math.min(Math.max(previousIndex, 0), orderedKeys.length - 1);
  return orderedKeys[index] ?? null;
}

/** Compact elapsed time: "45s", "3m", "1h 5m", "2d 3h". */
export function formatAgentManagerDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`;
}

/** Compact token count: "950", "12.3k", "1.2M". */
export function formatAgentManagerTokens(count: number): string {
  if (count < 1000) return String(Math.max(0, Math.round(count)));
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export { formatAgentManagerToolName } from "@orvlet/shared/remote-control-policy/toolName";
