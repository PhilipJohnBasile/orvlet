/**
 * Train → Adapters and export (specs/train-and-export.md, "Adapter library" and "Export"): trained
 * and imported local PEFT/GGUF LoRA adapters; Try in engine, native MLX fold (`orvlet-engine
 * lora-merge`, no Python), Fuse, Export GGUF, Delete; quantizing GGUF and MLX models without
 * Python; and Core ML palettization with the Python add-on.
 */
import { useMemo, useState } from "react";
import { UploadIcon } from "lucide-react";
import {
  MLX_QUANTIZE_BITS,
  MLX_QUANTIZE_GROUP_SIZES,
  MLX_JANG_PROFILES,
  MLX_OQ_LEVELS,
  type MlxJangProfile,
  type MlxOQLevel,
  type OrvletEngineModel,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { ImportExternalAdapterPanel } from "./ImportExternalAdapterPanel.js";
import { TrainAdapterRow } from "./TrainAdapterRow.js";
import { TrainExportModelGguf, TrainPruneModel } from "./TrainPruneModelRow1561.js";
import { TrainGgufCalibration } from "./TrainGgufCalibrationRow2803.js";
import { TrainShortlistDrafter } from "./TrainShortlistDrafterRow1690.js";
import { ggufConvertibleModels, mlxQuantizableModels, useAction } from "./trainShared.js";
import { PalettizeCoreml } from "./TrainPalettizeCoreml.js";
import { QuantizeMlxRecipe } from "./TrainQuantizeMlxRecipe.js";
import type { TrainCall } from "./trainCall.js";

const LOW_BIT_NOTE = "2- and 3-bit weights use much less memory but lose noticeably more quality, most on small models.";
const OQ_BASE_BITS: Record<MlxOQLevel, (typeof MLX_QUANTIZE_BITS)[number]> = { "2": 2, "2.5": 2, "2.7": 2, "3": 3, "3.5": 3, "4": 4, "5": 5, "6": 6 };
const JANG_MLP_BITS: Record<MlxJangProfile, (typeof MLX_QUANTIZE_BITS)[number]> = { JANG_2M: 2, JANG_2L: 2, JANG_3M: 3, JANG_4M: 4, JANG_6M: 6 };

function ConvertGgufToMlx({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const candidates = useMemo(() => ggufConvertibleModels(models), [models]);
  const [model, setModel] = useState("");
  const [name, setName] = useState("");
  const [bits, setBits] = useState<4 | 8>(4);
  const { busy, error, run } = useAction();
  if (candidates.length === 0 || !state.engineAvailable) return null;
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid="train-convert-gguf-mlx">
      <div className="text-ui-sm text-foreground">Convert a GGUF model to MLX (Qwen 3 and Qwen 3 MoE, no Python)</div>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={model} onValueChange={setModel}>
          <SelectTrigger aria-label="GGUF model to convert" className="w-72">
            <SelectValue placeholder="Choose a GGUF model" />
          </SelectTrigger>
          <SelectContent>
            {candidates.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={String(bits)} onValueChange={(value) => setBits(value === "8" ? 8 : 4)}>
          <SelectTrigger aria-label="MLX bits" className="w-24">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="4">4-bit</SelectItem>
            <SelectItem value="8">8-bit</SelectItem>
          </SelectContent>
        </Select>
        <Input value={name} aria-label="Converted model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" variant="outline" disabled={busy !== null || !model || !name.trim()} data-testid="train-convert-gguf-mlx-run" onClick={() => void run("convert", async () => void (await call({ op: "convertGgufToMlx", model, name: name.trim(), bits })))}>
          Convert
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function QuantizeMlx({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const candidates = useMemo(() => mlxQuantizableModels(models), [models]);
  const [model, setModel] = useState("");
  const [name, setName] = useState("");
  const [method, setMethod] = useState<"uniform" | "oq" | "palette" | "nvfp4" | "jang">("uniform");
  const [bits, setBits] = useState<(typeof MLX_QUANTIZE_BITS)[number]>(4);
  const [groupSize, setGroupSize] = useState<(typeof MLX_QUANTIZE_GROUP_SIZES)[number]>(64);
  const [oqLevel, setOqLevel] = useState<MlxOQLevel>("4");
  const [jangProfile, setJangProfile] = useState<MlxJangProfile>("JANG_3M");
  const { busy, error, run } = useAction();
  if (candidates.length === 0 || !state.engineAvailable) return null;
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid="train-quantize-mlx">
      <div className="text-ui-sm text-foreground">Quantize an MLX model (no Python)</div>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={model} onValueChange={setModel}>
          <SelectTrigger aria-label="MLX model" className="w-72">
            <SelectValue placeholder="Choose an MLX model" />
          </SelectTrigger>
          <SelectContent>
            {candidates.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={method} onValueChange={(value) => setMethod(value as "uniform" | "oq")}>
          <SelectTrigger aria-label="MLX quantization method" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="uniform">Uniform affine</SelectItem>
            <SelectItem value="oq">oQ calibrated</SelectItem>
            <SelectItem value="palette">MXFP4 codebook (4-bit)</SelectItem>
            <SelectItem value="nvfp4">NVFP4 (4-bit, group 16)</SelectItem>
            <SelectItem value="jang">JANG mixed precision</SelectItem>
          </SelectContent>
        </Select>
        {method === "oq" ? (
          <Select value={oqLevel} onValueChange={(value) => setOqLevel(value as MlxOQLevel)}>
            <SelectTrigger aria-label="oQ level" className="w-28"><SelectValue /></SelectTrigger>
            <SelectContent>{MLX_OQ_LEVELS.map((value) => <SelectItem key={value} value={value}>oQ{value}</SelectItem>)}</SelectContent>
          </Select>
        ) : method === "palette" || method === "nvfp4" ? null : method === "jang" ? (
          <Select value={jangProfile} onValueChange={(value) => setJangProfile(value as MlxJangProfile)}>
            <SelectTrigger aria-label="JANG profile" className="w-32"><SelectValue /></SelectTrigger>
            <SelectContent>{MLX_JANG_PROFILES.map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent>
          </Select>
        ) : (
          <>
            <Select value={String(bits)} onValueChange={(value) => setBits(Number(value) as (typeof MLX_QUANTIZE_BITS)[number])}>
              <SelectTrigger aria-label="Bits" className="w-24"><SelectValue /></SelectTrigger>
              <SelectContent>{MLX_QUANTIZE_BITS.map((value) => <SelectItem key={value} value={String(value)}>{value}-bit</SelectItem>)}</SelectContent>
            </Select>
            <Select value={String(groupSize)} onValueChange={(value) => setGroupSize(Number(value) as (typeof MLX_QUANTIZE_GROUP_SIZES)[number])}>
              <SelectTrigger aria-label="Group size" className="w-28"><SelectValue /></SelectTrigger>
              <SelectContent>{MLX_QUANTIZE_GROUP_SIZES.map((value) => <SelectItem key={value} value={String(value)}>group {value}</SelectItem>)}</SelectContent>
            </Select>
          </>
        )}
        <Input value={name} aria-label="Quantized model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" variant="outline" disabled={busy !== null || !model || !name.trim()} data-testid="train-quantize-mlx-run" onClick={() => void run("quantize-mlx", async () => void (await call(method === "oq"
          ? { op: "quantizeMlx", model, name: name.trim(), bits: OQ_BASE_BITS[oqLevel], groupSize: 64, method, oqLevel }
          : method === "palette" ? { op: "quantizeMlx", model, name: name.trim(), bits: 4, groupSize: 32, method }
          : method === "nvfp4" ? { op: "quantizeMlx", model, name: name.trim(), bits: 4, groupSize: 16, method }
          : method === "jang" ? { op: "quantizeMlx", model, name: name.trim(), bits: JANG_MLP_BITS[jangProfile], groupSize: 64, method, jangProfile }
          : { op: "quantizeMlx", model, name: name.trim(), bits, groupSize, method })))}>
          {method === "oq" ? "Quantize with oQ" : method === "palette" ? "Quantize with MXFP4" : method === "nvfp4" ? "Quantize with NVFP4" : method === "jang" ? "Quantize with JANG" : "Quantize"}
        </Button>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        {method === "oq" ? "oQ calibrates locally with the model tokenizer and bundled prompts. It takes longer. An already-quantized affine source is dequantized first, which compounds error, so a 16-bit source is better."
          : method === "palette" ? "MXFP4 is MLX's fixed 4-bit FP4 codebook with group size 32, not Core ML k-means palettization. Keep the source model and compare quality."
          : method === "nvfp4" ? "NVFP4 is MLX's 4-bit E2M1 format with one E4M3 scale per 16 weights. It is lossy and runs on Apple silicon through the engine's MLX runtime. Keep the source model and compare quality."
          : method === "jang" ? "JANG profiles use standard MLX affine mixed precision for attention, embeddings, and MLP layers. This path does not implement JANGTQ codebooks or activation calibration."
          : <>{bits <= 3 ? `${LOW_BIT_NOTE} A smaller group size (32) keeps more quality. ` : ""}Start from a 16-bit model when you can: quantizing an already quantized model adds its error to the new one.</>}
      </p>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function TrainAdaptersCard({ state, models, call, onReveal, workspacePath }: { state: TrainingStateView; models: readonly OrvletEngineModel[]; call: TrainCall; onReveal: (path: string) => void; workspacePath?: string | null }) {
  const [importOpen, setImportOpen] = useState(false);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-ui-sm font-medium text-foreground">Adapters and export</div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="train-import-adapter-button"
          onClick={() => setImportOpen((open) => !open)}
        >
          <UploadIcon className="size-3.5" aria-hidden="true" />
          Import adapter…
        </Button>
      </div>
      <SettingsGroupCard>
        {importOpen ? (
          <div className="border-b border-border px-4 py-3">
            <ImportExternalAdapterPanel models={models} call={call} onClose={() => setImportOpen(false)} />
          </div>
        ) : null}
        {state.adapters.length === 0 ? (
          <p className="px-4 py-3 text-ui-sm text-foreground-subtle" data-testid="train-adapters-empty">
            No adapters in your library yet. Finished fine-tunes and imported local PEFT/GGUF LoRA adapters appear here; outputs go to {state.modelsDirectory}.
          </p>
        ) : (
          state.adapters.map((view) => <TrainAdapterRow key={view.record.id} view={view} models={models} state={state} call={call} onReveal={onReveal} />)
        )}
        <TrainGgufCalibration models={models} state={state} call={call} workspacePath={workspacePath ?? null} />
        <QuantizeMlx models={models} state={state} call={call} />
        <QuantizeMlxRecipe models={models} state={state} call={call} />
        <ConvertGgufToMlx models={models} state={state} call={call} />
        <PalettizeCoreml models={models} state={state} call={call} />
        <TrainPruneModel models={models} state={state} call={call} />
        <TrainShortlistDrafter models={models} state={state} call={call} />
        <TrainExportModelGguf models={models} state={state} call={call} />
      </SettingsGroupCard>
    </div>
  );
}
