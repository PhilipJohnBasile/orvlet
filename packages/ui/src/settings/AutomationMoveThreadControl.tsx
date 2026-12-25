// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Control for moving a scheduled task to another thread in the same workspace with back-links
// (specs/composer-and-thread-ergonomics.md).

import { memo, useCallback, useMemo, useState } from "react";
import { ArrowRightLeftIcon, ExternalLinkIcon, HistoryIcon } from "lucide-react";
import type { OrvletAutomation } from "@orvlet/shared";
import { describeScheduledTaskBackLink } from "@orvlet/shared/scheduled-task-move";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export interface ScheduledTaskMoveCandidate {
  taskId: string;
  title: string;
}

export interface AutomationMoveThreadControlProps {
  automation: Pick<
    OrvletAutomation,
    "automationId" | "targetTaskId" | "previousTargetTaskId" | "targetTaskMovedAt"
  >;
  candidateTasks: readonly ScheduledTaskMoveCandidate[];
  disabled?: boolean;
  disabledReason?: string;
  busy?: boolean;
  onMoveToThread: (nextTargetTaskId: string | null) => Promise<void> | void;
  onOpenThread?: (taskId: string) => void;
  className?: string;
}

const STANDALONE_VALUE = "__standalone__";

export const AutomationMoveThreadControl = memo(function AutomationMoveThreadControl({
  automation,
  candidateTasks,
  disabled = false,
  disabledReason,
  busy = false,
  onMoveToThread,
  onOpenThread,
  className,
}: AutomationMoveThreadControlProps) {
  const currentValue = automation.targetTaskId ?? STANDALONE_VALUE;
  const [selectedValue, setSelectedValue] = useState<string>(currentValue);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const taskTitleById = useMemo(
    () => new Map(candidateTasks.map((task) => [task.taskId, task.title] as const)),
    [candidateTasks],
  );

  const backLink = useMemo(
    () => describeScheduledTaskBackLink(automation),
    [automation],
  );

  const hasPendingSelection = selectedValue !== currentValue;

  const handleApplyMove = useCallback(async () => {
    setErrorMessage(null);
    const nextTarget = selectedValue === STANDALONE_VALUE ? null : selectedValue;
    try {
      await onMoveToThread(nextTarget);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }, [onMoveToThread, selectedValue]);

  const currentTitle = automation.targetTaskId
    ? (taskTitleById.get(automation.targetTaskId) ?? automation.targetTaskId)
    : "Standalone (new thread per run)";

  const previousTitle = backLink
    ? (taskTitleById.get(backLink.previousTargetTaskId) ?? backLink.previousTargetTaskId)
    : null;

  return (
    <div
      data-testid="automation-move-thread-control"
      className={cn(
        "space-y-2 rounded-lg border border-border bg-surface-subtle p-3 text-ui-sm",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <ArrowRightLeftIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
          <span>Bound thread</span>
        </div>
        {automation.targetTaskId && onOpenThread ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onOpenThread(automation.targetTaskId!)}
            data-testid="automation-open-current-thread"
            className="h-7 gap-1 px-2 text-ui-xs"
          >
            <ExternalLinkIcon className="size-3" aria-hidden="true" />
            <span>Open thread</span>
          </Button>
        ) : null}
      </div>

      <p className="text-ui-xs text-foreground-subtle">
        Current target: <span className="font-medium text-foreground">{currentTitle}</span>
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <Select disabled={disabled || busy} value={selectedValue} onValueChange={(nextValue) => {
            setSelectedValue(nextValue);
            setErrorMessage(null);
          }}>
<SelectTrigger size="sm" className="h-7 min-w-[180px] flex-1 text-ui-sm" aria-label="Target thread for scheduled task" data-testid="automation-move-thread-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
          <SelectItem value={STANDALONE_VALUE}>Standalone (no bound thread)</SelectItem>
          {automation.targetTaskId && !taskTitleById.has(automation.targetTaskId) ? (
            <SelectItem value={automation.targetTaskId}>{automation.targetTaskId}</SelectItem>
          ) : null}
          {candidateTasks.map((task) => (
            <SelectItem value={task.taskId} key={task.taskId}>
              {task.title || task.taskId}
            </SelectItem>
          ))}
        </SelectContent>
</Select>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || busy || !hasPendingSelection}
          onClick={() => void handleApplyMove()}
          data-testid="automation-move-thread-apply"
          className="h-8 px-3 text-ui-xs"
        >
          {busy ? "Moving…" : "Move"}
        </Button>
      </div>

      {disabledReason ? (
        <p className="text-ui-xs text-foreground-subtlest">{disabledReason}</p>
      ) : null}

      {errorMessage ? (
        <p role="alert" data-testid="automation-move-thread-error" className="text-ui-xs text-destructive">
          {errorMessage}
        </p>
      ) : null}

      {backLink ? (
        <div
          data-testid="automation-previous-thread-backlink"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-ui-xs text-foreground-subtle"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <HistoryIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">
              Moved from <span className="font-medium text-foreground">{previousTitle}</span>
            </span>
          </span>
          {onOpenThread ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onOpenThread(backLink.previousTargetTaskId)}
              data-testid="automation-open-previous-thread"
              className="h-6 gap-1 px-2 text-ui-xs"
            >
              <ExternalLinkIcon className="size-3" aria-hidden="true" />
              <span>Open previous thread</span>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
