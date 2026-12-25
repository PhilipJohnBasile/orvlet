// Request-level verifier counts from the Orvlet Engine's actual speculative telemetry.
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export interface SpeculativeVerificationSummary {
  roundCount: number;
  draftTokenCount: number;
  acceptedDraftTokenCount: number;
  rejectedDraftTokenCount: number;
  targetModelCallCount: number;
  draftModelCallCount: number;
  targetVerifiedTokenCount: number;
  emittedTokenCount: number;
}

export interface SpeculativeVerificationStep {
  label: string;
  value: string;
  detail: string;
}

export function speculativeVerificationSteps(summary: SpeculativeVerificationSummary): SpeculativeVerificationStep[] {
  return [
    {
      label: "Draft proposals",
      value: String(summary.draftTokenCount),
      detail: `${summary.roundCount} ${summary.roundCount === 1 ? "round" : "rounds"} · ${summary.draftModelCallCount} draft ${summary.draftModelCallCount === 1 ? "call" : "calls"}`,
    },
    {
      label: "Target verification",
      value: String(summary.targetVerifiedTokenCount),
      detail: `${summary.targetModelCallCount} target ${summary.targetModelCallCount === 1 ? "call" : "calls"}`,
    },
    {
      label: "Verifier decision",
      value: `${summary.acceptedDraftTokenCount} accepted · ${summary.rejectedDraftTokenCount} rejected`,
      detail: "draft tokens",
    },
    {
      label: "Emitted output",
      value: String(summary.emittedTokenCount),
      detail: summary.emittedTokenCount === 1 ? "token" : "tokens",
    },
  ];
}

export function EngineSpeculativeVerificationCard({
  modelLabel,
  verification,
}: {
  modelLabel: string | null | undefined;
  verification: SpeculativeVerificationSummary | null | undefined;
}) {
  if (!modelLabel) return null;

  const steps = verification ? speculativeVerificationSteps(verification) : null;
  return (
    <SettingsGroupCard>
      <section
        className="space-y-3 px-4 py-3"
        aria-label="Latest speculative verification"
        data-testid="engine-monitor-speculative-verification"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui-base font-medium text-foreground">Latest speculative verification</span>
          {verification ? (
            <span className="text-ui-sm text-foreground-subtle" data-testid="engine-monitor-verification-model">
              {modelLabel} · {verification.roundCount} {verification.roundCount === 1 ? "round" : "rounds"}
            </span>
          ) : null}
        </div>
        {steps ? (
          <>
            <ol className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4" data-testid="engine-monitor-verification-waterfall">
              {steps.map((step, index) => (
                <li
                  className="min-w-0 rounded-md border border-border bg-card px-3 py-2"
                  key={step.label}
                  data-testid={`engine-monitor-verification-step-${index + 1}`}
                >
                  <p className="text-ui-xs text-foreground-subtle">{step.label}</p>
                  <p className="break-words text-ui-base font-medium tabular-nums text-foreground">{step.value}</p>
                  <p className="text-ui-xs text-foreground-subtle">{step.detail}</p>
                </li>
              ))}
            </ol>
            <p className="text-ui-xs text-foreground-subtle">
              Counts summarize the latest completed speculative decode across its rounds; they do not show a per-step history.
            </p>
          </>
        ) : (
          <p className="text-ui-sm text-foreground-subtle" data-testid="engine-monitor-verification-empty">
            No completed speculative decode yet.
          </p>
        )}
      </section>
    </SettingsGroupCard>
  );
}
