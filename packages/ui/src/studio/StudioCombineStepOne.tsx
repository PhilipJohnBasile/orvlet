/**
 * Step 1 adapter picker, inline local PEFT/GGUF LoRA importer, and native Apple Silicon MLX fold
 * options for Studio → Combine models (specs/studio.md, S-2).
 */
import { useState } from "react";
import { FolderOpenIcon, UploadIcon } from "lucide-react";
import {
  adapterFormatSummary,
  formatModelDisplayName,
  isNativeFoldablePeftAdapter,
  type OrvletEngineModel,
  type TrainingAdapterView,
  type TrainingRequest,
  type TrainingResult,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { ImportExternalAdapterPanel } from "@/settings/model-library/ImportExternalAdapterPanel.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";
import { StudioStatusRow } from "./StudioStepper.js";
import { defaultRecipeName } from "./studioRecipes.js";

const baseName = (path: string) => path.split("/").at(-1) ?? path;

export function StudioCombineStepOne({
  adapterId,
  onAdapterId,
  combineBaseModel,
  onCombineBaseModel,
  calibrationPath,
  onChooseCalibration,
  onClearCalibration,
  adapters,
  models,
  quantizable,
  call,
  onAdapterImported,
  onName,
  busy,
  hasParentWarning,
  onOpenModels,
}: {
  adapterId: string;
  onAdapterId: (v: string) => void;
  combineBaseModel: string;
  onCombineBaseModel: (v: string) => void;
  calibrationPath: string;
  onChooseCalibration: () => void;
  onClearCalibration: () => void;
  adapters: readonly TrainingAdapterView[];
  models: readonly OrvletEngineModel[];
  quantizable: readonly OrvletEngineModel[];
  call: (request: TrainingRequest) => Promise<TrainingResult>;
  onAdapterImported: (adapter: TrainingAdapterView) => void;
  onName: (v: string) => void;
  busy: boolean;
  hasParentWarning: boolean;
  onOpenModels?: () => void;
}) {
  const [importOpen, setImportOpen] = useState(false);
  const chosenAdapter = adapters.find((item) => item.record.id === adapterId);
  const isPeftNative = Boolean(chosenAdapter && isNativeFoldablePeftAdapter(chosenAdapter.record));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-0 flex-1 flex-col gap-1.5 text-ui-base font-medium text-foreground">
          Adapter
          <Select
            value={adapterId}
            onValueChange={(value) => {
              onAdapterId(value);
              const chosen = adapters.find((item) => item.record.id === value);
              if (chosen) onName(defaultRecipeName(chosen.record.baseModel, "combine"));
            }}
          >
            <SelectTrigger aria-label="Adapter" className="w-full">
              <SelectValue placeholder="Choose a trained or imported adapter" />
            </SelectTrigger>
            <SelectContent>
              {adapters.map((item) => (
                <SelectItem key={item.record.id} value={item.record.id}>
                  {item.record.name} · {adapterFormatSummary(item.record)} · {formatModelDisplayName(item.record.baseModel)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <Button
          type="button"
          size="default"
          variant="outline"
          disabled={busy}
          data-testid="studio-import-adapter"
          onClick={() => setImportOpen((open) => !open)}
        >
          <UploadIcon className="size-3.5" aria-hidden="true" />
          Import adapter…
        </Button>
      </div>

      {importOpen ? (
        <ImportExternalAdapterPanel
          models={models}
          call={call}
          onImported={(imported) => {
            onAdapterImported(imported);
            setImportOpen(false);
          }}
          onClose={() => setImportOpen(false)}
        />
      ) : null}

      {chosenAdapter && isPeftNative ? (
        <div className="space-y-3 rounded-lg border border-border bg-surface p-3.5" data-testid="studio-native-fold-options">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{adapterFormatSummary(chosenAdapter.record)}</Badge>
            <Badge variant="outline">Native MLX fold · no Python</Badge>
          </div>
          <p className="text-ui-xs text-foreground-subtle">
            Folds directly into a quantized 4-bit MLX checkpoint using Orvlet Engine&apos;s Cholesky-compensated affine fold (no dense bf16 base or Python add-on required).
          </p>
          {quantizable.length > 0 ? (
            <label className="flex min-w-0 flex-1 flex-col gap-1.5 text-ui-base font-medium text-foreground">
              Quantized MLX base model
              <Select
                value={combineBaseModel}
                onValueChange={(value) => {
                  onCombineBaseModel(value);
                  onName(defaultRecipeName(value, "combine"));
                }}
              >
                <SelectTrigger aria-label="Quantized MLX base model" className="w-full">
                  <SelectValue placeholder="Choose a local quantized MLX model" />
                </SelectTrigger>
                <SelectContent>
                  {quantizable.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {formatModelDisplayName(item.name || item.id)} · {formatBytes(item.sizeBytes)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          ) : (
            <StudioStatusRow
              tone="warning"
              inline
              description="No quantized MLX chat model is in your Library yet. Add one in Models, then fold this adapter into it."
              action={
                onOpenModels ? (
                  <Button type="button" size="sm" variant="outline" onClick={onOpenModels} data-testid="studio-recipe-open-models">
                    Open Models
                  </Button>
                ) : null
              }
            />
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="studio-choose-calibration" onClick={onChooseCalibration}>
              <FolderOpenIcon className="size-3.5" aria-hidden="true" />
              {calibrationPath ? `Calibration: ${baseName(calibrationPath)}` : "Calibration text (optional)…"}
            </Button>
            {calibrationPath ? (
              <Button type="button" size="sm" variant="ghost" onClick={onClearCalibration}>
                Use fast no-calibration
              </Button>
            ) : (
              <span className="text-ui-xs text-foreground-subtle">Default: fast nearest-grid fold (--no-calibration)</span>
            )}
          </div>
        </div>
      ) : null}

      {adapters.length === 0 && !importOpen ? (
        hasParentWarning ? (
          <p className="text-ui-sm text-foreground-subtle">
            No adapter is in your Library yet. Click &ldquo;Import adapter…&rdquo; to add a local PEFT super-adapter or .gguf LoRA, or fine-tune one first.
          </p>
        ) : (
          <StudioStatusRow
            tone="warning"
            inline
            description='No adapter is in your Library yet. Click "Import adapter…" above to add a local PEFT super-adapter or .gguf LoRA, or fine-tune one first.'
          />
        )
      ) : null}
    </div>
  );
}
