// Row 1616 final gate (specs/model-lab-lifecycle-rows-1614-1616.md, "Dataset-owner input and
// saved artifacts"): executed UI suite for TrainClassicalMlStudio. The studio reaches Main only
// through the Train channel (`TrainCall`); this suite fakes that boundary exactly as TrainTab
// wires it (a result carrying `state` replaces the view, a failed result throws its message),
// while CSV parsing, training and prediction run for real in-process via @orvlet/shared.
// Run from packages/ui:
//   node --import tsx --experimental-test-module-mocks --test test/trainClassicalMlStudio.row1616.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  parseClassicalCsv,
  predictClassical,
  savedClassicalArtifactRecordSchema,
  trainClassicalModel,
  trainingRequestSchema,
  type DatasetCatalogDownload,
  type IPlatformService,
  type SavedClassicalArtifactRecord,
  type TrainingRequest,
  type TrainingResult,
  type TrainingStateView,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainClassicalMlStudio } from "../src/settings/model-library/TrainClassicalMlStudio.js";
import type { TrainCall } from "../src/settings/model-library/TrainTab.js";

// Radix Select needs pointer-capture and scroll stubs under jsdom (neighboring suites do the same).
Object.defineProperties(testDom.window.HTMLElement.prototype, {
  hasPointerCapture: { configurable: true, value: () => false },
  setPointerCapture: { configurable: true, value: () => {} },
  releasePointerCapture: { configurable: true, value: () => {} },
  scrollIntoView: { configurable: true, value: () => {} },
});

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Deterministic regression fixture (y = 2a + 3b + 1); b is unique so no row can duplicate. */
function regressionCsv(): string {
  const lines = ["a,b,y"];
  for (let i = 0; i < 40; i += 1) {
    const a = i % 7;
    lines.push(`${a},${i},${2 * a + 3 * i + 1}`);
  }
  return lines.join("\n");
}

const CATALOG_CSV = regressionCsv();
const CATALOG_SHA256 = sha256(CATALOG_CSV);
const CATALOG_LABEL = "owner/data · data/train.csv";
const COMPLETED_ID = "1".repeat(64);
const COMPLETED_LOCAL_PATH = "/data/training/dataset-catalog/downloads/fixture/train.csv";
const REVISION = "a".repeat(40);

function download(overrides: Partial<DatasetCatalogDownload>): DatasetCatalogDownload {
  return {
    id: COMPLETED_ID,
    provider: "huggingface",
    repoId: "owner/data",
    revision: REVISION,
    config: "default",
    split: "train",
    filePath: "data/train.csv",
    receivedBytes: 128,
    sha256: CATALOG_SHA256,
    status: "completed",
    localPath: COMPLETED_LOCAL_PATH,
    updatedAt: 1,
    ...overrides,
  };
}

const DOWNLOADS: readonly DatasetCatalogDownload[] = [
  download({}),
  download({ id: "2".repeat(64), filePath: "data/TRAIN.CSV" }),
  download({ id: "3".repeat(64), filePath: "data/paused.csv", status: "paused", localPath: undefined }),
  download({ id: "4".repeat(64), filePath: "data/failed.csv", status: "failed", localPath: undefined }),
  download({ id: "5".repeat(64), filePath: "data/train.jsonl" }),
];

// Independent oracle: the real in-process trainer over the same rows, target and seed the
// studio defaults to (regression / ridge-regression / seed 42). The DOM must render exactly this.
const parsedFixture = parseClassicalCsv(CATALOG_CSV, "y");
assert.equal(parsedFixture.status, "parsed", "fixture CSV must parse");
const oracle = trainClassicalModel({
  task: "regression",
  algorithm: "ridge-regression",
  dataset: parsedFixture.status === "parsed" ? parsedFixture.dataset : { featureNames: [], targetName: "y", rows: [], targets: [] },
  seed: 42,
});
assert.equal(oracle.status, "trained", "fixture CSV must train");
const EXPECTED_METRICS_TEXT =
  oracle.status === "trained"
    ? `Held-out metrics: ${Object.entries(oracle.metrics).map(([key, value]) => `${key} ${value.toFixed(4)}`).join(" · ")}`
    : "";
const PREDICT_FEATURES = [1, 2] as const;
const EXPECTED_PREDICTION =
  oracle.status === "trained" ? `Prediction: ${predictClassical(oracle.artifact, PREDICT_FEATURES)?.toFixed(4)}` : "";

function makeState(classicalArtifacts: readonly SavedClassicalArtifactRecord[]): TrainingStateView {
  return {
    addon: { managed: false, managedPath: "/data/training/python" },
    jobs: [],
    adapters: [],
    converterAvailable: false,
    engineAvailable: false,
    modelsDirectory: "/models",
    lifecycle: { stageRecords: [], driftDecisions: [], evaluationRecords: [], classicalArtifacts },
  } as unknown as TrainingStateView;
}

