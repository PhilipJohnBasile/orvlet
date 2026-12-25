// Automatic routing in the Request inspector (specs/auto-model-routing-row2565.md, row 2565): which
// configured model answered this request, at which effort tier, for what kind of request, and why.
import type { AutoRoutingDecision } from "@orvlet/shared";

export function describeRoutingDecision(decision: AutoRoutingDecision): string[] {
  if (decision.hybrid) return [
    `Model: ${decision.model.providerId} · ${decision.model.modelId}`,
    `Backend: ${decision.hybrid.backend}`,
    `Reason: ${decision.hybrid.reason}`,
    `Local classification: ${decision.hybrid.classification}`,
    `CPU load per core: ${decision.hybrid.load.cpuLoadPerCore.toFixed(2)}`,
    decision.reason,
  ];
  return [
    `Model: ${decision.model.providerId} · ${decision.model.modelId}`,
    `Effort tier: ${decision.tier}${decision.reasoningLevel ? ` · reasoning ${decision.reasoningLevel}` : " · the model declares no reasoning levels"}`,
    `Request: ${decision.difficulty} (${decision.candidates} sized models ranked)`,
    decision.reason,
  ];
}

export function RequestRouting({ routing }: { routing: AutoRoutingDecision | undefined }) {
  if (!routing) return null;
  return (
    <section className="space-y-1 rounded-lg border border-border bg-card px-3 py-2" aria-label="Automatic model routing" data-testid="request-routing">
      <p className="text-ui-base font-medium text-foreground">Automatic routing</p>
      {describeRoutingDecision(routing).map((line) => (
        <p key={line} className="break-words text-ui-sm text-foreground-subtle" data-testid="request-routing-line">
          {line}
        </p>
      ))}
    </section>
  );
}
