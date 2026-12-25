// The receipt and weight diff shown after an edit (ledger row 3016): changed fraction, the exact
// per-tensor counts, the base-vs-edited next-token probe, and a receipt the person can verify.
import { useState } from "react";
import type { WeightApplyResult } from "@orvlet/shared/weight-space";
import { Button } from "@/components/ui/button.js";
import type { WeightSpaceCall } from "./weightSpaceUi.js";
import { formatCount, formatProbability } from "./weightSpaceUi.js";

function ProbeBar({ label, rows, testId }: { label: string; rows: readonly { token: string; probability: number }[]; testId: string }) {
  return (
    <div className="min-w-0 space-y-1" data-testid={testId}>
      <div className="text-ui-xs font-medium text-foreground-subtle">{label}</div>
      {rows.slice(0, 3).map((row) => (
        <div key={`${label}-${row.token}-${row.probability}`} className="flex items-center gap-2 text-ui-xs">
          <span className="w-20 shrink-0 truncate font-mono text-foreground">{JSON.stringify(row.token)}</span>
          <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface">
            <span className="block h-full rounded-full bg-foreground/60" style={{ width: `${Math.max(2, Math.min(100, row.probability * 100))}%` }} />
          </span>
          <span className="w-12 shrink-0 text-right text-foreground-subtle">{formatProbability(row.probability)}</span>
        </div>
      ))}
    </div>
  );
}

export function WeightSpaceOutcome({ applied, call }: { applied: WeightApplyResult; call: WeightSpaceCall }) {
  const [verification, setVerification] = useState<string | null>(null);
  const owned = applied.diff.tensors.filter((tensor) => tensor.changed > 0);
  const verify = async () => {
    const result = await call({ op: "verify", receiptPath: applied.receiptPath });
    setVerification(result.verification?.ok ? `Verified with key ${result.verification.keyId ?? ""}.` : (result.verification?.error ?? result.error ?? "The receipt could not be verified."));
  };
  return (
    <div className="space-y-3 rounded-lg border border-border bg-surface/40 p-3" data-testid="weight-space-outcome">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-ui-lg font-semibold text-foreground" data-testid="weight-space-changed-fraction">{applied.changedFractionLabel}</span>
        <span className="text-ui-base text-foreground-subtle">changed</span>
        <span className="text-ui-sm text-foreground-subtle" data-testid="weight-space-changed-count">
          {formatCount(applied.diff.changedParameters)} of {formatCount(applied.diff.totalParameters)} parameters · max |Δ| {applied.diff.maxAbsDelta.toFixed(6)}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-surface" role="img" aria-label={`${applied.changedFractionLabel} of the weights changed`}>
        <div className="h-full rounded-full bg-foreground/70" style={{ width: `${Math.max(0.7, Math.min(100, applied.diff.changedFraction * 100))}%` }} data-testid="weight-space-changed-bar" />
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[28rem] text-left text-ui-xs" data-testid="weight-space-diff-table">
          <thead className="text-foreground-subtlest">
            <tr><th className="py-1 pr-3 font-medium">Tensor</th><th className="py-1 pr-3 font-medium">Changed</th><th className="py-1 font-medium">Max |Δ|</th></tr>
          </thead>
          <tbody className="font-mono text-foreground">
            {owned.map((tensor) => (
              <tr key={tensor.name} className="border-t border-border/60">
                <td className="py-1 pr-3">{tensor.name}</td>
                <td className="py-1 pr-3">{formatCount(tensor.changed)} / {formatCount(tensor.total)}</td>
                <td className="py-1">{tensor.maxAbsDelta.toFixed(6)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {applied.receipt.evaluation ? (
        <div className="space-y-1 rounded border border-border bg-background/60 p-2 text-ui-xs" data-testid="weight-space-evaluation">
          <div className="font-medium text-foreground">Episode evaluation (same {formatCount(applied.receipt.evaluation.episodes)} episodes)</div>
          <div className="flex flex-wrap gap-x-6 text-foreground" data-testid="weight-space-evaluation-result">
            <span data-testid="weight-space-evaluation-base">Base: {formatCount(applied.receipt.evaluation.baseSuccesses)} / {formatCount(applied.receipt.evaluation.episodes)} succeed</span>
            <span data-testid="weight-space-evaluation-edited">Edited: {formatCount(applied.receipt.evaluation.editedSuccesses)} / {formatCount(applied.receipt.evaluation.episodes)} succeed</span>
          </div>
        </div>
      ) : null}
      {applied.probe ? (
        <div className="space-y-2 rounded border border-border bg-background/60 p-2" data-testid="weight-space-probe">
          <div className="text-ui-xs text-foreground-subtle">Next-token probe on “{applied.probe.prompt.replace(/\n/gu, "↵")}” ({applied.probe.tokens} tokens, {applied.probe.forwardPasses} forward passes)</div>
          <div className="grid gap-2 sm:grid-cols-2">
            <ProbeBar label="Base" rows={applied.probe.base} testId="weight-space-probe-base" />
            <ProbeBar label="Edited" rows={applied.probe.edited} testId="weight-space-probe-edited" />
          </div>
        </div>
      ) : applied.probeSkipped ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="weight-space-probe-skipped">{applied.probeSkipped}</p>
      ) : null}
      <div className="space-y-1 rounded border border-border bg-background/60 p-2 text-ui-xs" data-testid="weight-space-receipt">
        <div className="font-medium text-foreground">Signed local receipt</div>
        <div className="break-all font-mono text-foreground-subtle" data-testid="weight-space-receipt-path">{applied.receiptPath}</div>
        <div className="text-foreground-subtle">SHA-256 {applied.receipt.receiptHash.slice(0, 24)}… · key {applied.receipt.signature?.keyId ?? "unsigned"}</div>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button type="button" size="sm" variant="outline" data-testid="weight-space-verify-receipt" onClick={() => void verify()}>Verify receipt</Button>
          {verification ? <span role="status" data-testid="weight-space-verification" className="text-ui-xs text-foreground-subtle">{verification}</span> : null}
        </div>
      </div>
    </div>
  );
}
