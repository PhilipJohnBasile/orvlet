/**
 * GGUF quantization calibrated on the project's own traces (specs/orvlet-engine-imatrix-quantization-row-2805.md, rows 2803
 * and 2805). The panel gathers agent transcripts the person chooses, measures each preset against the reference model with KL
 * divergence and a next-token task score, ranks the per-tensor bit choices from the trace matrix, and hands the calibration and
 * overrides to the ordinary `exportGguf` job. Every number shown comes from an engine run Main performed; nothing is estimated
 * except the ranking's byte budget, which the engine reports from its own base bytes.
 */
import { useMemo, useState } from "react";
import { FolderOpenIcon, Loader2Icon } from "lucide-react";
import {
  bestCalibrationRow,
  describeGgufCalibrationRow,
  ggufCalibrationPresetSchema,
  rankingOverrides,
  type GgufCalibrationPreset,
  type GgufCalibrationRanking,
  type GgufCalibrationReport,
  type GgufCalibrationSource,
  type GgufTensorTypeOverride,
  type GgufQuantization,
  type OrvletEngineModel,
  type TrainingStateView,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { formatBytes } from "./modelLibraryShared.js";
import { useAction } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

const PRESETS = ggufCalibrationPresetSchema.options;
const MEASURED_PRESETS: readonly GgufCalibrationPreset[] = ["Q4_K_M", "Q5_K_M", "Q6_K"];
const OVERRIDE_TYPES: readonly GgufTensorTypeOverride["type"][] = ["q8_0", "q6_k", "q5_k", "q4_k", "q3_k", "q2_k", "f16"];
const CALIBRATION_LABEL: Record<GgufCalibrationReport["rows"][number]["calibration"], string> = {
  none: "no matrix",
  generic: "generic text matrix",
  calibration: "chosen text matrix",
  traces: "project traces matrix",
  ranked: "project traces + ranked bits",
};

export function TrainGgufCalibration({
  models,
  state,
  call,
  workspacePath,
}: {
  models: readonly OrvletEngineModel[];
  state: TrainingStateView;
  call: TrainCall;
  workspacePath: string | null;
}) {
  const platform = usePlatform();
  // Any local GGUF chat model can be measured and re-quantized here, including an already quantized one: the engine
  // requantizes it and the measured KL shows what that costs.
  const candidates = useMemo(() => models.filter((item) => item.format === "gguf" && item.kind === "chat").sort((a, b) => a.id.localeCompare(b.id)), [models]);
  const [model, setModel] = useState("");
  const [name, setName] = useState("");
  const [quantization, setQuantization] = useState<Exclude<GgufQuantization, "F16">>("Q4_K_M");
  const [sourceKind, setSourceKind] = useState<GgufCalibrationSource["kind"]>("none");
  const [textPath, setTextPath] = useState("");
  const [tracePath, setTracePath] = useState("");
  const [traceNote, setTraceNote] = useState("");
  const [presets, setPresets] = useState<readonly GgufCalibrationPreset[]>(MEASURED_PRESETS);
  const [rank, setRank] = useState(true);
  const [budgetPercent, setBudgetPercent] = useState("5");
  const [report, setReport] = useState<GgufCalibrationReport | undefined>(undefined);
  const [overrides, setOverrides] = useState<readonly GgufTensorTypeOverride[]>([]);
  const { busy, error, note, run } = useAction();
  if (candidates.length === 0 || !state.engineAvailable) return null;

  const calibration: GgufCalibrationSource =
    sourceKind === "traces" && tracePath
      ? { kind: "traces", path: tracePath }
      : sourceKind === "text" && textPath
        ? { kind: "text", path: textPath }
        : { kind: "none" };

  const gather = () => run("gather", async () => {
    if (!workspacePath) throw new Error("Open a project first: its agent traces are the default calibration set.");
    const result = await call({ op: "gatherCalibrationTraces", workspacePath });
    if (!result.calibrationTraces) throw new Error(result.error ?? "No traces were gathered.");
    setTracePath(result.calibrationTraces.path);
    setSourceKind("traces");
    setTraceNote(
      `${result.calibrationTraces.conversations.toLocaleString("en-US")} conversations (${formatBytes(result.calibrationTraces.characters)}, ${result.calibrationTraces.heldOut} held out) from ${result.calibrationTraces.sources.map((source) => source.label).join(", ") || "the chosen folder"}.`,
    );
  });

  const gatherFolder = () => run("gather-folder", async () => {
    const directory = await platform.selectDirectory();
    if (!directory) return;
    if (!workspacePath) throw new Error("Open a project first.");
    const result = await call({ op: "gatherCalibrationTraces", workspacePath, sourceDirectory: directory });
    if (!result.calibrationTraces) throw new Error(result.error ?? "No traces were gathered.");
    setTracePath(result.calibrationTraces.path);
    setSourceKind("traces");
    setTraceNote(`${result.calibrationTraces.conversations.toLocaleString("en-US")} conversations (${formatBytes(result.calibrationTraces.characters)}, ${result.calibrationTraces.heldOut} held out).`);
  });

  const measure = () => run("measure", async () => {
    const response = await call({
      op: "measureGgufCalibration",
      model,
      calibration,
      presets: [...presets],
      rank,
      budgetPercent: Math.max(0, Math.min(50, Number(budgetPercent) || 0)),
    });
    if (!response.ggufCalibration) throw new Error(response.error ?? "The measurement returned no report.");
    setReport(response.ggufCalibration);
    if (response.ggufCalibration.rankings[0]) setOverrides(rankingOverrides(response.ggufCalibration.rankings[0]));
  });

  const quantize = () => run("quantize", async () => {
    const response = await call({
      op: "exportGguf",
      model,
      name: name.trim(),
      quantization,
      ...(calibration.kind !== "none" ? { calibration } : {}),
      ...(overrides.length > 0 ? { tensorTypes: [...overrides] } : {}),
    });
    if (!response.ok) throw new Error(response.error ?? "The export was refused.");
    return `Queued ${name.trim()}: ${quantization}${calibration.kind !== "none" ? " with the importance matrix" : ""}${overrides.length > 0 ? ` and ${overrides.length} per-tensor overrides` : ""}.`;
  });

  const updateOverride = (index: number, patch: Partial<GgufTensorTypeOverride>) =>
    setOverrides((current) => current.map((override, position) => (position === index ? { ...override, ...patch } : override)));

  return (
    <div className="space-y-3 border-t border-border px-4 py-3" data-testid="gguf-calibration">
      <div className="text-ui-sm text-foreground">Quantize a GGUF (importance matrix, per-tensor bits, measured size and KL)</div>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={model} onValueChange={setModel}>
          <SelectTrigger aria-label="GGUF calibration model" className="w-72">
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
        <Select value={quantization} onValueChange={(value) => setQuantization(value as Exclude<GgufQuantization, "F16">)}>
          <SelectTrigger aria-label="GGUF calibration quantization" className="w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PRESETS.map((value) => (
              <SelectItem key={value} value={value}>
                {value}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input value={name} aria-label="GGUF calibration output name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="gguf-calibration-quantize"
          disabled={busy !== null || !model || !name.trim()}
          onClick={() => void quantize()}
        >
          {busy === "quantize" ? <Loader2Icon className="size-4 animate-spin" /> : null} Quantize
        </Button>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <Select value={sourceKind} onValueChange={(value) => setSourceKind(value as GgufCalibrationSource["kind"])}>
          <SelectTrigger aria-label="Calibration set" className="w-64">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">No importance matrix</SelectItem>
            <SelectItem value="traces">This project's agent traces</SelectItem>
            <SelectItem value="text">A calibration text file</SelectItem>
          </SelectContent>
        </Select>
        {sourceKind === "text" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void run("choose", async () => {
              const path = await platform.selectFile();
              if (path) setTextPath(path);
            })}
          >
            <FolderOpenIcon className="size-4" /> Choose text file
          </Button>
        ) : null}
        {sourceKind === "traces" ? (
          <>
            <Button type="button" size="sm" variant="outline" data-testid="gguf-calibration-gather" disabled={busy !== null || !workspacePath} onClick={() => void gather()}>
              {busy === "gather" ? <Loader2Icon className="size-4 animate-spin" /> : null} Gather this project's traces
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void gatherFolder()}>
              Choose a transcript folder…
            </Button>
          </>
        ) : null}
      </div>
      {sourceKind === "text" && textPath ? <p className="text-ui-xs text-muted-foreground break-all">{textPath}</p> : null}
      {traceNote ? <p className="text-ui-xs text-muted-foreground" data-testid="gguf-calibration-traces">{traceNote}</p> : null}
      {sourceKind === "traces" && !workspacePath ? <p className="text-ui-xs text-destructive">Open a project first; its own agent traces are the calibration set.</p> : null}

      <div className="flex flex-wrap items-end gap-2">
        <span className="text-ui-xs text-muted-foreground">Presets to measure:</span>
        {PRESETS.map((preset) => (
          <label key={preset} className="flex items-center gap-1 text-ui-xs">
            <input
              type="checkbox"
              aria-label={`Measure ${preset}`}
              checked={presets.includes(preset)}
              onChange={(event) =>
                setPresets((current) => (event.target.checked ? [...current, preset] : current.filter((value) => value !== preset)))
              }
            />
            {preset}
          </label>
        ))}
        <label className="flex items-center gap-1 text-ui-xs">
          <input type="checkbox" aria-label="Rank per-tensor bits" checked={rank} disabled={sourceKind !== "traces"} onChange={(event) => setRank(event.target.checked)} />
          Rank per-tensor bits from the traces
        </label>
        <Input value={budgetPercent} aria-label="Ranked extra size percent" className="w-16" onChange={(event) => setBudgetPercent(event.target.value)} />
        <span className="text-ui-xs text-muted-foreground">% extra size</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="gguf-calibration-measure"
          disabled={busy !== null || !model || presets.length === 0 || calibration.kind === "none" || (calibration.kind === "traces" && !tracePath)}
          onClick={() => void measure()}
        >
          {busy === "measure" ? <Loader2Icon className="size-4 animate-spin" /> : null} Measure presets
        </Button>
      </div>

      {report ? (
        <div className="space-y-2" data-testid="gguf-calibration-report">
          <p className="text-ui-xs text-muted-foreground">
            {report.calibration.kind === "traces"
              ? `Measured on ${report.calibration.heldOut} held-out conversations (${report.calibration.conversations} calibrated, generic baseline ${(report.calibration.genericCharacters ?? 0).toLocaleString("en-US")} characters).`
              : `Measured on ${formatBytes(report.calibration.characters ?? 0)} held out from the matrix.`}{" "}
            Source {formatBytes(report.sourceBytes)}.
          </p>
          <table className="w-full text-ui-xs" aria-label="GGUF preset measurements">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="py-1 pr-3">Preset</th>
                <th className="py-1 pr-3">Calibration</th>
                <th className="py-1 pr-3">Size</th>
                <th className="py-1 pr-3">KL</th>
                <th className="py-1 pr-3">Task score</th>
                <th className="py-1 pr-3">Reference</th>
                <th className="py-1">Top-1 agreement</th>
              </tr>
            </thead>
            <tbody>
              {report.rows.map((row) => {
                const best = bestCalibrationRow(report.rows, row.preset);
                return (
                  <tr key={`${row.preset}-${row.calibration}`} data-testid={`gguf-preset-row-${row.preset}-${row.calibration}`} title={describeGgufCalibrationRow(row)}>
                    <td className="py-1 pr-3">{row.preset}</td>
                    <td className="py-1 pr-3">{CALIBRATION_LABEL[row.calibration]}</td>
                    <td className="py-1 pr-3">{formatBytes(row.bytes)}</td>
                    <td className="py-1 pr-3">{row.kl.toFixed(4)}</td>
                    <td className="py-1 pr-3">
                      {(row.taskScore * 100).toFixed(1)}%{best === row ? <Badge className="ml-1">best</Badge> : null}
                    </td>
                    <td className="py-1 pr-3">{(row.referenceTaskScore * 100).toFixed(1)}%</td>
                    <td className="py-1">{(row.top1Agreement * 100).toFixed(1)}%</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {report.rankings.map((ranking) => (
            <RankingTable key={ranking.baseType} ranking={ranking} />
          ))}
        </div>
      ) : null}

      {overrides.length > 0 ? (
        <div className="space-y-2" data-testid="gguf-calibration-overrides">
          <div className="flex items-center gap-2 text-ui-xs text-muted-foreground">
            {overrides.length} per-tensor overrides go to the export.{" "}
            <Button type="button" size="sm" variant="ghost" onClick={() => setOverrides([])}>
              Clear
            </Button>
          </div>
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {overrides.slice(0, 24).map((override, index) => (
              <div key={`${override.pattern}-${index}`} className="flex items-center gap-2 text-ui-xs">
                <code className="truncate">{override.pattern}</code>
                <Select value={override.type} onValueChange={(value) => updateOverride(index, { type: value as GgufTensorTypeOverride["type"] })}>
                  <SelectTrigger aria-label={`Override type ${index}`} className="w-24">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {OVERRIDE_TYPES.map((type) => (
                      <SelectItem key={type} value={type}>
                        {type}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {note ? <p className="text-ui-xs text-muted-foreground">{note}</p> : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function RankingTable({ ranking }: { ranking: GgufCalibrationRanking }) {
  const top = ranking.tensors.filter((tensor) => tensor.rank <= 8);
  return (
    <div className="space-y-1" data-testid="gguf-calibration-ranking">
      <p className="text-ui-xs text-muted-foreground">
        {ranking.selectedCount} of {ranking.tensors.length} tensors promoted {ranking.baseType} → {ranking.upgradeType} within {ranking.budgetPercent}% extra bytes
        ({formatBytes(ranking.selectedBytes)} of a {formatBytes(ranking.baseBytes)} base quantization). Ranked by importance-weighted error removed per extra byte on the project's traces.
      </p>
      <table className="w-full text-ui-xs" aria-label="Per-tensor bit ranking">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="py-1 pr-3">#</th>
            <th className="py-1 pr-3">Tensor</th>
            <th className="py-1 pr-3">Type</th>
            <th className="py-1 pr-3">Error {ranking.baseType} → {ranking.upgradeType}</th>
            <th className="py-1">Gain per byte</th>
          </tr>
        </thead>
        <tbody>
          {top.map((tensor) => (
            <tr key={tensor.name} data-testid={`gguf-rank-${tensor.rank}`}>
              <td className="py-1 pr-3">{tensor.rank}</td>
              <td className="py-1 pr-3 font-mono">{tensor.name}</td>
              <td className="py-1 pr-3">{tensor.type}</td>
              <td className="py-1 pr-3">
                {tensor.errorBase.toExponential(2)} → {tensor.errorUpgrade.toExponential(2)}
              </td>
              <td className="py-1">{tensor.gainPerByte.toExponential(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
