// Settings → Diagnostics → Trace summary (row 3204): the user picks a local OTLP/JSON trace file (the
// one a task's Export… dialog saves) and sees per-span counts, durations and failures, the same data
// `orvlet trace summary` prints. The file is read by Main; nothing is sent anywhere.
import { useState } from "react";
import { formatTraceSummary, type TraceSummary } from "@orvlet/shared/trace-summary";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

export const TID_TRACE_SUMMARY = "settings-trace-summary";

export function TraceSummaryPanel() {
  const platform = useOptionalPlatform();
  const [result, setResult] = useState<{ fileName: string; summary: TraceSummary } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!platform?.summarizeTraceFile) return null;
  const choose = async () => {
    setBusy(true);
    try {
      const outcome = await platform.summarizeTraceFile!();
      if (outcome.status === "ok") {
        setResult({ fileName: outcome.fileName, summary: outcome.summary });
        setProblem(null);
      } else if (outcome.status === "failed") {
        setResult(null);
        setProblem(outcome.problem);
      }
    } catch (error) {
      logger.warn("[trace-summary] failed", error);
      setProblem("The trace file could not be summarized.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSubsection
      title="Trace summary"
      description="Choose a trace file saved from a task's Export… dialog to see what each step spent its time on. The file is read on this Mac and not sent anywhere."
    >
      <div className="space-y-3 px-4 py-3" data-testid={TID_TRACE_SUMMARY}>
        <Button type="button" size="lg" variant="outline" disabled={busy} onClick={() => void choose()} data-testid="settings-trace-summary-choose">
          Choose a trace file…
        </Button>
        {problem ? (
          <p className="text-ui-base text-destructive" role="alert" data-testid="settings-trace-summary-problem">
            {problem}
          </p>
        ) : null}
        {result ? (
          <div className="space-y-2" data-testid="settings-trace-summary-result">
            <p className="text-ui-sm text-foreground-subtle">{result.fileName}</p>
            <table className="w-full text-ui-sm">
              <thead>
                <tr className="text-left text-foreground-subtle">
                  <th>Span</th>
                  <th className="text-right">Count</th>
                  <th className="text-right">Failures</th>
                  <th className="text-right">Total</th>
                  <th className="text-right">Max</th>
                </tr>
              </thead>
              <tbody>
                {result.summary.spans.map((span) => (
                  <tr key={span.name} data-testid="settings-trace-summary-span">
                    <td className="break-all">{span.name}</td>
                    <td className="text-right">{span.count}</td>
                    <td className="text-right">{span.failures}</td>
                    <td className="text-right">{Math.round(span.totalMs)} ms</td>
                    <td className="text-right">{Math.round(span.maxMs)} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-ui-sm text-foreground-subtle" data-testid="settings-trace-summary-totals">
              {formatTraceSummary(result.summary).split("\n")[0]}
            </p>
          </div>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
