// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Settings → Command sandbox → Pre-run Agent Boundary List & Kill Switch
 * (specs/agent-boundary-list-contract.md, ledger row #3284).
 *
 * Projects live sandbox, Work Offline, active task, and scheduled automation state into
 * BoundaryListCard without introducing a duplicate state owner.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { resolveWorkspaceKey, type OrvletAutomation, type OrvletTaskMeta } from "@orvlet/shared";
import type { CommandSandboxEnforcement, CommandSandboxPolicy } from "@orvlet/shared/command-sandbox";
import type {
  AgentBoundaryListContract,
  BoundaryListContractInput,
} from "@orvlet/shared/boundary-list-contract";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";
import {
  BoundaryListCard,
  type BoundaryKillSwitchUiError,
  type BoundaryKillSwitchUiReport,
} from "@/safety/BoundaryListCard.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

const ACTIVE_TASK_STATUSES = new Set(["running", "streaming", "in_progress", "starting", "working"]);

export interface AgentBoundaryListSectionProps {
  readonly workspacePath: string | null;
  readonly workspaceIdentity?: string;
  readonly workspaceLabel?: string;
  readonly sandboxPolicy: CommandSandboxPolicy;
  readonly enforcement: CommandSandboxEnforcement;
}

export function AgentBoundaryListSection({
  workspacePath,
  workspaceIdentity,
  workspaceLabel,
  sandboxPolicy,
  enforcement,
}: AgentBoundaryListSectionProps) {
  const services = useServices();
  const settings = useOptionalSettingsSnapshot();
  const offlineMode = settings?.offlineMode === true;

  const effectivePath = workspacePath?.trim() || "default";
  const effectiveIdentity = workspaceIdentity?.trim() || undefined;
  const workspaceKey = resolveWorkspaceKey({
    workspacePath: effectivePath,
    workspaceIdentity: effectiveIdentity,
  });

  const [runningTasks, setRunningTasks] = useState<readonly OrvletTaskMeta[]>([]);
  const [activeAutomations, setActiveAutomations] = useState<readonly OrvletAutomation[]>([]);

  const refreshActiveTargets = useCallback(async () => {
    if (!workspacePath?.trim()) {
      setRunningTasks([]);
      setActiveAutomations([]);
      return;
    }
    const target = {
      workspacePath: effectivePath,
      ...(effectiveIdentity ? { workspaceIdentity: effectiveIdentity } : {}),
    };
    const [tasksOutcome, automationsOutcome] = await Promise.allSettled([
      services.orvletTaskService.listTasks(target),
      services.orvletAgentService.listAutomations(target),
    ]);

    if (tasksOutcome.status === "fulfilled") {
      setRunningTasks(
        tasksOutcome.value.filter((task) => ACTIVE_TASK_STATUSES.has(String(task.status ?? ""))),
      );
    }
    if (automationsOutcome.status === "fulfilled") {
      setActiveAutomations(automationsOutcome.value.filter((item) => item.enabled));
    }
  }, [effectiveIdentity, effectivePath, services.orvletAgentService, services.orvletTaskService, workspacePath]);

  useEffect(() => {
    void refreshActiveTargets();
  }, [refreshActiveTargets]);

  const policyInput = useMemo<BoundaryListContractInput>(
    () => ({
      subjectKind: activeAutomations.length > 0 ? "scheduled-automation" : "autonomous-task",
      subjectId: workspaceKey,
      subjectTitle: workspaceLabel?.trim() || (workspacePath ? workspacePath : "Default project boundary"),
      workspacePath: effectivePath,
      ...(effectiveIdentity ? { workspaceIdentity: effectiveIdentity } : {}),
      sandbox: sandboxPolicy,
      sandboxEnforcement: enforcement,
      offlineMode,
    }),
    [
      activeAutomations.length,
      effectiveIdentity,
      effectivePath,
      enforcement,
      offlineMode,
      sandboxPolicy,
      workspaceKey,
      workspaceLabel,
      workspacePath,
    ],
  );

  const handleExport = useCallback(async (content: string, formatLabel: string) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(content);
        toast(`Copied ${formatLabel} boundary contract to clipboard.`);
        return;
      }
    } catch (error) {
      logger.warn("[boundary-list] clipboard write failed", {
        error: getErrorMessage(error),
      });
    }
    toast(`Prepared ${formatLabel} boundary contract.`);
  }, []);

  const handleTriggerKillSwitch = useCallback(
    async (_contract: AgentBoundaryListContract): Promise<BoundaryKillSwitchUiReport> => {
      const triggeredAt = new Date().toISOString();
      const target = {
        workspacePath: effectivePath,
        ...(effectiveIdentity ? { workspaceIdentity: effectiveIdentity } : {}),
      };

      let tasksToAbort = runningTasks.filter(task => resolveWorkspaceKey(task) === workspaceKey);
      let automationsToPause = activeAutomations.filter(automation => automation.workspaceKey === workspaceKey);
      let automationsToInspect = automationsToPause;
      const errors: BoundaryKillSwitchUiError[] = [];

      if (workspacePath?.trim()) {
        const [freshTasks, freshAutomations] = await Promise.allSettled([
          services.orvletTaskService.listTasks(target),
          services.orvletAgentService.listAutomations(target),
        ]);
        if (freshTasks.status === "fulfilled") {
          tasksToAbort = freshTasks.value.filter((task) =>
            ACTIVE_TASK_STATUSES.has(String(task.status ?? "")),
          );
        } else {
          errors.push({
            kind: "turn-discovery",
            targetId: workspaceKey,
            message: getErrorMessage(freshTasks.reason),
          });
        }
        if (freshAutomations.status === "fulfilled") {
          automationsToInspect = freshAutomations.value;
          automationsToPause = freshAutomations.value.filter((item) => item.enabled);
        } else {
          errors.push({
            kind: "schedule-discovery",
            targetId: workspaceKey,
            message: getErrorMessage(freshAutomations.reason),
          });
        }
      }

      const abortedTurnIds: string[] = [];
      const pausedScheduleIds: string[] = [];
      const cancelledAutomationRunIds: string[] = [];

      const turnResults = await Promise.allSettled(
        tasksToAbort.map(async (task) => {
          await services.orvletTaskService.stopGeneration({
            taskId: task.taskId,
            workspacePath: effectivePath,
            ...(effectiveIdentity ? { workspaceIdentity: effectiveIdentity } : {}),
          });
          return task.taskId;
        }),
      );
      turnResults.forEach((outcome, index) => {
        const taskId = tasksToAbort[index]?.taskId ?? `turn-${index}`;
        if (outcome.status === "fulfilled") abortedTurnIds.push(outcome.value);
        else errors.push({ kind: "turn-abort", targetId: taskId, message: getErrorMessage(outcome.reason) });
      });

      const scheduleResults = await Promise.allSettled(
        automationsToPause.map(async (automation) => {
          await services.orvletAgentService.setAutomationEnabled({
            automationId: automation.automationId,
            enabled: false,
            workspacePath: effectivePath,
            ...(effectiveIdentity ? { workspaceIdentity: effectiveIdentity } : {}),
          });
          return automation.automationId;
        }),
      );
      scheduleResults.forEach((outcome, index) => {
        const automationId = automationsToPause[index]?.automationId ?? `schedule-${index}`;
        if (outcome.status === "fulfilled") pausedScheduleIds.push(outcome.value);
        else {
          errors.push({
            kind: "schedule-pause",
            targetId: automationId,
            message: getErrorMessage(outcome.reason),
          });
        }
      });

      for (const { automationId } of automationsToInspect) {
        try {
          const runs = await services.orvletAgentService.listAutomationRuns({ ...target, automationId });
          for (const run of runs) {
            if (!run.runnerIdentity || run.outcome !== "running" || run.cancelRequestedAt != null) continue;
            try {
              if (!services.orvletAgentService.cancelAutomationRun) {
                throw new Error("This host cannot cancel automation runs.");
              }
              if (await services.orvletAgentService.cancelAutomationRun({ ...target, runId: run.runId })) {
                cancelledAutomationRunIds.push(run.runId);
              }
            } catch (error) {
              errors.push({ kind: "automation-run-cancel", targetId: run.runId, message: getErrorMessage(error) });
            }
          }
        } catch (error) {
          errors.push({ kind: "automation-run-discovery", targetId: automationId, message: getErrorMessage(error) });
        }
      }
      await refreshActiveTargets();

      const totalSucceeded =
        abortedTurnIds.length + pausedScheduleIds.length + cancelledAutomationRunIds.length;
      const status: BoundaryKillSwitchUiReport["status"] =
        errors.length > 0 ? "partial" : totalSucceeded > 0 ? "completed" : "noop";

      return {
        status,
        triggeredAt,
        workspaceKey,
        abortedTurnIds,
        pausedScheduleIds,
        cancelledAutomationRunIds,
        errors,
      };
    },
    [
      activeAutomations,
      effectiveIdentity,
      effectivePath,
      refreshActiveTargets,
      runningTasks,
      services.orvletAgentService,
      services.orvletTaskService,
      workspaceKey,
      workspacePath,
    ],
  );

  return (
    <SettingsSubsection
      title="Pre-run agent boundary list"
      description="Live summary of filesystem, network, and approval boundaries derived from the active sandbox and Work Offline settings, paired with a one-click atomic kill switch for running turns and scheduled automations."
    >
      <div className="p-4" data-testid="settings-agent-boundary-list">
        <BoundaryListCard
          policyInput={policyInput}
          activeTurnCount={runningTasks.length}
          activeScheduleCount={activeAutomations.length}
          onExportMarkdown={(markdown) => handleExport(markdown, "Markdown")}
          onExportJson={(json) => handleExport(json, "JSON")}
          onTriggerKillSwitch={handleTriggerKillSwitch}
        />
      </div>
    </SettingsSubsection>
  );
}
