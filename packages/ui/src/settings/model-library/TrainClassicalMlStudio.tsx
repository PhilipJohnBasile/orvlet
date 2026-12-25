/**
 * Train → Classical ML studio (specs/model-lab-lifecycle-rows-1614-1616.md,
 * row 1616): classification, regression and forecasting trained in this
 * window on pasted CSV rows, or on a CSV registered in the dataset catalog
 * and read by Main under its download id (never a pasted path). No Python
 * and no network in training. A trained model can be saved through Main's
 * lifecycle store and reloaded after a restart, or exported as files the
 * user chooses. The bundled example is generated locally and labelled
 * synthetic.
 */
import { useMemo, useState } from "react";
import {
  CLASSICAL_SUPPORTED_ALGORITHMS,
  parseClassicalCsv,
  predictClassical,
  trainClassicalModel,
  type ClassicalAlgorithm,
  type ClassicalExport,
  type ClassicalTask,
  type DatasetCatalogDownload,
  type SavedClassicalArtifactRecord,
  type TrainingStateView,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { TrainCall } from "./trainCall.js";
import { useAction } from "./trainShared.js";

/** Deterministic tiny example (y = 2a + 3b + 1), generated locally; labelled synthetic in the UI. */
function syntheticExampleCsv(): string {
  const lines = ["a,b,y"];
  for (let i = 0; i < 40; i += 1) {
    const a = i % 7;
    const b = i;
    lines.push(`${a},${b},${2 * a + 3 * b + 1}`);
  }
  return lines.join("\n");
}

interface StudioResult {
  readonly artifact: ClassicalExport;
  readonly metrics: Readonly<Record<string, number>>;
  readonly modelCard: string;
}

type DatasetSource = Extract<SavedClassicalArtifactRecord["source"], { kind: "dataset-catalog" }>;

export function TrainClassicalMlStudio({ state, call }: { state: TrainingStateView; call: TrainCall }) {
  const platform = usePlatform();
  const { busy, error, note, run } = useAction();
  const [csv, setCsv] = useState("");
  const [downloads, setDownloads] = useState<readonly DatasetCatalogDownload[] | null>(null);
  const [downloadId, setDownloadId] = useState("");
  const [datasetSource, setDatasetSource] = useState<DatasetSource | null>(null);
  const [saveName, setSaveName] = useState("");
  const savedArtifacts = state.lifecycle?.classicalArtifacts ?? [];
  const [targetName, setTargetName] = useState("y");
  const [task, setTask] = useState<ClassicalTask>("regression");
  const [seedText, setSeedText] = useState("42");
  const [lagsText, setLagsText] = useState("3");
  const [seasonText, setSeasonText] = useState("3");
  const [result, setResult] = useState<StudioResult | null>(null);
  const [predictText, setPredictText] = useState("");
  const [prediction, setPrediction] = useState<string | null>(null);

  const algorithm: ClassicalAlgorithm = CLASSICAL_SUPPORTED_ALGORITHMS[task][0]!;
  const columns = useMemo(() => {
    const header = csv.split(/\r?\n/u).find((line) => line.trim().length > 0);
    return header ? header.split(",").map((cell) => cell.trim()).filter((cell) => cell.length > 0) : [];
  }, [csv]);

  const train = () =>
    run("train-classical", async () => {
      const parsed = parseClassicalCsv(csv, targetName.trim());
      if (parsed.status === "refused") throw new Error(parsed.reason);
      const seed = Number(seedText);
      if (!Number.isInteger(seed) || seed < 0) throw new Error("Seed must be a non-negative integer.");
      const trained = trainClassicalModel({
        task,
        algorithm,
        dataset: parsed.dataset,
        seed,
        ...(task === "forecasting" ? { lags: Number(lagsText), seasonLength: Number(seasonText) } : {}),
      });
      if (trained.status === "refused") throw new Error(trained.reason);
      setResult(trained);
      setPrediction(null);
      return `Trained ${trained.artifact.algorithm} on ${datasetSource ? datasetSource.label : "the pasted rows"}. Metrics below are for the reloaded export artifact.`;
    });

  const listDownloads = () =>
    run("list-classical-datasets", async () => {
      const result = await call({ op: "listDatasetDownloads" });
      if (result.datasetCatalogResult?.op !== "listDatasetDownloads") throw new Error("The dataset catalog did not answer.");
      const completed = result.datasetCatalogResult.downloads.filter(
        (download) => download.status === "completed" && download.filePath.toLowerCase().endsWith(".csv"),
      );
      setDownloads(completed);
      if (completed.length === 0) return "No completed .csv downloads are registered in the dataset catalog yet.";
    });

  const loadDatasetCsv = () =>
    run("load-classical-dataset", async () => {
      if (!downloadId) throw new Error("Choose a registered dataset first.");
      const result = await call({ op: "loadClassicalDatasetCsv", downloadId });
      if (!result.classicalDatasetCsv) throw new Error("Main did not return the registered dataset.");
      setCsv(result.classicalDatasetCsv.csv);
      setDatasetSource({
        kind: "dataset-catalog",
        downloadId: result.classicalDatasetCsv.downloadId,
        datasetSHA256: result.classicalDatasetCsv.datasetSHA256,
        label: result.classicalDatasetCsv.label,
      });
      setResult(null);
      return `Loaded ${result.classicalDatasetCsv.label} from the dataset catalog (SHA-256 verified by Main). Choose the target column, then train.`;
    });

  const saveArtifact = () =>
    run("save-classical", async () => {
      if (!result) return;
      const name = saveName.trim();
      if (!name) throw new Error("Name the model before saving it.");
      await call({
        op: "saveClassicalArtifact",
        record: {
          format: "orvlet.saved-classical-model",
          version: 1,
          id: crypto.randomUUID(),
          name,
          savedAt: Date.now(),
          artifact: result.artifact,
          metrics: { ...result.metrics },
          modelCard: result.modelCard,
          source: datasetSource ?? { kind: "pasted-csv" },
        },
      });
      return `Saved “${name}” in Orvlet. It reloads from Main's store after a restart.`;
    });

  const loadSaved = (record: SavedClassicalArtifactRecord) => {
    setResult({ artifact: record.artifact, metrics: record.metrics, modelCard: record.modelCard });
    setDatasetSource(record.source.kind === "dataset-catalog" ? record.source : null);
    setPrediction(null);
  };

  const removeSaved = (record: SavedClassicalArtifactRecord) =>
    run(`remove-classical-${record.id}`, async () => {
      await call({ op: "removeClassicalArtifact", id: record.id });
      return `Removed the saved model “${record.name}”.`;
    });

  const predict = () =>
    run("predict-classical", async () => {
      if (!result) return;
      const features = predictText.split(/[,\s]+/u).filter((token) => token.length > 0).map(Number);
      const value = predictClassical(result.artifact, features);
      if (value === null) {
        throw new Error(`Prediction needs ${result.artifact.featureNames.length} finite numbers (${result.artifact.featureNames.join(", ")}).`);
      }
      setPrediction(
        result.artifact.task === "classification"
          ? `Predicted class: ${result.artifact.classLabels?.[value] ?? value}`
          : `Prediction: ${value.toFixed(4)}`,
      );
    });

  const exportFile = (label: string, suggestedName: string, content: string) =>
    run(label, async () => {
      if (!platform.saveFile) throw new Error("Saving files is unavailable on this platform.");
      const data = new TextEncoder().encode(content);
      const saved = await platform.saveFile({ data: data.buffer as ArrayBuffer, suggestedName });
      if (!saved.success && !saved.canceled) throw new Error(saved.error || "The file could not be saved.");
    });

  return (
    <div className="space-y-2" data-testid="train-classical">
      <div className="text-ui-sm font-medium text-foreground">Classical ML studio</div>
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3">
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Classification (logistic regression), regression (ridge) and forecasting (lag-feature ridge with a
            seasonal-naive baseline), trained in this window on numeric CSV you paste or on a .csv registered in
            the dataset catalog (Main reads it by its download id and verifies its SHA-256; you never paste a
            file path). No Python and no network in training. Save the trained model in Orvlet to reload it
            after a restart, or export the artifact and model card below. Non-numeric features and missing
            cells are refused, never coerced; preprocessing is fit on the training split only and forecasting
            splits are time-ordered.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} data-testid="train-classical-list-datasets" onClick={() => void listDownloads()}>
              List registered datasets
            </Button>
            {downloads && downloads.length > 0 ? (
              <>
                <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
                  Registered dataset (.csv)
                  <Select value={downloadId} onValueChange={setDownloadId}>
                    <SelectTrigger aria-label="Registered dataset" className="w-72">
                      <SelectValue placeholder="Choose a dataset" />
                    </SelectTrigger>
                    <SelectContent>
                      {downloads.map((download) => (
                        <SelectItem key={download.id} value={download.id}>
                          {download.repoId} · {download.filePath}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <Button type="button" size="sm" variant="outline" disabled={busy !== null || !downloadId} data-testid="train-classical-load-dataset" onClick={() => void loadDatasetCsv()}>
                  Load CSV from dataset
                </Button>
              </>
            ) : null}
            {datasetSource ? <Badge variant="outline">{datasetSource.label}</Badge> : null}
          </div>
          <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
            CSV (header row first; the last step needs at least 8 data rows)
            <Textarea value={csv} aria-label="Classical ML CSV" rows={6} placeholder={"a,b,y\n0,0,1\n1,2,9\n…"} data-testid="train-classical-csv" onChange={(event) => { setCsv(event.target.value); setDatasetSource(null); }} />
          </label>
          <div className="flex flex-wrap items-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="train-classical-example"
              onClick={() => {
                setCsv(syntheticExampleCsv());
                setDatasetSource(null);
                setTargetName("y");
                setTask("regression");
              }}
            >
              Load tiny synthetic example
            </Button>
            {columns.length ? (
              <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
                Target column
                <Select value={columns.includes(targetName) ? targetName : ""} onValueChange={setTargetName}>
                  <SelectTrigger aria-label="Target column" className="w-40">
                    <SelectValue placeholder="Choose target" />
                  </SelectTrigger>
                  <SelectContent>
                    {columns.map((column) => (
                      <SelectItem key={column} value={column}>{column}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            ) : (
              <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
                Target column
                <Input value={targetName} aria-label="Target column" className="w-40" onChange={(event) => setTargetName(event.target.value)} />
              </label>
            )}
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Task
              <Select value={task} onValueChange={(value) => setTask(value as ClassicalTask)}>
                <SelectTrigger aria-label="Classical task" className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="classification">Classification</SelectItem>
                  <SelectItem value="regression">Regression</SelectItem>
                  <SelectItem value="forecasting">Forecasting</SelectItem>
                </SelectContent>
              </Select>
            </label>
            <Badge variant="outline">{algorithm}</Badge>
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Seed
              <Input value={seedText} aria-label="Seed" className="w-24" onChange={(event) => setSeedText(event.target.value)} />
            </label>
            {task === "forecasting" ? (
              <>
                <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
                  Lags
                  <Input value={lagsText} aria-label="Lags" className="w-20" onChange={(event) => setLagsText(event.target.value)} />
                </label>
                <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
                  Season length
                  <Input value={seasonText} aria-label="Season length" className="w-24" onChange={(event) => setSeasonText(event.target.value)} />
                </label>
              </>
            ) : null}
            <Button type="button" size="sm" variant="outline" disabled={busy !== null || csv.trim().length === 0} data-testid="train-classical-train" onClick={() => void train()}>
              Train locally
            </Button>
          </div>
          {task === "forecasting" ? (
            <p className="text-ui-xs text-foreground-subtle">
              Forecasting treats the target column as the time-ordered series (rows in time order); lag features are
              built from it and the held-out tail is also scored against a seasonal-naive baseline.
            </p>
          ) : null}
          {result ? (
            <div className="space-y-2 rounded-lg border border-border p-3" data-testid="train-classical-result">
              <p className="text-ui-sm text-foreground-subtle" data-testid="train-classical-metrics">
                Held-out metrics: {Object.entries(result.metrics).map(([key, value]) => `${key} ${value.toFixed(4)}`).join(" · ")}
              </p>
              <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-ui-xs text-foreground-subtle" data-testid="train-classical-card">
                {result.modelCard}
              </pre>
              <div className="flex flex-wrap items-end gap-2">
                <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
                  Predict one row ({result.artifact.featureNames.join(", ")})
                  <Input value={predictText} aria-label="Prediction features" className="w-56" data-testid="train-classical-predict-input" onChange={(event) => setPredictText(event.target.value)} />
                </label>
                <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-classical-predict" onClick={() => void predict()}>
                  Predict
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy !== null || !platform.saveFile} data-testid="train-classical-export" onClick={() => void exportFile("export-classical", "classical-model.json", `${JSON.stringify(result.artifact, null, 2)}\n`)}>
                  Export model JSON
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy !== null || !platform.saveFile} onClick={() => void exportFile("export-card", "classical-model-card.md", `${result.modelCard}\n`)}>
                  Export model card
                </Button>
                <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
                  Save in Orvlet as
                  <Input value={saveName} aria-label="Saved model name" className="w-48" data-testid="train-classical-save-name" onChange={(event) => setSaveName(event.target.value)} />
                </label>
                <Button type="button" size="sm" variant="outline" disabled={busy !== null || saveName.trim().length === 0} data-testid="train-classical-save" onClick={() => void saveArtifact()}>
                  Save model
                </Button>
              </div>
              {prediction ? (
                <p className="text-ui-sm text-foreground-subtle" data-testid="train-classical-prediction">{prediction}</p>
              ) : null}
            </div>
          ) : null}
          {savedArtifacts.length > 0 ? (
            <div className="space-y-2" data-testid="train-classical-saved">
              <p className="text-ui-xs font-medium text-foreground-subtle">Saved classical models (kept by Main across restarts)</p>
              {savedArtifacts.map((record) => (
                <div key={record.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2">
                  <span className="text-ui-sm text-foreground">{record.name}</span>
                  <Badge variant="outline">{record.artifact.algorithm}</Badge>
                  <span className="text-ui-xs text-foreground-subtle">
                    {record.source.kind === "dataset-catalog" ? record.source.label : "Pasted CSV"} ·{" "}
                    {Object.entries(record.metrics).map(([key, value]) => `${key} ${value.toFixed(4)}`).join(" · ")}
                  </span>
                  <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid={`train-classical-load-${record.id}`} onClick={() => loadSaved(record)}>
                    Load
                  </Button>
                  <Button type="button" size="sm" variant="ghost" disabled={busy !== null} data-testid={`train-classical-remove-${record.id}`} onClick={() => void removeSaved(record)}>
                    Remove
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
          {note ? <p className="text-ui-sm text-foreground-subtle">{note}</p> : null}
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      </SettingsGroupCard>
    </div>
  );
}
