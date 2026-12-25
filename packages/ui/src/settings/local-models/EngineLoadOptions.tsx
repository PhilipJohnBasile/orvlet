import { EngineAdvancedLoadFields, EngineExpertCacheField } from "./EngineAdvancedLoadFields.js";
/**
 * Load, parallel serving, native MTP and GGUF performance controls. The card owns choices
 * and applies them through the Host load request.
 */
/* oxlint-disable eslint(max-lines) -- the load options (context, memory, cache, speculation and row 2200's confirmation) share one controlled form and its change rules. */
import { useState } from "react";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import type {
  OrvletEngineFlashAttention,
  OrvletEngineKvBits,
  OrvletEngineMmap,
  OrvletEngineSelfSpeculation,
  OrvletEngineWeightBits,
} from "@orvlet/shared/orvlet-engine-runtime";
import { Input } from "@/components/ui/input.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import {
  ENGINE_DRAFT_CUTOFF_CHOICES,
  ENGINE_FLASH_ATTENTION_CHOICES,
  ENGINE_MMAP_CHOICES,
  ENGINE_KV_CHOICES,
  ENGINE_PARALLEL_CHOICES,
  ENGINE_PREFILL_CHUNK_CHOICES,
  ENGINE_SELF_SPECULATION_CHOICES,
  ENGINE_WEIGHT_CHOICES,
  contextChoiceNeedsConfirmation,
  draftCandidates,
  engineContextChoices,
  mlxGpuLayersRestriction,
  type EngineLoadChoices,
} from "./engineRuntimeShared.js";

const NO_DRAFT = "__none__";
/** "Auto": native MTP on for a checkpoint that declares an MTP head (row 2454). */
const AUTO_MTP = "__auto__";

