/* oxlint-disable eslint(max-lines) -- one pure join for every background row kind (commands, monitors, agents, workflows, environment, PR). */
// Aggregation behind the Background tasks pane (specs/background-tasks.md). Pure: it only joins
// state that its owners already publish (the conversation projection, the Local Host's
// environment runs, the pull request watch store) into rows.
import type { EnvironmentRunSnapshot } from "@orvlet/shared";
import type {
  BackgroundWorkSummary,
  RunningSubagentSummary,
  WorkflowRunState,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  workflowDetail,
  type BackgroundAgentUsage,
  type BackgroundTaskAgent,
  type BackgroundTaskPhase,
} from "@/app-shell/backgroundTasksWorkflowDetail.js";
import { buildConversationStatusPanelModel } from "@/v4/conversationStatusPanelModel.js";

export type BackgroundTaskKind =
  | "command"
  | "monitor"
  | "agent"
  | "workflow"
  | "environment"
  | "pull-request";

/** `ended`: a command whose summary is gone; its row reads the final status from its output. */
export type BackgroundTaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "ended"
  | "watching"
  | "paused";

export type BackgroundTaskStopTarget =
  | { kind: "work"; workId: string }
  | { kind: "environment"; runId: string };

export interface BackgroundTaskItem {
  key: string;
  kind: BackgroundTaskKind;
  title: string;
  status: BackgroundTaskStatus;
  startedAt?: number;
  endedAt?: number;
  command?: string;
  stop?: BackgroundTaskStopTarget;
  stoppedBy?: "agent"; // stopped by the agent through TaskStop (row 2841)
  /** Background work id (commands: output endpoint and focus target). */
  workId?: string;
  agent?: { childSessionId: string; subagentType: string };
  workflow?: { runId: string; toolCallId?: string; workflowName?: string };
  environment?: {
    runId: string;
    runKind: EnvironmentRunSnapshot["kind"];
    /** Action id or dev server candidate id: what Restart starts again. */
    targetId: string;
    cwd: string;
    url?: string;
    exitCode?: number | null;
    error?: string;
    actionOwner?: EnvironmentRunSnapshot["actionOwner"];
  };
  pullRequest?: { number: number; url: string; label: string };
  /** Tokens spent by the task (agents: the child session; workflows: the run total). */
  tokens?: number;
  /** The model an agent runs on. */
  model?: string;
  /** The reasoning level an agent runs at. */
  effort?: string;
  /** Nesting depth of an agent started by another agent (0 = started by the task). */
  depth?: number;
  /** The key of the agent that started this one (row 1838). */
  parentKey?: string;
  /** Workflow runs: phases in order and the agents of the run. */
  phases?: BackgroundTaskPhase[];
  agents?: BackgroundTaskAgent[];
}

export interface BackgroundTasksModel {
  running: BackgroundTaskItem[];
  finished: BackgroundTaskItem[];
}

/** The last commands the pane saw, kept in its own memory so finished ones stay listed. */
export interface RetainedBackgroundCommand {
  workId: string;
  title: string;
  command?: string;
  startedAt: number;
  endedAt?: number;
  status: BackgroundWorkSummary["status"];
  stoppedBy?: BackgroundWorkSummary["stoppedBy"];
}

export const RETAINED_BACKGROUND_COMMAND_LIMIT = 20;

/** Finished background agents stay listed after the runtime drops their work summary. */
export interface RetainedBackgroundAgent {
  workId: string;
  childSessionId: string;
  title: string;
  startedAt: number;
  endedAt?: number;
  status: BackgroundWorkSummary["status"];
  totalTokens?: number;
}

export const RETAINED_BACKGROUND_AGENT_LIMIT = 20;

