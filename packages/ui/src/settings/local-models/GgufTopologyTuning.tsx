/**
 * Settings → Local models → Recommend layer map
 * (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md, "Recommend a layer map"). The Engine
 * measures CPU/Metal layer maps on the loaded GGUF; Apply saves the recommended map in the model's
 * preset for its next load, and Restore previous puts the earlier preset back.
 */
import {
  orvletEngineTopologyPresetWinnerResultSchema, topologyCandidateEligible,
  type OrvletEngineStatus, type OrvletEngineSupervisorState, type OrvletEngineTopologyTuneReceipt,
} from "@orvlet/shared/orvlet-engine";
import { describeLayerMap, sameLayerRanges } from "@orvlet/shared/orvlet-engine-runtime";
import { Button } from "@/components/ui/button.js";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog.js";
import { mtpDepthConditionsSummary } from "./MtplxDepthAutotuneDialog.js";
import { formatBytes } from "./orvletEngineShared.js";
import { useEngineTuning, type EngineTuningAdapter } from "./useEngineTuning.js";

export type GgufTopologyTuneResult = OrvletEngineTopologyTuneReceipt & { readonly engineGeneration: number };
type LoadedModel = NonNullable<OrvletEngineStatus["model"]>;

const WITHHELD_NAMES: Record<string, string> = {
  "thermal-serious": "the Mac reached serious thermal pressure",
  "thermal-critical": "the Mac reached critical thermal pressure",
  throttled: "the Engine power mode slowed decoding",
  "power-changed": "the power source or power mode changed",
};

export function ggufTopologyWithheldReasons(result: Pick<GgufTopologyTuneResult, "conditions">): readonly string[] {
  return result.conditions?.recommendationWithheld ?? [];
}

/** A loaded GGUF can be swept on its own: no draft model, MTP, self-speculation or partial offload. */
export function canTuneGgufTopology(loaded: Pick<LoadedModel, "format" | "mtpDepth" | "draftModel" | "selfSpeculation" | "gpuLayers">): boolean {
  return loaded.format === "gguf" && loaded.mtpDepth == null && !loaded.draftModel && !loaded.selfSpeculation &&
    loaded.gpuLayers == null;
}

/** The loaded GGUF's layer placement, where it came from and its buffers; null for other models. */
export function ggufTopologyStatusLine(model: LoadedModel | null | undefined): string | null {
  if (!model || model.format !== "gguf" || model.cpuLayers == null) return null;
  const placement = model.cpuLayers === 0
    ? "default (all layers on Metal)"
    : `${model.cpuLayers} of ${model.layerCount ?? "?"} layers on CPU`;
  const source = model.topologySource === "preset" ? " from the model preset"
    : model.topologySource === "file" ? " from the topology file beside the model" : "";
  const buffers = model.metalWeightBytes != null && model.hostWeightBytes != null
    ? ` · Metal weights ${formatBytes(model.metalWeightBytes)} · host weights ${formatBytes(model.hostWeightBytes)}` : "";
  const stale = model.topologyTuningStale
    ? ` · the tuned layer map was measured ${model.topologyTuningStale === "device" ? "on another Mac" : "on other model files"}; default placement until you tune again`
    : "";
  return `Layer placement: ${placement}${source}${buffers}${stale}`;
}

const GGUF_TOPOLOGY_TUNING: EngineTuningAdapter<GgufTopologyTuneResult> = {
  label: "Layer map",
  noun: "layer map",
  canTune: canTuneGgufTopology,
  sweep: (provider, tuningId, loaded) => provider.tuneOrvletEngineGGUFTopology({ tuningId, model: loaded.id }),
  cancelSweep: (provider, tuningId) => provider.cancelOrvletEngineGGUFTopology(tuningId),
  withheld: ggufTopologyWithheldReasons,
  save(settings, operationId, measured, expectedPreset) {
    const save = settings.applyOrvletEngineTopologyWinner;
    if (!save || !settings.cancelOrvletEngineTopologyWinner || !measured.recommended || !measured.device || !measured.modelIdentity)
      return undefined;
    const cpuLayerRanges = measured.recommended;
    return save.call(settings, {
      operationId, model: measured.model, alias: measured.alias, expectedPreset,
      change: { kind: "apply", cpuLayerRanges, tuning: { device: measured.device, modelIdentity: measured.modelIdentity,
        cpuLayerRanges, measuredAt: measured.createdAt } },
    }).then((written) => orvletEngineTopologyPresetWinnerResultSchema.parse(written).outcome);
  },
  cancelSave: (settings, operationId) => settings.cancelOrvletEngineTopologyWinner?.(operationId),
  saved: (preset, measured) => measured.recommended !== null && sameLayerRanges(preset?.cpuLayerRanges, measured.recommended),
  restore(settings, operationId, measured, expectedPreset, previous) {
    const save = settings.applyOrvletEngineTopologyWinner;
    if (!save || !settings.cancelOrvletEngineTopologyWinner) return undefined;
    return save.call(settings, {
      operationId, model: measured.model, alias: measured.alias, expectedPreset, change: { kind: "restore", preset: previous },
    }).then((written) => orvletEngineTopologyPresetWinnerResultSchema.parse(written).outcome);
  },
};

