/**
 * Step 1 configuration form for `StudioScratchBuilder`: project name, TinyGPT architecture presets,
 * auto/pre-split corpus + SPDX license/attribution, tokenizer & transformer dimensions, training
 * schedule, and collapsible advanced optimizer settings.
 */
import { useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, FolderOpenIcon } from "lucide-react";
import { PRETRAINING_ALLOWED_LICENSES, type PretrainingLicenseId } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import {
  recommendedCheckpointEvery,
  recommendedEvalEvery,
  SCRATCH_PRESETS,
  type ScratchModelConfig,
  type ScratchPreset,
} from "./scratchArchitectModel.js";

const baseName = (path: string) => path.split("/").at(-1) ?? path;

export interface ScratchConfigFormProps {
  name: string;
  onName: (v: string) => void;
  config: ScratchModelConfig;
  activePreset: ScratchPreset["id"] | "custom";
  onApplyPreset: (id: ScratchPreset["id"]) => void;
  onUpdateDimension: (key: keyof ScratchModelConfig, raw: string) => void;
  onHeadsChange: (heads: number) => void;
  headOptions: readonly number[];
  corpusMode: "auto" | "presplit";
  onCorpusMode: (v: "auto" | "presplit") => void;
  corpus: string;
  validCorpus: string;
  testCorpus: string;
  tokenizerPath: string;
  onPickCorpus: () => void;
  onPickValidCorpus: () => void;
  onPickTestCorpus: () => void;
  onPickTokenizer: () => void;
  onClearTokenizer: () => void;
  license: PretrainingLicenseId;
  onLicense: (v: PretrainingLicenseId) => void;
  attribution: string;
  onAttribution: (v: string) => void;
  source: string;
  onSource: (v: string) => void;
  steps: number;
  stepsRaw: string;
  onStepsRaw: (v: string) => void;
  batchRaw: string;
  onBatchRaw: (v: string) => void;
  lrRaw: string;
  onLrRaw: (v: string) => void;
  warmupRaw: string;
  onWarmupRaw: (v: string) => void;
  weightDecayRaw: string;
  onWeightDecayRaw: (v: string) => void;
  gradClipRaw: string;
  onGradClipRaw: (v: string) => void;
  evalEveryOverride: string;
  onEvalEveryOverride: (v: string) => void;
  checkpointEveryOverride: string;
  onCheckpointEveryOverride: (v: string) => void;
  seedRaw: string;
  onSeedRaw: (v: string) => void;
  device: "gpu" | "cpu";
  onDevice: (v: "gpu" | "cpu") => void;
  domainKind: "none" | "abc";
  onDomainKind: (v: "none" | "abc") => void;
  busy: boolean;
  step1Ready: boolean;
  disabledReason: string | null;
  onContinue: () => void;
}

