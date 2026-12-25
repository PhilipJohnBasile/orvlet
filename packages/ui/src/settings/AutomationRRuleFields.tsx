// The recurrence rule field of the scheduled task editor (ledger row 1905; specs/scheduled-tasks.md,
// "Recurrence rules"): an RFC 5545 rule typed as text, checked as you type, with the next run times
// the scheduler will use shown under it.
import { useMemo } from "react";
import { automationRRuleDraftState } from "@/settings/automationScheduleModel.js";

const EXAMPLES = [
  { label: "Weekdays at 9:30", rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=30" },
  { label: "First Friday of the month", rule: "FREQ=MONTHLY;BYDAY=1FR;BYHOUR=9;BYMINUTE=0" },
  { label: "Every 6 hours", rule: "FREQ=HOURLY;INTERVAL=6" },
] as const;

function formatRun(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function AutomationRRuleFields({
  value,
  fieldClassName,
  onChange,
  now = Date.now(),
}: {
  value: string;
  fieldClassName: string;
  onChange: (value: string) => void;
  /** Fixed in tests; the editor uses the current time. */
  now?: number;
}) {
  const state = useMemo(() => automationRRuleDraftState(value, now), [now, value]);
  return (
    <div className={fieldClassName} data-testid="automation-rrule-fields">
      <label className="text-ui-base font-normal leading-5 text-foreground-subtle" htmlFor="automation-rrule">
        Recurrence rule (RFC 5545)
      </label>
      <textarea
        id="automation-rrule"
        data-testid="automation-rrule-input"
        value={value}
        rows={3}
        spellCheck={false}
        placeholder={"DTSTART:20261101T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9"}
        aria-invalid={value.trim() !== "" && state.problem !== null}
        className="w-full resize-y rounded-xl border border-input-border bg-input px-3 py-2 font-mono text-ui-sm leading-5 text-foreground focus-visible:border-input-border-focused focus-visible:bg-input-focused"
        onChange={(event) => onChange(event.target.value)}
      />
      <div className="flex flex-wrap gap-1.5" data-testid="automation-rrule-examples">
        {EXAMPLES.map((example) => (
          <button
            key={example.label}
            type="button"
            className="rounded-lg bg-white/[0.06] px-2 py-1 text-ui-sm text-foreground-subtle transition-colors hover:bg-white/10 hover:text-foreground"
            onClick={() => onChange(example.rule)}
          >
            {example.label}
          </button>
        ))}
      </div>
      {state.problem && value.trim() !== "" ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="automation-rrule-problem">
          {state.problem}
        </p>
      ) : null}
      {state.preview.length > 0 ? (
        <div data-testid="automation-rrule-preview" className="text-ui-sm text-foreground-subtle">
          <p className="font-medium text-foreground-subtle">Next runs (this Mac's local time)</p>
          <ol className="mt-1 list-decimal space-y-0.5 pl-5">
            {state.preview.map((run) => (
              <li key={run} data-testid="automation-rrule-preview-run" data-run-at={run}>
                {formatRun(run)}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      <p className="text-ui-sm text-foreground-subtle">
        Supports FREQ, INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, BYMONTH, BYHOUR, BYMINUTE, BYSETPOS and DTSTART in local time. Without a
        DTSTART line the rule starts at the next whole minute after you save.
      </p>
    </div>
  );
}