/** Records every `bash` work of the snapshot; the newest first, at most the limit. */
export function rememberBackgroundCommands(
  previous: readonly RetainedBackgroundCommand[],
  works: readonly BackgroundWorkSummary[],
): RetainedBackgroundCommand[] {
  const byId = new Map(previous.map((entry) => [entry.workId, entry]));
  let changed = false;
  for (const work of works) {
    if (work.kind !== "bash") continue;
    const before = byId.get(work.workId);
    const next: RetainedBackgroundCommand = {
      workId: work.workId,
      title: work.title,
      ...((work.command ?? before?.command) ? { command: work.command ?? before?.command } : {}),
      startedAt: work.startedAt,
      ...(work.endedAt !== undefined ? { endedAt: work.endedAt } : {}),
      status: work.status,
      ...((work.stoppedBy ?? before?.stoppedBy) ? { stoppedBy: work.stoppedBy ?? before?.stoppedBy } : {}),
    };
    if (
      !before ||
      before.status !== next.status ||
      before.title !== next.title ||
      before.command !== next.command ||
      before.endedAt !== next.endedAt || before.stoppedBy !== next.stoppedBy
    ) {
      byId.set(work.workId, next);
      changed = true;
    }
  }
  if (!changed) return previous as RetainedBackgroundCommand[];
  return [...byId.values()]
    .toSorted((left, right) => right.startedAt - left.startedAt)
    .slice(0, RETAINED_BACKGROUND_COMMAND_LIMIT);
}

/** Records every subagent work with a child session; the newest first, at most the limit. */
export function rememberBackgroundAgents(
  previous: readonly RetainedBackgroundAgent[],
  works: readonly BackgroundWorkSummary[],
): RetainedBackgroundAgent[] {
  const byId = new Map(previous.map((entry) => [entry.workId, entry]));
  let changed = false;
  for (const work of works) {
    if (work.kind !== "subagent" || !work.childSessionId) continue;
    const before = byId.get(work.workId);
    const next: RetainedBackgroundAgent = {
      workId: work.workId,
      childSessionId: work.childSessionId,
      title: work.title,
      startedAt: work.startedAt,
      ...(work.endedAt !== undefined ? { endedAt: work.endedAt } : {}),
      status: work.status,
      ...(work.totalTokens !== undefined ? { totalTokens: work.totalTokens } : {}),
    };
    if (
      !before ||
      before.status !== next.status ||
      before.title !== next.title ||
      before.endedAt !== next.endedAt ||
      before.totalTokens !== next.totalTokens
    ) {
      byId.set(work.workId, next);
      changed = true;
    }
  }
  if (!changed) return previous as RetainedBackgroundAgent[];
  return [...byId.values()]
    .toSorted((left, right) => right.startedAt - left.startedAt)
    .slice(0, RETAINED_BACKGROUND_AGENT_LIMIT);
}

function workStatus(status: BackgroundWorkSummary["status"]): BackgroundTaskStatus {
  switch (status) {
    case "running":
      return "running";
    case "resultPending":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "stopped";
  }
}

function environmentStatus(status: EnvironmentRunSnapshot["status"]): BackgroundTaskStatus {
  switch (status) {
    case "running":
      return "running";
    case "succeeded":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "stopped";
  }
}

function agentUsageFields(
  usage: Readonly<Record<string, BackgroundAgentUsage>> | undefined,
  childSessionId: string,
): Pick<BackgroundTaskItem, "tokens" | "model" | "effort"> {
  const entry = usage?.[childSessionId];
  if (!entry) return {};
  return {
    ...(entry.tokens > 0 ? { tokens: entry.tokens } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.effort ? { effort: entry.effort } : {}),
  };
}

const MAX_AGENT_DEPTH = 8;

/**
 * Subagents started by running agents (row 1838): each running agent reports the ones it started;
 * they become rows of their own with their parent's key and depth.
 */
