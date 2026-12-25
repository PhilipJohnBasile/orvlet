// Missed-run policy and the "missed" notice of a scheduled task (specs/scheduled-tasks.md).
import { useId } from "react";
import type { OrvletAutomationCatchUpPolicy, OrvletAutomationRun } from "@orvlet/shared";
import { AUTOMATION_CATCH_UP_POLICIES } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export const AUTOMATION_CATCH_UP_LABELS: Record<OrvletAutomationCatchUpPolicy, string> = {
  "run-once": "Run once when Orvlet is back",
  skip: "Skip missed runs",
  ask: "Ask me",
};

/** A run is "caught up" when it started more than the misfire grace after its scheduled time. */
const CAUGHT_UP_THRESHOLD_MS = 5 * 60_000;

export function isCaughtUpRun(run: Pick<OrvletAutomationRun, "trigger" | "scheduledAt" | "createdAt" | "dispatchStatus">): boolean {
  return (
    run.trigger === "schedule" &&
    run.dispatchStatus !== "skipped" &&
    typeof run.scheduledAt === "number" &&
    run.createdAt - run.scheduledAt > CAUGHT_UP_THRESHOLD_MS
  );
}

export function AutomationCatchUpFields({
  value,
  onChange,
  className,
}: {
  value: OrvletAutomationCatchUpPolicy;
  onChange: (value: OrvletAutomationCatchUpPolicy) => void;
  className?: string;
}) {
  const labelId = useId();
  return (
    <div className={className} data-automation-catch-up="">
      <div id={labelId} className="text-ui-base font-normal leading-5 text-foreground-subtle">
        When a run is missed
      </div>
      <Select value={value} onValueChange={(next) => onChange(next as OrvletAutomationCatchUpPolicy)}>
        <SelectTrigger aria-labelledby={labelId} data-testid="automation-catch-up-policy" className="h-9 w-full rounded-xl">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {AUTOMATION_CATCH_UP_POLICIES.map((policy) => (
            <SelectItem key={policy} value={policy}>
              {AUTOMATION_CATCH_UP_LABELS[policy]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-ui-sm text-foreground-subtle">
        Runs while this Mac is awake and Orvlet is open. Orvlet wakes a sleeping Mac only for runs you chose Schedule wakes for in Settings → General; a run
        that was missed follows this setting.
      </p>
    </div>
  );
}

/** "Missed at <time>" (the most recent missed occurrence) for the `ask` policy's notice. */
export function formatAutomationMissedText(missedRunAt: number): string {
  return `Missed at ${new Date(missedRunAt).toLocaleString()}`;
}

/**
 * "Missed at <time>" with Run now and Dismiss, for the `ask` policy. `compact` is the one-line form
 * inside an Automations list card; its clicks and keys never reach the card (which opens the editor).
 */
export function AutomationMissedNotice({
  missedRunAt,
  onRunNow,
  onDismiss,
  busy = false,
  compact = false,
}: {
  missedRunAt: number | undefined;
  onRunNow?: () => void;
  onDismiss?: () => void;
  busy?: boolean;
  compact?: boolean;
}) {
  if (typeof missedRunAt !== "number") return null;
  const text = formatAutomationMissedText(missedRunAt);
  return (
    <div
      className={
        compact
          ? "flex h-10 min-w-0 items-center gap-1.5 rounded-lg border border-warning/40 bg-warning/10 px-2 text-ui-sm text-foreground"
          : "flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-ui-sm text-foreground"
      }
      data-testid="automation-missed-notice"
      role="group"
      aria-label={text}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <span className={compact ? "min-w-0 flex-1 truncate" : "min-w-0 flex-1"} title={compact ? text : undefined}>
        {text}
        {compact ? "" : "."}
      </span>
      {onRunNow ? (
        <Button
          type="button"
          size={compact ? "xs" : "sm"}
          variant="secondary"
          disabled={busy}
          data-testid="automation-missed-run-now"
          onClick={onRunNow}
        >
          Run now
        </Button>
      ) : null}
      {onDismiss ? (
        <Button
          type="button"
          size={compact ? "xs" : "sm"}
          variant="ghost"
          disabled={busy}
          data-testid="automation-missed-dismiss"
          onClick={onDismiss}
        >
          Dismiss
        </Button>
      ) : null}
    </div>
  );
}
