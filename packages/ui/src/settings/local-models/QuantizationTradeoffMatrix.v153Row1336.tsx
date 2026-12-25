import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2Icon, ScaleIcon } from "lucide-react";
import type {
  OrvletEngineModel,
  OrvletEngineQuantizationMatrixReceipt,
  OrvletEngineQuantizationMatrixRow,
} from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "./localModelsShared.js";
import { formatBytes } from "@/settings/model-library/modelLibraryShared.js";

export const QUANTIZATION_TRADEOFF_LEVELS = ["Q4_K_M", "Q8_0", "BF16"] as const;
export type QuantizationTradeoffLevel = (typeof QUANTIZATION_TRADEOFF_LEVELS)[number];
export type QuantizationTradeoffSelection = Readonly<Record<QuantizationTradeoffLevel, string>>;

/** One row of a complete, Engine-measured comparison (specs/quantization-matrix-v153-row-1097.md). */
export type QuantizationTradeoffMeasurement = OrvletEngineQuantizationMatrixRow;
/** The Engine's whole comparison receipt, with its revisions and settings. */
export type QuantizationTradeoffReceipt = OrvletEngineQuantizationMatrixReceipt;

export function quantizationTradeoffCandidates(
  models: readonly OrvletEngineModel[],
  level: QuantizationTradeoffLevel,
): readonly OrvletEngineModel[] {
  const counts = new Map<string, number>();
  for (const model of models) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  return models
    .filter(
      (model) =>
        counts.get(model.id) === 1 &&
        model.kind === "chat" &&
        model.quantization?.trim().toUpperCase() === level,
    )
    .toSorted((left, right) => left.id.localeCompare(right.id));
}

export function validQuantizationTradeoffRows(
  rows: readonly QuantizationTradeoffMeasurement[],
  selection: QuantizationTradeoffSelection,
  models: readonly OrvletEngineModel[],
): boolean {
  if (rows.length !== QUANTIZATION_TRADEOFF_LEVELS.length) return false;
  const currentIds = new Set(models.map((model) => model.id));
  const seen = new Set<string>();
  for (const level of QUANTIZATION_TRADEOFF_LEVELS) {
    const id = selection[level];
    if (!id || !currentIds.has(id) || seen.has(id)) return false;
    seen.add(id);
    const candidate = models.find((model) => model.id === id);
    if (!candidate || !quantizationTradeoffCandidates([candidate], level).length) return false;
    const row = rows.find((entry) => entry.modelId === id);
    if (
      !row ||
      row.quantization !== level ||
      (row.runtimeMemorySource !== "metal-allocated" &&
        row.runtimeMemorySource !== "process-footprint") ||
      !Number.isSafeInteger(row.weightsBytes) ||
      row.weightsBytes <= 0 ||
      !Number.isSafeInteger(row.runtimeMemoryBytes) ||
      row.runtimeMemoryBytes <= 0 ||
      // A missing speed is shown as not measured; a present one must be a real rate.
      (row.medianGenerationTokensPerSecond != null &&
        (!Number.isFinite(row.medianGenerationTokensPerSecond) ||
          row.medianGenerationTokensPerSecond <= 0)) ||
      !Number.isFinite(row.perplexity) ||
      row.perplexity <= 0 ||
      !row.corpusRevision.trim() ||
      !Number.isSafeInteger(row.scoredTokens) ||
      row.scoredTokens <= 0
    ) {
      return false;
    }
  }
  return (
    new Set(rows.map((row) => row.modelId)).size === QUANTIZATION_TRADEOFF_LEVELS.length &&
    new Set(rows.map((row) => row.corpusRevision)).size === 1
  );
}

function sourceLabel(source: QuantizationTradeoffMeasurement["runtimeMemorySource"]): string {
  return source === "metal-allocated" ? "Metal allocated" : "Engine process footprint";
}

