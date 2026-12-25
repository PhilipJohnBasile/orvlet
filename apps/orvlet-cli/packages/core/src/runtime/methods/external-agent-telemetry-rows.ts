// Timeline projection helpers for external-agent goals, background jobs, plans, and state updates
// (specs/external-agents.md, WS-2F). Extracted from ExternalAgentTimeline to keep line counts bounded.
import type {
  ExternalAgentBackgroundJobState,
  ExternalAgentGoalState,
  ExternalAgentPlanEntry,
} from "@orvlet/contracts";
import {
  boundedExternalAgentState,
  buildExternalAgentPlanInput,
} from "./external-agent-state-rows.js";
import type { AssistantStep, ToolRow } from "./external-agent-timeline-types.js";
import type { ExternalAgentToolOutcome } from "./external-agent-tool-mapping.js";

const MAX_TELEMETRY_TEXT = 500;

function bound(value: string | undefined, max = MAX_TELEMETRY_TEXT): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export interface ExternalAgentTelemetryRowHost {
  ensureStep(): Promise<AssistantStep>;
  getRow(key: string): ToolRow | undefined;
  scheduleRow(
    step: AssistantStep,
    agentToolCallId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ToolRow>;
  startRow(row: ToolRow): Promise<void>;
  completeRow(row: ToolRow, outcome: ExternalAgentToolOutcome): Promise<void>;
}

function formatGoalSummary(goal: ExternalAgentGoalState): string {
  const objective = bound(goal.objective) ?? "Goal";
  const parts = [`${objective} (${goal.status})`];
  if (goal.rounds !== undefined) parts.push(`rounds: ${goal.rounds}`);
  if (goal.reason) parts.push(bound(goal.reason)!);
  return parts.join(" — ");
}

function formatBackgroundJobSummary(job: ExternalAgentBackgroundJobState): string {
  const label = bound(job.title ?? job.command, 240) ?? `${job.kind} job ${job.jobId}`;
  const parts = [`[${job.kind}] ${label}: ${job.status}`];
  if (job.exitCode !== undefined) parts.push(`exit ${job.exitCode}`);
  if (job.previewPath) parts.push(`preview: ${bound(job.previewPath, 300)}`);
  else if (job.outputPath) parts.push(`output: ${bound(job.outputPath, 300)}`);
  if (job.detail) parts.push(bound(job.detail, 300)!);
  return parts.join(" — ");
}

export async function applyExternalAgentPlanUpdate(
  host: ExternalAgentTelemetryRowHost,
  planIndex: number,
  entries: readonly ExternalAgentPlanEntry[],
): Promise<void> {
  const step = await host.ensureStep();
  const input = buildExternalAgentPlanInput(entries);
  const row = await host.scheduleRow(step, `plan-${planIndex}`, "TodoWrite", input);
  await host.completeRow(row, { success: true, output: JSON.stringify(input) });
}

export async function applyExternalAgentStateUpdate(
  host: ExternalAgentTelemetryRowHost,
  stateIndex: number,
  mode: "snapshot" | "delta",
  state: unknown,
): Promise<void> {
  const step = await host.ensureStep();
  const shown = boundedExternalAgentState(state);
  const row = await host.scheduleRow(step, `state-${stateIndex}`, "AgentState", {
    mode,
    state: shown.json,
  });
  await host.completeRow(row, {
    success: true,
    output: shown.truncated ? `${shown.json}\n[truncated]` : shown.json,
  });
}

export async function applyExternalAgentGoalUpdate(
  host: ExternalAgentTelemetryRowHost,
  goal: ExternalAgentGoalState,
): Promise<void> {
  const key = `goal:${(goal.goalId?.trim() || "default").slice(0, 128)}`;
  const input: Record<string, unknown> = {
    event: goal.event,
    objective: bound(goal.objective) ?? "Goal",
    status: goal.status,
    ...(goal.goalId ? { goalId: goal.goalId.slice(0, 128) } : {}),
    ...(goal.rounds !== undefined ? { rounds: goal.rounds } : {}),
    ...(goal.reason ? { reason: bound(goal.reason) } : {}),
  };
  let row = host.getRow(key);
  if (!row) {
    const step = await host.ensureStep();
    row = await host.scheduleRow(step, key, "AgentGoal", input);
  }
  if (row.done) return;
  row.input = input;
  if (goal.status === "in_progress" || goal.status === "active") {
    await host.startRow(row);
    return;
  }
  const terminal =
    goal.event === "goal_completed" ||
    goal.status === "completed" ||
    goal.status === "failed" ||
    goal.status === "stopped";
  if (terminal) {
    await host.completeRow(row, {
      success: goal.status === "completed",
      output: formatGoalSummary(goal),
    });
  }
}

export async function applyExternalAgentBackgroundJobUpdate(
  host: ExternalAgentTelemetryRowHost,
  job: ExternalAgentBackgroundJobState,
): Promise<void> {
  const key = `bg-job:${job.kind}:${job.jobId.slice(0, 128)}`;
  const input: Record<string, unknown> = {
    jobId: job.jobId.slice(0, 128),
    kind: job.kind,
    status: job.status,
    ...(job.title ? { title: bound(job.title, 200) } : {}),
    ...(job.command ? { command: bound(job.command) } : {}),
    ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
    ...(job.outputPath ? { outputPath: bound(job.outputPath) } : {}),
    ...(job.previewPath ? { previewPath: bound(job.previewPath) } : {}),
    ...(job.model ? { model: bound(job.model, 160) } : {}),
    ...(job.detail ? { detail: bound(job.detail) } : {}),
  };
  let row = host.getRow(key);
  if (!row) {
    const step = await host.ensureStep();
    row = await host.scheduleRow(step, key, "BackgroundJob", input);
  }
  if (row.done) return;
  row.input = input;
  if (job.status === "running") {
    await host.startRow(row);
    return;
  }
  if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
    await host.completeRow(row, {
      success: job.status === "completed",
      output: formatBackgroundJobSummary(job),
    });
  }
}