interface SupervisorOptions {
  readonly downloads: readonly DatasetCatalogDownload[];
  readonly failLoadWith?: string;
  readonly failSaveWith?: string;
}

/** Fake Main at the Train channel boundary. Failures throw, as TrainTab's `call` does on `!ok`. */
function fakeSupervisor(options: SupervisorOptions) {
  const requests: TrainingRequest[] = [];
  let saved: SavedClassicalArtifactRecord[] = [];
  const handler = async (request: TrainingRequest): Promise<TrainingResult> => {
    requests.push(request);
    switch (request.op) {
      case "listDatasetDownloads":
        return { ok: true, datasetCatalogResult: { op: "listDatasetDownloads", downloads: [...options.downloads] } };
      case "loadClassicalDatasetCsv": {
        if (options.failLoadWith) throw new Error(options.failLoadWith);
        return {
          ok: true,
          classicalDatasetCsv: {
            downloadId: request.downloadId,
            datasetSHA256: CATALOG_SHA256,
            label: CATALOG_LABEL,
            csv: CATALOG_CSV,
          },
        };
      }
      case "saveClassicalArtifact": {
        if (options.failSaveWith) throw new Error(options.failSaveWith);
        saved = [...saved, request.record];
        return { ok: true, state: makeState(saved) };
      }
      case "removeClassicalArtifact": {
        saved = saved.filter((record) => record.id !== request.id);
        return { ok: true, state: makeState(saved) };
      }
      default:
        throw new Error(`Unexpected request ${request.op}`);
    }
  };
  return { requests, handler, saved: () => saved };
}

/** Mirrors TrainTab: state carried by a result replaces the view before the caller continues. */
function Harness({ handler }: { handler: (request: TrainingRequest) => Promise<TrainingResult> }) {
  const [state, setState] = useState<TrainingStateView>(() => makeState([]));
  const call: TrainCall = async (request) => {
    const result = await handler(request);
    if (result.state) setState(result.state);
    if (!result.ok) throw new Error(result.error ?? "The request failed.");
    return result;
  };
  return <TrainClassicalMlStudio state={state} call={call} />;
}

async function renderStudio(handler: (request: TrainingRequest) => Promise<TrainingResult>): Promise<Root> {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const platform = {} as IPlatformService;
  await act(async () =>
    root.render(
      <PlatformProvider platform={platform}>
        <Harness handler={handler} />
      </PlatformProvider>,
    ),
  );
  return root;
}

const byTestId = <T extends Element = HTMLElement>(id: string) =>
  testDom.window.document.querySelector<T & Element>(`[data-testid="${id}"]`);
const alertText = () => testDom.window.document.querySelector('[role="alert"]')?.textContent ?? null;

async function flush() {
  await act(async () => new Promise((resolve) => setTimeout(resolve, 15)));
}