export function QuantizationTradeoffMatrix({
  models,
  engineRunning,
  disabled = false,
  onCompare,
}: {
  models: readonly OrvletEngineModel[];
  engineRunning: boolean;
  disabled?: boolean;
  onCompare: (selection: QuantizationTradeoffSelection) => Promise<QuantizationTradeoffReceipt>;
}) {
  const [selection, setSelection] = useState<Partial<Record<QuantizationTradeoffLevel, string>>>(
    {},
  );
  const [result, setResult] = useState<QuantizationTradeoffReceipt | null>(null);
  const measurements = result?.rows ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inventorySignature = useMemo(
    () =>
      models
        .map((model) =>
          [model.id, model.path, model.format, model.quantization ?? "", model.sizeBytes].join(
            "\u0000",
          ),
        )
        .toSorted()
        .join("\u0001"),
    [models],
  );
  const inventorySignatureRef = useRef(inventorySignature);
  const completeSelection = QUANTIZATION_TRADEOFF_LEVELS.every((level) =>
    Boolean(selection[level]),
  );
  const options = useMemo(
    () =>
      Object.fromEntries(
        QUANTIZATION_TRADEOFF_LEVELS.map((level) => [
          level,
          quantizationTradeoffCandidates(models, level),
        ]),
      ) as Record<QuantizationTradeoffLevel, readonly OrvletEngineModel[]>,
    [models],
  );
  const readySelection = completeSelection ? (selection as QuantizationTradeoffSelection) : null;

  useEffect(() => {
    if (inventorySignatureRef.current === inventorySignature) return;
    inventorySignatureRef.current = inventorySignature;
    setResult(null);
    setError(null);
  }, [inventorySignature]);

  const choose = (level: QuantizationTradeoffLevel, modelId: string) => {
    setSelection((current) => ({ ...current, [level]: modelId }));
    setResult(null);
    setError(null);
  };

  const compare = async () => {
    if (!engineRunning || disabled || !readySelection || busy) return;
    const comparisonInventory = inventorySignatureRef.current;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const receipt = await onCompare(readySelection);
      if (comparisonInventory !== inventorySignatureRef.current) {
        setError("The model list changed during comparison. Refresh the list and compare again.");
        return;
      }
      if (!validQuantizationTradeoffRows(receipt.rows, readySelection, models)) {
        throw new Error("The Orvlet Engine returned an incomplete quantization comparison.");
      }
      setResult(receipt);
    } catch (cause) {
      setError(describe(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroupCard>
      <section
        className="space-y-3 px-4 py-3"
        aria-labelledby="quantization-tradeoff-title"
        data-testid="quantization-tradeoff-matrix"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div>
            <h3
              id="quantization-tradeoff-title"
              className="flex items-center gap-2 text-ui-base font-medium text-foreground"
            >
              <ScaleIcon className="size-4" aria-hidden="true" />
              Quantization trade-offs
            </h3>
            <p className="mt-1 text-ui-xs text-foreground-subtle">
              Compare measured memory, generation speed and perplexity for three installed chat
              artifacts of the same base model. Comparing loads each one in turn and leaves no
              model loaded.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || !engineRunning || !completeSelection || busy}
            onClick={() => void compare()}
            data-testid="quantization-tradeoff-compare"
          >
            {busy ? (
              <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : null}
            {busy ? "Measuring…" : "Compare selected models"}
          </Button>
        </div>

        {!engineRunning ? (
          <p
            className="text-ui-xs text-foreground-subtle"
            data-testid="quantization-tradeoff-engine-stopped"
          >
            Start the Orvlet Engine before comparing. This action does not start it.
          </p>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-3" data-testid="quantization-tradeoff-selections">
          {QUANTIZATION_TRADEOFF_LEVELS.map((level) => (
            <div
              key={level}
              className="flex min-w-0 flex-col gap-1 text-ui-xs font-medium text-foreground"
            >
              <span>{level} artifact</span>
              <Select
                value={selection[level] ?? ""}
                disabled={disabled || busy}
                onValueChange={(value) => choose(level, value)}
              >
                <SelectTrigger
                  aria-label={`${level} artifact`}
                  className="h-9 w-full min-w-0"
                  data-testid={`quantization-tradeoff-select-${level}`}
                >
                  <SelectValue placeholder="Select an installed model…" />
                </SelectTrigger>
                <SelectContent>
                  {options[level].map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      {`${model.id} · ${model.format.toUpperCase()} · ${formatBytes(model.sizeBytes)}`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {options[level].length === 0 ? (
                <span className="font-normal text-foreground-subtle">
                  No installed chat model has this quantization.
                </span>
              ) : null}
            </div>
          ))}
        </div>

        {error ? (
          <p
            role="alert"
            className="text-ui-sm text-destructive"
            data-testid="quantization-tradeoff-error"
          >
            {error}
          </p>
        ) : null}

        {measurements ? (
          <div className="overflow-x-auto" data-testid="quantization-tradeoff-results">
            <table className="w-full min-w-[52rem] border-collapse text-left text-ui-sm">
              <caption className="sr-only">
                Measured quantization trade-offs for the selected models
              </caption>
              <thead>
                <tr className="border-y border-border text-ui-xs text-foreground-subtle">
                  <th scope="col" className="px-2 py-2 font-medium">
                    Quantization / model
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">
                    Memory
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">
                    Generation
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">
                    Perplexity
                  </th>
                </tr>
              </thead>
              <tbody>
                {QUANTIZATION_TRADEOFF_LEVELS.map((level) => {
                  const row = measurements.find(
                    (measurement) => measurement.quantization === level,
                  )!;
                  return (
                    <tr
                      key={row.modelId}
                      className="border-b border-border align-top"
                      data-testid={`quantization-tradeoff-row-${level}`}
                    >
                      <th scope="row" className="px-2 py-2 font-medium text-foreground">
                        <span className="block">{level}</span>
                        <span
                          className="block max-w-64 truncate font-mono text-ui-xs font-normal text-foreground-subtle"
                          title={row.modelId}
                        >
                          {row.modelId}
                        </span>
                        <span
                          className="block max-w-64 truncate font-mono text-ui-xs font-normal text-foreground-subtle"
                          title={row.artifactSHA256 ?? undefined}
                        >
                          {row.artifactSHA256
                            ? `SHA-256 ${row.artifactSHA256.slice(0, 12)}…`
                            : "SHA-256 not computed (folder artifact)"}
                        </span>
                      </th>
                      <td className="px-2 py-2 text-foreground">
                        <span className="block">Weights {formatBytes(row.weightsBytes)}</span>
                        <span
                          className="block text-ui-xs text-foreground-subtle"
                          title={sourceLabel(row.runtimeMemorySource)}
                        >
                          {sourceLabel(row.runtimeMemorySource)}:{" "}
                          {formatBytes(row.runtimeMemoryBytes)}
                          {row.runtimeMemoryBaselineBytes != null
                            ? ` (${formatBytes(row.runtimeMemoryBaselineBytes)} before load)`
                            : ""}
                        </span>
                        <span className="block text-ui-xs text-foreground-subtle">
                          {`Loaded with a ${row.contextTokens.toLocaleString("en-US")}-token context`}
                        </span>
                      </td>
                      <td className="px-2 py-2 font-mono text-foreground">
                        {row.medianGenerationTokensPerSecond != null ? (
                          `${row.medianGenerationTokensPerSecond.toFixed(1)} tok/s`
                        ) : (
                          <span className="font-sans text-foreground-subtle">
                            Not measured: no run timed two or more tokens
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-2 font-mono text-foreground">
                        <span className="block">{row.perplexity.toFixed(3)}</span>
                        <span className="block font-sans text-ui-xs text-foreground-subtle">
                          {row.corpusRevision} · {row.scoredTokens.toLocaleString("en-US")} scored
                          tokens
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="mt-2 text-ui-xs text-foreground-subtle">
              Measurements come from the local Engine; weight size and runtime memory are shown
              separately.
            </p>
            {result ? (
              <p
                className="mt-1 text-ui-xs text-foreground-subtle"
                data-testid="quantization-tradeoff-revisions"
              >
                {`Engine ${result.version} · runtime ${result.runtimeRevision} · sample ${result.corpusRevision} · ` +
                  `${result.settings.runs} runs of ${result.settings.promptTokens} prompt and ` +
                  `${result.settings.maxTokens} output tokens at temperature ${result.settings.temperature} · ` +
                  `measured ${result.createdAt} on ${result.machine.chip}`}
                {result.receiptPath ? ` · receipt ${result.receiptPath}` : ""}
              </p>
            ) : null}
          </div>
        ) : null}
      </section>
    </SettingsGroupCard>
  );
}
