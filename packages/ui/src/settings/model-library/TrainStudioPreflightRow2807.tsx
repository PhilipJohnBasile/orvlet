/**
 * Train → New fine-tune → Check before training (specs/model-studio-preflight-row2807.md, row 2807): the same held-out
 * prompts scored with the base model, a canon, and verify-and-repair, with the fine-tune's planned cost beside them,
 * so the choice not to train is on the table before any training starts.
 */
import { useEffect, useRef, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { PreflightRecord, TrainingHyperparameters } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";

const ARM_LABEL = { base: "Base model", canon: "With a canon", "verify-repair": "Canon + verify and repair" } as const;

export function TrainStudioPreflight({ call, model, source, hyperparameters, disabled }: {
  call: TrainCall;
  model: string;
  source: { datasetPath: string } | { preparedDatasetId: string } | undefined;
  hyperparameters: TrainingHyperparameters | undefined;
  disabled: boolean;
}) {
  const platform = usePlatform();
  const [setPath, setSetPath] = useState("");
  const [canon, setCanon] = useState("");
  const [verifier, setVerifier] = useState("");
  const [target, setTarget] = useState("90");
  const [record, setRecord] = useState<PreflightRecord | undefined>();
  const [history, setHistory] = useState<readonly PreflightRecord[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollOnDecision = useRef(false);
  useEffect(() => {
    if (scrollOnDecision.current && record?.decision === "train") {
      document.querySelector('[data-testid="train-start"]')?.scrollIntoView?.({ block: "center" });
    }
    scrollOnDecision.current = false;
  }, [record]);
  const run = async () => {
    if (!hyperparameters || !setPath) return;
    setBusy(true);
    setError(null);
    try {
      const response = await call({
        op: "preflight", model, evaluationSetPath: setPath, canon, fewShotCount: 3, target: Math.min(100, Math.max(5, Number(target) || 90)) / 100, hyperparameters,
        ...(source && "datasetPath" in source ? { fewShotFromPath: source.datasetPath } : {}), ...(verifier.trim() ? { verifierPattern: verifier.trim() } : {}),
      });
      if (!response.ok || !response.preflight) throw new Error(response.error ?? "The check did not run.");
      setRecord(response.preflight);
      setHistory(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  const decide = async (decision: "train" | "dont-train") => {
    if (!record || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await call({ op: "recordPreflightDecision", id: record.id, decision });
      const saved = response.preflights?.find((item) => item.id === record.id);
      if (!response.ok || !saved) throw new Error(response.error ?? "The decision could not be confirmed.");
      scrollOnDecision.current = decision === "train";
      setRecord(saved);
      setHistory((previous) => previous?.map((item) => item.id === saved.id ? saved : item));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save the decision.");
    } finally {
      setBusy(false);
    }
  };
  const loadHistory = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await call({ op: "listPreflights" });
      if (!response.ok || !response.preflights) throw new Error(response.error ?? "Could not read past checks.");
      setHistory(response.preflights.filter((item) => item.model === model));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not read past checks.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2" data-testid="train-preflight">
      <div className="text-ui-sm font-medium text-foreground">Check before training</div>
      <p className="text-ui-xs text-foreground-subtle">Scores held-out prompts with the base model and with prompting alone, so you can see whether training is worth its cost. Rows need a prompt and a completion.</p>
      <div className="flex flex-wrap items-end gap-2">
        <Button type="button" size="sm" variant="outline" data-testid="train-preflight-choose-set" onClick={() => void platform.selectFile().then((path) => path && setSetPath(path))}>{setPath ? setPath.split("/").at(-1) : "Choose held-out prompts…"}</Button>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Canon (instructions)<Input value={canon} aria-label="Canon" className="w-64" onChange={(event) => setCanon(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Answer must match (regex, optional)<Input value={verifier} aria-label="Verifier pattern" className="w-44" onChange={(event) => setVerifier(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Target %<Input value={target} aria-label="Preflight target" className="w-16" onChange={(event) => setTarget(event.target.value)} /></label>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy || !setPath || !hyperparameters} data-testid="train-preflight-run" onClick={() => void run()}>
          Check
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy || !model} onClick={() => void loadHistory()}>Past checks</Button>
      </div>
      {busy ? <p role="status" className="flex items-center gap-2 text-ui-sm text-foreground-subtle"><Loader2Icon className="size-4 animate-spin" aria-hidden="true" /> Working…</p> : null}
      {history ? (
        history.length ? (
          <ul className="space-y-1" aria-label="Saved preflight checks">
            {history.map((item) => (
              <li key={item.id}>
                <Button type="button" size="sm" variant="ghost" disabled={busy} aria-pressed={record?.id === item.id} onClick={() => setRecord(item)}>
                  {new Date(item.at).toLocaleString("en-US")} · {item.rows} prompts · {item.evaluationSetSHA256.slice(0, 8)}
                </Button>
              </li>
            ))}
          </ul>
        ) : <p className="text-ui-sm text-foreground-subtle">No saved checks for this model.</p>
      ) : null}
      {record ? (
        <div className="space-y-1" data-testid="train-preflight-result" data-advice={record.advice} data-decision={record.decision ?? ""}>
          <table className="text-ui-xs text-foreground-subtle">
            <thead><tr><th className="pr-3 text-left font-medium">Arm</th><th className="pr-3 text-left font-medium">Score</th><th className="pr-3 text-left font-medium">Time</th></tr></thead>
            <tbody>
              {record.arms.map((arm) => <tr key={arm.id} data-testid={`train-preflight-arm-${arm.id}`}><td className="pr-3">{ARM_LABEL[arm.id]}</td><td className="pr-3">{Math.round(arm.score * 100)}% ({arm.correct}/{arm.total}){arm.repairs ? `, ${arm.repairs} repairs` : ""}</td><td className="pr-3">{arm.seconds.toFixed(1)} s</td></tr>)}
              <tr data-testid="train-preflight-arm-train"><td className="pr-3">Fine-tune (planned)</td><td className="pr-3">not run</td><td className="pr-3">about {record.plan.predictedTotalSeconds < 90 ? `${Math.round(record.plan.predictedTotalSeconds)} s` : `${(record.plan.predictedTotalSeconds / 60).toFixed(1)} min`}, peak {(record.plan.predictedPeakBytes / 1024 ** 3).toFixed(1)} GiB</td></tr>
            </tbody>
          </table>
          {record.skipped.map((line) => <p key={line} className="text-ui-xs text-foreground-subtle">{line}</p>)}
          <p className="text-ui-sm text-foreground" data-testid="train-preflight-advice">{record.sentence}</p>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy} data-testid="train-preflight-train" onClick={() => void decide("train")}>Train anyway</Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} data-testid="train-preflight-dont" onClick={() => void decide("dont-train")}>Don't train</Button>
            {record.decision ? <span className="text-ui-xs text-foreground-subtle" data-testid="train-preflight-decision">Recorded: {record.decision === "train" ? "train anyway" : "not training"}.</span> : null}
          </div>
        </div>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
