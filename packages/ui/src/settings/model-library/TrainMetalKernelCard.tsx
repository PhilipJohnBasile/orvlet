/**
 * Train → Custom Metal kernel (specs/mlx-custom-metal-kernels-v153-row-1268.md, "App entry"; row 503):
 * the in-app entry to the Engine's one-shot `metal-kernel` runner. The user writes or pastes the
 * request JSON, ticks an approval for that exact source, and runs it; Cancel stops the GPU worker.
 */
import { useRef, useState } from "react";
import { Loader2Icon } from "lucide-react";
import {
  METAL_KERNEL_EXAMPLE_REQUEST,
  METAL_KERNEL_MAX_REQUEST_CHARACTERS,
  type MetalKernelRunResult,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { TrainCall } from "./trainCall.js";

const STATUS_LABEL: Record<MetalKernelRunResult["status"], string> = {
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  timed_out: "Timed out",
};

export function TrainMetalKernelCard({ state, call }: { state: TrainingStateView; call: TrainCall }) {
  const [request, setRequest] = useState(METAL_KERNEL_EXAMPLE_REQUEST);
  const [approved, setApproved] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [result, setResult] = useState<MetalKernelRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const runIdRef = useRef<string | null>(null);
  if (!state.engineAvailable) return null;
  const running = runId !== null;
  const tooLong = request.length > METAL_KERNEL_MAX_REQUEST_CHARACTERS;

  const run = async () => {
    const requestId = crypto.randomUUID();
    runIdRef.current = requestId;
    setRunId(requestId);
    setResult(null);
    setError(null);
    setCancelling(false);
    try {
      const response = await call({ op: "runMetalKernel", requestId, approved: true, request });
      setResult(response.metalKernel ?? null);
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : String(runError));
    } finally {
      // Each run needs its own approval of the source it ran.
      setApproved(false);
      runIdRef.current = null;
      setRunId(null);
      setCancelling(false);
    }
  };
  const cancel = async () => {
    const requestId = runIdRef.current;
    if (!requestId) return;
    setCancelling(true);
    try {
      await call({ op: "cancelMetalKernel", requestId });
    } catch (cancelError) {
      setError(cancelError instanceof Error ? cancelError.message : String(cancelError));
      setCancelling(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="text-ui-sm font-medium text-foreground">Custom Metal kernel</div>
      <SettingsGroupCard>
        <div className="space-y-2 px-4 py-3" data-testid="train-metal-kernel">
          <p className="text-ui-xs text-foreground-subtle">
            A developer tool: it compiles and runs one Metal Shading Language kernel you wrote, through the Orvlet Engine&apos;s
            isolated one-shot runner. The kernel runs on this Mac&apos;s GPU as you wrote it; it is not used for inference or
            quantization, is never saved, and claims no speed gain. Cancel stops its GPU worker.
          </p>
          <Textarea
            aria-label="Metal kernel request (JSON)"
            data-testid="train-metal-kernel-request"
            className="min-h-48 resize-y font-mono text-ui-xs"
            spellCheck={false}
            value={request}
            disabled={running}
            onChange={(event) => setRequest(event.target.value)}
          />
          {tooLong ? (
            <p role="alert" className="text-ui-sm text-destructive">
              The request is larger than {METAL_KERNEL_MAX_REQUEST_CHARACTERS / (1024 * 1024)} MiB.
            </p>
          ) : null}
          <label className="flex items-start gap-2 text-ui-sm">
            <Checkbox
              data-testid="train-metal-kernel-approve"
              aria-label="I reviewed this kernel source and approve running it on this Mac's GPU"
              checked={approved}
              disabled={running}
              onCheckedChange={(checked) => setApproved(checked === true)}
              className="mt-0.5"
            />
            <span>I reviewed this kernel source and approve running it on this Mac&apos;s GPU.</span>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" data-testid="train-metal-kernel-run" disabled={running || !approved || tooLong || request.trim().length < 2} onClick={() => void run()}>
              {running ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
              Run kernel
            </Button>
            {running ? (
              <Button type="button" size="sm" variant="outline" data-testid="train-metal-kernel-cancel" disabled={cancelling} onClick={() => void cancel()}>
                {cancelling ? "Cancelling" : "Cancel"}
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="ghost" disabled={running} onClick={() => setRequest(METAL_KERNEL_EXAMPLE_REQUEST)}>
              Reset example
            </Button>
          </div>
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
          {result ? (
            <div className="space-y-1" data-testid="train-metal-kernel-result" data-status={result.status}>
              <p className="text-ui-sm text-foreground">
                {STATUS_LABEL[result.status]} in {(result.elapsedMs / 1000).toFixed(2)} s
                {result.exitCode !== null ? ` (exit ${result.exitCode})` : result.signal ? ` (${result.signal})` : ""}
              </p>
              {result.resultJson ? (
                <pre className="max-h-64 overflow-auto rounded-md bg-input/20 p-2 font-mono text-ui-xs" data-testid="train-metal-kernel-output">
                  {result.resultJson}
                  {result.resultTruncated ? "\n(truncated)" : ""}
                </pre>
              ) : null}
              {result.diagnostics ? (
                <pre className="max-h-48 overflow-auto rounded-md bg-input/20 p-2 font-mono text-ui-xs text-foreground-subtle" data-testid="train-metal-kernel-diagnostics">
                  {result.diagnostics}
                  {result.diagnosticsTruncated ? "\n(truncated)" : ""}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
      </SettingsGroupCard>
    </div>
  );
}