async function clickTestId(id: string) {
  const element = byTestId<HTMLElement>(id);
  assert.ok(element, `${id} exists`);
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

async function setFieldValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    element instanceof testDom.window.HTMLTextAreaElement
      ? testDom.window.HTMLTextAreaElement.prototype
      : testDom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

/** Open the registered-dataset Select and return its rendered option labels. */
async function openDatasetOptions(): Promise<string[]> {
  const trigger = testDom.window.document.querySelector<HTMLButtonElement>('[aria-label="Registered dataset"]');
  assert.ok(trigger, "registered dataset picker exists");
  await act(async () => {
    trigger.dispatchEvent(new testDom.window.MouseEvent("pointerdown", { button: 0, bubbles: true }));
    trigger.click();
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
  return [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].map(
    (option) => option.textContent?.trim() ?? "",
  );
}

async function chooseDatasetOption(label: string) {
  const labels = await openDatasetOptions();
  assert.ok(labels.includes(label), `option "${label}" is offered (got: ${labels.join(" | ") || "none"})`);
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (candidate) => candidate.textContent?.trim() === label,
  )!;
  await act(async () => {
    option.click();
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

/** List, pick the completed CSV, load it and train; shared by the catalog-flow tests. */
async function trainFromCatalog() {
  await clickTestId("train-classical-list-datasets");
  await chooseDatasetOption(CATALOG_LABEL);
  await clickTestId("train-classical-load-dataset");
  await clickTestId("train-classical-train");
}

test("only completed .csv downloads are offered; paused, failed and non-CSV downloads are not", async () => {
  const supervisor = fakeSupervisor({ downloads: DOWNLOADS });
  const root = await renderStudio(supervisor.handler);
  try {
    assert.deepEqual(supervisor.requests, [], "mounting the studio must not query the catalog");
    await clickTestId("train-classical-list-datasets");
    assert.deepEqual(supervisor.requests, [{ op: "listDatasetDownloads" }]);
    const options = await openDatasetOptions();
    assert.deepEqual(options, ["owner/data · data/train.csv", "owner/data · data/TRAIN.CSV"]);
    assert.ok(!options.some((label) => label.includes("paused.csv")), "a paused download is not offered");
    assert.ok(!options.some((label) => label.includes("failed.csv")), "a failed download is not offered");
    assert.ok(!options.some((label) => label.includes("train.jsonl")), "a non-CSV download is not offered");
  } finally {
    await act(async () => root.unmount());
  }
});

test("with no completed .csv download the studio says so and offers no picker", async () => {
  const supervisor = fakeSupervisor({ downloads: DOWNLOADS.filter((entry) => entry.id !== COMPLETED_ID && entry.id !== "2".repeat(64)) });
  const root = await renderStudio(supervisor.handler);
  try {
    await clickTestId("train-classical-list-datasets");
    assert.equal(testDom.window.document.querySelector('[aria-label="Registered dataset"]'), null);
    assert.equal(byTestId("train-classical-load-dataset"), null);
    assert.match(
      byTestId("train-classical")?.textContent ?? "",
      /No completed \.csv downloads are registered in the dataset catalog yet\./u,
    );
    assert.equal(alertText(), null, "an empty catalog is a note, not an error");
  } finally {
    await act(async () => root.unmount());
  }
});

test("train from a picked catalog CSV sends the download id only and renders real held-out metrics", async () => {
  const supervisor = fakeSupervisor({ downloads: DOWNLOADS });
  const root = await renderStudio(supervisor.handler);
  try {
    await trainFromCatalog();
    const loadRequest = supervisor.requests.find((request) => request.op === "loadClassicalDatasetCsv");
    // The renderer names the registered download and nothing else: no path, no file name.
    assert.deepEqual(loadRequest, { op: "loadClassicalDatasetCsv", downloadId: COMPLETED_ID });
    assert.ok(!JSON.stringify(supervisor.requests).includes(COMPLETED_LOCAL_PATH), "no renderer-chosen path is sent");
    for (const request of supervisor.requests) {
      assert.equal(trainingRequestSchema.safeParse(request).success, true, `${request.op} validates on the wire`);
    }
    assert.equal(byTestId<HTMLTextAreaElement>("train-classical-csv")?.value, CATALOG_CSV);
    assert.equal(byTestId("train-classical-metrics")?.textContent, EXPECTED_METRICS_TEXT);
    assert.match(byTestId("train-classical-card")?.textContent ?? "", /ridge-regression \(regression\)/u);
    assert.match(byTestId("train-classical")?.textContent ?? "", /Metrics below are for the reloaded export artifact\./u);
    assert.equal(alertText(), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("save sends a validated record with dataset-catalog provenance; reload predicts equally; remove deletes it", async () => {
  const supervisor = fakeSupervisor({ downloads: DOWNLOADS });
  const root = await renderStudio(supervisor.handler);
  try {
    await trainFromCatalog();
    await setFieldValue(byTestId<HTMLInputElement>("train-classical-predict-input")!, PREDICT_FEATURES.join(", "));
    await clickTestId("train-classical-predict");
    assert.equal(byTestId("train-classical-prediction")?.textContent, EXPECTED_PREDICTION);

    await setFieldValue(byTestId<HTMLInputElement>("train-classical-save-name")!, "Catalog ridge");
    await clickTestId("train-classical-save");
    const saveRequest = supervisor.requests.find((request) => request.op === "saveClassicalArtifact");
    assert.ok(saveRequest && saveRequest.op === "saveClassicalArtifact");
    assert.equal(trainingRequestSchema.safeParse(saveRequest).success, true, "save request validates on the wire");
    const record = savedClassicalArtifactRecordSchema.parse(saveRequest.record);
    assert.equal(record.name, "Catalog ridge");
    assert.deepEqual(record.source, {
      kind: "dataset-catalog",
      downloadId: COMPLETED_ID,
      datasetSHA256: CATALOG_SHA256,
      label: CATALOG_LABEL,
    });
    assert.ok(oracle.status === "trained");
    if (oracle.status === "trained") {
      assert.deepEqual(record.artifact, oracle.artifact, "the saved artifact is the real trained export");
      assert.deepEqual(record.metrics, oracle.metrics);
    }
    assert.equal(supervisor.saved().length, 1);
    const savedList = byTestId("train-classical-saved");
    assert.ok(savedList, "saved list is shown");
    assert.match(savedList?.textContent ?? "", /Catalog ridge/u);
    assert.match(savedList?.textContent ?? "", /owner\/data · data\/train\.csv/u);

    // Reload the saved record and predict again: the reloaded export must agree exactly.
    await clickTestId(`train-classical-load-${record.id}`);
    await flush();
    assert.equal(byTestId("train-classical-metrics")?.textContent, EXPECTED_METRICS_TEXT);
    await setFieldValue(byTestId<HTMLInputElement>("train-classical-predict-input")!, PREDICT_FEATURES.join(", "));
    await clickTestId("train-classical-predict");
    assert.equal(byTestId("train-classical-prediction")?.textContent, EXPECTED_PREDICTION);

    await clickTestId(`train-classical-remove-${record.id}`);
    const removeRequest = supervisor.requests.find((request) => request.op === "removeClassicalArtifact");
    assert.deepEqual(removeRequest, { op: "removeClassicalArtifact", id: record.id });
    assert.equal(trainingRequestSchema.safeParse(removeRequest).success, true, "remove request validates on the wire");
    assert.equal(byTestId("train-classical-saved"), null, "the removed model leaves the saved list");
    assert.match(byTestId("train-classical")?.textContent ?? "", /Removed the saved model “Catalog ridge”\./u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("pasted CSV trains and saves with pasted-csv provenance without touching the catalog", async () => {
  const supervisor = fakeSupervisor({ downloads: DOWNLOADS });
  const root = await renderStudio(supervisor.handler);
  try {
    await setFieldValue(byTestId<HTMLTextAreaElement>("train-classical-csv")!, CATALOG_CSV);
    await clickTestId("train-classical-train");
    assert.equal(byTestId("train-classical-metrics")?.textContent, EXPECTED_METRICS_TEXT);
    await setFieldValue(byTestId<HTMLInputElement>("train-classical-save-name")!, "Pasted ridge");
    await clickTestId("train-classical-save");
    const saveRequest = supervisor.requests.find((request) => request.op === "saveClassicalArtifact");
    assert.ok(saveRequest && saveRequest.op === "saveClassicalArtifact");
    assert.deepEqual(savedClassicalArtifactRecordSchema.parse(saveRequest.record).source, { kind: "pasted-csv" });
    assert.match(byTestId("train-classical-saved")?.textContent ?? "", /Pasted ridge/u);
    assert.match(byTestId("train-classical-saved")?.textContent ?? "", /Pasted CSV/u);
    assert.deepEqual(
      supervisor.requests.map((request) => request.op),
      ["saveClassicalArtifact"],
      "the paste flow never lists or loads a catalog dataset",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

test("a supervisor failure loading the dataset is named inline and nothing is faked", async () => {
  const failure = "The registered dataset file no longer matches its recorded SHA-256.";
  const supervisor = fakeSupervisor({ downloads: DOWNLOADS, failLoadWith: failure });
  const root = await renderStudio(supervisor.handler);
  try {
    await clickTestId("train-classical-list-datasets");
    await chooseDatasetOption(CATALOG_LABEL);
    await clickTestId("train-classical-load-dataset");
    assert.equal(alertText(), failure);
    assert.equal(byTestId<HTMLTextAreaElement>("train-classical-csv")?.value, "", "no CSV is invented after a failed load");
    assert.equal(byTestId("train-classical-result"), null, "no training result is faked");
    assert.equal(byTestId<HTMLButtonElement>("train-classical-train")?.disabled, true);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a supervisor failure saving is named inline; a refused paste names its reason and trains nothing", async () => {
  const failure = "The saved-model store refused the record: duplicate id.";
  const supervisor = fakeSupervisor({ downloads: DOWNLOADS, failSaveWith: failure });
  const root = await renderStudio(supervisor.handler);
  try {
    await setFieldValue(byTestId<HTMLTextAreaElement>("train-classical-csv")!, CATALOG_CSV);
    await clickTestId("train-classical-train");
    assert.ok(byTestId("train-classical-result"), "training itself succeeded before the save");
    await setFieldValue(byTestId<HTMLInputElement>("train-classical-save-name")!, "Unsavable ridge");
    await clickTestId("train-classical-save");
    assert.equal(alertText(), failure);
    assert.equal(byTestId("train-classical-saved"), null, "a refused save adds nothing to the saved list");
    assert.equal(supervisor.saved().length, 0);

    const refusedCsv = ["a,b,y", ...Array.from({ length: 10 }, (_, i) => `${i},oops,${i}`)].join("\n");
    await setFieldValue(byTestId<HTMLTextAreaElement>("train-classical-csv")!, refusedCsv);
    await clickTestId("train-classical-train");
    assert.match(alertText() ?? "", /only numeric features are supported/u);
  } finally {
    await act(async () => root.unmount());
  }
});
