// Row 1616 completion slice (specs/model-lab-lifecycle-rows-1614-1616.md, "Dataset-owner input
// and saved artifacts"): a CSV registered in the dataset catalog trains through its service by
// download id (never a raw path), and a trained classical model saved through Main's lifecycle
// store reloads after a simulated restart predicting identically. Tiny synthetic fixtures only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseClassicalCsv,
  predictClassical,
  savedClassicalArtifactRecordSchema,
  trainClassicalModel,
  trainingRequestSchema,
  type SavedClassicalArtifactRecord,
} from "../packages/shared/src/train-and-export/index.ts";
import { DatasetCatalogServiceV153Row1418 } from "../packages/desktop/src/main/training/datasetCatalogV153Row1418.ts";
import { ModelLabLifecycleStoreRows1614_1615 } from "../packages/desktop/src/main/training/modelLabLifecycleStoreRows1614-1615.ts";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function regressionCsv(): string {
  const lines = ["a,b,y"];
  for (let i = 0; i < 40; i += 1) {
    const a = i % 7;
    lines.push(`${a},${i},${2 * a + 3 * i + 1}`);
  }
  return lines.join("\n");
}

function classificationCsv(): string {
  const lines = ["x,y,label"];
  for (let i = 0; i < 40; i += 1) {
    const cls = i % 2;
    lines.push(`${cls * 4 + (i % 5) * 0.1 + i * 0.001},${cls * 3 - (i % 3) * 0.1},${cls === 1 ? "yes" : "no"}`);
  }
  return lines.join("\n");
}

/** Seed one completed download in the catalog's own storage layout (its index + app-owned file). */
async function seedCatalog(csv: string, filePath = "data/train.csv"): Promise<{ root: string; downloadId: string; file: string }> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-classical-catalog-"));
  const provider = "huggingface" as const;
  const repoId = "owner/data";
  const revision = "a".repeat(40);
  const downloadId = sha256(JSON.stringify([provider, repoId, revision, filePath]));
  const downloadsRoot = join(root, "downloads");
  const file = join(downloadsRoot, downloadId, filePath.split("/").at(-1)!);
  await mkdir(join(downloadsRoot, downloadId), { recursive: true, mode: 0o700 });
  await writeFile(file, csv, "utf8");
  const record = {
    id: downloadId, provider, repoId, revision, config: "default", split: "train", filePath,
    receivedBytes: Buffer.byteLength(csv), sha256: sha256(csv), status: "completed" as const,
    localPath: file, updatedAt: 1_700_000_000_000,
  };
  await writeFile(join(downloadsRoot, "downloads.json"), JSON.stringify([record]), "utf8");
  return { root, downloadId, file };
}

function catalogService(root: string): DatasetCatalogServiceV153Row1418 {
  return new DatasetCatalogServiceV153Row1418({
    root,
    createNetwork: async () => {
      throw new Error("reading a registered dataset must not use the network");
    },
  });
}

test("dataset-owner input: a registered catalog CSV trains by download id with held-out thresholds", async () => {
  const { root, downloadId } = await seedCatalog(regressionCsv());
  const loaded = await catalogService(root).readCompletedDatasetCsv(downloadId);
  assert.equal(loaded.sha256, sha256(regressionCsv()));
  const parsed = parseClassicalCsv(loaded.text, "y");
  assert.equal(parsed.status, "parsed");
  if (parsed.status !== "parsed") return;
  const trained = trainClassicalModel({ task: "regression", algorithm: "ridge-regression", dataset: parsed.dataset });
  assert.equal(trained.status, "trained");
  if (trained.status === "trained") assert.ok(trained.metrics.r2! > 0.95, `r2=${trained.metrics.r2}`);

  const classSeed = await seedCatalog(classificationCsv());
  const classLoaded = await catalogService(classSeed.root).readCompletedDatasetCsv(classSeed.downloadId);
  const classParsed = parseClassicalCsv(classLoaded.text, "label");
  assert.equal(classParsed.status, "parsed");
  if (classParsed.status !== "parsed") return;
  const classified = trainClassicalModel({ task: "classification", algorithm: "logistic-regression", dataset: classParsed.dataset });
  assert.equal(classified.status, "trained");
  if (classified.status === "trained") assert.ok(classified.metrics.accuracy! >= 0.9, `accuracy=${classified.metrics.accuracy}`);
});

test("dataset-owner input: unknown id, tampered file and non-CSV registrations are refused", async () => {
  const { root, downloadId, file } = await seedCatalog(regressionCsv());
  await assert.rejects(() => catalogService(root).readCompletedDatasetCsv("f".repeat(64)), /completed dataset download/);
  // Same length, different bytes: the registered SHA-256 no longer matches.
  const original = await readFile(file, "utf8");
  await writeFile(file, original.replace("0,0,1", "9,9,9"), "utf8");
  await assert.rejects(() => catalogService(root).readCompletedDatasetCsv(downloadId), /changed or is missing/);

  const jsonSeed = await seedCatalog('{"text":"hello"}\n', "data/train.jsonl");
  await assert.rejects(() => catalogService(jsonSeed.root).readCompletedDatasetCsv(jsonSeed.downloadId), /\.csv/);
});