function nestedAgentItems(
  roots: readonly BackgroundTaskItem[],
  usage: Readonly<Record<string, BackgroundAgentUsage>> | undefined,
): BackgroundTaskItem[] {
  const result: BackgroundTaskItem[] = [];
  const seen = new Set(roots.map((item) => item.agent?.childSessionId).filter((id): id is string => id !== undefined));
  const visit = (parent: BackgroundTaskItem, depth: number): void => {
    const parentId = parent.agent?.childSessionId;
    if (!parentId || depth > MAX_AGENT_DEPTH) return;
    for (const child of usage?.[parentId]?.children ?? []) {
      if (seen.has(child.childSessionId)) continue;
      seen.add(child.childSessionId);
      const item: BackgroundTaskItem = {
        key: `agent:${child.childSessionId}`,
        kind: "agent",
        title: child.title,
        status: "running",
        ...(child.startedAt !== undefined ? { startedAt: child.startedAt } : {}),
        agent: { childSessionId: child.childSessionId, subagentType: child.subagentType },
        ...agentUsageFields(usage, child.childSessionId),
        depth,
        parentKey: parent.key,
      };
      result.push(item);
      visit(item, depth + 1);
    }
  };
  for (const root of roots) visit(root, 1);
  return result;
}

/** Places each nested agent right after its parent, keeping the order of everything else. */
export function arrangeAgentTree(items: readonly BackgroundTaskItem[]): BackgroundTaskItem[] {
  const children = new Map<string, BackgroundTaskItem[]>();
  for (const item of items) {
    if (item.parentKey) children.set(item.parentKey, [...(children.get(item.parentKey) ?? []), item]);
  }
  const ordered: BackgroundTaskItem[] = [];
  const place = (item: BackgroundTaskItem): void => {
    ordered.push(item);
    for (const child of children.get(item.key) ?? []) place(child);
  };
  const present = new Set(items.map((item) => item.key));
  for (const item of items) {
    if (!item.parentKey || !present.has(item.parentKey)) place(item);
  }
  return ordered;
}

export interface BuildBackgroundTasksModelInput {
  backgroundWorks: readonly BackgroundWorkSummary[];
  runningSubagents: readonly RunningSubagentSummary[];
  workflowRuns: readonly WorkflowRunState[];
  retainedCommands: readonly RetainedBackgroundCommand[];
  retainedAgents: readonly RetainedBackgroundAgent[];
  environmentRuns: readonly EnvironmentRunSnapshot[];
  pullRequest: { number: number; url: string; label: string; finished: boolean; paused: boolean } | null;
  /** Child session usage and model by child session id (read through leases by the pane). */
  agentUsage?: Readonly<Record<string, BackgroundAgentUsage>>;
  /** The open task's own model: what workflow agents run on when the run names none. */
  sessionModel?: string;
  /** Keys hidden by Clear finished. */
  clearedKeys?: ReadonlySet<string>;
}

