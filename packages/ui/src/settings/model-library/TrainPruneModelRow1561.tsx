/**
 * Train → Prune an MLX model (specs/structured-pruning-row1561.md): declare a structural policy,
 * a held-out file and a quality floor. Main runs the job, reloads and measures the result against
 * the original, and adds the model to the Library only when the floor holds.
 */
import { useMemo, useState } from "react";
import { FolderOpenIcon } from "lucide-react";
import type { OrvletEngineModel, StructuredPruningRequest, TrainingStateView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { prunableModels } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

type Recovery = "none" | "distill" | "adopt";
type Unit = "dense" | "experts";

function parseFacets(text: string): string[] | undefined {
  const values = text.split(",").map((part) => part.trim()).filter(Boolean);
  if (values.length === 0) return undefined;
  if (values.some((value) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(value))) throw new Error("Protected facets must be comma-separated short names.");
  return values;
}

function parseLayers(text: string): number[] | undefined {
  if (!text.trim()) return undefined;
  const values = text.split(",").map((part) => part.trim());
  if (values.some((value) => !/^\d+$/u.test(value))) throw new Error("Layers to remove must be comma-separated layer numbers.");
  return values.map(Number);
}

export function TrainPruneModel({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const platform = useOptionalPlatform();
  const candidates = useMemo(() => prunableModels(models), [models]);
  const [model, setModel] = useState("");
  const [name, setName] = useState("");
  const [heldOut, setHeldOut] = useState("");
  const [calibration, setCalibration] = useState("");
  const [keepPercent, setKeepPercent] = useState("75");
  const [kvGroups, setKvGroups] = useState("0");
  const [layers, setLayers] = useState("");
  const [importance, setImportance] = useState<"magnitude" | "activation">("magnitude");
  const [recovery, setRecovery] = useState<Recovery>("none");
  const [steps, setSteps] = useState("60");
  const [recovered, setRecovered] = useState("");
  const [floor, setFloor] = useState("1.5");
  const [unit, setUnit] = useState<Unit>("dense");
  const [removeExpertsPercent, setRemoveExpertsPercent] = useState("25");
  const [facets, setFacets] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  if (candidates.length === 0 || !state.addon.assessment?.training.ok) return null;

  const choose = async (set: (path: string) => void) => {
    if (!platform) throw new Error("Choosing a file needs the Orvlet desktop app.");
    const path = await platform.selectFile();
    if (path) set(path);
  };
  const submit = async () => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const keep = Number(keepPercent) / 100;
      const groups = Number(kvGroups);
      const removeLayers = unit === "dense" ? parseLayers(layers) : undefined;
      const protectedFacets = unit === "experts" ? parseFacets(facets) : undefined;
      const policy: StructuredPruningRequest["policy"] = unit === "experts" ? {
        experts: { removeFraction: Number(removeExpertsPercent) / 100, ...(protectedFacets ? { protectedFacets } : {}) },
        importance: "magnitude",
        qualityFloor: { maxLossRatio: Number(floor) },
        recovery: { mode: "none" },
      } : {
        ...(keep > 0 && keep < 1 ? { mlp: { keepFraction: keep } } : {}),
        ...(Number.isInteger(groups) && groups > 0 ? { attention: { removeKvGroups: groups } } : {}),
        ...(removeLayers ? { layers: { remove: removeLayers } } : {}),
        importance,
        qualityFloor: { maxLossRatio: Number(floor) },
        recovery:
          recovery === "distill"
            ? { mode: "distill", steps: Number(steps), batchSize: 4, maxSequenceLength: 160, learningRate: 0.00002 }
            : recovery === "adopt"
              ? { mode: "adopt" }
              : { mode: "none" },
      };
      await call({
        op: "pruneModel",
        model,
        name: name.trim(),
        heldOutPath: heldOut,
        ...(calibration ? { calibrationPath: calibration } : {}),
        ...(unit === "dense" && recovery === "adopt" ? { recoveredModel: recovered } : {}),
        policy,
      });
      setNote("Pruning started. Progress and the quality-floor result appear under Jobs; the model is added only if the floor holds.");
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy(false);
    }
  };
  const expertFraction = Number(removeExpertsPercent) / 100;
  const ready = model && name.trim() && heldOut && Number(floor) >= 1 && (unit === "experts"
    ? calibration && expertFraction > 0 && expertFraction < 0.5
    : (recovery !== "adopt" || recovered) && (recovery === "none" && importance === "magnitude" || calibration));
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid="train-prune-model">
      <div className="text-ui-sm text-foreground">Prune an MLX model (structured, with a quality floor)</div>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={model} onValueChange={setModel}>
          <SelectTrigger aria-label="Model to prune" className="w-72"><SelectValue placeholder="Choose an MLX model" /></SelectTrigger>
          <SelectContent>{candidates.map((item) => <SelectItem key={item.id} value={item.id}>{item.id}</SelectItem>)}</SelectContent>
        </Select>
        <Input value={name} aria-label="Pruned model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" variant="outline" onClick={() => void choose(setHeldOut).catch((chooseError: unknown) => setError(String(chooseError instanceof Error ? chooseError.message : chooseError)))}><FolderOpenIcon className="size-3.5" />Held-out file</Button>
        <span className="text-ui-xs text-foreground-subtle" data-testid="train-prune-heldout">{heldOut ? heldOut.split("/").at(-1) : "none"}</span>
        <Button type="button" size="sm" variant="outline" onClick={() => void choose(setCalibration).catch((chooseError: unknown) => setError(String(chooseError instanceof Error ? chooseError.message : chooseError)))}><FolderOpenIcon className="size-3.5" />Calibration file</Button>
        <span className="text-ui-xs text-foreground-subtle">{calibration ? calibration.split("/").at(-1) : "none"}</span>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={unit} onValueChange={(value) => setUnit(value as Unit)}>
          <SelectTrigger aria-label="What to remove" className="w-56"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="dense">Neurons, KV groups or layers</SelectItem>
            <SelectItem value="experts">Routed experts (mixture of experts)</SelectItem>
          </SelectContent>
        </Select>
        {unit === "experts" ? (
          <>
            <label className="text-ui-xs text-foreground-subtle">Remove experts %
              <Input value={removeExpertsPercent} aria-label="Remove experts percent" className="w-20" inputMode="numeric" onChange={(event) => setRemoveExpertsPercent(event.target.value)} />
            </label>
            <label className="text-ui-xs text-foreground-subtle">Protected facets
              <Input value={facets} aria-label="Protected facets" placeholder="e.g. code,math" className="w-40" onChange={(event) => setFacets(event.target.value)} />
            </label>
          </>
        ) : null}
      </div>
      <div className="flex flex-wrap items-end gap-2" hidden={unit === "experts"}>
        <label className="text-ui-xs text-foreground-subtle">Keep MLP neurons %
          <Input value={keepPercent} aria-label="Keep MLP neurons percent" className="w-20" inputMode="numeric" onChange={(event) => setKeepPercent(event.target.value)} />
        </label>
        <label className="text-ui-xs text-foreground-subtle">KV groups to remove
          <Input value={kvGroups} aria-label="KV groups to remove" className="w-20" inputMode="numeric" onChange={(event) => setKvGroups(event.target.value)} />
        </label>
        <label className="text-ui-xs text-foreground-subtle">Layers to remove
          <Input value={layers} aria-label="Layers to remove" placeholder="e.g. 12,13" className="w-32" onChange={(event) => setLayers(event.target.value)} />
        </label>
        <Select value={importance} onValueChange={(value) => setImportance(value as "magnitude" | "activation")}>
          <SelectTrigger aria-label="Importance measure" className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="magnitude">Weight magnitude</SelectItem>
            <SelectItem value="activation">Activation (needs calibration)</SelectItem>
          </SelectContent>
        </Select>
        <Select value={recovery} onValueChange={(value) => setRecovery(value as Recovery)}>
          <SelectTrigger aria-label="Recovery" className="w-44"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="none">No recovery</SelectItem>
            <SelectItem value="distill">Distill from original</SelectItem>
            <SelectItem value="adopt">Adopt recovered model</SelectItem>
          </SelectContent>
        </Select>
        {recovery === "distill" ? (
          <Input value={steps} aria-label="Distillation steps" className="w-20" inputMode="numeric" onChange={(event) => setSteps(event.target.value)} />
        ) : null}
        {recovery === "adopt" ? (
          <Select value={recovered} onValueChange={setRecovered}>
            <SelectTrigger aria-label="Recovered model" className="w-64"><SelectValue placeholder="Recovered model" /></SelectTrigger>
            <SelectContent>{candidates.filter((item) => item.id !== model).map((item) => <SelectItem key={item.id} value={item.id}>{item.id}</SelectItem>)}</SelectContent>
          </Select>
        ) : null}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-ui-xs text-foreground-subtle">Max loss ratio
          <Input value={floor} aria-label="Maximum held-out loss ratio" className="w-20" inputMode="decimal" onChange={(event) => setFloor(event.target.value)} />
        </label>
        <Button type="button" size="sm" variant="outline" disabled={busy || !ready} data-testid="train-prune-run" onClick={() => void submit()}>
          Prune
        </Button>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        Removes whole MLP neurons, grouped KV heads or layers from a dense, unquantized Llama, Qwen or Mistral model, then reloads and measures held-out loss, memory and speed
        against the original. Routed-expert pruning drops the least salient experts of a Qwen3 or OLMoE mixture-of-experts model (quantized MLX models included), scored by
        router-weighted expert output on your calibration rows; rows with a <code>facet</code> name can protect that facet&apos;s experts. The pruned model is added only when
        its held-out loss stays within the ratio you set. Use rows the model was not trained on.
      </p>
      {note ? <p className="text-ui-sm text-foreground-subtle">{note}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}

const EXPORT_TYPES = ["F16", "Q8_0", "Q6_K", "Q5_K_M", "Q4_K_M"] as const;

/**
 * Export an unquantized Library safetensors model, for example a pruned one, to GGUF with the
 * add-on's converter (specs/structured-pruning-row1561.md, "Export"). Same `exportGguf` route as
 * adapter exports; Main refuses quantized folders.
 */
export function TrainExportModelGguf({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const candidates = useMemo(() => prunableModels(models), [models]);
  const [model, setModel] = useState("");
  const [name, setName] = useState("");
  const [quantization, setQuantization] = useState<(typeof EXPORT_TYPES)[number]>("F16");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (candidates.length === 0 || !state.addon.assessment?.ggufConversion?.ok) return null;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await call({ op: "exportGguf", model, name: name.trim(), quantization });
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid="train-export-model-gguf">
      <div className="text-ui-sm text-foreground">Export an unquantized model to GGUF (converter, needs Python with PyTorch)</div>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={model} onValueChange={setModel}>
          <SelectTrigger aria-label="Model to export" className="w-72"><SelectValue placeholder="Choose a model" /></SelectTrigger>
          <SelectContent>{candidates.map((item) => <SelectItem key={item.id} value={item.id}>{item.id}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={quantization} onValueChange={(value) => setQuantization(value as (typeof EXPORT_TYPES)[number])}>
          <SelectTrigger aria-label="GGUF type" className="w-28"><SelectValue /></SelectTrigger>
          <SelectContent>{EXPORT_TYPES.map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent>
        </Select>
        <Input value={name} aria-label="GGUF output name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" variant="outline" disabled={busy || !model || !name.trim() || (quantization !== "F16" && !state.engineAvailable)} data-testid="train-export-model-gguf-run" onClick={() => void submit()}>
          Export GGUF
        </Button>
      </div>
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