export function useGgufTopologyTuning(input: {
  state: OrvletEngineSupervisorState | undefined;
  onState(state: OrvletEngineSupervisorState): void;
  onError(message: string): void;
}) {
  return useEngineTuning(GGUF_TOPOLOGY_TUNING, input);
}

function correctness(candidate: GgufTopologyTuneResult["candidates"][number], index: number): string {
  if (candidate.refused) return "Not loaded";
  if (index === 0) return "Reference";
  if (candidate.outputMatchesBaseline === undefined) return "Not compared";
  return candidate.outputMatchesBaseline ? "Matches default placement" : "Differs from default placement";
}

export function GgufTopologyTuneDetails({ result }: { result: GgufTopologyTuneResult }) {
  const withheld = ggufTopologyWithheldReasons(result);
  // With the default placement refused there is no reference output, so nothing was compared.
  const uncompared = result.recommended !== null && result.candidates[0]?.refused !== undefined;
  return (
    <div className="space-y-3">
      <p className="text-ui-sm text-foreground" role="status" data-testid="gguf-topology-recommendation">
        {result.recommended === null
          ? "No layer map fits the Metal budget with unchanged output."
          : `${withheld.length > 0 ? "Fastest measured" : "Recommended"}: ${describeLayerMap(result.recommended)}`}
      </p>
      <p className="text-ui-xs text-foreground-subtle">
        {`Metal budget for weights: ${formatBytes(result.metalBudgetBytes)} · ${result.layerCount} decoder layers · ${result.settings.runs} runs of ${result.settings.maxTokens} output tokens per map.`}
      </p>
      {result.conditions ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="gguf-topology-conditions">{mtpDepthConditionsSummary(result)}</p>
      ) : null}
      {withheld.length > 0 ? (
        <p className="text-ui-sm text-foreground" role="alert" data-testid="gguf-topology-withheld">
          Not recommended: {withheld.map((reason) => WITHHELD_NAMES[reason] ?? reason).join("; ")} during the measurement.
          Let the Mac cool, keep it on one power source in Performance or Balanced mode, and tune again.
        </p>
      ) : null}
      {uncompared ? (
        <p className="text-ui-sm text-foreground" role="alert" data-testid="gguf-topology-uncompared">
          The default placement did not load, so no map&apos;s output could be compared with it. This recommendation rests on
          fit and speed only; check the model&apos;s answers after applying it.
        </p>
      ) : null}
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-left text-ui-sm">
          <thead className="border-b border-border text-foreground-subtle">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">Layer map</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Metal / host weights</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Median output tokens/s</th>
              <th scope="col" className="px-3 py-2 font-medium">Output</th>
            </tr>
          </thead>
          <tbody>
            {result.candidates.map((candidate, index) => (
              <tr key={JSON.stringify(candidate.cpuLayerRanges)} className="border-b border-border last:border-b-0"
                data-testid="gguf-topology-candidate">
                <th scope="row" className="px-3 py-2 font-medium">
                  {describeLayerMap(candidate.cpuLayerRanges)}
                  {result.recommended && sameLayerRanges(candidate.cpuLayerRanges, result.recommended)
                    ? withheld.length > 0 ? " · Fastest" : " · Recommended" : ""}
                  {!candidate.refused && !candidate.fits ? " · over budget" : ""}
                </th>
                <td className="px-3 py-2 text-right tabular-nums">
                  {candidate.refused ? "—" : `${formatBytes(candidate.metalWeightBytes)} / ${formatBytes(candidate.hostWeightBytes)}`}
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {candidate.refused ? "—" : candidate.medianGenerationTokensPerSecond.toFixed(1)}
                  <span className="block text-ui-xs text-foreground-subtle">
                    {candidate.samples.map((sample) => sample.generationTokensPerSecond.toFixed(1)).join(", ")}
                  </span>
                </td>
                <td className="px-3 py-2" data-testid="gguf-topology-correctness">
                  {correctness(candidate, index)}
                  {candidate.refused ? <span className="block text-ui-xs text-foreground-subtle">{candidate.refused}</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        Each map was loaded and measured with real local generations; the model was then reloaded as it was. A map is
        recommended only if its Metal weights fit the budget and, when the default placement loaded, its output matched
        the default placement on every run.
        Prompts and generated text are not saved.
        {result.receiptPath ? ` Local receipt: ${result.receiptPath}` : ""}
      </p>
      <p className="text-ui-xs text-foreground-subtle">
        Applying saves the map in this model&apos;s preset for its next load, together with this Mac and the model files it
        was measured on. A preset map replaces a topology file beside the model. On another Mac or after the model
        changes, the Engine uses the default placement until you tune again.
      </p>
    </div>
  );
}

export function GgufTopologyTuneDialog({ result, open, applying, canApply, onOpenChange, onApply }: {
  result: GgufTopologyTuneResult | null; open: boolean; applying: boolean; canApply: boolean;
  onOpenChange(open: boolean): void; onApply(): void;
}) {
  const applicable = result !== null && result.recommended !== null && canApply && ggufTopologyWithheldReasons(result).length === 0 &&
    result.candidates.some((candidate) => topologyCandidateEligible(candidate));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Orvlet layer map results</DialogTitle>
          <DialogDescription>
            {result
              ? `Measured ${result.model} on ${result.machine.chip} (${formatBytes(result.machine.memoryBytes)} unified memory, macOS ${result.machine.osVersion}).`
              : "No layer map measurements are available."}
          </DialogDescription>
        </DialogHeader>
        {result ? <GgufTopologyTuneDetails result={result} /> : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={applying} onClick={() => onOpenChange(false)}>Close</Button>
          <Button type="button" disabled={!applicable || applying} onClick={onApply} data-testid="gguf-topology-apply">
            {applying ? "Applying…" : !result || result.recommended === null ? "Nothing to apply"
              : ggufTopologyWithheldReasons(result).length > 0 ? "Tune again to apply"
              : result.recommended.length === 0 ? "Apply default placement on next load"
              : "Apply this map on next load"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The loaded GGUF's placement line, Recommend layer map / Cancel, Restore previous and the results
 * dialog. It stays mounted while the Engine runs, so Restore previous survives an unload and reload.
 */
export function GgufTopologyControls({ state, loaded, disabled, onState, onError }: {
  state: OrvletEngineSupervisorState | undefined; loaded: LoadedModel | null | undefined; disabled: boolean;
  onState(state: OrvletEngineSupervisorState): void; onError(message: string): void;
}) {
  const topology = useGgufTopologyTuning({ state, onState, onError });
  const line = ggufTopologyStatusLine(loaded);
  const tunable = loaded ? canTuneGgufTopology(loaded) : false;
  const dialog = <GgufTopologyTuneDialog result={topology.result} open={topology.open} applying={topology.applying}
    canApply={topology.canApply} onOpenChange={topology.setOpen} onApply={() => void topology.apply()} />;
  if (!line && !tunable && !topology.canRestore) return dialog;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2" data-testid="gguf-topology">
      {dialog}
      <span className="text-foreground-subtle" data-testid="gguf-topology-status">{line}</span>
      <div className="flex items-center gap-2">
        {topology.canRestore ? (
          <Button type="button" variant="outline" size="sm" disabled={disabled}
            data-testid="gguf-topology-restore" title="Puts back the model preset as it was before Apply"
            onClick={() => void topology.restore()}>
            Restore previous
          </Button>
        ) : null}
        {tunable ? (
          <Button type="button" variant="outline" size="sm" disabled={disabled || topology.applying}
            data-testid="gguf-topology-tune" title="Loads and measures up to four CPU/Metal layer maps, three runs each"
            onClick={() => void (topology.tuning ? topology.cancel() : topology.tune())}>
            {topology.tuning ? "Cancel layer map sweep" : "Recommend layer map"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