export function buildBackgroundTasksModel(input: BuildBackgroundTasksModelInput): BackgroundTasksModel {
  const items: BackgroundTaskItem[] = [];
  const statusModel = buildConversationStatusPanelModel({
    backgroundWorks: input.backgroundWorks,
    runningSubagents: input.runningSubagents,
    workflowRuns: input.workflowRuns,
  });
  const seenCommands = new Set<string>();
  for (const work of input.backgroundWorks) {
    if (work.kind !== "bash") continue;
    seenCommands.add(work.workId);
    const status = workStatus(work.status);
    items.push({
      key: `command:${work.workId}`,
      kind: "command",
      title: work.title,
      status,
      startedAt: work.startedAt,
      ...(work.endedAt !== undefined ? { endedAt: work.endedAt } : {}),
      ...(work.command ? { command: work.command } : {}),
      workId: work.workId, ...(status === "stopped" && work.stoppedBy === "agent" ? { stoppedBy: "agent" as const } : {}),
      ...(status === "running" && work.cancellable !== false
        ? { stop: { kind: "work", workId: work.workId } as const }
        : {}),
    });
  }
  for (const work of input.backgroundWorks) {
    if (work.kind !== "monitor") continue;
    const status = workStatus(work.status);
    items.push({
      key: `monitor:${work.workId}`,
      kind: "monitor",
      title: work.title,
      status: status === "completed" ? "ended" : status,
      startedAt: work.startedAt,
      ...(work.endedAt !== undefined ? { endedAt: work.endedAt } : {}),
    });
  }
  for (const retained of input.retainedCommands) {
    if (seenCommands.has(retained.workId)) continue;
    // The runtime delivered its result and dropped the summary: it has ended.
    const known = workStatus(retained.status);
    items.push({
      key: `command:${retained.workId}`,
      kind: "command",
      title: retained.title,
      status: known === "running" || known === "completed" ? "ended" : known,
      startedAt: retained.startedAt,
      ...(retained.endedAt !== undefined ? { endedAt: retained.endedAt } : {}),
      ...(retained.command ? { command: retained.command } : {}),
      workId: retained.workId,
      ...(known === "stopped" && retained.stoppedBy === "agent" ? { stoppedBy: "agent" as const } : {}),
    });
  }
  for (const agent of statusModel.runningSubagentWorks) {
    items.push({
      key: `agent:${agent.childSessionId}`,
      kind: "agent",
      title: agent.title,
      status: "running",
      ...(agent.startedAt !== undefined ? { startedAt: agent.startedAt } : {}),
      agent: { childSessionId: agent.childSessionId, subagentType: agent.subagentType },
      ...agentUsageFields(input.agentUsage, agent.childSessionId),
      ...(agent.controlWorkId && agent.cancellable !== false
        ? { stop: { kind: "work", workId: agent.controlWorkId } as const }
        : {}),
    });
  }
  items.push(...nestedAgentItems(items.filter((item) => item.kind === "agent" && item.status === "running" && !item.parentKey), input.agentUsage));
  const runningAgentChildren = new Set(statusModel.runningSubagentWorks.map((agent) => agent.childSessionId));
  const seenAgents = new Set<string>();
  for (const work of input.backgroundWorks) {
    if (work.kind !== "subagent" || work.status === "running") continue;
    if (work.childSessionId && runningAgentChildren.has(work.childSessionId)) continue;
    if (work.childSessionId) seenAgents.add(work.childSessionId);
    items.push({
      key: `agent-work:${work.workId}`,
      kind: "agent",
      title: work.title,
      status: workStatus(work.status),
      startedAt: work.startedAt,
      ...(work.endedAt !== undefined ? { endedAt: work.endedAt } : {}),
      ...(work.childSessionId
        ? { agent: { childSessionId: work.childSessionId, subagentType: "" } }
        : {}),
      ...(work.childSessionId ? agentUsageFields(input.agentUsage, work.childSessionId) : {}),
      ...(work.totalTokens !== undefined && work.totalTokens > 0 ? { tokens: work.totalTokens } : {}),
    });
  }
  for (const retained of input.retainedAgents) {
    if (seenAgents.has(retained.childSessionId) || runningAgentChildren.has(retained.childSessionId)) continue;
    seenAgents.add(retained.childSessionId);
    items.push({
      key: `agent-work:${retained.workId}`,
      kind: "agent",
      title: retained.title,
      status: workStatus(retained.status),
      startedAt: retained.startedAt,
      ...(retained.endedAt !== undefined ? { endedAt: retained.endedAt } : {}),
      agent: { childSessionId: retained.childSessionId, subagentType: "" },
      ...agentUsageFields(input.agentUsage, retained.childSessionId),
      ...(retained.totalTokens !== undefined && retained.totalTokens > 0 ? { tokens: retained.totalTokens } : {}),
    });
  }
  for (const run of statusModel.runningWorkflowRuns) {
    const title = run.title && run.title !== run.runId ? run.title : "";
    items.push({
      key: `workflow:${run.runId}`,
      kind: "workflow",
      title,
      status: "running",
      ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
      workflow: {
        runId: run.runId,
        ...(run.toolCallId ? { toolCallId: run.toolCallId } : {}),
        ...(title ? { workflowName: title } : {}),
      },
      ...workflowDetail(input.workflowRuns.find((candidate) => candidate.runId === run.runId), input.sessionModel),
      ...(run.workId && run.cancellable !== false
        ? { stop: { kind: "work", workId: run.workId } as const }
        : {}),
    });
  }
  const runningWorkflowIds = new Set(statusModel.runningWorkflowRuns.map((run) => run.runId));
  const toolCallByRunId = new Map(
    input.workflowRuns.flatMap((run) => (run.toolCallId ? [[run.runId, run.toolCallId] as const] : [])),
  );
  for (const work of input.backgroundWorks) {
    if (work.kind !== "workflow" || work.status === "running" || runningWorkflowIds.has(work.workId)) {
      continue;
    }
    const title = work.title !== work.workId ? work.title : "";
    const toolCallId = toolCallByRunId.get(work.workId);
    items.push({
      key: `workflow:${work.workId}`,
      kind: "workflow",
      title,
      status: workStatus(work.status),
      startedAt: work.startedAt,
      ...(work.endedAt !== undefined ? { endedAt: work.endedAt } : {}),
      workflow: {
        runId: work.workId,
        ...(toolCallId ? { toolCallId } : {}),
        ...(title ? { workflowName: title } : {}),
      },
      ...workflowDetail(input.workflowRuns.find((candidate) => candidate.runId === work.workId), input.sessionModel),
    });
  }
  for (const run of input.environmentRuns) {
    const status = environmentStatus(run.status);
    items.push({
      key: `environment:${run.runId}`,
      kind: "environment",
      title: run.name,
      status,
      startedAt: run.startedAt,
      ...(run.endedAt != null ? { endedAt: run.endedAt } : {}),
      command: run.command,
      environment: {
        runId: run.runId,
        runKind: run.kind,
        targetId: run.targetId,
        cwd: run.cwd,
        ...(run.url ? { url: run.url } : {}),
        exitCode: run.exitCode,
        ...(run.error ? { error: run.error } : {}),
        ...(run.actionOwner ? { actionOwner: { ...run.actionOwner } } : {}),
      },
      ...(status === "running" ? { stop: { kind: "environment", runId: run.runId } as const } : {}),
    });
  }
  if (input.pullRequest) {
    const pr = input.pullRequest;
    items.push({
      key: `pull-request:${pr.number}`,
      kind: "pull-request",
      title: `Pull request #${pr.number}`,
      status: pr.finished ? "completed" : pr.paused ? "paused" : "watching",
      pullRequest: { number: pr.number, url: pr.url, label: pr.label },
    });
  }

  const cleared = input.clearedKeys ?? new Set<string>();
  const isOngoing = (item: BackgroundTaskItem) =>
    item.status === "running" || item.status === "watching" || item.status === "paused";
  const running = arrangeAgentTree(
    items.filter(isOngoing).toSorted((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0)),
  );
  const finished = items
    .filter((item) => !isOngoing(item) && !cleared.has(item.key))
    .toSorted(
      (left, right) =>
        (right.endedAt ?? right.startedAt ?? 0) - (left.endedAt ?? left.startedAt ?? 0),
    );
  return { running, finished };
}

/** "8s", "1m 05s", "2h 03m". */
export function formatBackgroundTaskElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

/** Elapsed time of a row: until now while running, else start to end (null when unknown). */
export function backgroundTaskElapsedMs(item: BackgroundTaskItem, now: number): number | null {
  if (item.startedAt === undefined) return null;
  if (item.status === "running") return now - item.startedAt;
  return item.endedAt !== undefined ? item.endedAt - item.startedAt : null;
}

/** The last `maxLines` lines of an output text. */
export function tailOutputLines(text: string, maxLines: number): string {
  const lines = text.replace(/\s+$/, "").split(/\r?\n/);
  return lines.length <= maxLines ? lines.join("\n") : lines.slice(-maxLines).join("\n");
}

export { backgroundAgentElapsedMs, formatBackgroundTaskTokens, workflowDetail, type BackgroundAgentUsage, type BackgroundTaskAgent, type BackgroundTaskPhase } from "@/app-shell/backgroundTasksWorkflowDetail.js";
export { backgroundTaskRestartable, filterBackgroundTaskItems, filterBackgroundTaskItemsBySession } from "@/app-shell/backgroundTasksFilter.js";