export function StudioScratchConfigForm(props: ScratchConfigFormProps) {
  const [showAdvanced, setShowAdvanced] = useState(false);

  return (
    <div className="space-y-3.5">
      {/* Name & Architecture Preset */}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
          Model &amp; project name
          <Input
            value={props.name}
            aria-label="Name"
            placeholder="e.g. legal-clauses-small"
            onChange={(event) => props.onName(event.target.value)}
          />
        </label>
        <div className="flex flex-col gap-1">
          <span className="text-ui-base font-medium text-foreground">
            Architecture preset{props.activePreset === "custom" ? " · Custom" : ""}
          </span>
          <SegmentedControl
            label="Architecture preset"
            testId="scratch-preset-control"
            value={props.activePreset === "custom" ? null : props.activePreset}
            onValueChange={props.onApplyPreset}
            options={SCRATCH_PRESETS.map((preset) => ({
              value: preset.id,
              label: preset.label,
              testId: `scratch-preset-${preset.id}`,
            }))}
          />
        </div>
      </div>

      {/* Corpus & License */}
      <div className="space-y-2.5 border-t border-border pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-ui-lg font-medium text-foreground">Training corpus &amp; license</h2>
            <p className="text-ui-sm text-foreground-subtle">
              Splits are frozen by SHA-256 hash; near-duplicate leakage is rejected automatically.
            </p>
          </div>
          <SegmentedControl
            label="Corpus split mode"
            value={props.corpusMode}
            onValueChange={props.onCorpusMode}
            options={[
              { value: "auto", label: "Auto-split" },
              { value: "presplit", label: "Pre-split" },
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={props.busy}
            data-testid="studio-choose-corpus"
            onClick={props.onPickCorpus}
          >
            <FolderOpenIcon className="size-3.5" aria-hidden="true" />
            {props.corpus
              ? baseName(props.corpus)
              : props.corpusMode === "auto"
                ? "Choose corpus (.jsonl, .txt, .abc)…"
                : "Choose train split…"}
          </Button>
          {props.corpusMode === "presplit" ? (
            <>
              <Button type="button" size="sm" variant="outline" disabled={props.busy} onClick={props.onPickValidCorpus}>
                {props.validCorpus ? `Val: ${baseName(props.validCorpus)}` : "Choose validation split…"}
              </Button>
              <Button type="button" size="sm" variant="ghost" disabled={props.busy} onClick={props.onPickTestCorpus}>
                {props.testCorpus ? `Test: ${baseName(props.testCorpus)}` : "Optional test split…"}
              </Button>
            </>
          ) : null}
          {props.corpus ? (
            <span className="truncate font-mono text-ui-xs text-foreground-subtle" title={props.corpus}>
              {baseName(props.corpus)}
            </span>
          ) : null}
        </div>

        <div className="grid gap-2.5 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            License (SPDX)
            <Select value={props.license} onValueChange={(val) => props.onLicense(val as PretrainingLicenseId)}>
              <SelectTrigger aria-label="License" data-testid="scratch-license-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PRETRAINING_ALLOWED_LICENSES.map((id) => (
                  <SelectItem key={id} value={id}>
                    {id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Attribution (optional)
            <Input
              value={props.attribution}
              placeholder="Author or dataset owner"
              onChange={(event) => props.onAttribution(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Source URL or note
            <Input
              value={props.source}
              placeholder="Optional provenance"
              onChange={(event) => props.onSource(event.target.value)}
            />
          </label>
        </div>
      </div>

      {/* Tokenizer & Transformer Dimensions */}
      <div className="space-y-2.5 border-t border-border pt-3">
        <div>
          <h2 className="text-ui-lg font-medium text-foreground">Tokenizer &amp; transformer dimensions</h2>
          <p className="text-ui-sm text-foreground-subtle">
            Trains a byte-level BPE tokenizer on the training split, then initializes a decoder-only transformer from scratch.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Vocab size
            <Input
              value={String(props.config.vocabSize)}
              aria-label="Vocab size"
              inputMode="numeric"
              onChange={(event) => props.onUpdateDimension("vocabSize", event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Context length
            <Input
              value={String(props.config.contextLength)}
              aria-label="Context length"
              inputMode="numeric"
              onChange={(event) => props.onUpdateDimension("contextLength", event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Model dim (d_model)
            <Input
              value={String(props.config.dModel)}
              aria-label="Model dimension"
              inputMode="numeric"
              onChange={(event) => props.onUpdateDimension("dModel", event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Layers
            <Input
              value={String(props.config.layers)}
              aria-label="Layers"
              inputMode="numeric"
              onChange={(event) => props.onUpdateDimension("layers", event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Attention heads
            <Select value={String(props.config.heads)} onValueChange={(val) => props.onHeadsChange(Number(val))}>
              <SelectTrigger aria-label="Attention heads">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {props.headOptions.map((h) => (
                  <SelectItem key={h} value={String(h)}>
                    {h} {h === 1 ? "head" : "heads"} (d_head {Math.floor(props.config.dModel / h)})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            FFN width
            <Input
              value={String(props.config.feedForward)}
              aria-label="FFN width"
              inputMode="numeric"
              onChange={(event) => props.onUpdateDimension("feedForward", event.target.value)}
            />
          </label>
        </div>
      </div>

      {/* Training Schedule & Domain */}
      <div className="space-y-2.5 border-t border-border pt-3">
        <h2 className="text-ui-lg font-medium text-foreground">Training schedule</h2>
        <div className="flex flex-wrap items-end gap-2.5">
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Steps
            <Input
              value={props.stepsRaw}
              aria-label="Steps"
              inputMode="numeric"
              className="w-20"
              onChange={(event) => props.onStepsRaw(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-ui-base font-medium text-foreground">
            Batch size
            <Input
              value={props.batchRaw}
              aria-label="Batch size"
              inputMode="numeric"
              className="w-20"
              onChange={(event) => props.onBatchRaw(event.target.value)}
            />
          </label>
          <div className="flex flex-col gap-1">
            <span className="text-ui-base font-medium text-foreground">Compute</span>
            <SegmentedControl
              label="Compute device"
              value={props.device}
              onValueChange={props.onDevice}
              options={[
                { value: "gpu", label: "Apple GPU" },
                { value: "cpu", label: "CPU" },
              ]}
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-ui-base font-medium text-foreground">Domain checks</span>
            <SegmentedControl
              label="Domain checks"
              value={props.domainKind}
              onValueChange={props.onDomainKind}
              options={[
                { value: "none", label: "General text" },
                { value: "abc", label: "ABC music" },
              ]}
            />
          </div>
        </div>

        <div>
          <button
            type="button"
            onClick={() => setShowAdvanced((open) => !open)}
            className="inline-flex items-center gap-1.5 rounded-md py-1 text-ui-sm font-medium text-foreground-subtle transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {showAdvanced ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
            Optimizer, eval cadence &amp; tokenizer reuse
          </button>
          {showAdvanced ? (
            <div className="mt-2.5 space-y-3 rounded-lg border border-border bg-surface p-3.5">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  Peak learning rate
                  <Input value={props.lrRaw} aria-label="Learning rate" onChange={(e) => props.onLrRaw(e.target.value)} />
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  Warmup steps
                  <Input value={props.warmupRaw} aria-label="Warmup steps" inputMode="numeric" onChange={(e) => props.onWarmupRaw(e.target.value)} />
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  Weight decay
                  <Input value={props.weightDecayRaw} aria-label="Weight decay" onChange={(e) => props.onWeightDecayRaw(e.target.value)} />
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  Gradient clip
                  <Input value={props.gradClipRaw} aria-label="Gradient clip" onChange={(e) => props.onGradClipRaw(e.target.value)} />
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  Eval every (auto: {recommendedEvalEvery(props.steps)})
                  <Input
                    value={props.evalEveryOverride}
                    placeholder={String(recommendedEvalEvery(props.steps))}
                    aria-label="Eval every"
                    inputMode="numeric"
                    onChange={(e) => props.onEvalEveryOverride(e.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  Checkpoint every (auto: {recommendedCheckpointEvery(props.steps)})
                  <Input
                    value={props.checkpointEveryOverride}
                    placeholder={String(recommendedCheckpointEvery(props.steps))}
                    aria-label="Checkpoint every"
                    inputMode="numeric"
                    onChange={(e) => props.onCheckpointEveryOverride(e.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  Random seed
                  <Input value={props.seedRaw} aria-label="Seed" inputMode="numeric" onChange={(e) => props.onSeedRaw(e.target.value)} />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button type="button" size="sm" variant="outline" disabled={props.busy} onClick={props.onPickTokenizer}>
                  {props.tokenizerPath ? `Tokenizer: ${baseName(props.tokenizerPath)}` : "Reuse existing tokenizer.json…"}
                </Button>
                {props.tokenizerPath ? (
                  <Button type="button" size="sm" variant="ghost" onClick={props.onClearTokenizer}>
                    Clear
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
        <Button type="button" size="default" disabled={!props.step1Ready} data-testid="studio-recipe-check" onClick={props.onContinue}>
          Check it fits this Mac
        </Button>
        {props.disabledReason ? <span className="text-ui-sm text-foreground-subtle">{props.disabledReason}</span> : null}
      </div>
    </div>
  );
}
