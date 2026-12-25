import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingResult } from "@orvlet/shared";
import type { DatasetCatalogDownload, DatasetCatalogInspection } from "@orvlet/shared/train-and-export";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainDatasetCatalogV153Row1418 } from "../src/settings/model-library/TrainDatasetCatalogV153Row1418.js";

const commit = "a".repeat(40);
const path = "/data/training/dataset-catalog/downloads/fixture/data.csv";
const inspection: DatasetCatalogInspection = {
  provider: "huggingface",
  repoId: "owner/data",
  requestedRevision: "main",
  revision: commit,
  license: "mit",
  files: [{ path: "data/train.csv", sizeBytes: 32 }],
  configs: [{ name: "default", splits: [{ name: "train", files: ["data/train.csv"] }] }],
};
const completed: DatasetCatalogDownload = {
  id: "d".repeat(64),
  provider: "huggingface",
  repoId: "owner/data",
  revision: commit,
  config: "default",
  split: "train",
  filePath: "data/train.csv",
  expectedBytes: 32,
  receivedBytes: 32,
  sha256: "b".repeat(64),
  status: "completed",
  localPath: path,
  updatedAt: 1,
};

async function click(button: HTMLButtonElement) {
  await act(async () => button.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

test("catalog requests are explicit, show the pinned revision, and hand only a completed local path to preparation", async () => {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const requests: TrainingRequest[] = [];
  const handedOff: string[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    requests.push(request);
    switch (request.op) {
      case "searchDatasets": return { ok: true, datasetCatalogResult: { op: request.op, items: [{ provider: "huggingface", repoId: "owner/data", license: "mit" }] } };
      case "inspectDatasetRevision": return { ok: true, datasetCatalogResult: { op: request.op, inspection } };
      case "previewDatasetSplit": return { ok: true, datasetCatalogResult: { op: request.op, preview: { ...request, columns: [{ name: "text", type: "string" }], rows: [{ text: "safe row" }] } } };
      case "downloadDatasetFile": return { ok: true, datasetCatalogResult: { op: request.op, download: completed } };
      case "listDatasetDownloads": return { ok: true, datasetCatalogResult: { op: request.op, downloads: [completed] } };
      case "verifyDatasetDownload": return { ok: true, datasetCatalogResult: { op: request.op, download: completed } };
      default: throw new Error(`Unexpected request ${request.op}`);
    }
  };
  try {
    await act(async () => root.render(<PlatformProvider platform={{} as IPlatformService}><TrainDatasetCatalogV153Row1418 call={call} disabled={false} onUseLocalPath={(value) => handedOff.push(value)} /></PlatformProvider>));
    assert.deepEqual(requests, [], "mounting the component must not search or refresh a remote catalog");
    const query = testDom.window.document.querySelector<HTMLInputElement>('[aria-label="Dataset search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(query, "text");
      query.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await click([...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Search")!);
    assert.equal(requests[0]?.op, "searchDatasets");
    await click(testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="dataset-catalog-results"] button')!);
    await click([...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Inspect revision")!);
    assert.equal(requests.at(-1)?.op, "inspectDatasetRevision");
    assert.match(testDom.window.document.querySelector('[data-testid="dataset-catalog-inspection"]')?.textContent ?? "", new RegExp(commit));

    await click([...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Preview selected file")!);
    assert.equal(requests.at(-1)?.op, "previewDatasetSplit");
    assert.match(testDom.window.document.querySelector('[data-testid="dataset-catalog-preview"]')?.textContent ?? "", /safe row/u);

    await click([...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Download this pinned file")!);
    assert.equal(requests.at(-2)?.op, "downloadDatasetFile");
    assert.equal(requests.at(-1)?.op, "listDatasetDownloads");
    await click([...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Use in local data review")!);
    assert.equal(requests.at(-1)?.op, "verifyDatasetDownload");
    assert.deepEqual(handedOff, [path]);
  } finally { await act(async () => root.unmount()); }
});
