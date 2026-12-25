// OpenCode native telemetry projection (specs/external-agents.md, WS-2F):
// projects native goals, todo checklists, background shell/image jobs, and usage-limit updates
// into ExternalAgentUpdate events without disturbing core streaming or approval semantics.
import type {
  ExternalAgentBackgroundJobKind,
  ExternalAgentBackgroundJobState,
  ExternalAgentBackgroundJobStatus,
  ExternalAgentGoalEventKind,
  ExternalAgentGoalState,
  ExternalAgentGoalStatus,
  ExternalAgentPlanEntry,
  ExternalAgentToolCallState,
  ExternalAgentTurnHandlers,
  ExternalAgentUsageLimitsSnapshot,
} from "@orvlet/contracts";
import {
  parseOpenCodeUsageLimitsResponse,
  type OpenCodeServerUsageLimits,
} from "@orvlet/shared/opencode-server";

const MAX_TEXT_CHARS = 500;
const MAX_TODOS = 128;

function asObj(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bounded(value: unknown, max = MAX_TEXT_CHARS): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export function toExternalAgentUsageLimits(
  limits: OpenCodeServerUsageLimits,
): ExternalAgentUsageLimitsSnapshot {
  return {
    source: "opencode-server",
    available: limits.available,
    ...(limits.reason ? { reason: limits.reason } : {}),
    checkedAt: limits.checkedAt,
    windows: limits.windows.map((window) => ({ ...window })),
    ...(limits.usageUrl ? { usageUrl: limits.usageUrl } : {}),
  };
}

function normalizeGoalStatus(raw: unknown, eventType: string): ExternalAgentGoalStatus {
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (lower === "completed" || lower === "done" || lower === "succeeded") return "completed";
  if (lower === "failed" || lower === "error") return "failed";
  if (lower === "stopped" || lower === "cancelled" || lower === "canceled") return "stopped";
  if (lower === "in_progress" || lower === "running") return "in_progress";
  if (lower === "active" || lower === "started") return "active";
  if (eventType.endsWith(".completed")) return "completed";
  if (eventType.endsWith(".failed")) return "failed";
  if (eventType.endsWith(".updated")) return "in_progress";
  return "active";
}

function normalizeJobStatus(raw: unknown, eventType: string): ExternalAgentBackgroundJobStatus {
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (lower === "completed" || lower === "done" || lower === "succeeded" || lower === "exited") {
    return "completed";
  }
  if (lower === "failed" || lower === "error") return "failed";
  if (lower === "cancelled" || lower === "canceled" || lower === "killed" || lower === "stopped") {
    return "cancelled";
  }
  if (lower === "running" || lower === "in_progress" || lower === "started") return "running";
  if (lower === "pending" || lower === "queued") return "pending";
  if (eventType.endsWith(".completed")) return "completed";
  if (eventType.endsWith(".failed") || eventType.endsWith(".error")) return "failed";
  if (eventType.endsWith(".cancelled") || eventType.endsWith(".killed")) return "cancelled";
  if (eventType.endsWith(".started") || eventType.endsWith(".updated") || eventType.endsWith(".output")) {
    return "running";
  }
  return "pending";
}

function parseTodoEntries(raw: unknown): ExternalAgentPlanEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: ExternalAgentPlanEntry[] = [];
  for (const item of raw.slice(0, MAX_TODOS)) {
    const rec = asObj(item);
    if (!rec) continue;
    const content = bounded(rec.content ?? rec.title ?? rec.text ?? rec.task);
    if (!content) continue;
    const rawStatus = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
    const status: ExternalAgentPlanEntry["status"] =
      rawStatus === "completed" || rawStatus === "done"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "running"
          ? "in_progress"
          : "pending";
    const rawPriority = typeof rec.priority === "string" ? rec.priority.toLowerCase() : "";
    const priority: ExternalAgentPlanEntry["priority"] =
      rawPriority === "high" ? "high" : rawPriority === "low" ? "low" : "medium";
    entries.push({ content, status, priority });
  }
  return entries;
}