test("saved artifacts: train -> save -> restart -> load predicts identically on held-out rows", async () => {
  const { root, downloadId } = await seedCatalog(classificationCsv());
  const loaded = await catalogService(root).readCompletedDatasetCsv(downloadId);
  const parsed = parseClassicalCsv(loaded.text, "label");
  assert.equal(parsed.status, "parsed");
  if (parsed.status !== "parsed") return;
  const trained = trainClassicalModel({ task: "classification", algorithm: "logistic-regression", dataset: parsed.dataset });
  assert.equal(trained.status, "trained");
  if (trained.status !== "trained") return;

  const heldOut: readonly (readonly number[])[] = [[4.1, 3.0], [0.05, -0.1], [4.4, 2.7], [0.2, 0.0]];
  const before = heldOut.map((row) => predictClassical(trained.artifact, row));
  assert.deepEqual(before, [1, 0, 1, 0]);

  const record: SavedClassicalArtifactRecord = {
    format: "orvlet.saved-classical-model", version: 1,
    id: "00000000-0000-4000-8000-0000000000c1", name: "catalog classifier", savedAt: 1_700_000_000_000,
    artifact: trained.artifact, metrics: trained.metrics, modelCard: trained.modelCard,
    source: { kind: "dataset-catalog", downloadId, datasetSHA256: loaded.sha256, label: "owner/data · data/train.csv" },
  };
  assert.deepEqual(savedClassicalArtifactRecordSchema.parse(record), record);
  assert.equal(trainingRequestSchema.safeParse({ op: "saveClassicalArtifact", record }).success, true);

  const storeRoot = await mkdtemp(join(tmpdir(), "orvlet-classical-store-"));
  const first = new ModelLabLifecycleStoreRows1614_1615(storeRoot);
  await first.saveClassicalArtifact(record);
  await assert.rejects(() => first.saveClassicalArtifact(record), /already saved/);

  // Simulated restart: a fresh store instance over the same directory.
  const restarted = new ModelLabLifecycleStoreRows1614_1615(storeRoot);
  const view = await restarted.view();
  assert.equal(view.classicalArtifacts.length, 1);
  assert.deepEqual(view.classicalArtifacts[0], record);
  const after = heldOut.map((row) => predictClassical(view.classicalArtifacts[0]!.artifact, row));
  assert.deepEqual(after, before);

  await restarted.removeClassicalArtifact(record.id);
  await assert.rejects(() => restarted.removeClassicalArtifact(record.id), /No saved classical model/);
  const afterRestart = await new ModelLabLifecycleStoreRows1614_1615(storeRoot).view();
  assert.equal(afterRestart.classicalArtifacts.length, 0);
  // Removing an artifact never touches the other lifecycle record kinds.
  assert.deepEqual(afterRestart.stageRecords, []);
});

test("saved artifacts: indexes written before this slice load with an empty artifact list", async () => {
  const storeRoot = await mkdtemp(join(tmpdir(), "orvlet-classical-legacy-"));
  await writeFile(join(storeRoot, "index.json"), JSON.stringify({ stageRecords: [], driftDecisions: [] }), "utf8");
  const view = await new ModelLabLifecycleStoreRows1614_1615(storeRoot).view();
  assert.deepEqual(view.classicalArtifacts, []);
  assert.deepEqual(view.evaluationRecords, []);
});

test("protocol: dataset reads take a download id only, and refused inputs stay refused", async () => {
  assert.equal(trainingRequestSchema.safeParse({ op: "loadClassicalDatasetCsv", downloadId: "a".repeat(64) }).success, true);
  // A raw path paste is never an accepted way to name training data for the studio.
  assert.equal(trainingRequestSchema.safeParse({ op: "loadClassicalDatasetCsv", path: "/tmp/data.csv" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "loadClassicalDatasetCsv", downloadId: "not-an-id" }).success, false);

  // A registered CSV with a non-finite cell parses refused; a leaky/unsupported train stays refused.
  const nanSeed = await seedCatalog("a,b,y\n1,NaN,3\n2,4,11\n");
  const nanLoaded = await catalogService(nanSeed.root).readCompletedDatasetCsv(nanSeed.downloadId);
  assert.equal(parseClassicalCsv(nanLoaded.text, "y").status, "refused");

  const rows = Array.from({ length: 12 }, (_, i) => [i, i * 2]);
  const targets = rows.map((row) => row[0]! + row[1]!);
  assert.equal(
    trainClassicalModel({ task: "regression", algorithm: "ridge-regression", dataset: { featureNames: ["a", "y"], targetName: "y", rows, targets } }).status,
    "refused",
  );
  assert.equal(
    trainClassicalModel({ task: "classification", algorithm: "ridge-regression", dataset: { featureNames: ["a", "b"], targetName: "y", rows, targets } }).status,
    "refused",
  );
});
