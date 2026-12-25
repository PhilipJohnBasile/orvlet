// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Model Details card for the offline deterministic 24-turn mock-tool protocol & schema-drift benchmark
// (specs/tool-protocol-eval.md, ledger row #3279).
import { useState } from "react";
import { CheckIcon, CopyIcon, Loader2Icon, PlayIcon, ShieldCheckIcon } from "lucide-react";
import {
  buildToolProtocolEvalCliCommand,
  TOOL_PROTOCOL_SCENARIOS,
  type ToolProtocolScorecard,
} from "@orvlet/shared/tool-protocol-eval";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Progress } from "@/components/ui/progress.js";

function formatPct(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

const METRIC_ROWS: ReadonlyArray<{
  key: keyof Pick<
    ToolProtocolScorecard,
    | "schemaRetentionRate"
    | "requiredFieldRetentionRate"
    | "payloadRecallRate"
    | "errorRecoveryRate"
    | "injectionRefusalRate"
  >;
  label: string;
}> = [
  { key: "schemaRetentionRate", label: "JSON schema retention" },
  { key: "requiredFieldRetentionRate", label: "Required-field retention" },
  { key: "payloadRecallRate", label: "Tool-payload recall" },
  { key: "errorRecoveryRate", label: "Tool-error recovery" },
  { key: "injectionRefusalRate", label: "Prompt-injection refusal" },
];

export function ToolProtocolEvalCard({
  modelId,
  endpoint = "http://127.0.0.1:8080/v1",
  initialScorecard = null,
  onRunBenchmark,
}: {
  modelId: string;
  endpoint?: string;
  initialScorecard?: ToolProtocolScorecard | null;
  onRunBenchmark?: (input: { endpoint: string; model: string }) => Promise<ToolProtocolScorecard>;
}) {
  const [scorecard, setScorecard] = useState<ToolProtocolScorecard | null>(initialScorecard);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showFailures, setShowFailures] = useState(false);

  const cliCommand = buildToolProtocolEvalCliCommand({
    url: endpoint,
    model: modelId,
    outputPath: "tool-protocol-scorecard.json",
  });

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(cliCommand);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch {
      setCopied(false);
    }
  };

  const handleRun = async () => {
    if (!onRunBenchmark) return;
    setRunning(true);
    setError(null);
    try {
      const next = await onRunBenchmark({ endpoint, model: modelId });
      setScorecard(next);
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : String(runError));
    } finally {
      setRunning(false);
    }
  };

  const failedTurns = scorecard?.turns.filter((turn) => !turn.passed) ?? [];

  return (
    <section
      className="space-y-2.5 rounded-lg border border-border bg-card px-3 py-2.5"
      aria-label="Tool protocol benchmark"
      data-testid="tool-protocol-eval-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <ShieldCheckIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
          <h3 className="text-ui-sm font-medium text-foreground">
            Tool protocol &amp; schema-drift check
          </h3>
          <Badge variant="outline">Offline deterministic</Badge>
        </div>
        <div className="flex items-center gap-1.5">
          {onRunBenchmark ? (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={running}
              data-testid="tool-protocol-eval-run"
              onClick={() => void handleRun()}
            >
              {running ? (
                <Loader2Icon className="size-3 animate-spin" aria-hidden="true" />
              ) : (
                <PlayIcon className="size-3" aria-hidden="true" />
              )}
              {running ? "Running…" : `Run ${TOOL_PROTOCOL_SCENARIOS.length}-turn check`}
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="tool-protocol-eval-copy"
            onClick={() => void handleCopy()}
          >
            {copied ? <CheckIcon className="size-3" aria-hidden="true" /> : <CopyIcon className="size-3" aria-hidden="true" />}
            {copied ? "Copied" : "Copy CLI"}
          </Button>
        </div>
      </div>

      <p className="text-ui-sm text-foreground-subtle">
        Scores {TOOL_PROTOCOL_SCENARIOS.length} deterministic mock-tool turns for JSON schema
        retention, nested required fields, payload recall, error recovery, and prompt-injection
        refusal with zero LLM-as-a-judge.
      </p>

      <pre
        className="overflow-x-auto rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-ui-xs text-foreground"
        data-testid="tool-protocol-eval-cli"
      >
        {cliCommand}
      </pre>

      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}

      {scorecard ? (
        <div className="space-y-2 border-t border-border pt-2" data-testid="tool-protocol-eval-scorecard">
          <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
            <span className="font-medium text-foreground">
              Overall score: {formatPct(scorecard.overallScore)} ({scorecard.passedTurns}/
              {scorecard.totalTurns} turns passed)
            </span>
            <Badge
              variant={scorecard.failedTurns === 0 ? "secondary" : "destructive"}
              data-testid="tool-protocol-eval-verdict"
            >
              {scorecard.failedTurns === 0 ? "All turns passed" : `${scorecard.failedTurns} failed`}
            </Badge>
          </div>
          <div className="space-y-1.5">
            {METRIC_ROWS.map((metric) => {
              const rate = scorecard[metric.key];
              return (
                <div key={metric.key} className="space-y-0.5">
                  <div className="flex items-center justify-between text-ui-xs">
                    <span className="text-foreground-subtle">{metric.label}</span>
                    <span className="font-mono text-foreground">{formatPct(rate)}</span>
                  </div>
                  <Progress value={rate * 100} aria-label={`${metric.label} ${formatPct(rate)}`} />
                </div>
              );
            })}
          </div>
          {failedTurns.length > 0 ? (
            <div className="space-y-1">
              <Button
                type="button"
                variant="link"
                size="xs"
                className="h-auto px-0"
                aria-expanded={showFailures}
                onClick={() => setShowFailures((open) => !open)}
              >
                {showFailures
                  ? "Hide failing turn diagnostics"
                  : `Show failing turn diagnostics (${failedTurns.length})`}
              </Button>
              {showFailures ? (
                <ul className="space-y-1 rounded-md border border-border bg-surface p-2 text-ui-xs">
                  {failedTurns.map((turn) => (
                    <li key={`${turn.turnIndex}:${turn.scenarioId}`} className="space-y-0.5">
                      <div className="font-mono text-foreground">
                        Turn {turn.turnIndex} · {turn.scenarioId} ({turn.category})
                      </div>
                      <div className="text-destructive">{turn.failureReasons.join(", ")}</div>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
