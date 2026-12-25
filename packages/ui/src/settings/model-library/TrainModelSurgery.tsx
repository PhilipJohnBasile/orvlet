/**
 * Train -> Model surgery (specs/model-surgery-surface.md, rows 2786, 2789, 2793): merge checkpoints, stack
 * layers or prune layers ranked by the user's own data. Previews run first and show what will happen; builds
 * start a Jobs-card job and the new model appears in the Library.
 */
import { useMemo, useState } from "react";
import type { ModelSurgeryResult, ModelSurgerySpec, OrvletEngineModel, TrainingStateView } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useAction } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";
import { ContextForm, QuantizeForm, UpcycleForm, VocabForm } from "./TrainSurgeryEditKinds.js";
import { MergeForm, PruneForm, StackForm } from "./TrainSurgeryKinds.js";
import { SearchForm, SearchProgress } from "./TrainSurgerySearch.js";
import { describePruneCut, describeStackGrowth, surgeryModels, surgeryRequest } from "./trainSurgeryModel.js";

type Kind = ModelSurgerySpec["kind"];
const KIND_LABELS: Record<Kind, string> = { merge: "Merge checkpoints", search: "Search merge", stack: "Stack layers", prune: "Prune layers", context: "Extend context", vocab: "Edit vocabulary", quantize: "Export GPTQ/AWQ", upcycle: "Upcycle to MoE" };
const KIND_HELP: Record<Kind, string> = {
  merge: "Combine two to four compatible local checkpoints weight by weight. A mismatch in architecture, tensor shapes or tokenizer is refused and nothing is written.",
  search: "Let a seeded evolutionary search try merge weights (and optionally SLERP or TIES) of two to four checkpoints, scoring every candidate by mean token loss on your own held-out JSONL. It stops at the first of your candidate, time or memory limits, keeps the best merge with recipe.json, and the replay command rebuilds it bit for bit.",
  stack: "Repeat or reorder layer ranges of one model into a deeper one. The preview shows the parameter and memory growth before anything is built; the result usually needs healing.",
  context: "Extend a model's context window with a RoPE scaling method, then measure a needle-in-a-haystack and perplexity check at the new length. The card accepts the result only if your thresholds hold; otherwise it is refused and nothing is kept but the card. The check length must exceed the model's original window.",
  vocab: "Add tokens (each starts as the mean of the pieces it used to split into) or give a model another local model's tokenizer. The tokenizer must round-trip a text battery losslessly; if it does not, the edit is refused and nothing is written.",
  quantize: "Write a GPTQ (v1) or AWQ (GEMM, 4-bit) safetensors export for other engines. The build reads the written file back, scores held-out loss and KL against the source on rows after your calibration rows, and accepts it only if the loss stays within 5% and the KL is no worse than 1.25x plain round-to-nearest; a refused export is deleted and the numbers are shown in Jobs.",
  upcycle: "Turn a dense Qwen3 model into a mixture of experts (you choose the expert count, experts per token and router initialisation), train only the routers on the first 80% of your rows, and compare the held-out loss of the last 20% for the dense parent, the untrained upcycle and the trained routers. The experts start as copies of the dense MLP, so an honest result is close to the parent; the numbers are shown in Jobs.",
  prune: "Rank layers by how much your own data's loss rises without them, then remove the cheapest ones. The preview shows the ranking and the predicted versus measured loss change.",
};

function ResultView({ result }: { result: ModelSurgeryResult }) {
  const extra = result.kind === "stack" && result.stack ? describeStackGrowth(result.stack) : result.kind === "prune" && result.prune ? describePruneCut(result.prune) : [];
  return (
    <div className="space-y-1 rounded border border-border p-2 text-ui-sm" data-testid="surgery-result">
      {extra.map((line) => <div key={line}>{line}</div>)}
      {result.kind === "prune" && result.prune ? (
        <ol className="max-h-40 overflow-y-auto font-mono text-ui-xs" data-testid="surgery-ranking">
          {result.prune.ranking.map((row) => (
            <li key={row.layer}>layer {row.layer}: loss {row.lossDelta >= 0 ? "+" : ""}{row.lossDelta.toFixed(4)} without it</li>
          ))}
        </ol>
      ) : null}
      {result.kind === "merge" ? result.lines.map((line) => <div key={line}>{line}</div>) : null}
    </div>
  );
}

export function TrainModelSurgery({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const candidates = useMemo(() => surgeryModels(models), [models]);
  const [kind, setKind] = useState<Kind>("merge");
  const [result, setResult] = useState<ModelSurgeryResult | null>(null);
  const { busy, error, note, run } = useAction();
  if (candidates.length === 0 || !state.addon.assessment?.training.ok) return null;
  const onRun = (mode: "preview" | "build", spec: () => ModelSurgerySpec, name: string) =>
    void run(`surgery-${mode}`, async () => {
      const response = await call(surgeryRequest(mode, spec(), name));
      if (mode === "preview") {
        setResult(response.surgery ?? null);
        return;
      }
      setResult(null);
      const verdict = spec().kind === "upcycle" ? " The held-out loss of the dense parent, the untrained upcycle and the router-trained model appears there." : spec().kind === "quantize" ? " The measured loss and KL, and whether the export was accepted or refused, appear there." : spec().kind === "context" ? " The accepted or refused verdict with the needle and perplexity numbers appears there." : spec().kind === "vocab" ? " The round-trip check result appears there; a failing edit is refused." : "";
      return `Started "${name.trim()}". Follow it in Jobs; the new model is listed in the Library when it finishes.${verdict}`;
    });
  const formProps = { models: candidates, busy: busy !== null, onRun };
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid="train-model-surgery">
      <div className="text-ui-sm text-foreground">Model surgery</div>
      <Select value={kind} onValueChange={(value) => { setKind(value as Kind); setResult(null); }}>
        <SelectTrigger aria-label="Surgery kind" className="w-56"><SelectValue /></SelectTrigger>
        <SelectContent>{(Object.keys(KIND_LABELS) as Kind[]).map((value) => <SelectItem key={value} value={value}>{KIND_LABELS[value]}</SelectItem>)}</SelectContent>
      </Select>
      {kind === "merge" ? <MergeForm {...formProps} /> : kind === "search" ? <SearchForm {...formProps} /> : kind === "stack" ? <StackForm {...formProps} /> : kind === "prune" ? <PruneForm {...formProps} /> : kind === "context" ? <ContextForm {...formProps} /> : kind === "quantize" ? <QuantizeForm {...formProps} /> : kind === "upcycle" ? <UpcycleForm {...formProps} /> : <VocabForm {...formProps} />}
      <p className="text-ui-xs text-foreground-subtle">{KIND_HELP[kind]} The source models are never changed; the result is a new folder in the Library.</p>
      {busy ? <p className="text-ui-xs text-foreground-subtle" role="status">{busy === "surgery-preview" ? "Checking... a ranking loads the model and can take a few minutes." : "Starting..."}</p> : null}
      {kind === "search" ? <SearchProgress jobs={state.jobs} /> : null}
      {result && result.kind === kind ? <ResultView result={result} /> : null}
      {note ? <p className="text-ui-sm text-foreground" role="status" data-testid="surgery-note">{note}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive" data-testid="surgery-error">{error}</p> : null}
    </div>
  );
}