export class OpenCodeTelemetryProjector {
  private readonly seenGoalIds = new Set<string>();

  accept(
    eventType: string,
    data: Record<string, unknown>,
    handlers: ExternalAgentTurnHandlers,
  ): boolean {
    if (
      eventType === "session.goal.started" ||
      eventType === "session.goal.updated" ||
      eventType === "session.goal.completed" ||
      eventType === "session.goal.failed" ||
      eventType === "goal.started" ||
      eventType === "goal.updated" ||
      eventType === "goal.completed"
    ) {
      const goal = this.extractGoal(eventType, data);
      if (goal) handlers.onUpdate({ type: "goal", goal });
      return true;
    }

    if (eventType === "session.todo.updated" || eventType === "todo.updated") {
      const entries = parseTodoEntries(data.todos ?? data.items ?? data.entries);
      if (entries.length > 0) handlers.onUpdate({ type: "plan", entries });
      return true;
    }

    if (
      eventType.startsWith("session.shell.") ||
      eventType.startsWith("shell.")
    ) {
      const job = this.extractJob("shell", eventType, data);
      if (job) handlers.onUpdate({ type: "background_job", job });
      return true;
    }

    if (
      eventType.startsWith("session.image_job.") ||
      eventType.startsWith("image.job.") ||
      eventType === "session.image.completed" ||
      eventType === "session.image.failed"
    ) {
      const job = this.extractJob("image", eventType, data);
      if (job) handlers.onUpdate({ type: "background_job", job });
      return true;
    }

    if (eventType === "usage.limits.updated" || eventType === "session.usage.limits") {
      const parsed = parseOpenCodeUsageLimitsResponse(data.limits ?? data, {
        checkedAt: new Date().toISOString(),
      });
      if (parsed) {
        handlers.onUpdate({ type: "usage_limits", limits: toExternalAgentUsageLimits(parsed) });
      }
      return true;
    }

    return false;
  }

  inspectToolResult(
    toolName: string,
    status: ExternalAgentToolCallState["status"],
    input: unknown,
    output: unknown,
    handlers: ExternalAgentTurnHandlers,
  ): void {
    const normalizedName = toolName.trim().toLowerCase();
    const inputObj = asObj(input);
    const outputObj = asObj(output);

    if (normalizedName === "todowrite" || normalizedName === "todo_write") {
      const entries = parseTodoEntries(
        inputObj?.todos ?? outputObj?.todos ?? inputObj?.items ?? outputObj?.items,
      );
      if (entries.length > 0) handlers.onUpdate({ type: "plan", entries });
      return;
    }

    const shellId = bounded(
      outputObj?.shellID ?? outputObj?.shellId ?? outputObj?.backgroundShellId,
      128,
    );
    if (shellId) {
      const jobStatus: ExternalAgentBackgroundJobStatus =
        status === "failed" ? "failed" : status === "completed" ? "completed" : "running";
      handlers.onUpdate({
        type: "background_job",
        job: {
          jobId: shellId,
          kind: "shell",
          status: jobStatus,
          ...(bounded(inputObj?.command ?? outputObj?.command)
            ? { command: bounded(inputObj?.command ?? outputObj?.command) }
            : {}),
          ...(typeof outputObj?.exitCode === "number" ? { exitCode: outputObj.exitCode } : {}),
          ...(bounded(outputObj?.outputPath ?? outputObj?.logPath)
            ? { outputPath: bounded(outputObj?.outputPath ?? outputObj?.logPath) }
            : {}),
        },
      });
      return;
    }

    const imageJobId = bounded(outputObj?.imageJobId ?? outputObj?.jobID ?? outputObj?.jobId, 128);
    const previewPath = bounded(outputObj?.previewPath ?? outputObj?.imagePath);
    if (
      (imageJobId || previewPath) &&
      (normalizedName.includes("image") || Boolean(outputObj?.imageJobId) || Boolean(previewPath))
    ) {
      const jobStatus: ExternalAgentBackgroundJobStatus =
        status === "failed" ? "failed" : status === "completed" ? "completed" : "running";
      handlers.onUpdate({
        type: "background_job",
        job: {
          jobId: imageJobId ?? `image-${Date.now()}`,
          kind: "image",
          status: jobStatus,
          ...(bounded(outputObj?.title ?? inputObj?.prompt, 200)
            ? { title: bounded(outputObj?.title ?? inputObj?.prompt, 200) }
            : {}),
          ...(previewPath ? { previewPath } : {}),
          ...(bounded(outputObj?.outputPath) ? { outputPath: bounded(outputObj?.outputPath) } : {}),
          ...(bounded(outputObj?.model ?? inputObj?.model, 160)
            ? { model: bounded(outputObj?.model ?? inputObj?.model, 160) }
            : {}),
        },
      });
    }
  }

