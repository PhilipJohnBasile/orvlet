// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Atomic Kill-Switch orchestrator for autonomous tasks and scheduled automations
 * (specs/agent-boundary-list-contract.md, ledger row #3284).
 *
 * Single action that aborts all targeted running turns and pauses active scheduled triggers
 * atomically via Promise.allSettled, surfacing every succeeded ID and any partial error without
 * silent swallowing.
 */
import { resolveWorkspaceKey, type OrvletAutomation, type TraceId } from "@orvlet/shared";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import type { AutomationService } from "#src/session/automationService.js";
import type { IOrvletTaskService } from "#src/session/orvletTaskService.js";

export interface BoundaryKillSwitchScope {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}

export interface BoundaryRunningTurnRef {
  readonly taskId: string;
  readonly runId?: TraceId;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}

export interface BoundaryActiveAutomationRef {
  readonly automationId: string;
  readonly enabled: boolean;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly activeRunId?: string;
}

export interface BoundaryKillSwitchRequest extends BoundaryKillSwitchScope {
  /** Optional explicit running turns to abort (merged with discovered turns for this workspace). */
  readonly targetTurns?: readonly BoundaryRunningTurnRef[];
  /** Optional explicit schedule IDs to pause (merged with active automations for this workspace). */
  readonly targetAutomationIds?: readonly string[];
  /** Optional active automation run IDs to cancel alongside turn aborts and schedule pauses. */
  readonly targetAutomationRunIds?: readonly string[];
  readonly reason?: string;
  readonly traceId?: TraceId;
}

export type BoundaryKillSwitchErrorKind =
  | "turn-discovery"
  | "schedule-discovery"
  | "turn-abort"
  | "schedule-pause"
  | "automation-run-cancel";

export interface BoundaryKillSwitchError {
  readonly kind: BoundaryKillSwitchErrorKind;
  readonly targetId: string;
  readonly message: string;
}

export type BoundaryKillSwitchStatus = "completed" | "partial" | "noop";

export interface BoundaryKillSwitchReport {
  readonly status: BoundaryKillSwitchStatus;
  readonly triggeredAt: string;
  readonly workspaceKey: string;
  readonly reason?: string;
  readonly abortedTurnIds: readonly string[];
  readonly pausedScheduleIds: readonly string[];
  readonly cancelledAutomationRunIds: readonly string[];
  readonly errors: readonly BoundaryKillSwitchError[];
}

export interface BoundaryKillSwitchPorts {
  readonly listRunningTurns?: (
    scope: BoundaryKillSwitchScope,
  ) => Promise<readonly BoundaryRunningTurnRef[]>;
  readonly abortTurn: (params: {
    taskId: string;
    runId?: TraceId;
    workspacePath: string;
    workspaceIdentity?: string;
  }) => Promise<void>;
  readonly listActiveAutomations?: (
    scope: BoundaryKillSwitchScope,
  ) => Promise<readonly BoundaryActiveAutomationRef[]>;
  readonly pauseAutomation: (params: {
    automationId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }) => Promise<void>;
  readonly cancelAutomationRun?: (params: {
    runId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }) => Promise<boolean>;
  readonly now?: () => Date;
  readonly logger?: ServiceLogger;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return String(error ?? "Unknown error");
}

function matchesWorkspaceKey(
  workspaceKey: string,
  ref: { workspacePath: string; workspaceIdentity?: string },
): boolean {
  return (
    resolveWorkspaceKey({
      workspacePath: ref.workspacePath,
      workspaceIdentity: ref.workspaceIdentity,
    }) === workspaceKey
  );
}

/**
 * Executes the one-click atomic kill switch: discovers and deduplicates running turns + active
 * schedules for the workspace identity, aborts every turn and pauses every schedule concurrently,
 * and returns exact results and any partial failures.
 */
export async function executeBoundaryKillSwitch(
  request: BoundaryKillSwitchRequest,
  ports: BoundaryKillSwitchPorts,
): Promise<BoundaryKillSwitchReport> {
  const logger = ports.logger ?? createServiceLogger("BoundaryKillSwitch");
  const triggeredAt = (ports.now?.() ?? new Date()).toISOString();
  const workspaceKey = resolveWorkspaceKey({
    workspacePath: request.workspacePath,
    workspaceIdentity: request.workspaceIdentity,
  });
  const scope: BoundaryKillSwitchScope = {
    workspacePath: request.workspacePath,
    workspaceIdentity: request.workspaceIdentity,
  };

  const errors: BoundaryKillSwitchError[] = [];
  const [discoveredTurnsResult, discoveredAutomationsResult] = await Promise.allSettled([
    ports.listRunningTurns ? ports.listRunningTurns(scope) : Promise.resolve([]),
    ports.listActiveAutomations ? ports.listActiveAutomations(scope) : Promise.resolve([]),
  ]);

  const turnsByTaskId = new Map<string, BoundaryRunningTurnRef>();
  for (const explicit of request.targetTurns ?? []) {
    if (matchesWorkspaceKey(workspaceKey, explicit) && explicit.taskId.trim()) {
      turnsByTaskId.set(explicit.taskId.trim(), explicit);
    }
  }
  if (discoveredTurnsResult.status === "fulfilled") {
    for (const turn of discoveredTurnsResult.value) {
      if (matchesWorkspaceKey(workspaceKey, turn) && turn.taskId.trim()) {
        turnsByTaskId.set(turn.taskId.trim(), turn);
      }
    }
  } else {
    errors.push({
      kind: "turn-discovery",
      targetId: workspaceKey,
      message: errorMessageOf(discoveredTurnsResult.reason),
    });
  }

  const scheduleIds = new Set<string>(
    (request.targetAutomationIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const automationRunIds = new Set<string>(
    (request.targetAutomationRunIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  if (discoveredAutomationsResult.status === "fulfilled") {
    for (const automation of discoveredAutomationsResult.value) {
      if (!matchesWorkspaceKey(workspaceKey, automation)) continue;
      if (automation.enabled && automation.automationId.trim()) {
        scheduleIds.add(automation.automationId.trim());
      }
      if (automation.activeRunId?.trim()) {
        automationRunIds.add(automation.activeRunId.trim());
      }
    }
  } else {
    errors.push({
      kind: "schedule-discovery",
      targetId: workspaceKey,
      message: errorMessageOf(discoveredAutomationsResult.reason),
    });
  }

  const turnEntries = [...turnsByTaskId.values()];
  const scheduleIdList = [...scheduleIds];
  const runIdList = ports.cancelAutomationRun ? [...automationRunIds] : [];

  const [turnOutcomes, scheduleOutcomes, runOutcomes] = await Promise.all([
    Promise.allSettled(
      turnEntries.map((turn) =>
        ports.abortTurn({
          taskId: turn.taskId,
          runId: turn.runId,
          workspacePath: request.workspacePath,
          workspaceIdentity: request.workspaceIdentity,
        }),
      ),
    ),
    Promise.allSettled(
      scheduleIdList.map((automationId) =>
        ports.pauseAutomation({
          automationId,
          workspacePath: request.workspacePath,
          workspaceIdentity: request.workspaceIdentity,
        }),
      ),
    ),
    Promise.allSettled(
      runIdList.map((runId) =>
        ports.cancelAutomationRun!({
          runId,
          workspacePath: request.workspacePath,
          workspaceIdentity: request.workspaceIdentity,
        }),
      ),
    ),
  ]);

  const abortedTurnIds: string[] = [];
  turnOutcomes.forEach((outcome, index) => {
    const targetId = turnEntries[index]!.taskId;
    if (outcome.status === "fulfilled") abortedTurnIds.push(targetId);
    else errors.push({ kind: "turn-abort", targetId, message: errorMessageOf(outcome.reason) });
  });

  const pausedScheduleIds: string[] = [];
  scheduleOutcomes.forEach((outcome, index) => {
    const targetId = scheduleIdList[index]!;
    if (outcome.status === "fulfilled") pausedScheduleIds.push(targetId);
    else errors.push({ kind: "schedule-pause", targetId, message: errorMessageOf(outcome.reason) });
  });

  const cancelledAutomationRunIds: string[] = [];
  runOutcomes.forEach((outcome, index) => {
    const targetId = runIdList[index]!;
    if (outcome.status === "fulfilled") {
      if (outcome.value) cancelledAutomationRunIds.push(targetId);
    } else {
      errors.push({
        kind: "automation-run-cancel",
        targetId,
        message: errorMessageOf(outcome.reason),
      });
    }
  });

  const anyTargeted =
    turnEntries.length > 0 || scheduleIdList.length > 0 || runIdList.length > 0;
  const status: BoundaryKillSwitchStatus =
    errors.length > 0 ? "partial" : anyTargeted ? "completed" : "noop";

  logger.warn(request.traceId, "Executed boundary kill switch", {
    workspaceKey,
    status,
    abortedTurns: abortedTurnIds.length,
    pausedSchedules: pausedScheduleIds.length,
    cancelledAutomationRuns: cancelledAutomationRunIds.length,
    errorCount: errors.length,
  });

  return {
    status,
    triggeredAt,
    workspaceKey,
    ...(request.reason?.trim() ? { reason: request.reason.trim() } : {}),
    abortedTurnIds,
    pausedScheduleIds,
    cancelledAutomationRunIds,
    errors,
  };
}

/** Bridges Orvlet's live TaskService and AutomationService into BoundaryKillSwitchPorts. */
export function createBoundaryKillSwitchPortsFromServices(deps: {
  readonly taskService: Pick<IOrvletTaskService, "stopGeneration">;
  readonly automationService: Pick<AutomationService, "list" | "setEnabled" | "cancelRun">;
  readonly listRunningTurns?: BoundaryKillSwitchPorts["listRunningTurns"];
  readonly logger?: ServiceLogger;
}): BoundaryKillSwitchPorts {
  return {
    listRunningTurns: deps.listRunningTurns,
    abortTurn: async ({ taskId, runId, workspacePath, workspaceIdentity }) => {
      await deps.taskService.stopGeneration({ taskId, runId, workspacePath, workspaceIdentity });
    },
    listActiveAutomations: async (scope) => {
      const items: OrvletAutomation[] = await deps.automationService.list(scope);
      return items.map((item) => ({
        automationId: item.automationId,
        enabled: item.enabled,
        workspacePath: item.workspacePath,
        workspaceIdentity: item.workspaceIdentity,
      }));
    },
    pauseAutomation: async ({ automationId, workspacePath, workspaceIdentity }) => {
      await deps.automationService.setEnabled(automationId, false, {
        workspacePath,
        workspaceIdentity,
      });
    },
    cancelAutomationRun: async ({ runId, workspacePath, workspaceIdentity }) => {
      return deps.automationService.cancelRun(runId, { workspacePath, workspaceIdentity });
    },
    logger: deps.logger,
  };
}

export class BoundaryKillSwitchService {
  constructor(private readonly ports: BoundaryKillSwitchPorts) {}

  execute(request: BoundaryKillSwitchRequest): Promise<BoundaryKillSwitchReport> {
    return executeBoundaryKillSwitch(request, this.ports);
  }
}
