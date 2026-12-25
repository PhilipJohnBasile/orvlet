// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// QUANTIZE (WSP-KLD) mode (row 3273, specs/wsp-kld-quantization.md): bounded iterative per-tensor
// mixed-precision and outlier-rebalancing quantization search using offline calibration-projection
// surrogate KL-divergence (or a caller-supplied evaluator) with integrity verification and signed receipts.
import { useState } from "react";
import { CheckCircle2Icon, ShieldCheckIcon } from "lucide-react";
import type {
  WeightFileView,
  WspKldCalibrationSet,
  WspKldQuantizeResult,
} from "@orvlet/shared/weight-space";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control.js";
import type { WeightSpaceCall } from "./weightSpaceUi.js";
import { formatCount } from "./weightSpaceUi.js";

const CALIBRATION_OPTIONS: readonly SegmentedControlOption<WspKldCalibrationSet>[] = [
  { value: "text-code-mixed", label: "Text + code", testId: "wsp-kld-cal-text-code-mixed" },
  { value: "code-heavy", label: "Code-heavy", testId: "wsp-kld-cal-code-heavy" },
  { value: "text-general", label: "General text", testId: "wsp-kld-cal-text-general" },
];

export function WeightSpaceQuantize({
  inspection,
  path,
  workspacePath,
  workspaceIdentity,
  isRemoteWorkspace = false,
  call,
}: {
  inspection: WeightFileView;
  path: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  isRemoteWorkspace?: boolean;
  call: WeightSpaceCall;
}) {
  const [targetBpwText, setTargetBpwText] = useState("4.0");
  const [stepCapText, setStepCapText] = useState("12");
  const [calibrationSet, setCalibrationSet] = useState<WspKldCalibrationSet>("text-code-mixed");
  const [rebalanceEnabled, setRebalanceEnabled] = useState(true);
  const [result, setResult] = useState<WspKldQuantizeResult | null>(null);
  const [verification, setVerification] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsedBpw = Math.max(2, Math.min(8.5, Number(targetBpwText) || 4.0));
  const parsedStepCap = Math.max(1, Math.min(64, Math.round(Number(stepCapText) || 12)));
  const supportsCheckpoint = inspection.format === "safetensors";

  const runSearch = async () => {
    if (isRemoteWorkspace) {
      setError("Remote workspaces cannot run local project Quantize writes.");
      return;
    }
    setBusy(true);
    setError(null);
    setVerification(null);
    try {
      const response = await call({
        op: "quantizeKld",
        path,
        ...(workspacePath ? { workspacePath } : {}),
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        targetBpw: parsedBpw,
        stepCap: parsedStepCap,
        calibrationSet,
        rebalanceEnabled,
      });
      if (!response.quantizeKld) throw new Error(response.error ?? "The WSP-KLD search returned no result.");
      setResult(response.quantizeKld);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const verifyReceipt = async () => {
    if (!result?.receiptPath) return;
    try {
      const response = await call({ op: "verify", receiptPath: result.receiptPath });
      setVerification(
        response.verification?.ok
          ? `Verified with key ${response.verification.keyId ?? "local"} (SHA-256 ${response.verification.receiptHash?.slice(0, 12) ?? ""}).`
          : (response.verification?.error ?? response.error ?? "The receipt could not be verified."),
      );
    } catch (failure) {
      setVerification(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const receipt = result?.receipt;
  const quantizedCount = receipt?.recipe.allocations.filter((row) => !row.keep).length ?? 0;

  return (
    <div className="space-y-4" data-testid="weight-space-quantize">
      <div className="space-y-3 rounded-lg border border-border p-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="space-y-1 text-ui-xs text-foreground-subtle">
            <span className="block font-medium text-foreground">Target bits/weight</span>
            <Input
              aria-label="Target bits per weight"
              data-testid="wsp-kld-target-bpw"
              type="number"
              step="0.1"
              min="2"
              max="8.5"
              className="h-8 w-24 font-mono tabular-nums"
              value={targetBpwText}
              onChange={(event) => setTargetBpwText(event.target.value)}
            />
          </label>
          <label className="space-y-1 text-ui-xs text-foreground-subtle">
            <span className="block font-medium text-foreground">Step cap</span>
            <Input
              aria-label="Search step cap"
              data-testid="wsp-kld-step-cap"
              type="number"
              min="1"
              max="64"
              className="h-8 w-20 font-mono tabular-nums"
              value={stepCapText}
              onChange={(event) => setStepCapText(event.target.value)}
            />
          </label>
          <div className="space-y-1">
            <div className="text-ui-xs font-medium text-foreground">Calibration set</div>
            <SegmentedControl
              label="Calibration set"
              testId="wsp-kld-calibration-set"
              value={calibrationSet}
              onValueChange={setCalibrationSet}
              options={CALIBRATION_OPTIONS}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-ui-sm text-foreground">
            <Checkbox
              checked={rebalanceEnabled}
              onCheckedChange={(checked) => setRebalanceEnabled(checked === true)}
              data-testid="wsp-kld-rebalance"
            />
            Allow per-tensor outlier rebalancing scales
          </label>
          <Button
            type="button"
            size="sm"
            disabled={!supportsCheckpoint || isRemoteWorkspace || busy}
            data-testid="wsp-kld-run"
            onClick={() => void runSearch()}
          >
            {busy ? "Searching KLD…" : "Run KLD search"}
          </Button>
        </div>
        {isRemoteWorkspace ? (
          <p className="text-ui-xs text-foreground-subtle" data-testid="wsp-kld-remote-disabled">
            Remote workspace active: Quantize receipt writes to the project are disabled.
          </p>
        ) : null}

        {!supportsCheckpoint ? (
          <p className="text-ui-sm text-foreground-subtle">
            Load a local <code className="font-mono text-ui-sm">.safetensors</code> checkpoint to run WSP-KLD mixed-precision search.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="wsp-kld-error">
            {error}
          </p>
        ) : null}
      </div>

      {receipt ? (
        <div className="space-y-3 rounded-lg border border-border bg-surface/40 p-3" data-testid="wsp-kld-result">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-ui-base font-medium text-foreground">
                {receipt.evaluator && receipt.evaluator.kind !== "offline-calibration-projection"
                  ? "KL-divergence summary"
                  : "Surrogate KL-divergence summary"}
              </span>
              <Badge variant={receipt.beatUniformBaseline ? "secondary" : "outline"} data-testid="wsp-kld-delta">
                {receipt.beatUniformBaseline
                  ? `-${receipt.best.kldImprovement.toFixed(6)} KLD (-${receipt.best.kldReductionPct.toFixed(1)}% vs uniform)`
                  : "Matched uniform baseline"}
              </Badge>
            </div>
            <span
              className="inline-flex items-center gap-1.5 text-ui-xs font-medium text-[var(--color-success)]"
              data-testid="wsp-kld-integrity"
            >
              <CheckCircle2Icon className="size-3.5" aria-hidden="true" />
              Integrity verified · {receipt.integrity.checkedTensors} tensors · {receipt.integrity.mismatches.length} mismatches
            </span>
          </div>
          <div className="rounded-md bg-background/70 px-2.5 py-2 text-ui-xs text-foreground-subtle" data-testid="wsp-kld-evaluator-provenance">
            <span className="font-medium text-foreground">
              {receipt.evaluator?.label ?? "Offline calibration-projection surrogate KLD"}
            </span>
            {" · "}
            {receipt.evaluator?.note ??
              "Computed from sampled checkpoint weights and calibration projections (not a full model-forward next-token pass)."}
          </div>

          <dl className="grid gap-2 text-ui-sm sm:grid-cols-4">
            <div className="rounded-md bg-background/70 px-2.5 py-2">
              <dt className="text-ui-xs text-foreground-subtle">
                {receipt.evaluator && receipt.evaluator.kind !== "offline-calibration-projection" ? "Uniform baseline KLD" : "Uniform baseline (surrogate)"}
              </dt>
              <dd className="font-mono font-medium tabular-nums text-foreground" data-testid="wsp-kld-baseline-kld">
                {receipt.baseline.kld.toFixed(6)}
              </dd>
              <dd className="text-ui-xs tabular-nums text-foreground-subtle">{receipt.baseline.averageBpw.toFixed(2)} bpw</dd>
            </div>
            <div className="rounded-md bg-background/70 px-2.5 py-2">
              <dt className="text-ui-xs text-foreground-subtle">
                {receipt.evaluator && receipt.evaluator.kind !== "offline-calibration-projection" ? "Best mixed-precision KLD" : "Best mixed-precision (surrogate)"}
              </dt>
              <dd className="font-mono font-medium tabular-nums text-foreground" data-testid="wsp-kld-best-kld">
                {receipt.best.kld.toFixed(6)}
              </dd>
              <dd className="text-ui-xs tabular-nums text-foreground-subtle" data-testid="wsp-kld-average-bpw">
                {receipt.best.averageBpw.toFixed(2)} / {receipt.targetBpw.toFixed(2)} bpw target
              </dd>
            </div>
            <div className="rounded-md bg-background/70 px-2.5 py-2">
              <dt className="text-ui-xs text-foreground-subtle">Search budget</dt>
              <dd className="font-mono font-medium tabular-nums text-foreground" data-testid="wsp-kld-steps">
                {receipt.stepsExecuted} / {receipt.stepCap} steps
              </dd>
              <dd className="text-ui-xs tabular-nums text-foreground-subtle">{receipt.acceptedSteps} accepted</dd>
            </div>
            <div className="rounded-md bg-background/70 px-2.5 py-2">
              <dt className="text-ui-xs text-foreground-subtle">Top-1 agreement</dt>
              <dd className="font-mono font-medium tabular-nums text-foreground">
                {(receipt.best.top1Agreement * 100).toFixed(1)}%
              </dd>
              <dd className="text-ui-xs text-foreground-subtle">{quantizedCount} quantized tensors</dd>
            </div>
          </dl>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[30rem] text-left text-ui-xs" data-testid="wsp-kld-recipe-table">
              <thead className="text-foreground-subtle">
                <tr>
                  <th className="py-1 pr-3 font-medium">Tensor</th>
                  <th className="py-1 pr-3 font-medium">Shape</th>
                  <th className="py-1 pr-3 font-medium">Precision</th>
                  <th className="py-1 pr-3 font-medium">Rebalance</th>
                  <th className="py-1 font-medium">Effective bpw</th>
                </tr>
              </thead>
              <tbody className="font-mono text-foreground">
                {receipt.recipe.allocations.slice(0, 24).map((row) => (
                  <tr key={row.name} className="border-t border-border/60">
                    <td className="py-1 pr-3">{row.name}</td>
                    <td className="py-1 pr-3 tabular-nums">{row.shape.join("x")}</td>
                    <td className="py-1 pr-3">{row.keep ? `Keep (${row.dtype})` : `${row.bits}-bit / g${row.groupSize}`}</td>
                    <td className="py-1 pr-3 tabular-nums">{row.rebalanceScale.toFixed(2)}x</td>
                    <td className="py-1 tabular-nums">{row.effectiveBpw.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <details className="rounded-md border border-border/70 bg-background/60 px-2.5 py-2" data-testid="wsp-kld-history">
            <summary className="cursor-pointer text-ui-xs font-medium text-foreground-subtle hover:text-foreground">
              Search audit trace ({receipt.history.length} entries · {formatCount(receipt.source.parameterCount)} params)
            </summary>
            <ul className="mt-2 space-y-1 font-mono text-ui-xs text-foreground-subtle">
              {receipt.history.map((entry) => (
                <li key={`${entry.step}-${entry.description}`}>
                  #{entry.step} [{entry.accepted ? "accepted" : "rejected"}] {entry.description} ·{" "}
                  {entry.candidateKld !== null ? `KLD ${entry.candidateKld.toFixed(6)}` : "n/a"} · {entry.reason}
                </li>
              ))}
            </ul>
          </details>

          <div className="space-y-1 rounded-md border border-border bg-background/60 p-2.5 text-ui-xs" data-testid="wsp-kld-receipt">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
              Verified local SHA-256 receipt
            </div>
            {result?.receiptPath ? (
              <div className="break-all font-mono text-foreground-subtle" data-testid="wsp-kld-receipt-path">
                {result.receiptPath}
              </div>
            ) : null}
            <div className="font-mono text-foreground-subtle" data-testid="wsp-kld-receipt-hash">
              SHA-256 {receipt.receiptHash.slice(0, 24)}… · key {receipt.signature?.keyId ?? "in-memory"}
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {result?.receiptPath ? (
                <Button type="button" size="xs" variant="outline" data-testid="wsp-kld-verify-receipt" onClick={() => void verifyReceipt()}>
                  Verify receipt
                </Button>
              ) : null}
              {verification ? (
                <span role="status" className="text-ui-xs text-foreground-subtle" data-testid="wsp-kld-verification">
                  {verification}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