export function EngineLoadOptions({
  choices,
  model,
  installedModels,
  loadNote,
  onChange,
}: {
  choices: EngineLoadChoices;
  /** The model's trained window and explicit native extension determine the offered contexts. */
  model: OrvletEngineModel;
  installedModels: readonly OrvletEngineModel[];
  /** Why Load left an option out for the last model, if it did. */
  loadNote: string | null;
  onChange: (choices: EngineLoadChoices) => void;
}) {
  const [pendingExtended, setPendingExtended] = useState<string | null>(null);
  const contextChoices = engineContextChoices(model);
  const available = [model, ...installedModels];
  const hasGGUF = available.some((item) => item.format === "gguf");
  const hasMLX = available.some((item) => item.format === "mlx" || item.format === "safetensors");
  return (
    <div
      className="flex flex-wrap items-end gap-3 border-b border-border px-4 py-3 text-ui-sm text-foreground-subtle"
      data-testid="orvlet-engine-load-options"
    >
      <p className="w-full font-medium text-foreground">Load options</p>
      <label className="flex flex-col gap-1">
        Context
        <Select
          value={choices.context}
          onValueChange={(value) => {
            const choice = contextChoices.find((candidate) => candidate.value === value);
            if (contextChoiceNeedsConfirmation(choice)) {
              setPendingExtended(value);
              return;
            }
            onChange({ ...choices, context: value, acknowledgeBeyondRecommendedContext: undefined });
          }}
        >
          <SelectTrigger aria-label="Context" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {contextChoices.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <AlertDialog open={pendingExtended !== null} onOpenChange={(open) => setPendingExtended(open ? pendingExtended : null)}>
        <AlertDialogContent data-testid="engine-context-beyond-recommended">
          <AlertDialogHeader>
            <AlertDialogTitle>Load above the recommended context?</AlertDialogTitle>
            <AlertDialogDescription>
              {model.id} is trained for up to {model.contextTokens?.toLocaleString("en-US") ?? "524,288"} tokens, but the
              recommended limit is 262,144 tokens (256K). Above it, quality can fall: the model may not retrieve
              information from the far end of the prompt. The extended ceiling is 524,288 tokens (512K).
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="engine-context-beyond-cancel">Keep 256K or less</AlertDialogCancel>
            <AlertDialogAction
              data-testid="engine-context-beyond-confirm"
              onClick={() => {
                if (pendingExtended === null) return;
                onChange({ ...choices, context: pendingExtended, acknowledgeBeyondRecommendedContext: true });
                setPendingExtended(null);
              }}
            >
              Use the extended context
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <label className="flex flex-col gap-1">
        Maximum memory (GB)
        <Input
          value={choices.maxMemoryGiB ?? ""}
          placeholder="no limit"
          aria-label="Maximum memory (GB)"
          className="w-28"
          onChange={(event) => onChange({ ...choices, maxMemoryGiB: event.target.value })}
        />
      </label>
      <label className="flex flex-col gap-1">
        Weights (full-precision MLX)
        <Select
          value={String(choices.weightBits ?? 16)}
          onValueChange={(value) => {
            const weightBits = Number(value) as OrvletEngineWeightBits;
            onChange({ ...choices, weightBits: weightBits === 16 ? undefined : weightBits });
          }}
        >
          <SelectTrigger aria-label="Weights" className="w-52">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENGINE_WEIGHT_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1">
        Key/value cache
        <Select
          value={choices.kvCacheMode ?? String(choices.kvBits)}
          onValueChange={(value) => {
            if (value === "turbo-quant-balanced") {
              onChange({ ...choices, kvBits: 16, kvCacheMode: "turbo-quant-balanced" });
            } else {
              onChange({ ...choices, kvBits: Number(value) as OrvletEngineKvBits, kvCacheMode: undefined });
            }
          }}
        >
          <SelectTrigger aria-label="Key/value cache" className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENGINE_KV_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={String(choice.value)}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1">
        Flash attention
        <Select
          value={choices.flashAttention ?? "auto"}
          onValueChange={(value) => onChange({ ...choices, flashAttention: value as OrvletEngineFlashAttention })}
        >
          <SelectTrigger aria-label="Flash attention" className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENGINE_FLASH_ATTENTION_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1">
        Prefill chunk
        <Select value={choices.prefillChunk ?? "default"} onValueChange={(value) => onChange({ ...choices, prefillChunk: value })}>
          <SelectTrigger aria-label="Prefill chunk" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENGINE_PREFILL_CHUNK_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1">
        Parallel requests
        <Select
          value={String(choices.parallel ?? 1)}
          onValueChange={(value) => {
            const parallel = Number(value);
            onChange({ ...choices, parallel: parallel > 1 ? parallel : undefined });
          }}
        >
          <SelectTrigger aria-label="Parallel requests" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENGINE_PARALLEL_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1">
        GPU power limit while generating (W)
        <Input
          aria-label="GPU power limit while generating (W)"
          className="w-40"
          inputMode="numeric"
          placeholder="no cap"
          value={choices.powerLimitWatts ?? ""}
          onChange={(event) => onChange({ ...choices, powerLimitWatts: event.target.value })}
        />
      </label>
      {hasGGUF ? <EngineExpertCacheField draft={choices} onChange={(patch) => onChange({ ...choices, ...patch })} /> : null}
      <label className="flex flex-col gap-1">
        GPU layers (GGUF; MLX Qwen3 and Llama)
        <Input
          aria-label="GPU layers"
          className="w-28"
          inputMode="numeric"
          placeholder="All"
          value={choices.gpuLayers ?? ""}
          onChange={(event) => onChange({ ...choices, gpuLayers: event.target.value })}
        />
        {hasMLX ? (
          <span className="max-w-60 text-ui-xs text-foreground-subtle">
            {choices.gpuLayers?.trim() && model.format !== "gguf"
              ? mlxGpuLayersRestriction(model, choices) ?? "Eligible for MLX layer placement."
              : "MLX layer placement requires Qwen3/Llama, 1 request, 16-bit KV, and no draft/MTP."}
          </span>
        ) : null}
      </label>
      <label className="flex flex-col gap-1">
        CPU threads (GGUF)
        <Input
          aria-label="CPU threads"
          className="w-28"
          inputMode="numeric"
          placeholder="Default"
          value={choices.cpuThreads ?? ""}
          onChange={(event) => onChange({ ...choices, cpuThreads: event.target.value })}
        />
      </label>
      <label className="flex flex-col gap-1">
        Memory mapping (GGUF)
        <Select
          value={choices.mmap ?? "auto"}
          onValueChange={(value) => onChange({ ...choices, mmap: value as OrvletEngineMmap })}
        >
          <SelectTrigger aria-label="Memory mapping" className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENGINE_MMAP_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1">
        Draft checkpoint
        <Select
          value={choices.draftModel || NO_DRAFT}
          onValueChange={(value) => onChange({ ...choices, draftModel: value === NO_DRAFT ? "" : value })}
        >
          <SelectTrigger aria-label="Draft model" className="w-64">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_DRAFT}>None</SelectItem>
            {draftCandidates(installedModels).map((model) => (
              <SelectItem key={model.id} value={model.id}>
                {model.id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <div className="flex w-full flex-wrap items-center gap-x-5 gap-y-2 pt-1">
        <label className="flex items-center gap-2">
          <Switch
            checked={choices.contextShift === true}
            aria-label="Context shift"
            onCheckedChange={(checked) => onChange({ ...choices, contextShift: checked })}
          />
          Context shift (GGUF)
        </label>
        <label className="flex items-center gap-2">
          <Switch
            checked={choices.compiledGraphs === true}
            aria-label="Compiled graphs"
            onCheckedChange={(checked) => onChange({ ...choices, compiledGraphs: checked })}
          />
          Compiled graphs (MLX)
        </label>
        <label className="flex items-center gap-2">
          <Switch
            checked={choices.batchInvariant === true}
            aria-label="Batch-invariant results"
            onCheckedChange={(checked) => onChange({ ...choices, batchInvariant: checked })}
          />
          Batch-invariant results (MLX)
        </label>
        <label className="flex items-center gap-2">
          <Switch
            checked={choices.pagedKVCache === true}
            aria-label="Paged KV cache"
            onCheckedChange={(checked) => onChange({ ...choices, pagedKVCache: checked })}
          />
          Paged KV cache (MLX)
        </label>
        <label className="flex items-center gap-2">
          <Switch
            checked={choices.mlock === true}
            aria-label="Lock in memory"
            onCheckedChange={(checked) => onChange({ ...choices, mlock: checked })}
          />
          Lock in memory (GGUF)
        </label>
      </div>
      {choices.draftModel ? (
        <label className="flex flex-col gap-1">
          Stop drafting when unsure
          <Select
            value={choices.draftCutoff ?? "off"}
            onValueChange={(value) => onChange({ ...choices, draftCutoff: value })}
          >
            <SelectTrigger aria-label="Adaptive draft cut-off" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ENGINE_DRAFT_CUTOFF_CHOICES.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {choice.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      ) : null}
      <label className="flex flex-col gap-1">
        Native MTP depth
        <Select value={choices.mtpExplicit ? (choices.mtpDepth === undefined ? NO_DRAFT : String(choices.mtpDepth)) : AUTO_MTP}
          onValueChange={(value) => onChange(value === AUTO_MTP
            ? { ...choices, mtpDepth: undefined, mtpExplicit: false }
            : value === NO_DRAFT
              ? { ...choices, mtpDepth: undefined, mtpExplicit: true }
              : { ...choices, mtpDepth: Number(value), mtpExplicit: true, selfSpeculation: undefined })}>
          <SelectTrigger aria-label="Native MTP depth" className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={AUTO_MTP}>Auto</SelectItem>
            <SelectItem value={NO_DRAFT}>Off</SelectItem>
            {[1, 2, 3].map((depth) => <SelectItem key={depth} value={String(depth)}>Depth {depth}</SelectItem>)}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1">
        Self-speculation (GGUF)
        <Select value={choices.selfSpeculation ?? NO_DRAFT}
          onValueChange={(value) => onChange(value === NO_DRAFT
            ? { ...choices, selfSpeculation: undefined }
            : { ...choices, selfSpeculation: value as OrvletEngineSelfSpeculation, mtpDepth: undefined })}>
          <SelectTrigger aria-label="Self-speculation" className="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_DRAFT}>Off</SelectItem>
            {ENGINE_SELF_SPECULATION_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <span className="max-w-md self-center">
        8-bit and 4-bit caches hold longer contexts in less memory. TurboQuant balanced uses 8-bit keys and
        3-bit values on MLX models. A draft model speeds up generation of a larger model from the same family.
        Native MTP uses the model's own multi-token prediction head: an installed compatible sidecar for MLX, or
        the MTP layers inside a GGUF; a GGUF without them loads with ordinary decoding and says so. Combine
        neither a draft model nor TurboQuant with it. Self-speculation lets a GGUF propose tokens it has already
        seen in the conversation (useful when an answer repeats code or text) without a second model; the model
        still checks every token. The loaded runtime refuses unsupported depths. Benchmark a GGUF model with flash
        attention on and off to compare the kernels on this Mac. Smaller prefill chunks lower a long prompt's peak
        memory; larger ones can read prompts faster. Context shift lets a GGUF answer continue past the context by
        dropping older tokens; the system prompt and tools are always kept, and a turn that was trimmed says so.
        requests let several chats or agents generate at once on GGUF models and on Qwen and Llama MLX text
        models with a 16-bit cache; background work leaves one slot free for interactive turns.
        Fewer GPU layers keep the rest of a GGUF in system memory, or limit MLX Qwen3/Llama layer placement
        (single request, 16-bit full-precision KV cache, no draft or MTP). Stopping drafting when unsure ends
        a draft once the draft model is less confident than the chosen level; the answer stays the loaded model's own.
      </span>
      <EngineAdvancedLoadFields draft={choices} gguf={hasGGUF} mlx={hasMLX} kvBits={choices.kvBits}
        vision={available.some((item) => item.format !== "gguf" && item.capabilities?.includes("vision"))}
        onChange={(patch) => onChange({ ...choices, ...patch })} />
      {loadNote ? <span className="self-center text-foreground">{loadNote}</span> : null}
    </div>
  );
}
