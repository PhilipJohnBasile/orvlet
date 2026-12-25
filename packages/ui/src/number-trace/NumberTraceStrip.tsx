import { CheckCircle2Icon, ShieldAlertIcon } from "lucide-react";
import type { NumberTraceResult, TracedNumber } from "@orvlet/shared/number-trace";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.js";
import { cn } from "@/components/lib/utils.js";

function NumberChip({ entry }: { entry: TracedNumber }) {
  const tone = entry.traced
    ? "border-input-border bg-card text-foreground"
    : "border-destructive/60 bg-destructive/10 text-destructive";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={cn("rounded-md border px-1.5 py-0.5 text-ui-sm tabular-nums", tone)}
          data-number-trace-chip={entry.claim.id}
          data-number-trace-traced={entry.traced ? "true" : "false"}
          aria-label={`${entry.claim.raw}: ${entry.traced ? `traced to ${entry.matches[0]?.label ?? "a source"}` : "not found in any source"}`}
        >
          {entry.claim.raw}
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm" data-number-trace-tooltip="">
        {entry.traced ? (
          <div className="flex flex-col gap-1">
            {entry.matches.map((match) => (
              <div key={match.sourceId}>
                <div className="font-medium">{match.label}</div>
                <div className="whitespace-pre-wrap break-words opacity-80">{match.snippet}</div>
              </div>
            ))}
          </div>
        ) : (
          <span>Not found in any tool result or in your message of this turn.</span>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Under a grounded answer: either "every number traces to a source" or "cannot certify", with each
 * number as a chip whose hover shows the source record (specs/number-trace.md). Nothing is shown when the
 * answer has no numbers or no tool result to ground it.
 */
export function NumberTraceStrip({ trace }: { trace: NumberTraceResult }) {
  if (trace.status === "not_applicable") return null;
  const verified = trace.status === "verified";
  return (
    <div
      className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/60 pt-2.5 text-ui-sm text-foreground-subtle"
      data-number-trace={trace.status}
      role="group"
      aria-label="Number trace"
    >
      <div className="flex items-center gap-1.5">
        {verified ? <CheckCircle2Icon className="size-3.5 shrink-0" aria-hidden="true" /> : <ShieldAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />}
        <span className={verified ? undefined : "font-medium text-destructive"} data-number-trace-label="">
          {verified
            ? trace.counts.traced === 1
              ? "1 number traces to a source in this turn"
              : `All ${trace.counts.traced} numbers trace to a source in this turn`
            : `Cannot certify: ${trace.counts.untraced} of ${trace.numbers.length} ${trace.numbers.length === 1 ? "number is" : "numbers are"} not in any source${trace.sourcesTruncated ? " (a source was cut short)" : ""}`}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {trace.numbers.map((entry) => (
          <NumberChip key={entry.claim.id} entry={entry} />
        ))}
      </div>
    </div>
  );
}