  private extractGoal(
    eventType: string,
    data: Record<string, unknown>,
  ): ExternalAgentGoalState | undefined {
    const nested = asObj(data.goal) ?? data;
    const objective = bounded(nested.objective ?? nested.title ?? nested.description ?? data.objective);
    if (!objective) return undefined;
    const goalId = bounded(nested.goalId ?? nested.id ?? data.goalId ?? data.id, 128);
    const status = normalizeGoalStatus(nested.status ?? data.status, eventType);
    const rawRounds = nested.rounds ?? nested.round ?? data.rounds;
    const rounds =
      typeof rawRounds === "number" && Number.isInteger(rawRounds) && rawRounds >= 0
        ? rawRounds
        : undefined;
    const reason = bounded(nested.reason ?? nested.summary ?? data.reason);
    const trackKey = goalId ?? objective.slice(0, 128);
    const terminal = status === "completed" || status === "failed" || status === "stopped";
    let event: ExternalAgentGoalEventKind;
    if (eventType.endsWith(".completed") || eventType.endsWith(".failed") || terminal) {
      event = "goal_completed";
    } else if (eventType.endsWith(".started") || !this.seenGoalIds.has(trackKey)) {
      event = "goal_started";
    } else {
      event = "goal_updated";
    }
    if (this.seenGoalIds.size < 128) this.seenGoalIds.add(trackKey);
    return {
      event,
      ...(goalId ? { goalId } : {}),
      objective,
      status,
      ...(rounds !== undefined ? { rounds } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  private extractJob(
    kind: ExternalAgentBackgroundJobKind,
    eventType: string,
    data: Record<string, unknown>,
  ): ExternalAgentBackgroundJobState | undefined {
    const nested = asObj(data.job) ?? asObj(data.shell) ?? data;
    const jobId = bounded(
      nested.jobId ?? nested.jobID ?? nested.shellID ?? nested.shellId ?? nested.id ?? data.id,
      128,
    );
    if (!jobId) return undefined;
    const status = normalizeJobStatus(nested.status ?? data.status, eventType);
    const title = bounded(nested.title ?? nested.name ?? nested.prompt, 200);
    const command = bounded(nested.command);
    const exitCode =
      typeof nested.exitCode === "number" && Number.isInteger(nested.exitCode)
        ? nested.exitCode
        : typeof data.exitCode === "number" && Number.isInteger(data.exitCode)
          ? data.exitCode
          : undefined;
    const outputPath = bounded(nested.outputPath ?? nested.logPath ?? nested.path);
    const previewPath = bounded(nested.previewPath ?? nested.imagePath);
    const model = bounded(nested.model, 160);
    const detail = bounded(nested.detail ?? nested.message ?? nested.error);
    return {
      jobId,
      kind,
      status,
      ...(title ? { title } : {}),
      ...(command ? { command } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(outputPath ? { outputPath } : {}),
      ...(previewPath ? { previewPath } : {}),
      ...(model ? { model } : {}),
      ...(detail ? { detail } : {}),
    };
  }
}
